// -----------------------------------------------------------------------------
// Transitous client: departures of a stop code, route labels, descriptions.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearTransitousCache,
  DESCRIPTION_MAX_MS,
  describeStop,
  formatRoutes,
  furtherTimetableOf,
  gtfsId,
  knownStop,
  MAX_FURTHER_READS,
  runOf,
  tidyHeadsign,
  TIMETABLE_COUNT,
  TIMETABLE_MAX_MS,
  TIMETABLE_REFRESH_MS,
  TIMETABLE_RETRY_MS,
  timetableCovers,
  timetableOf,
  TransitousError,
} from '../src/api/transitous.js';
import { NETWORK } from '../src/network.js';
import { distanceMeters, stopByCode } from '../src/api/stops.js';
import { stopTimesPayload } from './helpers/fixtures.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { clearPauses, setHttpClock } from '../src/api/http.js';

const HOME = { lat: 43.251372, lon: -79.838129 };
const NOW = Date.UTC(2026, 9, 11, 16, 0, 0);

beforeEach(() => clearTransitousCache());
afterEach(() => {
  restoreFetch();
  setHttpClock();
});

test('Transitous ids give back the GTFS ids', () => {
  assert.equal(gtfsId('ca-on-Hamilton-Street-Railway_1950'), '1950');
  assert.equal(gtfsId('20261011_08:32_ca-on-Hamilton-Street-Railway_76051039'), '76051039');
  assert.equal(gtfsId(undefined), '');
});

test('the run behind a trip id: its day of service and the time it starts', () => {
  assert.deepEqual(runOf('20261230_24:22_ca-on-Hamilton-Street-Railway_3429033'), {
    tripId: '3429033',
    date: '20261230',
    startTime: '24:22',
  });
  assert.deepEqual(runOf('ca-on-Hamilton-Street-Railway_3429033'), {
    tripId: '3429033',
    date: undefined,
    startTime: undefined,
  });
  assert.equal(runOf(undefined).tripId, '');
});

/** The timetable of a stop, `minutes` after NOW on both clocks. */
const at = (minutes) => ({ now: NOW + minutes * 60_000, mono: 1_000_000 + minutes * 60_000 });
const MINUTE = 60_000;
const down = { status: 503, body: 'down' };
/** One departure a minute, a full answer from `from` (minutes after NOW). */
const everyMinute = (from) =>
  stopTimesPayload(
    NOW,
    Array.from({ length: TIMETABLE_COUNT }, (_, index) => ({
      minutes: from + index,
      tripId: `T${from + index}`,
    })),
  );
const settled = () => new Promise((resolve) => setTimeout(resolve, 10));

test('a stop code is asked by its GTFS id, from half an hour ago, with a User-Agent', async () => {
  const calls = stubFetch({ '/v5/stoptimes': stopTimesPayload(NOW, [{ minutes: 3 }]) });
  await timetableOf('2741', at(0));
  const asked = new URL(calls[0].url).searchParams;
  assert.deepEqual(Object.fromEntries(asked), {
    stopId: 'ca-on-Hamilton-Street-Railway_1943',
    n: String(TIMETABLE_COUNT),
    radius: '5',
    exactRadius: 'true',
    time: new Date(NOW - 30 * MINUTE).toISOString(),
  });
  assert.match(calls[0].headers['User-Agent'], /^gladys-hamilton-transit\/.*github\.com/);
  // A platform is asked for itself.
  await timetableOf('2746', at(0));
  assert.match(calls[1].url, /stopId=ca-on-Hamilton-Street-Railway_1950&/);
  await assert.rejects(timetableOf('00000', at(0)), TransitousError);
});

