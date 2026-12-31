// -----------------------------------------------------------------------------
// What the devices show when the feeds go wrong: an alerts feed that cannot be
// told from "no alert" (empty, no header, stale) is never "Normal", and a
// source that keeps failing leaves "Unknown" / 999 on screen, not the last
// values (review r1, I1 and I2).
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { alertsFeed, lineAlert } from './helpers/fixtures.js';
import { encodeFeed } from './helpers/gtfsRealtimeEncoder.js';
import { normalizeConfig } from '../src/config.js';
import { pollDevice } from '../src/devices/index.js';
import { PublishError } from '../src/devices/publish.js';
import { clearPollSchedule } from '../src/devices/pollSchedule.js';
import { clearStateCache } from '../src/devices/stateCache.js';
import { clearReadings } from '../src/devices/readings.js';
import {
  clearOutages,
  LONG_FAILURE_MS,
  OUTAGE_AFTER_MS,
  outageOf,
  recordReadFailure,
  recordReadSuccess,
  setOutageListener,
} from '../src/devices/outage.js';
import { NO_DATA_SUMMARY, NO_DEPARTURE_MINUTES } from '../src/devices/stop.js';
import { clearSceneMemory } from '../src/scenes/triggers.js';
import { clearRealtimeCache, STALE_FEED_SECONDS } from '../src/api/realtime.js';
import { GtfsRealtimeDecodeError } from '../src/api/gtfsRealtime.js';
import { clearPauses } from '../src/api/http.js';
import { fetchLineStatus, LINE_STATUS } from '../src/api/lines.js';
import { describeStatus } from '../src/status.js';
import { NETWORK } from '../src/network.js';

const TRIPS = new URL(NETWORK.realtime.tripUpdatesUrl).pathname;
const ALERTS = new URL(NETWORK.realtime.alertsUrl).pathname;
const LINES_ID = 'transit-lines:network';
const STOP_ID = 'transit-stop:2741';

const config = normalizeConfig({ stops: '2741', language: 'fr', max_departures: 2 });

function createdGladys() {
  const gladys = createFakeGladys();
  gladys.devices = [
    { external_id: LINES_ID, name: 'HSR – Lignes express', params: [] },
    {
      external_id: STOP_ID,
      name: 'Bus stop',
      params: [
        { name: 'stop_code', value: '2741' },
        { name: 'routes', value: '' },
      ],
    },
  ];
  return gladys;
}

const lastText = (gladys, feature) =>
  gladys.published.filter((entry) => entry.featureExternalId === feature).at(-1)?.text;
const lastState = (gladys, feature) =>
  gladys.published.filter((entry) => entry.featureExternalId === feature).at(-1)?.state;

const lineEventsOf = (gladys) => gladys.sceneEvents.map(({ data }) => `${data.line} ${data.event}`);

const MINUTE = 60_000;
/** The failures, a minute apart, that make an outage: the last one is 3 minutes after the first. */
const OUTAGE_POLLS = 4;
/** The monotonic clock, which moves by a minute at each poll. */
let polls = 0;
const realNow = performance.now.bind(performance);

/** Poll a device a minute later, its interval elapsed. */
async function poll(gladys, externalId) {
  polls += 1;
  clearPollSchedule();
  return pollDevice(gladys, { external_id: externalId }, config).then(
    () => 'ok',
    (err) => err,
  );
}

beforeEach(() => {
  clearPollSchedule();
  clearStateCache();
  clearReadings();
  clearSceneMemory();
  clearRealtimeCache();
  clearOutages();
  setOutageListener(null);
  mock.method(performance, 'now', () => realNow() + polls * MINUTE);
});
afterEach(() => {
  mock.restoreAll();
  restoreFetch();
  setOutageListener(null);
});

// --- I1: an alerts feed that says nothing is not "Normal" ---------------------

test('an empty alerts body is refused, never read as "no alert"', async () => {
  stubFetch({ [ALERTS]: new Uint8Array(0) });
  await assert.rejects(fetchLineStatus(config), (err) => {
    assert.ok(err instanceof GtfsRealtimeDecodeError);
    assert.match(err.message, /empty/);
    return true;
  });
});

test('an alerts feed without a header timestamp is refused', async () => {
  stubFetch({ [ALERTS]: encodeFeed({ timestamp: 0 }) });
  await assert.rejects(fetchLineStatus(config), /header timestamp/);
});

