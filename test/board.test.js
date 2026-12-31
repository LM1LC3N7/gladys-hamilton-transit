// -----------------------------------------------------------------------------
// The board of a stop: the real-time feed completed with the timetable, one
// departure per bus, and what is said when one of the two is missing.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  boardOf,
  fetchBoard,
  FEW_DEPARTURES,
  ROUTES_MISSING,
  TIMETABLE_MISSING,
  TIMETABLE_OUTDATED,
} from '../src/api/board.js';
import { clearRealtimeCache } from '../src/api/realtime.js';
import { clearTransitousCache, TIMETABLE_COUNT } from '../src/api/transitous.js';
import { stopByCode } from '../src/api/stops.js';
import { NETWORK } from '../src/network.js';
import {
  boardAt,
  call,
  config,
  FEED,
  forget,
  lines,
  NOW,
  NOW_MS,
  STOP,
  STOP_ID,
  TIMETABLE,
  TODAY,
  trip,
  YESTERDAY,
} from './helpers/board.js';
import { encodeFeed } from './helpers/gtfsRealtimeEncoder.js';
import { stopTimesPayload } from './helpers/fixtures.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';

const CANCELED = 3;
const ADDED = 1;
const SKIPPED = 1;
const NO_DATA = 2;

beforeEach(forget);
afterEach(() => restoreFetch());

// --- The two sources together ---------------------------------------------------

test('a bus the feed does not announce yet is on the board, as scheduled', async () => {
  const board = await boardAt([], [{ minutes: 20, tripId: 'A' }]);
  assert.deepEqual(lines(board), ['A ~20']);
  assert.equal(board.incomplete, null);
  const [departure] = board.departures;
  assert.deepEqual(
    [departure.route, departure.headsign, departure.delaySeconds, departure.scheduled],
    ['1', 'Downtown', 0, NOW + 1200],
  );
});

test('a tracked trip shows once, its delay told by the timetable, the others scheduled', async () => {
  const board = await boardAt(
    [trip('A', [call(14)]), trip('E', [call(18)])],
    [
      { minutes: 10, tripId: 'A' },
      { minutes: 12, tripId: 'B' },
      // Early: 7 minutes before its time.
      { minutes: 25, tripId: 'E' },
      { minutes: 30, tripId: 'C' },
      // Gone in the timetable, not followed.
      { minutes: -1, tripId: 'D' },
    ],
  );
  assert.deepEqual(lines(board), ['B ~12', 'A 14', 'E 18', 'C ~30']);
  assert.deepEqual(
    board.departures.map(({ delaySeconds }) => delaySeconds),
    [0, 240, -420, 0],
  );
  // The delay of the feed wins when it gives one; without either, none is told.
  const own = await boardAt([trip('A', [call(14, { delay: 1 })])], [{ minutes: 10, tripId: 'A' }]);
  assert.equal(own.departures[0].delaySeconds, 60);
  const alone = await boardAt([trip('A', [call(14)])], [{ minutes: 300, tripId: 'Z' }]);
  assert.equal(alone.departures[0].delaySeconds, undefined);
});

test('a bus listed a few seconds after its time is marked as gone', async () => {
  const timetable = [
    { minutes: 0, tripId: 'A' },
    { minutes: 0, tripId: 'B' },
    { minutes: 300, tripId: 'Z' },
  ];
  for (const [at, expected] of [
    [0, ['A 0 false', 'B 0 false']],
    [1, ['A 0 true', 'B 0 true']],
    [30, ['A 0 true', 'B 0 true']],
    [31, []],
  ]) {
    forget();
    const board = await boardAt([trip('A', [call(0)])], timetable, { at });
    assert.deepEqual(
      board.departures
        .filter(({ tripId }) => tripId !== 'Z')
        .map(({ tripId, minutes, gone }) => `${tripId} ${minutes} ${gone}`),
      expected,
      `${at} s`,
    );
  }
});

test('the board stops short of 999 minutes, which means "no departure"', async () => {
  const board = await boardAt(
    [trip('A', [call(998), call(1000)]), trip('B', [call(999)])],
    [
      { minutes: 997, tripId: 'C', routeId: '5829', shortName: '10' },
      { minutes: 999, tripId: 'D', routeId: '5829', shortName: '10' },
    ],
  );
  assert.deepEqual(lines(board), ['C ~997', 'A 998']);
});

test('the route filter applies to both sources', async () => {
  const timetable = [
    { minutes: 5, tripId: 'A' },
    { minutes: 6, tripId: 'B', routeId: '5829', shortName: '10' },
    { minutes: 9, tripId: 'C', routeId: '5829', shortName: '10' },
  ];
  const tracked = [trip('A', [call(5)]), trip('C', [call(8)], { routeId: '5829' })];
  assert.deepEqual(lines(await boardAt(tracked, timetable, { routes: ['10'] })), ['B ~6', 'C 8']);
});