test('the departures: route labels from the table, other bays dropped, what is no departure marked', async () => {
  stubFetch({
    '/v5/stoptimes': stopTimesPayload(NOW, [
      { minutes: 3, startTime: '11:40' },
      // The real time of Transitous is left aside: its feed is ours, read later.
      {
        minutes: 7,
        routeId: '5829',
        shortName: '10',
        headsign: 'Downtown | Macewan',
        delayMinutes: 2,
      },
      // Transitous may answer for a group of stops: the other side of the
      // street is another sign.
      { minutes: 8, stopId: '5833' },
      { minutes: 9, cancelled: true },
      { minutes: 10, pickupType: 'NOT_ALLOWED' },
      // A route the table does not know: the short name, without its zeros.
      { minutes: 11, routeId: 'new', shortName: '0R5', headsign: 'Mount Royal U' },
    ]),
  });
  const { departures, failing, until } = await timetableOf('2741', at(0));
  assert.deepEqual([failing, until], [false, Infinity]);
  assert.deepEqual(departures[0], {
    tripId: 'T0',
    date: '20261011',
    startTime: '11:40',
    route: '1',
    headsign: 'Downtown',
    scheduled: NOW / 1000 + 180,
    cancelled: false,
    boarding: true,
  });
  assert.deepEqual(
    departures.map(({ tripId, route, scheduled, cancelled, boarding }) =>
      [tripId, route, scheduled - NOW / 1000, cancelled, boarding].join(' '),
    ),
    [
      'T0 1 180 false true',
      'T1 10 420 false true',
      'T3 1 540 true true',
      'T4 1 600 false false',
      'T5 R5 660 false true',
    ],
  );
});

test('a timetable is read every half hour, the asker never waiting for the refresh', async () => {
  let from = 0;
  const calls = stubFetch({ '/v5/stoptimes': () => everyMinute(from) });
  await timetableOf('2741', at(0));
  await timetableOf('2741', at(29.9));
  assert.equal(calls.length, 1);
  from = 30;
  // The one in hand is given at once; the next asker has the new one.
  const during = await timetableOf('2741', at(30));
  assert.equal(calls.length, 2);
  assert.equal(during.departures.at(-1).tripId, 'T99');
  // From now on: what was read before says what is late.
  assert.equal(new URL(calls[1].url).searchParams.has('time'), false);
  await settled();
  const { departures, until } = await timetableOf('2741', at(31));
  assert.equal(calls.length, 2);
  assert.deepEqual([departures[0].tripId, departures.at(-1).tripId], ['T0', 'T129']);
  assert.equal(departures.length, 130, 'each departure once');
  assert.equal(until, NOW / 1000 + 129 * 60);
  // Past departures are dropped after three hours.
  from = 200;
  await timetableOf('2741', at(200));
  await settled();
  const later = await timetableOf('2741', at(201));
  assert.equal(later.departures[0].tripId, 'T20');
});

test('one read for the askers of the same moment', async () => {
  const calls = stubFetch({ '/v5/stoptimes': everyMinute(0) });
  const both = await Promise.all([timetableOf('2741', at(0)), timetableOf('2741', at(0))]);
  assert.equal(calls.length, 1);
  assert.deepEqual(both[0].departures, both[1].departures);
});

test('a timetable not renewed stays in use, then is dropped after 6 hours', async () => {
  let answer = stopTimesPayload(NOW, [{ minutes: 3 }, { minutes: 700 }]);
  const calls = stubFetch({ '/v5/stoptimes': () => answer });
  await timetableOf('2741', at(0));
  answer = down;
  await timetableOf('2741', at(30));
  await settled();
  const kept = await timetableOf('2741', at(31));
  assert.deepEqual([kept.failing, kept.departures.length], [true, 2]);
  assert.equal(calls.length, 2, 'not asked again at once');
  const limit = TIMETABLE_MAX_MS / MINUTE;
  await timetableOf('2741', at(limit - 0.1));
  await settled();
  await assert.rejects(timetableOf('2741', at(limit)), TransitousError);
});

test('a failed timetable is asked again after 5 minutes, an unknown stop after half an hour', async () => {
  const retry = TIMETABLE_RETRY_MS / MINUTE;
  const refresh = TIMETABLE_REFRESH_MS / MINUTE;
  for (const [status, wait] of [
    [500, retry],
    [404, refresh],
  ]) {
    clearTransitousCache();
    const calls = stubFetch({ '/v5/stoptimes': { status, body: '' } });
    await assert.rejects(timetableOf('2741', at(0)), (err) => err.status === status);
    await assert.rejects(timetableOf('2741', at(wait - 0.1)), TransitousError);
    assert.equal(calls.length, 1, `${status}`);
    clearPauses();
    await assert.rejects(timetableOf('2741', at(wait)), TransitousError);
    assert.equal(calls.length, 2, `${status}`);
  }
});