test('a header alone (the real empty feed) is "every line normal"', async () => {
  stubFetch({ [ALERTS]: alertsFeed([]) });
  const status = await fetchLineStatus(config);
  assert.ok(status.lines.every((line) => line.status === LINE_STATUS.NORMAL));
});

test('an alerts feed older than 10 minutes makes every line unknown, even with alerts', async () => {
  const nowMs = Date.UTC(2026, 11, 8, 12);
  const nowSeconds = nowMs / 1000;
  stubFetch({ [ALERTS]: alertsFeed([lineAlert('b_line')], nowSeconds - STALE_FEED_SECONDS - 1) });
  const stale = await fetchLineStatus(config, { now: nowMs });
  assert.ok(stale.lines.every((line) => line.status === LINE_STATUS.UNKNOWN && !line.message));

  restoreFetch();
  stubFetch({ [ALERTS]: alertsFeed([lineAlert('b_line')], nowSeconds - STALE_FEED_SECONDS + 30) });
  const fresh = await fetchLineStatus(config, { now: nowMs });
  assert.equal(fresh.lines.find((line) => line.id === 'b_line').status, LINE_STATUS.DISRUPTED);
});

test('disrupted, then an empty body: no "Normal" published, no "restored" scene', async () => {
  const gladys = createdGladys();
  const blue = `${LINES_ID}:line_b_line_status`;
  stubFetch({ [ALERTS]: alertsFeed([lineAlert('b_line')]) });
  assert.equal(await poll(gladys, LINES_ID), 'ok');
  assert.equal(lastText(gladys, blue), 'Perturbé');

  restoreFetch();
  stubFetch({ [ALERTS]: new Uint8Array(0) });
  assert.ok((await poll(gladys, LINES_ID)) instanceof GtfsRealtimeDecodeError);
  assert.equal(lastText(gladys, blue), 'Perturbé');
  assert.deepEqual(gladys.sceneEvents, []);
});

test('disrupted, then a stale feed: "Inconnu" published, "restored" once at the next good read', async () => {
  const gladys = createdGladys();
  const blue = `${LINES_ID}:line_b_line_status`;
  stubFetch({ [ALERTS]: alertsFeed([lineAlert('b_line')]) });
  await poll(gladys, LINES_ID);

  const twoDaysAgo = Math.floor(Date.now() / 1000) - 2 * 86_400;
  restoreFetch();
  stubFetch({ [ALERTS]: alertsFeed([], twoDaysAgo) });
  assert.equal(await poll(gladys, LINES_ID), 'ok');
  assert.equal(lastText(gladys, blue), 'Inconnu');

  // Back to a fresh feed without the alert: the line did come back meanwhile.
  restoreFetch();
  stubFetch({ [ALERTS]: alertsFeed([]) });
  assert.deepEqual(gladys.sceneEvents, []);
  for (let i = 0; i < 3; i += 1) await poll(gladys, LINES_ID);
  assert.equal(lastText(gladys, blue), 'Normal');
  assert.deepEqual(lineEventsOf(gladys), ['b_line restored']);
});

// --- I2: a source that keeps failing -------------------------------------------

test('an outage takes three failures in a row, and three minutes since the first', () => {
  const failure = (key, now) => recordReadFailure(key, null, now);
  const no = { entered: false, inOutage: false, long: false };
  // Every 30 seconds: a hole of a minute and a half, or of three, is not one.
  for (let now = 0; now < 180_000; now += 30_000) assert.deepEqual(failure('a', now), no);
  assert.deepEqual(failure('a', 180_000), { entered: true, inOutage: true, long: false });
  const later = { entered: false, inOutage: true };
  assert.deepEqual(failure('a', LONG_FAILURE_MS - 1), { ...later, long: false });
  assert.deepEqual(failure('a', LONG_FAILURE_MS), { ...later, long: true });

  // Two failures are not one, however far apart: the third is.
  failure('b', 0);
  assert.deepEqual(failure('b', LONG_FAILURE_MS), no);
  assert.equal(failure('b', LONG_FAILURE_MS + 1).entered, true);

  // A tick may be a little early, and a good read starts the count again.
  for (const now of [0, 1]) failure('c', now);
  assert.equal(failure('c', OUTAGE_AFTER_MS - 1).inOutage, false);
  assert.equal(recordReadSuccess('c'), false);
  for (const now of [0, 1]) failure('c', OUTAGE_AFTER_MS + now);
  assert.equal(failure('c', 2 * OUTAGE_AFTER_MS - 1).inOutage, false);
  assert.equal(failure('c', 2 * OUTAGE_AFTER_MS).entered, true);
  assert.equal(recordReadSuccess('c'), true);
});