test('the direction: the feed’s, the trip’s, else the only one of the route', async () => {
  const headsigns = async (entities, timetable) =>
    (await boardAt(entities, timetable)).departures.map(({ headsign }) => headsign);
  const timetable = [
    { minutes: 10, tripId: 'A', headsign: '1 Port Credit' },
    { minutes: 400, tripId: 'Z', headsign: '1 Port Credit' },
  ];
  assert.deepEqual(await headsigns([trip('A', [call(9)])], timetable), [
    'Port Credit',
    'Port Credit',
  ]);
  const own = { properties: { tripHeadsign: '1 Garage' } };
  assert.equal((await headsigns([trip('A', [call(9)], own)], timetable))[0], 'Garage');
  // A trip nobody knows, on a route that goes one way, then two.
  const unknown = [trip('new', [call(200)])];
  assert.equal((await headsigns(unknown, timetable))[1], 'Port Credit');
  timetable.push({ minutes: 500, tripId: 'Y', headsign: 'Somewhere else' });
  assert.equal((await headsigns(unknown, timetable))[1], '');
  // Taken for a scheduled bus by its time only, it does not take its direction.
  assert.equal((await headsigns([trip('new', [call(11)])], timetable))[0], '');
});

// --- What must not come back as scheduled ---------------------------------------

test('a cancelled trip does not come back as scheduled, from either source', async () => {
  const board = await boardAt(
    [trip('A', [], { scheduleRelationship: CANCELED })],
    [
      { minutes: 10, tripId: 'A' },
      { minutes: 12, tripId: 'B', cancelled: true },
      { minutes: 20, tripId: 'C' },
    ],
  );
  assert.deepEqual(lines(board), ['C ~20']);
  // A trip sent twice, cancelled in one of the two updates only.
  const twin = trip('A', [call(9)]);
  const cancelled = trip('A', [], { scheduleRelationship: CANCELED });
  for (const entities of [
    [twin, cancelled],
    [cancelled, twin],
  ]) {
    assert.deepEqual(lines(await boardAt(entities, [{ minutes: 10, tripId: 'A' }])), []);
  }
  // Nor is a cancelled trip nobody names a departure.
  const nameless = trip(undefined, [call(9)], { scheduleRelationship: CANCELED });
  assert.deepEqual(lines(await boardAt([nameless], [{ minutes: 20, tripId: 'C' }])), ['C ~20']);
});

test('a skipped stop is no departure; one without data keeps its scheduled time', async () => {
  const at = async (scheduleRelationship) =>
    lines(
      await boardAt(
        [trip('A', [{ stopId: STOP_ID, scheduleRelationship }])],
        [{ minutes: 2, tripId: 'A' }],
      ),
    );
  assert.deepEqual(await at(SKIPPED), []);
  assert.deepEqual(await at(NO_DATA), ['A ~2']);
});

test('the day of service counts: yesterday’s cancellation leaves today’s trip', async () => {
  const cancelled = (startDate) => [trip('A', [], { scheduleRelationship: CANCELED, startDate })];
  const timetable = [{ minutes: 10, tripId: 'A', date: TODAY }];
  assert.deepEqual(lines(await boardAt(cancelled(YESTERDAY), timetable)), ['A ~10']);
  assert.deepEqual(lines(await boardAt(cancelled(TODAY), timetable)), []);
  // Undated: the run due around now.
  assert.deepEqual(lines(await boardAt(cancelled(undefined), timetable)), []);
  const tomorrow = [{ minutes: 13 * 60, tripId: 'A', date: TODAY }];
  assert.deepEqual(lines(await boardAt(cancelled(undefined), tomorrow)), ['A ~780']);
  // Yesterday's late run at the stop does not hide today's.
  const late = await boardAt([trip('A', [call(5)], { startDate: YESTERDAY })], timetable);
  assert.deepEqual(lines(late), ['A 5', 'A ~10']);
  assert.equal(new Set(late.departures.map(({ run }) => run)).size, 2);
});

test('a bus 15 hours ahead is one bus, and hidden when it is cancelled', async () => {
  const far = [
    { minutes: 900, tripId: 'A' },
    { minutes: 920, tripId: 'Z' },
  ];
  const at = async (...entities) => lines(await boardAt(entities, far));
  // The feed leaves the day out: the time of the call tells it.
  assert.deepEqual(await at(trip('A', [call(900)], { startDate: undefined })), ['A 900', 'Z ~920']);
  // A cancelled run has no time: its day of service does.
  assert.deepEqual(await at(trip('A', [], { scheduleRelationship: CANCELED })), ['Z ~920']);
});

