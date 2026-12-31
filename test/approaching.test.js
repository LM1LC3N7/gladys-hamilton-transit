// -----------------------------------------------------------------------------
// "Departure approaching", from the boards of successive reads: which buses
// start a scene, once per run and mark, and what the scene is told.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { GladysApiError } from '@gladysassistant/integration-sdk';
import {
  clearSceneMemory,
  forgetSceneReading,
  forgetSceneReadings,
  publishSceneEvents,
  SAME_PASSAGE_SECONDS,
  SCENE_TRIGGERS,
  TRUSTED_DELAY_SECONDS,
} from '../src/scenes/triggers.js';
import { boardAt, call, forget, NOW, STOP, TODAY, trip, YESTERDAY } from './helpers/board.js';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { chosen, markOf, starts } from './helpers/scenes.js';
import { restoreFetch } from './helpers/stubFetch.js';

beforeEach(() => {
  forget();
  clearSceneMemory();
});
afterEach(() => restoreFetch());

/** One stop device followed read after read: what each read sent, as "live:5". */
function follower({ stop = STOP, source, language = 'en' } = {}) {
  const gladys = createFakeGladys();
  const key = `transit-stop:${stop}`;
  const blueprint = { type: 'transit-stop', key, deviceExternalId: () => key };
  const sent = async (reading) => {
    const before = gladys.sceneEvents.length;
    await publishSceneEvents(gladys, blueprint, 'Stop', reading, language);
    return chosen(gladys.sceneEvents.slice(before).map((event) => markOf(event.key, event.data)));
  };
  return {
    gladys,
    key,
    sent,
    /** The real board, `at` minutes after NOW. */
    board: async (at, tracked, timetable) =>
      sent(await boardAt(tracked, timetable, { at: at * 60, stop, source })),
  };
}

/** A board written by hand: one bus, planned at NOW + `planned` minutes, `late` seconds late. */
const one = (minutes, more = {}) => {
  const { tripId = 'A', realtime = true, date = TODAY, planned = 12, late = 0 } = more;
  const scheduled = NOW + planned * 60;
  return {
    departures: [
      {
        run: tripId ? `${tripId}|${date}` : undefined,
        tripId,
        route: '1',
        headsign: '',
        minutes,
        realtime,
        planned: scheduled,
        scheduled,
        time: realtime ? scheduled + late : scheduled,
        gone: false,
      },
    ],
    incomplete: null,
  };
};
const scheduled = { realtime: false };
const of = (kind, events) => events.filter((event) => event.startsWith(`${kind}:`));

// --- One event per bus and mark ---------------------------------------------------

test('every mark crossed fires; a bus that appears did not approach', async () => {
  const { sent } = follower();
  assert.deepEqual(await sent(one(11)), []);
  assert.deepEqual(await sent(one(4)), ['all:10', 'all:5', 'live:10', 'live:5']);
  // The next bus taking the place of the one that left, or seen near at once.
  assert.deepEqual(await sent(one(9, { tripId: 'B', planned: 30 })), []);
  assert.deepEqual(await sent(one(2, { tripId: 'C', planned: 50 })), []);
  // Nor does one without a trip: it cannot be followed.
  assert.deepEqual(await sent(one(6, { tripId: '' })), []);
  assert.deepEqual(await sent(one(4, { tripId: '' })), []);
});

test('an estimate that swings fires a mark once', async () => {
  const { sent } = follower();
  const fired = [];
  for (const minutes of [6, 4, 6, 4]) fired.push(...(await sent(one(minutes))));
  assert.deepEqual(fired, ['all:5', 'live:5']);
});

test('a bus tracked only when it is near starts each scene once', async () => {
  const { sent } = follower();
  assert.deepEqual(await sent(one(6, scheduled)), []);
  assert.deepEqual(await sent(one(4, scheduled)), ['all:5']);
  assert.deepEqual(await sent(one(4)), ['live:5']);
  assert.deepEqual(await sent(one(3)), ['all:3', 'live:3']);
});

test('a late bus, scheduled then tracked, starts each scene once', async () => {
  // Planned in 12 minutes, it leaves its terminus 18 minutes late.
  const { board } = follower();
  const timetable = [
    { minutes: 12, tripId: 'A' },
    { minutes: 300, tripId: 'Z' },
  ];
  const late = [trip('A', [call(30)])];
  const reads = [];
  for (const [at, tracked] of [
    [0, []],
    [4, []],
    [8, []],
    [11, []],
    [14, []],
    [20, late],
    [25, late],
    [29, late],
  ]) {
    reads.push(await board(at, tracked, timetable));
  }
  assert.deepEqual(
    reads.map((events) => of('live', events)),
    [[], [], [], [], [], ['live:10'], ['live:5'], ['live:1', 'live:2', 'live:3']],
  );
  assert.deepEqual(
    reads.map((events) => of('all', events)),
    [[], ['all:10'], ['all:5'], ['all:1', 'all:2', 'all:3'], [], [], [], []],
  );
});