/** Several stops asked one after the other every minute, as the refresh loop does. */
function everyStop(codes, answer) {
  let minute = 0;
  const calls = stubFetch({ '/v5/stoptimes': (url) => answer(url, minute) });
  setHttpClock({ monotonic: () => 1_000_000 + minute * MINUTE });
  const stopOf = (url) => {
    const id = gtfsId(new URL(url).searchParams.get('stopId'));
    return codes.find((code) => stopByCode(code).ids.includes(id));
  };
  return {
    /** @returns {Promise<{ known: string[], asked: string[] }>} */
    async at(next) {
      minute = next;
      const before = calls.length;
      const known = [];
      for (const code of codes) {
        await timetableOf(code, at(minute)).then(
          () => known.push(code),
          () => {},
        );
      }
      await settled();
      return { known, asked: calls.slice(before).map(({ url }) => stopOf(url)) };
    },
  };
}

test('a stop refused each time leaves their timetable to the others', async () => {
  const broken = (url) =>
    url.includes('_1943&') ? down : stopTimesPayload(NOW, [{ minutes: 700, stopId: '1402' }]);
  const stops = everyStop(['2741', '2390', '2744'], broken);
  // The first one refused pauses Transitous for a minute: the others were not asked.
  assert.deepEqual(await stops.at(0), { known: [], asked: ['2741'] });
  assert.deepEqual(await stops.at(0.5), { known: [], asked: [] });
  // They are at the end of it; the one refused waits its turn.
  assert.deepEqual(await stops.at(1), { known: ['2390', '2744'], asked: ['2390', '2744'] });
  const asked = [];
  for (let minute = 2; minute <= 130; minute += 1) {
    const read = await stops.at(minute);
    assert.deepEqual(read.known, ['2390', '2744'], `minute ${minute}`);
    if (read.asked.includes('2741')) asked.push(minute);
  }
  // 5 minutes after the first time, then 10, 20, and every half hour.
  assert.deepEqual(asked, [5, 15, 35, 65, 95, 125]);
});

test('after a failure of everything, the stops refused for good go last', async () => {
  // Two of them, first in the list; a short refresh interval, and a long one.
  const refused = ['2741', '2390'].flatMap((code) => stopByCode(code).ids);
  for (const step of [5, 10]) {
    clearTransitousCache();
    clearPauses();
    const stops = everyStop(['2741', '2390', '2744', '1303'], (url, minute) =>
      (minute >= 100 && minute < 340) || refused.some((id) => url.includes(`_${id}&`))
        ? down
        : stopTimesPayload(NOW, [{ minutes: 2000 }]),
    );
    const lost = [];
    const asked = new Set();
    for (let minute = 0; minute <= 900; minute += step) {
      const read = await stops.at(minute);
      // Those known before the failure stay known for 6 hours.
      if (minute >= 100 && read.known.join() !== '2744,1303') lost.push(minute);
      if (minute >= 600) read.asked.forEach((code) => asked.add(code));
    }
    assert.deepEqual(lost, [], `every ${step} min`);
    // The refused ones are still asked, after the others.
    assert.ok(asked.has('2741') && asked.has('2390'), [...asked].join());
  }
});

test('a stop nobody asks about any more keeps no other waiting', async () => {
  const codes = ['2741', '2390'];
  const stops = everyStop(codes, () => down);
  // 2741 is refused, 2390 held back by the pause, then removed.
  assert.deepEqual((await stops.at(0)).asked, ['2741']);
  codes.pop();
  const asked = [];
  for (let minute = 1; minute <= 40; minute += 1) {
    if ((await stops.at(minute)).asked.length > 0) asked.push(minute);
  }
  // Half an hour lost, once.
  assert.deepEqual(asked, [30, 40]);
});