test('an outage is explained by its last failure, not by an earlier one', () => {
  const paused = { en: 'Paused.', fr: 'En pause.' };
  const refused = { en: 'Refused.', fr: 'Refusé.' };
  recordReadFailure('a', { userMessage: paused }, 0);
  recordReadFailure('a', { userMessage: paused }, 1);
  recordReadFailure('a', { userMessage: refused }, OUTAGE_AFTER_MS);
  assert.deepEqual(outageOf(['a']), { keys: ['a'], userMessage: refused });
  recordReadFailure('a', new Error('HTTP 500'), OUTAGE_AFTER_MS + 1);
  assert.equal(outageOf(['a']).userMessage, undefined);
});

test('a stop whose feed keeps failing shows 999, no route and "no data", then recovers', async () => {
  const gladys = createdGladys();
  let reports = 0;
  setOutageListener(() => {
    reports += 1;
  });
  const now = Math.floor(Date.now() / 1000);
  const trips = encodeFeed({
    timestamp: now,
    entities: [
      {
        tripUpdate: {
          trip: { tripId: 'T1', routeId: '5828' },
          stopTimeUpdates: [{ stopId: '1943', departure: { time: now + 125 } }],
        },
      },
    ],
  });
  stubFetch({ [TRIPS]: trips });
  assert.equal(await poll(gladys, STOP_ID), 'ok');
  assert.equal(lastState(gladys, `${STOP_ID}:departure_1`), 2);
  assert.equal(lastText(gladys, `${STOP_ID}:departure_1_route`), '1');

  restoreFetch();
  const calls = stubFetch({ [TRIPS]: { status: 503, body: 'down' } });
  clearRealtimeCache();
  // Two minutes: the last values stand (one timeout must not blank a board).
  for (let i = 1; i < OUTAGE_POLLS; i += 1) await poll(gladys, STOP_ID);
  assert.equal(lastState(gladys, `${STOP_ID}:departure_1`), 2);
  assert.equal(reports, 0);
  // Three: unknown everywhere, and the status line told.
  const err = await poll(gladys, STOP_ID);
  assert.ok(err instanceof Error);
  assert.equal(calls.length, 3, 'the paused source is not asked each time');
  assert.equal(lastState(gladys, `${STOP_ID}:departure_1`), NO_DEPARTURE_MINUTES);
  assert.equal(lastState(gladys, `${STOP_ID}:departure_2`), NO_DEPARTURE_MINUTES);
  assert.equal(lastText(gladys, `${STOP_ID}:departure_1_route`), '');
  assert.equal(lastText(gladys, `${STOP_ID}:departures`), NO_DATA_SUMMARY.fr);
  assert.equal(reports, 1);
  const published = gladys.published.length;
  await poll(gladys, STOP_ID);
  assert.equal(gladys.published.length, published, 'the unknown states are published once');

  // The status line names it; every created device down is not "connected".
  const status = describeStatus(gladys, config);
  assert.equal(status.connected, true, 'the lines device still reads');
  assert.match(status.message.fr, /prochain essai/);
  assert.match(status.message.fr, /1 appareil/);

  // Back: real values again, and the status line told.
  restoreFetch();
  stubFetch({ [TRIPS]: trips });
  clearPauses();
  assert.equal(await poll(gladys, STOP_ID), 'ok');
  assert.equal(lastState(gladys, `${STOP_ID}:departure_1`), 2);
  assert.equal(reports, 2);
  assert.doesNotMatch(describeStatus(gladys, config).message.fr, /prochain essai/);
});

test('every created device in outage: the integration is not "connected"', async () => {
  const gladys = createdGladys();
  stubFetch({ [TRIPS]: { status: 503, body: 'down' }, [ALERTS]: { status: 503, body: 'down' } });
  for (let i = 0; i < OUTAGE_POLLS; i += 1) {
    await poll(gladys, STOP_ID);
    await poll(gladys, LINES_ID);
  }
  assert.equal(lastText(gladys, `${LINES_ID}:line_b_line_status`), 'Inconnu');
  assert.equal(lastText(gladys, `${LINES_ID}:line_b_line_message`), '');
  const status = describeStatus(gladys, config);
  assert.equal(status.connected, false);
  assert.match(status.message.en, /Every device shows/);
});