test('a trip of after midnight dated by the calendar is one bus', async () => {
  // Day of service: the 11th; the trip leaves at 00:22 on the 12th.
  const TOMORROW = '20261012';
  const night = [{ minutes: 5, tripId: 'A', date: TODAY, startTime: '24:22' }];
  const at = async (timetable, more, updates = [call(6)]) =>
    lines(await boardAt([trip('A', updates, more)], timetable));
  for (const startTime of [undefined, '00:22:00', '0:22:00']) {
    assert.deepEqual(await at(night, { startDate: TOMORROW, startTime }), ['A 6']);
  }
  // The same trip the night after: the nearest one is meant.
  const both = [...night, { ...night[0], minutes: 5 + 24 * 60, date: TOMORROW }];
  const board = await boardAt([trip('A', [call(6)], { startDate: TOMORROW })], both);
  assert.deepEqual([lines(board), board.departures[0].delaySeconds], [['A 6'], 60]);
  // Even when the timetable has the one of the night after only.
  const next = await boardAt([trip('A', [call(6)], { startDate: TOMORROW })], both.slice(1));
  assert.equal(next.departures[0].delaySeconds, undefined);
  // Cancelled, or renamed.
  const cancelled = { startDate: TOMORROW, scheduleRelationship: CANCELED };
  assert.deepEqual(await at(night, cancelled, []), []);
  const renamed = await boardAt(
    [trip('new', [call(6)], { startDate: TOMORROW, startTime: '00:22:00' })],
    night,
  );
  assert.deepEqual(lines(renamed), ['new 6']);
  // Another run: written "24:22" it is the night after, a trip of the evening has the
  // date of its day, and two days later is no calendar.
  const twoBuses = ['A ~5', 'A 6'];
  assert.deepEqual(await at(night, { startDate: TOMORROW, startTime: '24:22:00' }), twoBuses);
  const evening = [{ ...night[0], startTime: '23:50' }];
  assert.deepEqual(await at(evening, { startDate: TOMORROW }), twoBuses);
  assert.deepEqual(await at(night, { startDate: '20261013' }), twoBuses);
  // The end of a year.
  const eve = [{ ...night[0], date: '20261231' }];
  assert.deepEqual(await at(eve, { startDate: '20270101' }), ['A 6']);
});

test('a bus that went by early does not come back when its trip leaves the feed', async () => {
  const timetable = [
    { minutes: 10, tripId: 'A' },
    { minutes: 40, tripId: 'B' },
  ];
  // Due in 4 minutes, 6 minutes early.
  assert.deepEqual(lines(await boardAt([trip('A', [call(4)])], timetable)), ['A 4', 'B ~40']);
  assert.deepEqual(lines(await boardAt([], timetable, { at: 300 })), ['B ~35']);
  // The trip left the feed before it came: it is still expected.
  forget();
  await boardAt([trip('A', [call(4)])], timetable);
  assert.deepEqual(lines(await boardAt([], timetable, { at: 120 })), ['A ~8', 'B ~38']);
  // The last word of the feed counts, not the first.
  forget();
  await boardAt([trip('A', [call(4)])], timetable);
  await boardAt([trip('A', [call(9)])], timetable, { at: 60 });
  assert.deepEqual(lines(await boardAt([], timetable, { at: 300 })), ['A ~5', 'B ~35']);
  // Three hours later nothing is kept.
  await boardAt([], [{ minutes: 400, tripId: 'Z' }], { at: 9 * 60 + 3 * 3600 + 1 });
  assert.deepEqual(lines(await boardAt([], timetable, { at: 300 })), ['A ~5', 'B ~35']);
});

test('what the feed said of a bus is kept for three hours', async () => {
  const timetable = [{ minutes: 300, tripId: 'A' }];
  await boardAt([trip('A', [call(1)])], timetable);
  assert.deepEqual(lines(await boardAt([], timetable, { at: 2 * 3600 })), []);
  assert.deepEqual(lines(await boardAt([], timetable, { at: 4 * 3600 })), ['A ~60']);
});

test('a bus the feed follows past the stop has gone by; before it, it is to come', async () => {
  const timetable = [{ minutes: 2, tripId: 'A' }];
  const at = async (minutes, delay) =>
    lines(await boardAt([trip('A', [call(minutes, { stopId: '999', delay })])], timetable));
  // Next at a stop planned 8 minutes from now.
  assert.deepEqual(await at(5, -3), []);
  assert.deepEqual(await at(5), []);
  assert.deepEqual(await at(1), ['A ~2']);
  // Late, at a stop planned before this one.
  assert.deepEqual(await at(5, 4), ['A ~2']);
  // Listed here without a time: not gone.
  const listed = [trip('A', [{ stopId: STOP_ID }, call(5, { stopId: '999' })])];
  assert.deepEqual(lines(await boardAt(listed, timetable)), ['A ~2']);
});

test('a feed that leaves out stops still ahead hides no bus', async (t) => {
  const { skipsStops } = NETWORK.realtime;
  t.after(() => {
    NETWORK.realtime.skipsStops = skipsStops;
  });
  NETWORK.realtime.skipsStops = false;
  // Barrie: late, next listed at a stop after this one, without a delay.
  const late = [trip('A', [call(12, { stopId: '999' })])];
  const timetable = [{ minutes: 2, tripId: 'A' }];
  assert.deepEqual(lines(await boardAt(late, timetable)), []);
  NETWORK.realtime.skipsStops = true;
  assert.deepEqual(lines(await boardAt(late, timetable)), ['A ~2']);
  // Cancelled stays cancelled.
  const cancelled = [trip('A', [], { scheduleRelationship: CANCELED })];
  assert.deepEqual(lines(await boardAt(cancelled, timetable)), []);
});

test('the route of a trip sent without it, when the network can find it', async (t) => {
  const { routeId: own } = NETWORK.realtime;
  t.after(() => {
    NETWORK.realtime.routeId = own;
  });
  NETWORK.realtime.routeId = undefined;
  const nameless = [trip('A', [call(5)], { routeId: undefined })];
  assert.equal((await boardAt(nameless, [])).departures[0].route, '');
  // Hamilton, Guelph: the trips of the day.
  NETWORK.realtime.routeId = ({ routeId, tripId }) =>
    routeId ?? (tripId === 'A' ? '10' : undefined);
  assert.equal((await boardAt(nameless, [])).departures[0].route, '10');
  assert.equal((await boardAt([trip('B', [call(5)])], [])).departures[0].route, '1');
});