test('a stop answered at last starts again from 5 minutes', async () => {
  let answer = down;
  const stops = everyStop(['2741'], () => answer);
  const asked = async (...minutes) => {
    const list = [];
    for (const minute of minutes) if ((await stops.at(minute)).asked.length > 0) list.push(minute);
    return list;
  };
  assert.deepEqual(await asked(0, 4.9, 5, 14.9, 15), [0, 5, 15]);
  answer = stopTimesPayload(NOW, [{ minutes: 700 }]);
  assert.deepEqual(await asked(34.9, 35), [35]);
  answer = down;
  assert.deepEqual(await asked(65, 69.9, 70), [65, 70]);
});

test('a read the pause holds back is no failure of the stop, and no line in the logs', async (t) => {
  const warned = [];
  for (const level of ['log', 'warn', 'error']) {
    t.mock.method(console, level, (...parts) => warned.push(parts.join(' ')));
  }
  let answer = down;
  const stops = everyStop(['2741', '2390'], () => answer);
  for (const minute of [0, 0.2, 0.4, 0.6]) await stops.at(minute);
  const lines = warned.filter((line) => /not read/.test(line) && !/debug/i.test(line));
  assert.equal(lines.length, 1, lines.join('\n'));
  // Its first failure of its own: 5 minutes, not 40.
  assert.deepEqual((await stops.at(1)).asked, ['2390']);
  answer = stopTimesPayload(NOW, [{ minutes: 700 }]);
  assert.deepEqual((await stops.at(5.9)).asked, ['2741']);
  assert.deepEqual((await stops.at(6)).asked, ['2390']);
});

test('a timetable about to run out is read again early; run out, it is unknown', async () => {
  // A full answer that covers 99 minutes.
  const calls = stubFetch({ '/v5/stoptimes': everyMinute(0) });
  await timetableOf('2741', at(0));
  await timetableOf('2741', at(30));
  await settled();
  // Transitous still answers the same: 69 minutes left, 64, then under 30.
  await timetableOf('2741', at(59.9));
  assert.equal(calls.length, 2);
  await timetableOf('2741', at(60));
  await settled();
  assert.equal(calls.length, 3);
  await timetableOf('2741', at(69));
  assert.equal(calls.length, 3);
  await timetableOf('2741', at(69.1));
  await settled();
  assert.equal(calls.length, 4);
  await timetableOf('2741', at(74));
  assert.equal(calls.length, 4, 'not faster than every 5 minutes');
  await settled();
  assert.equal((await timetableOf('2741', at(99))).departures.at(-1).tripId, 'T99');
  await settled();
  await assert.rejects(timetableOf('2741', at(99.1)), /run out/);
});

test('an answer that is no list of departures is a failure, not an empty timetable', async () => {
  for (const body of ['<html></html>', '{}', '{"stopTimes":null}', 'null']) {
    clearTransitousCache();
    stubFetch({ '/v5/stoptimes': { status: 200, body } });
    await assert.rejects(timetableOf('2741', at(0)), TransitousError, body);
  }
  // An entry without a time is left out, the others stay.
  clearTransitousCache();
  const payload = stopTimesPayload(NOW, [{ minutes: 3 }, { minutes: 5 }]);
  payload.stopTimes[0].place = { stopId: 'ca-on-Hamilton-Street-Railway_1943' };
  stubFetch({ '/v5/stoptimes': payload });
  assert.equal((await timetableOf('2741', at(0))).departures.length, 1);
});