test('a renamed trip, without any delay in the feed, starts each scene once', async () => {
  // The feed is a version of the timetable ahead: other trip ids. St. Louis,
  // which reads the planned time in the delay, would fire "all" twice.
  const timetable = [
    { minutes: 12, tripId: 'old', startTime: '11:40' },
    { minutes: 42, tripId: 'next', startTime: '12:10' },
  ];
  for (const more of [{ startTime: '11:40:00' }, {}]) {
    forget();
    clearSceneMemory();
    const { board } = follower();
    const tracked = [trip('new', [call(16)], more)];
    assert.deepEqual(await board(0, [], timetable), []);
    assert.deepEqual(await board(3, [], timetable), ['all:10']);
    assert.deepEqual(await board(7, [], timetable), ['all:5']);
    // Tracked now, 9 minutes away: it is the same bus.
    assert.deepEqual(await board(7, tracked, timetable), ['live:10']);
    assert.deepEqual(await board(11, tracked, timetable), ['live:5']);
    assert.deepEqual(await board(13, tracked, timetable), ['all:3', 'live:3']);
  }
});

test('the timetable comes back while a bus is tracked: it is still the same bus', async () => {
  const { sent } = follower();
  // The board could not name the run: no timetable, and no day in the feed.
  const nameless = one(6);
  nameless.departures[0].run = 'A|';
  await sent(nameless);
  assert.deepEqual(await sent(one(4)), ['all:5', 'live:5']);
  assert.deepEqual(await sent(nameless), []);
  assert.deepEqual(await sent(one(4)), []);
  // Two runs of one trip on the board together are two buses.
  clearSceneMemory();
  const both = (a, b) => ({
    departures: [...one(a, { date: YESTERDAY }).departures, ...one(b, { planned: 600 }).departures],
  });
  await sent(both(6, 20));
  assert.deepEqual(await sent(both(4, 4)), [
    'all:10', 'all:15', 'all:5', 'all:5', 'live:10', 'live:15', 'live:5', 'live:5',
  ]); // prettier-ignore
});

test('the day of service counts: yesterday’s late run and today’s are two buses', async () => {
  const { board } = follower();
  const timetable = [{ minutes: 20, tripId: 'A', date: TODAY }];
  const yesterday = [trip('A', [call(6)], { startDate: YESTERDAY })];
  assert.deepEqual(await board(0, yesterday, timetable), []);
  assert.deepEqual(await board(2, yesterday, timetable), ['all:5', 'live:5']);
  // Today's, tracked in its turn, fires the same mark.
  const today = [trip('A', [call(20)])];
  assert.deepEqual(of('live', await board(14, today, timetable)), ['live:10', 'live:15']);
  assert.deepEqual(await board(16, today, timetable), ['all:5', 'live:5']);
});

test('a run is forgotten three hours after it was last listed', async (t) => {
  let mono = 1_000_000;
  t.mock.method(performance, 'now', () => mono);
  const { sent } = follower();
  const HOUR = 3_600_000;
  const cross = async () => [...(await sent(one(6))), ...(await sent(one(4)))];
  assert.deepEqual(await cross(), ['all:5', 'live:5']);
  mono += 2 * HOUR;
  assert.deepEqual(await cross(), []);
  mono += 3 * HOUR; // listed two hours after the first time
  assert.deepEqual(await cross(), []);
  mono += 3 * HOUR + 1;
  assert.deepEqual(await cross(), ['all:5', 'live:5']);
});