// --- The last stop a trip lists --------------------------------------------------

test('a trip ending at the stop is no departure', async () => {
  const arrival = [trip('A', [call(3, { stopId: '999' }), call(5)], { endsHere: true })];
  assert.deepEqual(lines(await boardAt(arrival, [{ minutes: 300, tripId: 'Z' }])), ['Z ~300']);
  // Followed on after it, it is one.
  const onward = [trip('A', [call(3, { stopId: '999' }), call(5)])];
  assert.deepEqual(lines(await boardAt(onward, [])), ['A 5']);
});

test('a feed that stops short of the end of the trip hides no departure', async () => {
  const short = [trip('A', [call(3, { stopId: '999' }), call(7)], { endsHere: true })];
  assert.deepEqual(lines(await boardAt(short, [{ minutes: 5, tripId: 'A' }])), ['A 7']);
});

test('a stop to alight only: no departure, from either source', async () => {
  const alight = [
    { minutes: 5, tripId: 'A', pickupType: 'NOT_ALLOWED' },
    { minutes: 9, tripId: 'B', pickupType: 'NOT_ALLOWED' },
    { minutes: 12, tripId: 'C' },
  ];
  assert.deepEqual(lines(await boardAt([trip('A', [call(5)])], alight)), ['C ~12']);
});

test('a loop leaves once: its arrival back is not its departure', async () => {
  const timetable = [
    { minutes: -1, tripId: 'A' },
    { minutes: 300, tripId: 'Z' },
  ];
  const loop = (...minutes) => [
    trip(
      'A',
      minutes.map((at) => call(at)),
      { endsHere: true },
    ),
  ];
  // About to leave, then back in 40 minutes.
  assert.deepEqual(lines(await boardAt(loop(1, 40), timetable)), ['A 1', 'Z ~300']);
  // Gone round: only its arrival is left.
  forget();
  assert.deepEqual(lines(await boardAt(loop(40), timetable)), ['Z ~300']);
  // Twice at the stop in the timetable: the next time only.
  const twice = [
    { minutes: 5, tripId: 'A' },
    { minutes: 8, tripId: 'A' },
  ];
  assert.deepEqual(lines(await boardAt([], twice)), ['A ~5']);
  assert.deepEqual(lines(await boardAt([trip('A', [call(5), call(8)])], twice)), ['A 5']);
  // The feed gives the second time only: late by a minute, not by four.
  const second = await boardAt([trip('A', [call(9)])], twice);
  assert.deepEqual(
    second.departures.map(({ minutes, delaySeconds }) => [minutes, delaySeconds]),
    [[9, 60]],
  );
  // Gone the first time, the second is next.
  forget();
  assert.deepEqual(lines(await boardAt([], twice, { at: 360 })), ['A ~2']);
});

test('a loop: each call is its own, however late the bus', async () => {
  const timetable = [
    { minutes: 0, tripId: 'A' },
    { minutes: 25, tripId: 'A' },
    { minutes: 300, tripId: 'Z' },
  ];
  const planned = async (...calls) => {
    forget();
    const { departures } = await boardAt([trip('A', calls)], timetable);
    return departures
      .filter(({ tripId }) => tripId === 'A')
      .map(({ minutes, planned: time }) => [minutes, (time - NOW) / 60]);
  };
  // 15 minutes late: nearer the second time than the first.
  assert.deepEqual(await planned(call(15), call(40)), [[15, 0]]);
  assert.deepEqual(await planned(call(40), call(15)), [[15, 0]]);
  assert.deepEqual(await planned(call(40)), [[40, 25]]);
  // Alone in the feed, its delay tells which.
  assert.deepEqual(await planned(call(15, { delay: 15 })), [[15, 0]]);
  assert.deepEqual(await planned(call(15)), [[15, 25]]);
  // Sent twice, a few seconds apart: one call, the second is still to come.
  const twin = call(15.4);
  assert.deepEqual(await planned(call(15), twin, call(40)), [[15, 0]]);
  await boardAt([trip('A', [call(1), call(1.4)])], timetable);
  assert.deepEqual(lines(await boardAt([], timetable, { at: 150 })), ['A ~22', 'Z ~297']);
});