test('the reads further ahead: one after the other, a few per refresh', async () => {
  const calls = stubFetch({
    '/v5/stoptimes': (url) => {
      const time = new URL(url).searchParams.get('time');
      return everyMinute(time ? (Date.parse(time) - NOW) / MINUTE : 40);
    },
  });
  const from = () => new URL(calls.at(-1).url).searchParams.get('time');
  const first = await furtherTimetableOf('2741', at(0));
  assert.equal(first.departures.at(-1).tripId, 'T69', 'the first read when there was none');
  for (let read = 1; read <= MAX_FURTHER_READS; read += 1) {
    const { departures, until } = await furtherTimetableOf('2741', at(0));
    assert.equal(calls.length, 1 + read);
    assert.equal(until, NOW / 1000 + (69 + 99 * read) * 60);
    assert.equal(departures[0].tripId, 'T-30');
    assert.equal(departures.length, 100 + 99 * read);
  }
  assert.equal(from(), new Date(NOW + (69 + 99 * 2) * MINUTE).toISOString());
  await furtherTimetableOf('2741', at(0));
  assert.equal(calls.length, 1 + MAX_FURTHER_READS);
  // The next refresh starts from now again, and allows them again.
  await timetableOf('2741', at(40));
  await settled();
  const again = await timetableOf('2741', at(40));
  assert.equal(again.until, NOW / 1000 + 139 * 60);
  await furtherTimetableOf('2741', at(40));
  assert.equal(calls.length, 1 + MAX_FURTHER_READS + 2);

  // Read to its end, or failing: nothing further to ask.
  for (const answer of [stopTimesPayload(NOW, [{ minutes: 3 }]), everyMinute(0)]) {
    clearTransitousCache();
    let current = answer;
    const more = stubFetch({ '/v5/stoptimes': () => current });
    await timetableOf('2741', at(0));
    // A failure that pauses nothing: it is the timetable that is not asked again.
    current = { status: 400, body: '' };
    await furtherTimetableOf('2741', at(1));
    const { failing } = await furtherTimetableOf('2741', at(1));
    const full = answer.stopTimes.length === TIMETABLE_COUNT;
    assert.deepEqual([more.length, failing], full ? [2, true] : [1, false]);
  }
});

test('one read at a time: the reads further ahead are shared, a refresh waits for them', async () => {
  const calls = stubFetch({
    '/v5/stoptimes': (url) => {
      const time = new URL(url).searchParams.get('time');
      return everyMinute(time ? (Date.parse(time) - NOW) / MINUTE : 40);
    },
  });
  await timetableOf('2741', at(0));
  const answer = globalThis.fetch;
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  globalThis.fetch = async (...args) => {
    const response = await answer(...args);
    await held;
    return response;
  };
  const both = [furtherTimetableOf('2741', at(29)), furtherTimetableOf('2741', at(29))];
  await settled();
  assert.equal(calls.length, 2);
  // Half an hour since the last read: the refresh is due, but not on top of this one.
  await timetableOf('2741', at(31));
  await settled();
  assert.equal(calls.length, 2);
  release();
  const [one, other] = await Promise.all(both);
  assert.equal(one.until, NOW / 1000 + (69 + 99) * 60);
  assert.deepEqual(one, other);
  assert.equal(calls.length, 2);
  await timetableOf('2741', at(32));
  await settled();
  assert.equal(calls.length, 3);
});

test('a station whose platforms have the departures is asked with the stops around', async (t) => {
  // No such station at MiWay: one made of two platforms, for its sisters.
  const stop = stopByCode('2741');
  const { ids } = stop;
  t.after(() => {
    stop.ids = ids;
  });
  let own = [];
  const calls = stubFetch({
    '&radius=5&exactRadius=true': () => stopTimesPayload(NOW, own),
    '/v5/stoptimes': stopTimesPayload(NOW, [
      { minutes: 4, stopId: '1402' },
      { minutes: 5, stopId: '9999' },
    ]),
  });
  assert.deepEqual((await timetableOf('2741', at(0))).departures, []);
  assert.equal(calls.length, 1, 'a plain stop without departures has none');
  clearTransitousCache();
  stop.ids = [...ids, ...stopByCode('2390').ids];
  const { departures } = await timetableOf('2741', at(0));
  assert.deepEqual(
    departures.map(({ tripId }) => tripId),
    ['T0'],
  );
  assert.equal(calls.length, 3);
  // With departures of its own, it is asked once.
  clearTransitousCache();
  own = [{ minutes: 3 }];
  await timetableOf('2741', at(0));
  assert.equal(calls.length, 4);
});