test('a loop starts the scene at each passage of the bus', async () => {
  const timetable = [
    { minutes: 12, tripId: 'A' },
    { minutes: 37, tripId: 'A' },
    { minutes: 300, tripId: 'Z' },
  ];
  for (const late of [0, 15]) {
    forget();
    clearSceneMemory();
    const { board } = follower();
    const feed = [trip('A', [call(12 + late), call(37 + late)])];
    const reads = [];
    for (let at = late; at < 37 + late; at += 1) {
      const left = at > 12 + late ? [trip('A', [call(37 + late)])] : feed;
      reads.push(...(await board(at, left, timetable)));
    }
    const once = [1, 2, 3, 5, 10];
    // Seen from 12 minutes, then from 24.
    const marks = [...once, ...once, 15].map((mark) => `live:${mark}`).sort();
    assert.deepEqual(of('live', reads).sort(), marks, `${late} minutes late`);
    assert.equal(of('all', reads).length, 11);
  }
  // Scheduled only, the same.
  forget();
  clearSceneMemory();
  const { board } = follower();
  const reads = [];
  for (let at = 0; at < 37; at += 1) reads.push(...(await board(at, [], timetable)));
  assert.equal(reads.length, 11);
});

test('one passage: its planned time corrected, or not known for a while', async () => {
  const { sent } = follower();
  const at = (minutes, planned) => {
    const board = one(minutes);
    board.departures[0].planned = planned === undefined ? undefined : NOW + planned;
    return sent(board);
  };
  await at(6);
  assert.deepEqual(await at(4), ['all:5', 'live:5']);
  // The timetable is back, a minute is corrected, then it is down again.
  for (const planned of [720, 720 + SAME_PASSAGE_SECONDS - 1, undefined]) {
    assert.deepEqual(await at(6, planned), []);
    assert.deepEqual(await at(4, planned), [], `${planned}`);
  }
  // Further apart it is the next passage; the first one is remembered.
  const next = 720 + SAME_PASSAGE_SECONDS;
  await at(6, next);
  assert.deepEqual(await at(4, next), ['all:5', 'live:5']);
  await at(6, 720);
  assert.deepEqual(await at(4, 720), []);
  // Not known: the one last listed, not another.
  await at(4, next);
  assert.deepEqual(await at(3), ['all:3', 'live:3']);
  await at(6, next);
  assert.deepEqual(await at(3, next), []);
});

test('late at its first passage, a bus is not trusted for the second', async () => {
  const { sent } = follower();
  const second = { ...scheduled, planned: 37 };
  await sent(one(12, { late: 600 }));
  assert.deepEqual(await sent(one(14, second)), []);
  assert.deepEqual(await sent(one(4, second)), []);
  clearSceneMemory();
  await sent(one(12));
  assert.deepEqual(await sent(one(14, second)), []);
  assert.deepEqual(await sent(one(4, second)), ['all:10', 'all:5']);
});

// --- The tracking stops on the approach ----------------------------------------------

test('the tracking of a bus on time stops: the scenes that take the timetable go on', async () => {
  for (const late of [0, TRUSTED_DELAY_SECONDS, -TRUSTED_DELAY_SECONDS]) {
    clearSceneMemory();
    const { sent } = follower();
    await sent(one(6, { late }));
    assert.deepEqual(await sent(one(5, { late })), ['all:5', 'live:5']);
    assert.deepEqual(await sent(one(3, scheduled)), ['all:3']);
    assert.deepEqual(await sent(one(1, scheduled)), ['all:1', 'all:2']);
  }
});

test('the tracking of a bus far from its schedule stops: nothing until it is back', async () => {
  for (const late of [TRUSTED_DELAY_SECONDS + 1, -TRUSTED_DELAY_SECONDS - 1]) {
    clearSceneMemory();
    const { sent } = follower();
    await sent(one(40, { late }));
    assert.deepEqual(await sent(one(14, scheduled)), []);
    assert.deepEqual(await sent(one(4, scheduled)), []);
    assert.deepEqual(await sent(one(14, { late })), ['all:15', 'live:15']);
    // On time at first: its last word counts.
    clearSceneMemory();
    await sent(one(40));
    await sent(one(40, { late }));
    assert.deepEqual(await sent(one(14, scheduled)), []);
  }
});

test('from the feed to the scene: a bus lost on its approach', async () => {
  const timetable = [
    { minutes: 12, tripId: 'A' },
    { minutes: 300, tripId: 'Z' },
  ];
  const { board } = follower();
  await board(0, [trip('A', [call(13)])], timetable);
  assert.deepEqual(await board(4, [trip('A', [call(13)])], timetable), ['all:10', 'live:10']);
  assert.deepEqual(await board(8, [], timetable), ['all:5']);
});

// --- Another reading of the same bus -------------------------------------------------