test('a trip sent in two updates, minutes apart, keeps its planned time and its direction', async () => {
  const timetable = [
    { minutes: 11, tripId: 'A', headsign: 'North' },
    { minutes: 30, tripId: 'B', headsign: 'South' },
  ];
  const twice = [trip('A', [call(9)]), trip('A', [call(12)])];
  for (const feed of [twice, twice.toReversed()]) {
    forget();
    const board = await boardAt(feed, timetable);
    assert.deepEqual(lines(board), ['A 9', 'B ~30']);
    const [bus] = board.departures;
    assert.deepEqual([bus.headsign, bus.delaySeconds, bus.planned], ['North', -120, NOW + 660]);
  }
  // Nobody boards there, whichever update tells it.
  forget();
  const alight = [{ minutes: 11, tripId: 'A', pickupType: 'NOT_ALLOWED' }, timetable[1]];
  assert.deepEqual(lines(await boardAt(twice, alight)), ['B ~30']);
  // Its arrival back at the end of a loop is not that passage.
  forget();
  const loop = [trip('A', [call(12), call(50)], { endsHere: true })];
  await boardAt(loop, timetable);
  assert.deepEqual(lines(await boardAt([], timetable, { at: 780 })), ['B ~17']);
  // Nor is it a departure, once that passage is behind.
  forget();
  assert.deepEqual(lines(await boardAt(loop, timetable, { at: 780 })), ['B ~17']);
  // Lost by the feed between its two updates: the later one is still to come.
  for (const feed of [twice, twice.toReversed()]) {
    forget();
    await boardAt(feed, [{ minutes: 11.5, tripId: 'A' }], { at: 600 });
    assert.deepEqual(lines(await boardAt([], [{ minutes: 11.5, tripId: 'A' }], { at: 630 })), [
      'A ~1',
    ]);
  }
});

test('a third update of a trip the timetable has hides no other bus', async () => {
  const timetable = [
    { minutes: 10, tripId: 'A' },
    { minutes: 40, tripId: 'A' },
    { minutes: 44, tripId: 'C' },
  ];
  const feed = [trip('A', [call(10)]), trip('A', [call(40)]), trip('A', [call(43.5)])];
  assert.deepEqual(lines(await boardAt(feed, timetable)), ['A 10', 'C ~44']);
});

test('a bus that waits at the stop, its arrival then its departure listed: when it leaves', async () => {
  // Guelph: 19:19 then 19:25 at the station.
  const waits = [
    trip('A', [
      call(1, { stopSequence: 26 }),
      call(6.5, { stopSequence: 27 }),
      call(20, { stopId: '999', stopSequence: 28 }),
    ]),
  ];
  const { departures } = await boardAt(waits, [{ minutes: 6.5, tripId: 'A' }]);
  assert.equal(departures.length, 1);
  assert.deepEqual([departures[0].minutes, departures[0].delaySeconds], [6, 0]);
  // Gone from the feed once arrived: it has not left.
  await boardAt(waits, [{ minutes: 6.5, tripId: 'A' }], { at: 90 });
  assert.deepEqual(lines(await boardAt([], [{ minutes: 6.5, tripId: 'A' }], { at: 120 })), [
    'A ~4',
  ]);
  // Another stop between the two: a loop, two passages.
  forget();
  const loop = [
    trip('A', [
      call(1, { stopSequence: 1 }),
      call(3, { stopId: '999', stopSequence: 2 }),
      call(6.5, { stopSequence: 3 }),
    ]),
  ];
  assert.deepEqual(lines(await boardAt(loop, [{ minutes: 1, tripId: 'A' }])), ['A 1']);
  // One of the two skipped: they stay apart.
  forget();
  const skipped = [
    trip('A', [
      call(1, { stopSequence: 1 }),
      call(6.5, { stopSequence: 2, scheduleRelationship: 1 }),
    ]),
  ];
  assert.deepEqual(lines(await boardAt(skipped, [])), ['A 1']);
  // The second one without a time: the first one's stays.
  forget();
  const untimed = [trip('A', [call(1, { stopSequence: 1 }), { stopId: STOP_ID, stopSequence: 2 }])];
  assert.deepEqual(lines(await boardAt(untimed, [])), ['A 1']);
});

// --- One bus under two trip ids ----------------------------------------------------

test('a renamed trip is the scheduled one that starts at the same time', async () => {
  const board = (feed, minutes, timetable) =>
    boardAt([trip('new', [call(minutes)], feed)], timetable);
  const planned = [
    { minutes: 10, tripId: 'old', startTime: '11:30' },
    { minutes: 25, tripId: 'next', startTime: '11:45' },
  ];
  const late = await board({ startTime: '11:30:00' }, 22, planned);
  assert.deepEqual(lines(late), ['new 22', 'next ~25']);
  assert.equal(late.departures[0].delaySeconds, 720);
  // It is known as the scheduled bus was: a scene follows it (`run`).
  assert.equal(late.departures[0].run, `old|${TODAY}`);
  // The start is no one's: another bus, however close.
  assert.deepEqual(lines(await board({ startTime: '11:20:00' }, 11, planned)), [
    'old ~10',
    'new 11',
    'next ~25',
  ]);
  // After midnight, on the day of service before: "24:05" is "00:05".
  const night = [{ minutes: 10, tripId: 'old', startTime: '24:05' }];
  assert.deepEqual(lines(await board({ startTime: '0:05:00' }, 22, night)), ['new 22']);
  // Two buses of the route start then, one at each end: the closest here.
  const pair = [
    { minutes: 5, tripId: 'there', startTime: '11:30' },
    { minutes: 14, tripId: 'back', startTime: '11:30' },
  ];
  assert.deepEqual(lines(await board({ startTime: '11:30:00' }, 15, pair)), ['there ~5', 'new 15']);
  // Another route, another day of service, or over an hour away: another bus.
  const other = [{ minutes: 10, tripId: 'old', startTime: '11:30' }];
  assert.deepEqual(lines(await board({ startTime: '11:30:00', routeId: '5829' }, 11, other)), [
    'old ~10',
    'new 11',
  ]);
  assert.deepEqual(lines(await board({ startTime: '11:30:00', startDate: YESTERDAY }, 11, other)), [
    'old ~10',
    'new 11',
  ]);
  assert.deepEqual(lines(await board({ startTime: '11:30:00' }, 71, [...other, ...planned.slice(1)])), [
    'old ~10',
    'next ~25',
    'new 71',
  ]); // prettier-ignore
});