test('the timetable covers today when any stop has departures ahead', async () => {
  const until = NOW / 1000 + 999 * 60;
  const [landmarkId] = stopByCode(NETWORK.timetableLandmark).ids;
  const empty = stopTimesPayload(NOW, []);
  let landmark = stopTimesPayload(NOW, [{ minutes: 30, stopId: landmarkId }]);
  const calls = stubFetch({
    [`_${landmarkId}&`]: () => landmark,
    '/v5/stoptimes': empty,
  });
  await timetableOf('1303', at(0));
  assert.equal(await timetableCovers(until, at(0)), true);
  assert.equal(calls.length, 2, 'the landmark was asked');
  // Its departure is past, and the next one too far.
  assert.equal(await timetableCovers(until, at(29)), true);
  clearTransitousCache();
  landmark = stopTimesPayload(NOW, [
    { minutes: -5, stopId: landmarkId },
    { minutes: 1000, stopId: landmarkId },
  ]);
  assert.equal(await timetableCovers(until, at(0)), false);
  // The landmark could not be read: nobody knows.
  clearTransitousCache();
  landmark = down;
  assert.equal(await timetableCovers(until, at(0)), null);
  // Another stop already read is enough.
  clearTransitousCache();
  calls.length = 0;
  restoreFetch();
  const other = stubFetch({
    '/v5/stoptimes': stopTimesPayload(NOW, [{ minutes: 5, stopId: '1790' }]),
  });
  await timetableOf('1092', at(0));
  assert.equal(await timetableCovers(until, at(0)), true);
  assert.equal(other.length, 1);
});

test('headsigns lose the route they repeat', () => {
  assert.equal(tidyHeadsign('3 Main/To Marine Dr Station', '3'), 'Main/To Marine Dr Station');
  assert.equal(tidyHeadsign('Canada Line To YVR-Airport', 'Canada Line'), 'YVR-Airport');
  assert.equal(tidyHeadsign('Mount Royal U', '99'), 'Mount Royal U');
  assert.equal(tidyHeadsign('99', '99'), '99');
  assert.equal(tidyHeadsign('Hospital ~ Hôpital', '45'), 'Hospital / Hôpital');
  assert.equal(tidyHeadsign('East - 114 Queens Quay East towards Carlaw', '114'), 'Carlaw');
  // ETS repeats the route: "9 Southgate". Capitals stay (no title casing).
  assert.equal(tidyHeadsign('9 Southgate', '9'), 'Southgate');
  assert.equal(tidyHeadsign('360 Lewis Farms Super Express', '360'), 'Lewis Farms Super Express');
  assert.equal(tidyHeadsign('UBC', '99'), 'UBC');
  // A direction after the terminus is kept.
  assert.equal(tidyHeadsign('Eastgate - EB', '10'), 'Eastgate - EB');
  // The HSR: "16 - MEADOWLANDS TERMINAL via WILSON"; a variant keeps its letter.
  assert.equal(tidyHeadsign('16 - MEADOWLANDS TERMINAL', '16'), 'MEADOWLANDS TERMINAL');
  assert.equal(tidyHeadsign('16f - MEADOWLANDS TERMINAL', '16'), '16f - MEADOWLANDS TERMINAL');
});

test('a route is read as the stop table writes it, spaces in the headsign or not', async (t) => {
  const { routeLabel } = NETWORK.gtfs;
  t.after(() => {
    NETWORK.gtfs.routeLabel = routeLabel;
  });
  // Guelph writes "58 U" for the 58U.
  assert.equal(tidyHeadsign('58 U Edinburgh', '58U'), 'Edinburgh');
  assert.equal(tidyHeadsign('58U Edinburgh', '58 U'), 'Edinburgh');
  assert.equal(tidyHeadsign('5.8 Edinburgh', '5.8'), 'Edinburgh');
  assert.equal(tidyHeadsign('508 Edinburgh', '5.8'), '508 Edinburgh');
  assert.equal(tidyHeadsign('17th Street', '1'), '17th Street');
  const routeOf = async (entry) => {
    clearTransitousCache();
    stubFetch({ '/v5/stoptimes': stopTimesPayload(NOW, [{ minutes: 3, ...entry }]) });
    return (await timetableOf('2741', at(0))).departures[0].route;
  };
  assert.equal(await routeOf({ routeId: 'new', shortName: '058' }), '58');
  NETWORK.gtfs.routeLabel = (row) => `${row.route_id}/${row.route_short_name}`;
  assert.equal(await routeOf({ routeId: 'new', shortName: '058' }), 'new/058');
  assert.equal(await routeOf({ routeId: '5828', shortName: '058' }), '1');
});