test('an outage or a new configuration repeats nothing, and compares nothing across', async () => {
  const { gladys, key, sent } = follower();
  for (const hole of [() => forgetSceneReading(key), forgetSceneReadings]) {
    clearSceneMemory();
    await sent(one(6));
    assert.deepEqual(await sent(one(4)), ['all:5', 'live:5']);
    hole();
    assert.deepEqual(await sent(one(3)), []);
    await sent(one(6));
    assert.deepEqual(await sent(one(3)), ['all:3', 'live:3']);
    // Nor is a refused event tried again after it.
    const accept = gladys.publishSceneEvent;
    gladys.publishSceneEvent = async () => {
      throw new GladysApiError(503, 'UNAVAILABLE', 'Not now');
    };
    await sent(one(2));
    gladys.publishSceneEvent = accept;
    hole();
    assert.deepEqual(await sent(one(2)), []);
  }
});

test('a refused event follows the bus under its new id, then is forgotten', async () => {
  const { gladys, sent } = follower();
  const accept = gladys.publishSceneEvent;
  const refuse = async () => {
    throw new GladysApiError(503, 'UNAVAILABLE', 'Not now');
  };
  await sent(one(6));
  gladys.publishSceneEvent = refuse;
  await sent(one(5));
  gladys.publishSceneEvent = accept;
  const undated = one(5);
  undated.departures[0].run = 'A|';
  assert.deepEqual(await sent(undated), ['all:5', 'live:5']);
  assert.deepEqual(await sent(undated), []);
});

// --- What the scene gets ----------------------------------------------------------------

test('the scene is told the stop, the route and how the time is known', async () => {
  for (const [language, live, planned] of [
    ['en', 'tracked live', 'scheduled, not tracked'],
    ['fr', 'suivi en direct', 'prévu, non suivi'],
  ]) {
    clearSceneMemory();
    const { gladys, sent } = follower({ language });
    const data = {
      stop: 'transit-stop:2741',
      stop_name: 'Stop',
      route: '1',
      threshold: '5',
      minutes: 4,
      realtime: true,
      timing: live,
    };
    await sent(one(6));
    await sent(one(4));
    assert.deepEqual(gladys.sceneEvents, [
      { key: SCENE_TRIGGERS.DEPARTURE_APPROACHING, data },
      { key: SCENE_TRIGGERS.DEPARTURE_APPROACHING_TRACKING, data: { ...data, tracking: 'live' } },
      { key: SCENE_TRIGGERS.DEPARTURE_APPROACHING_TRACKING, data: { ...data, tracking: 'all' } },
    ]);
    gladys.sceneEvents.length = 0;
    await sent(one(3, scheduled));
    assert.deepEqual(
      gladys.sceneEvents.map((event) => [
        event.data.tracking,
        event.data.realtime,
        event.data.timing,
      ]),
      [['all', false, planned]],
    );
  }
});

test('a route nobody names is told as "?" to the scene', async () => {
  const { gladys, sent } = follower();
  for (const minutes of [6, 4]) {
    const board = one(minutes);
    board.departures[0].route = '';
    await sent(board);
  }
  assert.equal(gladys.sceneEvents[0].data.route, '?');
});

test('a scene made before the choice runs once per bus and mark, tracked live only', async () => {
  const { gladys, sent } = follower();
  // Two buses: one the feed follows, one it never does.
  const both = (minutes) => ({
    departures: [
      ...one(minutes).departures,
      ...one(minutes + 10, { ...scheduled, tripId: 'B', planned: 22 }).departures,
    ],
  });
  for (const minutes of [16, 9, 4, 1, 0]) await sent(both(minutes));
  await sent({ departures: one(0, { ...scheduled, tripId: 'B', planned: 22 }).departures });

  const runs = (trigger) => gladys.sceneEvents.filter((event) => starts(trigger, event)).length;
  const { DEPARTURE_APPROACHING, DEPARTURE_APPROACHING_TRACKING } = SCENE_TRIGGERS;
  const stored = { stop: 'transit-stop:2741', threshold: '5' };
  assert.equal(runs({ key: DEPARTURE_APPROACHING, fields: stored }), 1);
  assert.equal(runs({ key: DEPARTURE_APPROACHING, fields: { ...stored, route: '1' } }), 1);
  assert.equal(runs({ key: DEPARTURE_APPROACHING, fields: { ...stored, route: '10' } }), 0);
  const choice = (tracking) => ({
    key: DEPARTURE_APPROACHING_TRACKING,
    fields: { ...stored, tracking },
  });
  assert.equal(runs(choice('live')), 1);
  assert.equal(runs(choice('all')), 2);
  // Why the first trigger has no `tracking`: a scene stored without it would match
  // the events of both kinds.
  assert.equal(runs({ key: DEPARTURE_APPROACHING_TRACKING, fields: stored }), 3);
});