test('without a start time, the planned minute tells a renamed trip', async () => {
  const board = (route, delay, more) =>
    boardAt(
      [trip('new', [call(14, { delay })], { routeId: route, ...more })],
      [{ minutes: 10, tripId: 'old' }],
    );
  assert.deepEqual(lines(await board('5828', 4)), ['new 14']);
  assert.deepEqual(lines(await board('5829', 4)), ['old ~10', 'new 14'], 'another route');
  assert.deepEqual(lines(await board('5828', 0)), ['old ~10', 'new 14'], 'another minute');
  assert.deepEqual(lines(await board('5828', 4, { startDate: YESTERDAY })), ['old ~10', 'new 14']);
});

test('without either, the nearest scheduled bus of the route, one to one', async () => {
  const planned = [
    { minutes: 10, tripId: 'P1' },
    { minutes: 18, tripId: 'P2' },
    { minutes: 26, tripId: 'P3' },
  ];
  const board = async (...entities) => lines(await boardAt(entities, planned));
  assert.deepEqual(await board(trip('new', [call(13)])), ['new 13', 'P2 ~18', 'P3 ~26']);
  // Two of them: the closest pair first, whatever the order of the feed.
  assert.deepEqual(await board(trip('n1', [call(16)]), trip('n2', [call(18)])), [
    'n1 16',
    'n2 18',
    'P3 ~26',
  ]);
  // The closest one, not the first one near enough.
  assert.deepEqual(await board(trip('new', [call(27)])), ['P1 ~10', 'P2 ~18', 'new 27']);
  // Too far from any.
  assert.deepEqual(await board(trip('new', [call(36)])), ['P1 ~10', 'P2 ~18', 'P3 ~26', 'new 36']);
  // An extra bus replaces none.
  assert.deepEqual(await board(trip('new', [call(13)], { scheduleRelationship: ADDED })), [
    'P1 ~10',
    'new 13',
    'P2 ~18',
    'P3 ~26',
  ]);
  // The arrival of a trip the timetable does not have is not the next departure.
  assert.deepEqual(await board(trip('new', [call(10)], { endsHere: true })), [
    'P1 ~10',
    'P2 ~18',
    'P3 ~26',
  ]);
});

test('two trips the timetable knows are two buses, even planned together', async () => {
  const twins = [
    { minutes: 10, tripId: 'A' },
    { minutes: 10, tripId: 'B' },
  ];
  assert.deepEqual(lines(await boardAt([trip('A', [call(10)])], twins)), ['A 10', 'B ~10']);
  // Nor does a stranger take the place of a trip the feed follows elsewhere.
  const elsewhere = [trip('B', [call(1, { stopId: '999' })]), trip('new', [call(11)])];
  assert.deepEqual(lines(await boardAt(elsewhere, twins.slice(1))), ['B ~10', 'new 11']);
  // Nor does a trip back at the stop, which the timetable has once.
  const back = [trip('A', [call(3), call(20)])];
  const once = [
    { minutes: 3, tripId: 'A' },
    { minutes: 22, tripId: 'C' },
  ];
  assert.deepEqual(lines(await boardAt(back, once)), ['A 3', 'C ~22']);
});

test('a trip due after the last departure read is no stranger', () => {
  const at = (minutes, until) => {
    const departures = [
      {
        tripId: 'P1',
        date: TODAY,
        startTime: undefined,
        route: '1',
        headsign: '',
        scheduled: NOW + 600,
        cancelled: false,
        boarding: true,
      },
    ];
    const stopTimes = [
      {
        stopId: STOP_ID,
        routeId: '5828',
        tripId: 'P2',
        startDate: TODAY,
        lastListed: false,
        tripScheduleRelationship: 0,
        scheduleRelationship: 0,
        departure: { time: NOW + minutes * 60 },
      },
    ];
    forget();
    return lines(
      boardOf({ stopTimes, runs: [] }, { departures, until }, { id: STOP, routes: [] }, NOW),
    );
  };
  // Cut at the 100th departure: the next one may well be this trip.
  assert.deepEqual(at(12, NOW + 600), ['P1 ~10', 'P2 12']);
  // Read to its end: it does not have it.
  assert.deepEqual(at(12, Infinity), ['P2 12']);
});