test('a stop description is cached for a day, and survives a failed refresh', async () => {
  const calls = stubFetch({
    '/v5/stoptimes': stopTimesPayload(NOW, [
      { minutes: 1, routeId: '5829', shortName: '10', headsign: 'Downtown | Macewan' },
      { minutes: 2 },
      { minutes: 3 },
      // A route nobody boards here.
      { minutes: 4, routeId: '5807', shortName: '44', pickupType: 'NOT_ALLOWED' },
    ]),
  });
  const description = await describeStop('2741', { mono: 1000, now: NOW });
  assert.equal(formatRoutes(description), '1 → Downtown, 10 → Downtown | Macewan');
  assert.equal(description.name, 'King at Sherman');
  // The trips seen at the stop name the route of a bare real-time prediction.
  assert.deepEqual(description.trips.get('T0'), { route: '10', headsign: 'Downtown | Macewan' });
  // Asked again after a day, not every half hour.
  await describeStop('2741', { mono: 1000 + DESCRIPTION_MAX_MS - 1 });
  assert.equal(calls.length, 1);
  assert.equal(knownStop('2741'), description);

  restoreFetch();
  stubFetch({ '/v5/stoptimes': { status: 503, body: 'down' } });
  const stale = await describeStop('2741', { now: NOW + 2 * 86_400_000 });
  assert.equal(stale, description);
  assert.equal(await describeStop('00000', { now: NOW }), null);
});

test('a route serving both directions lists both', async () => {
  stubFetch({
    '/v5/stoptimes': stopTimesPayload(NOW, [
      { minutes: 1, headsign: 'West' },
      { minutes: 2, headsign: 'East' },
      { minutes: 3, headsign: 'West' },
    ]),
  });
  assert.equal(formatRoutes(await describeStop('2741', { now: NOW })), '1 → West/East');
});

test('distances', () => {
  assert.equal(distanceMeters(HOME, HOME), 0);
  const oneKmNorth = { lat: HOME.lat + 1 / 111.2, lon: HOME.lon };
  assert.ok(Math.abs(distanceMeters(HOME, oneKmNorth) - 1000) < 5);
});

test('the stop description ages on the monotonic clock, never on the wall clock', async (t) => {
  const calls = stubFetch({ '/v5/stoptimes': stopTimesPayload(NOW, [{ minutes: 1 }]) });
  await describeStop('2741', { mono: 5_000_000 });
  // A wall clock jumping a day ahead ages nothing.
  t.mock.method(Date, 'now', () => NOW + 86_400_000 * 3);
  await describeStop('2741', { mono: 5_000_000 + 1000 });
  assert.equal(calls.length, 1);
  // A time before the recorded one is stale, never fresh.
  await describeStop('2741', { mono: 4_000_000 });
  assert.equal(calls.length, 2);
});

test('a network may write its headsigns its own way', (t) => {
  const { tidyHeadsign: own } = NETWORK;
  t.after(() => {
    NETWORK.tidyHeadsign = own;
  });
  // MiWay: the direction last.
  NETWORK.tidyHeadsign = (value) => value.replace(/^([NSEW]) (.+)$/, '$2 ($1)');
  assert.equal(tidyHeadsign('10 N Meadowvale', '10'), 'Meadowvale (N)');
});

test('a stop that has departures ahead vouches for the timetable: no other one is asked', async () => {
  const calls = stubFetch({
    '/v5/stoptimes': stopTimesPayload(NOW, [{ minutes: 30, stopId: '1943' }]),
  });
  await timetableOf('2741', at(0));
  assert.equal(await timetableCovers(NOW / 1000 + 3600, at(1)), true);
  assert.equal(calls.length, 1);
});