test('a line that changes during an outage is announced once, at the first good read', async () => {
  const disrupted = alertsFeed([lineAlert('b_line')]);
  const normal = alertsFeed([]);
  for (const [before, after, expected] of [
    [normal, disrupted, ['b_line disrupted']],
    [disrupted, normal, ['b_line restored']],
    [disrupted, disrupted, []],
    [normal, normal, []],
  ]) {
    for (const failures of [OUTAGE_POLLS, 30]) {
      clearSceneMemory();
      clearOutages();
      clearStateCache();
      clearPauses();
      const gladys = createdGladys();
      stubFetch({ [ALERTS]: before });
      await poll(gladys, LINES_ID);
      stubFetch({ [ALERTS]: { status: 503, body: 'down' } });
      for (let i = 0; i < failures; i += 1) await poll(gladys, LINES_ID);
      assert.equal(lastText(gladys, `${LINES_ID}:line_b_line_status`), 'Inconnu');
      stubFetch({ [ALERTS]: after });
      clearPauses();
      for (let i = 0; i < 3; i += 1) assert.equal(await poll(gladys, LINES_ID), 'ok');
      assert.deepEqual(lineEventsOf(gladys), expected);
    }
  }
});

test('a line unknown at the first read is not news once it is known', async () => {
  const gladys = createdGladys();
  stubFetch({ [ALERTS]: alertsFeed([], Math.floor(Date.now() / 1000) - 2 * 86_400) });
  assert.equal(await poll(gladys, LINES_ID), 'ok');
  assert.equal(lastText(gladys, `${LINES_ID}:line_b_line_status`), 'Inconnu');
  stubFetch({ [ALERTS]: alertsFeed([lineAlert('b_line')]) });
  assert.equal(await poll(gladys, LINES_ID), 'ok');
  assert.deepEqual(gladys.sceneEvents, []);
  stubFetch({ [ALERTS]: alertsFeed([]) });
  assert.equal(await poll(gladys, LINES_ID), 'ok');
  assert.deepEqual(lineEventsOf(gladys), ['b_line restored']);
});

test('a hole of 5 minutes loses no approach, a longer one announces none late', async () => {
  // A bus due in 12 minutes, then 4 after the hole: 10 and 5 are crossed in it.
  const at = (minutes) => {
    const now = Math.floor(Date.now() / 1000);
    return encodeFeed({
      timestamp: now,
      entities: [
        {
          tripUpdate: {
            trip: { tripId: 'T1', routeId: '5828' },
            stopTimeUpdates: [{ stopId: '1943', departure: { time: now + minutes * 60 + 5 } }],
          },
        },
      ],
    });
  };
  for (const [failures, expected] of [
    [3, ['5', '10', '3']],
    [5, ['5', '10', '3']],
    [6, ['3']],
  ]) {
    clearSceneMemory();
    clearOutages();
    const gladys = createdGladys();
    const read = (answer) => {
      clearRealtimeCache();
      clearPauses();
      stubFetch({ [TRIPS]: answer });
      return poll(gladys, STOP_ID);
    };
    await read(at(12));
    for (let i = 0; i < failures; i += 1) await read({ status: 503, body: 'down' });
    await read(at(4));
    await read(at(3));
    const live = gladys.sceneEvents.filter(({ data }) => data.tracking === 'live');
    assert.deepEqual(
      live.map(({ data }) => data.threshold),
      expected,
    );
  }
});

test('a stop that cannot be read does not put the others in outage', async () => {
  const gladys = createdGladys();
  const other = `${STOP_ID}@ZZ`;
  gladys.devices.push({
    external_id: other,
    name: 'Other stop',
    params: [
      { name: 'stop_code', value: '2741' },
      { name: 'routes', value: 'ZZ' },
    ],
  });
  const now = Math.floor(Date.now() / 1000);
  // Without the timetable, a stop where no bus of its routes is tracked says nothing.
  stubFetch({
    [TRIPS]: encodeFeed({
      timestamp: now,
      entities: [
        {
          tripUpdate: {
            trip: { tripId: 'T1', routeId: '5828' },
            stopTimeUpdates: [{ stopId: '1943', departure: { time: now + 330 } }],
          },
        },
      ],
    }),
    '/v5/stoptimes': { status: 500, body: '' },
  });
  for (let i = 0; i < OUTAGE_POLLS; i += 1) {
    assert.equal(await poll(gladys, STOP_ID), 'ok');
    // The clock moves by a minute at each poll: two devices, two minutes a round.
    assert.ok((await poll(gladys, other)) instanceof Error);
  }
  assert.deepEqual(outageOf([STOP_ID, other]).keys, [other]);
  assert.equal(lastState(gladys, `${STOP_ID}:departure_1`), 5);
  assert.equal(lastState(gladys, `${other}:departure_1`), NO_DEPARTURE_MINUTES);
  assert.equal(describeStatus(gladys, config).connected, true);
});