test('a trip sent twice is one departure, and so is a detour named by its trip', async () => {
  const timetable = [
    { minutes: 6, tripId: 'T9' },
    { minutes: 300, tripId: 'Z' },
  ];
  const detour = { tripUpdate: { trip: { affectedTripId: 'T9' }, stopTimeUpdates: [call(5)] } };
  for (const entities of [
    [detour, trip('T9', [call(5)])],
    [trip('T9', [call(5)]), detour],
  ]) {
    const board = await boardAt(entities, timetable);
    assert.deepEqual(lines(board), ['T9 5', 'Z ~300']);
    assert.equal(board.departures[0].route, '1');
    // Unknown to the timetable too.
    assert.deepEqual(lines(await boardAt(entities, [{ minutes: 300, tripId: 'Z' }])), [
      'T9 5',
      'Z ~300',
    ]);
  }
  // Two trips without a name are two buses, that no scene can follow.
  const nameless = [trip('', [call(5)]), trip('', [call(7)])];
  const board = await boardAt(nameless, [{ minutes: 300, tripId: 'Z' }]);
  assert.deepEqual(
    board.departures.map(({ minutes, run }) => [minutes, run]),
    [
      [5, undefined],
      [7, undefined],
      [300, `Z|${TODAY}`],
    ],
  );
});

test('the next trip of a vehicle on a detour is one bus, not two', async () => {
  // Guelph, 2026-12-30: 479429 is on a detour, 479356 is the next trip of its bus, sent
  // as itself, then without a trip_id behind the selector of 479429.
  const behind = (tripId, minutes, stop) => ({
    tripUpdate: {
      trip: { affectedTripId: '479429' },
      tripProperties: { tripId },
      stopTimeUpdates: [call(minutes, stop)],
    },
  });
  const entities = [
    trip('479356', [call(22)]),
    behind('479356', 22),
    behind('479429', 2, { stopId: 'ELSEWHERE' }),
  ];
  const timetable = [
    { minutes: 22, tripId: '479356' },
    { minutes: 300, tripId: 'Z' },
  ];
  const board = await boardAt(entities, timetable);
  assert.deepEqual(lines(board), ['479356 22', 'Z ~300']);
  assert.equal(board.departures[0].run, `479356|${TODAY}`);
});

test('a stop Transitous knows by other ids than the feed', async () => {
  // The GTFS of 2026-12 made two of the 1312 of the feed. Asked for one, Transitous
  // answers with the other.
  const [feedId, ...merged] = stopByCode('2318-1312').ids;
  assert.equal(feedId, '1312');
  assert.equal(merged.length, 2);
  for (const stopId of merged) {
    const timetable = [
      { minutes: 6, tripId: 'A', stopId },
      { minutes: 30, tripId: 'B', stopId },
    ];
    const tracked = [trip('A', [call(5, { stopId: feedId })])];
    const board = await boardAt(tracked, timetable, { stop: '2318-1312' });
    assert.deepEqual(lines(board), ['A 5', 'B ~30']);
  }
});

// --- What is not known is said ------------------------------------------------------

const down = { status: 503, body: 'down' };
const unknown = (missing) => (err) => {
  assert.deepEqual(err.userMessage, missing.nothing);
  return true;
};

test('the timetable down: the tracked buses and a note, never "no departure"', async () => {
  const board = await boardAt([trip('A', [call(5)])], down);
  assert.deepEqual(lines(board), ['A 5']);
  assert.deepEqual(board.incomplete, TIMETABLE_MISSING.partial);
  // The arrival of a trip at its last stop is told from a departure by nobody.
  await assert.rejects(
    boardAt([trip('A', [call(5)], { endsHere: true })], down),
    unknown(TIMETABLE_MISSING),
  );
  await assert.rejects(boardAt([], down), unknown(TIMETABLE_MISSING));
  // Down for this stop only, the landmark read before: still unknown.
  const landmark = NETWORK.timetableLandmark;
  const [landmarkId] = stopByCode(landmark).ids;
  const here = (url) =>
    url.includes(`_${landmarkId}&`)
      ? stopTimesPayload(NOW_MS, [{ minutes: 20, stopId: landmarkId }])
      : down;
  await boardAt([], here, { stop: landmark });
  await assert.rejects(
    fetchBoard(config, { id: '1303', routes: [] }, { now: NOW_MS, mono: 1_000_000 }),
    unknown(TIMETABLE_MISSING),
  );
});

test('nothing at the stop, the timetable known elsewhere: that is "no departure"', async () => {
  const landmark = NETWORK.timetableLandmark;
  assert.ok(stopByCode(landmark), 'the landmark is in the stop table');
  const [landmarkId] = stopByCode(landmark).ids;
  const answers = (busy) => (url) =>
    stopTimesPayload(
      NOW_MS,
      url.includes(`_${landmarkId}&`) ? [{ minutes: busy, stopId: landmarkId }] : [],
    );
  const board = await boardAt([], answers(20), { stop: '1303' });
  assert.deepEqual(board, { departures: [], incomplete: null });
  // The landmark has nothing in the hours ahead either: the timetable is over.
  await assert.rejects(boardAt([], answers(1200), { stop: '1303' }), unknown(TIMETABLE_OUTDATED));
  const partial = await boardAt([trip('A', [call(5, { stopId: '1751' })])], answers(1200), {
    stop: '1303',
  });
  assert.deepEqual([lines(partial), partial.incomplete], [['A 5'], TIMETABLE_OUTDATED.partial]);
  // The landmark cannot be read: the timetable is not answering, nothing more is known.
  const unread = (url) => (url.includes(`_${landmarkId}&`) ? down : stopTimesPayload(NOW_MS, []));
  await assert.rejects(boardAt([], unread, { stop: '1303' }), unknown(TIMETABLE_MISSING));
});

test('a timetable no longer renewed is said incomplete once it runs low', async () => {
  const entries = Array.from({ length: TIMETABLE_COUNT }, (_, index) => ({
    minutes: index - TIMETABLE_COUNT + 60,
    tripId: `T${index}`,
  }));
  // `count` departures are left when Transitous has stopped answering.
  const read = async (count, listed = entries) => {
    forget();
    restoreFetch();
    const feed = (now) => encodeFeed({ timestamp: now / 1000 });
    stubFetch({ [FEED]: feed(NOW_MS), [TIMETABLE]: stopTimesPayload(NOW_MS, listed) });
    const stop = { id: STOP, routes: [] };
    await fetchBoard(config, stop, { now: NOW_MS, mono: 1_000_000 });
    restoreFetch();
    const later = NOW_MS + (60 - count) * 60_000;
    stubFetch({ [FEED]: feed(later), [TIMETABLE]: down });
    const mono = 1_000_000 + (60 - count) * 60_000;
    clearRealtimeCache();
    await fetchBoard(config, stop, { now: later, mono });
    await new Promise((resolve) => setTimeout(resolve, 20));
    return fetchBoard(config, stop, { now: later, mono: mono + 1000 });
  };
  const enough = await read(FEW_DEPARTURES);
  assert.deepEqual([enough.departures.length, enough.incomplete], [FEW_DEPARTURES, null]);
  assert.deepEqual((await read(FEW_DEPARTURES - 1)).incomplete, TIMETABLE_MISSING.partial);
  // A quiet stop read to the end of its timetable misses nothing.
  assert.equal((await read(2, entries.slice(1))).incomplete, null);
});

test('a filtered stop with unnamed routes is uncertain, never "no departure"', async () => {
  const unnamed = [{ minutes: 10, tripId: 'A', routeId: '99999', shortName: '' }];
  await assert.rejects(boardAt([], unnamed, { routes: ['1'] }), unknown(ROUTES_MISSING));
  const partial = await boardAt([], [...unnamed, { minutes: 12, tripId: 'B' }], {
    routes: ['1'],
  });
  assert.deepEqual(lines(partial), ['B ~12']);
  assert.deepEqual(partial.incomplete, ROUTES_MISSING.partial);
  // The timetable names the route of a prediction whose route_id is new.
  const named = await boardAt(
    [trip('A', [call(11)], { routeId: '99999' })],
    [{ minutes: 11, tripId: 'A', routeId: '99999', shortName: '01' }],
    { routes: ['1'] },
  );
  assert.deepEqual(lines(named), ['A 11']);
  assert.equal(named.departures[0].route, '1');
  assert.equal(named.incomplete, null);
  // Without a filter nothing is left out: shown, unnamed.
  const all = await boardAt([], unnamed);
  assert.deepEqual([all.departures[0].route, all.incomplete], ['', null]);
});

test('a rare route at a busy stop is looked for further ahead', async () => {
  // A hundred departures an answer, one a minute; the 2 comes in the third.
  const calls = [];
  const answer = (url) => {
    const from = Date.parse(new URL(url).searchParams.get('time') ?? NOW_MS) / 60_000;
    calls.push(from - NOW_MS / 60_000);
    return stopTimesPayload(
      from * 60_000,
      Array.from({ length: TIMETABLE_COUNT }, (_, index) => {
        const at = calls.at(-1) + index;
        const rare = at === 200 ? { routeId: '5829', shortName: '10' } : {};
        return { minutes: index, tripId: `T${at}`, ...rare };
      }),
    );
  };
  const board = await boardAt([], answer, { routes: ['10'] });
  assert.deepEqual(lines(board), ['T200 ~200']);
  assert.equal(board.incomplete, null);
  assert.deepEqual(calls, [-30, 69, 168]);
  // Not at all without a filter: the first answer has enough.
  calls.length = 0;
  await boardAt([], answer);
  assert.deepEqual(calls, [-30]);
});

test('a stop the feed leaves out reads its timetable only, and says when it is down', async () => {
  const calls = stubFetch({ [TIMETABLE]: stopTimesPayload(NOW_MS, [{ minutes: 5 }]) });
  const options = { source: 'schedule', now: NOW_MS, mono: 1_000_000 };
  const board = await fetchBoard(config, { id: STOP, routes: [] }, options);
  assert.deepEqual(lines(board), ['T0 ~5']);
  assert.equal(calls.length, 1);
  clearTransitousCache();
  restoreFetch();
  stubFetch({ [TIMETABLE]: down });
  await assert.rejects(
    fetchBoard(config, { id: STOP, routes: [] }, options),
    (err) => err.name === 'TransitousError' && /horaires/.test(err.userMessage.fr),
  );
});

test('the feed down stays an error: the timetable is no traffic state', async () => {
  stubFetch({ [FEED]: down, [TIMETABLE]: stopTimesPayload(NOW_MS, [{ minutes: 5 }]) });
  await assert.rejects(
    fetchBoard(config, { id: STOP, routes: [] }, { now: NOW_MS, mono: 1_000_000 }),
    (err) => err.status === 503,
  );
});