test('Gladys refusing the states is no outage of the network', async () => {
  const gladys = createdGladys();
  const accept = gladys.publishStates;
  const refuse = async () => {
    throw new Error('Gladys is restarting');
  };
  const down = { [ALERTS]: { status: 503, body: 'down' } };
  const status = () => lastText(gladys, `${LINES_ID}:line_b_line_status`);
  gladys.publishStates = refuse;
  stubFetch({ [ALERTS]: alertsFeed([]) });
  for (let i = 0; i < OUTAGE_POLLS; i += 1) {
    const err = await poll(gladys, LINES_ID);
    assert.ok(err instanceof PublishError);
    assert.equal(err.message, 'Gladys is restarting');
  }
  assert.deepEqual(outageOf([LINES_ID]).keys, []);

  // Gladys misses the unknown states: they are sent again at the next failed read.
  stubFetch(down);
  for (let i = 0; i < OUTAGE_POLLS; i += 1) {
    assert.ok(!((await poll(gladys, LINES_ID)) instanceof PublishError));
  }
  assert.deepEqual(outageOf([LINES_ID]).keys, [LINES_ID]);
  assert.equal(status(), undefined);
  gladys.publishStates = accept;
  await poll(gladys, LINES_ID);
  assert.equal(status(), 'Inconnu');

  // The network answers again: its outage is over, whatever Gladys does.
  gladys.publishStates = refuse;
  clearPauses();
  stubFetch({ [ALERTS]: alertsFeed([]) });
  assert.ok((await poll(gladys, LINES_ID)) instanceof PublishError);
  assert.deepEqual(outageOf([LINES_ID]).keys, []);
});

// --- Review r1, I3: a frozen TripUpdates feed is an outage, not a board -------

test('a TripUpdates feed frozen for hours, or undated, is never shown as "in 5 min"', async () => {
  const gladys = createdGladys();
  const now = Math.floor(Date.now() / 1000);
  const tripsAt = (timestamp) =>
    encodeFeed({
      timestamp,
      entities: [
        {
          tripUpdate: {
            trip: { tripId: 'T1', routeId: '5828' },
            stopTimeUpdates: [{ stopId: '1943', departure: { time: now + 330 } }],
          },
        },
      ],
    });
  stubFetch({ [TRIPS]: tripsAt(now) });
  assert.equal(await poll(gladys, STOP_ID), 'ok');
  assert.equal(lastState(gladys, `${STOP_ID}:departure_1`), 5);
  const published = gladys.published.length;

  // Six hours old, its bus still "in 5 min": refused at every read, and three
  // minutes of it make the outage visible.
  for (const [label, feed] of [
    ['frozen', tripsAt(now - 6 * 3600)],
    ['just past the limit', tripsAt(now - STALE_FEED_SECONDS - 60)],
    ['undated', tripsAt(undefined)],
  ]) {
    clearOutages();
    restoreFetch();
    stubFetch({ [TRIPS]: feed });
    clearRealtimeCache();
    const first = await poll(gladys, STOP_ID);
    assert.ok(first instanceof Error, label);
    assert.match(
      first.userMessage.en,
      label === 'undated' ? /not dated/ : /not been updated for \d+ min/,
    );
    if (label === 'frozen') {
      assert.equal(gladys.published.length, published, 'nothing published from it');
      assert.match(first.userMessage.fr, /plus mis à jour depuis 360 min/);
    }
    for (let i = 1; i < OUTAGE_POLLS; i += 1) await poll(gladys, STOP_ID);
    assert.equal(lastState(gladys, `${STOP_ID}:departure_1`), NO_DEPARTURE_MINUTES, label);
    assert.equal(lastText(gladys, `${STOP_ID}:departures`), NO_DATA_SUMMARY.fr, label);
  }

  // Nine minutes old is still real time; and the board comes back.
  clearOutages();
  restoreFetch();
  stubFetch({ [TRIPS]: tripsAt(now - 9 * 60) });
  clearRealtimeCache();
  assert.equal(await poll(gladys, STOP_ID), 'ok');
  assert.equal(lastState(gladys, `${STOP_ID}:departure_1`), 5);
});
