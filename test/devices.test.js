// -----------------------------------------------------------------------------
// Devices: discovery payloads, polling, publication, manifest actions.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { alertsFeed, lineAlert, stopTimesPayload } from './helpers/fixtures.js';
import { encodeFeed } from './helpers/gtfsRealtimeEncoder.js';
import { GLADYS_POLL_FREQUENCIES_MS, normalizeConfig } from '../src/config.js';
import {
  ACTIONS,
  buildBlueprints,
  buildDiscoveredDevices,
  findSelectedBlueprint,
  DeviceSelectionError,
  pollDevice,
  refreshDeviceNow,
} from '../src/devices/index.js';
import { formatSummary, NO_DEPARTURE_MINUTES } from '../src/devices/stop.js';
import { createBikeStationBlueprint } from '../src/devices/bikeStation.js';
import { assertCoreDevice } from './helpers/coreFeature.js';
import { clearPollSchedule } from '../src/devices/pollSchedule.js';
import { clearStateCache } from '../src/devices/stateCache.js';
import { clearPublishReports } from '../src/devices/publish.js';
import { clearReadings } from '../src/devices/readings.js';
import { clearSceneMemory } from '../src/scenes/triggers.js';
import { clearRealtimeCache } from '../src/api/realtime.js';
import { clearBoardMemory } from '../src/api/board.js';
import { clearTransitousCache } from '../src/api/transitous.js';
import { clearSuggestions } from '../src/devices/suggestions.js';
import { NETWORK } from '../src/network.js';

const TRIP_UPDATES = new URL(NETWORK.realtime.tripUpdatesUrl).pathname;
const ALERTS = new URL(NETWORK.realtime.alertsUrl).pathname;

// No key: the HSR feeds are open.
const config = normalizeConfig({
  stops: '2741, 2746@10:Bus to work',
  max_departures: 2,
  language: 'fr',
});

function tripFeed(nowSeconds) {
  return encodeFeed({
    timestamp: nowSeconds,
    entities: [
      {
        tripUpdate: {
          trip: { tripId: 'T1', routeId: '5828' },
          stopTimeUpdates: [{ stopId: '1943', departure: { time: nowSeconds + 185 } }],
        },
      },
    ],
  });
}

const bLine = {
  stopId: '1950',
  routeId: '5829',
  shortName: '10',
  headsign: 'Eastgate',
};

function routes(extra = {}) {
  return {
    [TRIP_UPDATES]: tripFeed(Math.floor(Date.now() / 1000)),
    [ALERTS]: alertsFeed([]),
    '/v5/stoptimes': stopTimesPayload(Date.now(), [{ minutes: 5.5, ...bLine }]),
    ...extra,
  };
}

beforeEach(() => {
  clearPollSchedule();
  clearStateCache();
  clearPublishReports();
  clearReadings();
  clearSceneMemory();
  clearRealtimeCache();
  clearTransitousCache();
  clearBoardMemory();
  clearSuggestions();
});
afterEach(() => restoreFetch());

test('one device per watched stop, plus the lines, and no bike device in Hamilton', () => {
  const gladys = createFakeGladys();
  const devices = buildDiscoveredDevices(
    gladys,
    normalizeConfig({ ...config, bike_stations: '1' }),
  );
  assert.deepEqual(
    devices.map((device) => device.name),
    ['HSR – Lignes express', 'HSR – King at Sherman', 'Bus to work'],
  );
  assert.deepEqual(
    devices.map((device) => device.external_id),
    ['transit-lines:network', 'transit-stop:2741', 'transit-stop:2746@10'],
  );
});

test('every discovery payload is one the core accepts', () => {
  const gladys = createFakeGladys();
  for (const device of buildDiscoveredDevices(gladys, config)) {
    assert.ok(GLADYS_POLL_FREQUENCIES_MS.includes(device.poll_frequency), device.name);
    assert.equal(device.should_poll, true, `${device.name} must be scheduled by the core`);
    const ids = new Set();
    for (const feature of device.features) {
      // t_device_feature.min / max are NOT NULL in the core.
      assert.equal(typeof feature.min, 'number', `${feature.name} needs a min`);
      assert.equal(typeof feature.max, 'number', `${feature.name} needs a max`);
      assert.equal(feature.read_only, true);
      assert.ok(!ids.has(feature.external_id), `duplicate feature ${feature.external_id}`);
      ids.add(feature.external_id);
    }
  }
  // 2 departures x (minutes + route) + summary.
  assert.equal(buildDiscoveredDevices(gladys, config)[1].features.length, 5);
});

test('every feature of every device kind has a numeric min and max and the other core fields', () => {
  const gladys = createFakeGladys();
  let features = 0;
  for (const language of ['en', 'fr']) {
    for (let max = 1; max <= 5; max += 1) {
      const cfg = normalizeConfig({ ...config, max_departures: max, language });
      for (const device of buildDiscoveredDevices(gladys, cfg)) {
        features += assertCoreDevice(device, `${device.name} ${max} ${language}`);
      }
    }
    // The bike share is unused in Hamilton, its code is shared with the sister repositories.
    const bikes = createBikeStationBlueprint({ id: '7', name: 'Station' });
    features += assertCoreDevice(
      bikes.buildDevice(gladys, normalizeConfig({ ...config, language })),
      'bikes',
    );
  }
  // Per language: the lines device (two express lines: status + message)
  // five times, two stops of 2 x max + 1 features for max = 1..5, and the bike
  // station.
  const bikeFeatures = createBikeStationBlueprint({ id: '7', name: 'Station' }).buildDevice(
    gladys,
    config,
  ).features.length;
  assert.equal(features, 2 * (5 * 4 + 2 * (3 + 5 + 7 + 9 + 11) + bikeFeatures));
});

test('feature names follow the configured language', () => {
  const gladys = createFakeGladys();
  const [, stop] = buildDiscoveredDevices(gladys, normalizeConfig({ ...config, language: 'en' }));
  assert.equal(stop.features[0].name, 'Next departure');
  const [, arret] = buildDiscoveredDevices(gladys, config);
  assert.equal(arret.features[0].name, 'Prochain passage');
});

/** What a device last published, per feature key. */
const lastStates = (gladys, device) =>
  Object.fromEntries(
    gladys.published.map((state) => [
      state.featureExternalId.replace(`${device}:`, ''),
      state.state ?? state.text,
    ]),
  );

test('polling a stop publishes the tracked bus, then the scheduled one', async () => {
  stubFetch(
    routes({
      '/v5/stoptimes': stopTimesPayload(Date.now(), [
        { minutes: 2, tripId: 'T1' },
        { minutes: 25.5, tripId: 'T2', routeId: '5829', shortName: '10' },
      ]),
    }),
  );
  const gladys = createFakeGladys();
  await pollDevice(gladys, { external_id: 'transit-stop:2741' }, config);
  assert.deepEqual(lastStates(gladys, 'transit-stop:2741'), {
    departure_1: 3,
    departure_1_route: '1',
    departure_2: 25,
    departure_2_route: '10',
    departures: '1 3 min · 10 ~25 min',
  });
});

test('a route nobody names reads "?", never a blank', async () => {
  const unnamed = { minutes: 25.5, routeId: '99999', shortName: '' };
  stubFetch(routes({ '/v5/stoptimes': stopTimesPayload(Date.now(), [unnamed]) }));
  const gladys = createFakeGladys();
  await pollDevice(gladys, { external_id: 'transit-stop:2741' }, config);
  const states = lastStates(gladys, 'transit-stop:2741');
  assert.deepEqual([states.departure_2_route, states.departures], ['?', '1 3 min · ? ~25 min']);
});

test('the sentinel says no departure, neither tracked nor scheduled', async () => {
  assert.equal(NO_DEPARTURE_MINUTES, 999);
  stubFetch(
    routes({ '/v5/stoptimes': stopTimesPayload(Date.now(), [{ minutes: 2, tripId: 'T1' }]) }),
  );
  const gladys = createFakeGladys();
  await pollDevice(gladys, { external_id: 'transit-stop:2741' }, config);
  assert.deepEqual(lastStates(gladys, 'transit-stop:2741'), {
    departure_1: 3,
    departure_1_route: '1',
    departure_2: 999,
    departure_2_route: '',
    departures: '1 3 min',
  });
});

test('without the timetable, the summary says that the list is incomplete', async () => {
  const down = { '/v5/stoptimes': { status: 503, body: '' } };
  stubFetch(routes(down));
  const gladys = createFakeGladys();
  await pollDevice(gladys, { external_id: 'transit-stop:2741' }, config);
  assert.equal(lastStates(gladys, 'transit-stop:2741').departures, '1 3 min (liste incomplète)');
  const bus = [{ route: '1', minutes: 3, realtime: true }];
  assert.equal(formatSummary(bus, 'en', { en: 'x' }), '1 3 min (incomplete list)');
  assert.equal(formatSummary(bus, 'en'), '1 3 min');

  // Nothing tracked either: unknown, and nothing published that says otherwise.
  clearPollSchedule();
  clearRealtimeCache();
  restoreFetch();
  const empty = encodeFeed({ timestamp: Math.floor(Date.now() / 1000) });
  stubFetch(routes({ ...down, [TRIP_UPDATES]: empty }));
  const before = gladys.published.length;
  await assert.rejects(
    pollDevice(gladys, { external_id: 'transit-stop:2741' }, config),
    /departures unknown/,
  );
  assert.equal(gladys.published.length, before);
});

test('polling the lines publishes a status and a message per line', async () => {
  stubFetch(routes({ [ALERTS]: alertsFeed([lineAlert('b_line')]) }));
  const gladys = createFakeGladys();
  await pollDevice(gladys, { external_id: 'transit-lines:network' }, config);

  const byFeature = Object.fromEntries(
    gladys.published.map((state) => [state.featureExternalId, state.text]),
  );
  assert.equal(byFeature['transit-lines:network:line_a_line_status'], 'Normal');
  assert.equal(byFeature['transit-lines:network:line_b_line_status'], 'Perturbé');
  assert.equal(
    byFeature['transit-lines:network:line_b_line_message'],
    'B-Line: no service between two stops.',
  );
});

test('the ticks inside the refresh interval do not read the API again', async () => {
  const calls = stubFetch(routes());
  const gladys = createFakeGladys();
  await pollDevice(gladys, { external_id: 'transit-stop:2741' }, config);
  await pollDevice(gladys, { external_id: 'transit-stop:2741' }, config);
  // The feed, the timetable, and the one of the landmark: nothing is due here.
  assert.equal(calls.length, 3);

  // A device just created is read right away, whole.
  clearRealtimeCache();
  const before = gladys.published.length;
  await refreshDeviceNow(gladys, { external_id: 'transit-stop:2741' }, config);
  assert.equal(calls.length, 4);
  assert.equal(gladys.published.length - before, 5);
});

test('unchanged values are not published twice', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  await pollDevice(gladys, { external_id: 'transit-stop:2746@10' }, config);
  clearPollSchedule();
  clearRealtimeCache();
  const before = gladys.published.length;
  await pollDevice(gladys, { external_id: 'transit-stop:2746@10' }, config);
  assert.equal(gladys.published.length, before);
});

test('a device removed from the configuration is ignored', async () => {
  const calls = stubFetch({});
  await pollDevice(createFakeGladys(), { external_id: 'transit-stop:00000' }, config);
  assert.equal(calls.length, 0);
});

test('a B-Line stop reads the real time, its filter on the route label', async () => {
  const now = Math.floor(Date.now() / 1000);
  stubFetch({
    '/v5/stoptimes': stopTimesPayload(Date.now(), [
      { minutes: 4, ...bLine, tripId: 'V1' },
      { minutes: 9, stopId: '1950', routeId: '5828', shortName: '01' },
      { minutes: 34.5, ...bLine, tripId: 'V3' },
    ]),
    [TRIP_UPDATES]: encodeFeed({
      timestamp: now,
      entities: [
        {
          tripUpdate: {
            trip: { tripId: 'V1', routeId: '5829' },
            stopTimeUpdates: [{ stopId: '1950', departure: { time: now + 245 } }],
          },
        },
        {
          tripUpdate: {
            trip: { tripId: 'V2', routeId: '5828' },
            stopTimeUpdates: [{ stopId: '1950', departure: { time: now + 485 } }],
          },
        },
      ],
    }),
  });
  const gladys = createFakeGladys();
  const platform = normalizeConfig({ stops: '2746@10', watch_lines: false });
  const [blueprint] = buildBlueprints(gladys, platform);
  assert.equal(blueprint.pollIntervalMs(platform), 60_000);
  const board = await blueprint.read(platform);
  // The 1 calls at the same stop: the filter keeps the 10 only.
  assert.deepEqual(
    board.departures.map((departure) => [departure.route, departure.realtime]),
    [
      ['10', true],
      ['10', false],
    ],
  );
});

test('a code the HSR gives to several stops answers with the key of each', async () => {
  const shared = normalizeConfig({ stops: '2186', watch_lines: false });
  const [blueprint] = buildBlueprints(createFakeGladys(), shared);
  await assert.rejects(blueprint.read(shared), (err) => {
    assert.match(err.userMessage.en, /given to 3 different stops/);
    assert.match(err.userMessage.en, /2186-2772 \(Upper Gage at Rymal\)/);
    assert.match(err.userMessage.fr, /2186-2771 \(Upper Gage at Royalvista\)/);
    return true;
  });
  // The key of one of them reads that stop only.
  assert.deepEqual(
    buildBlueprints(createFakeGladys(), normalizeConfig({ stops: '2186-2772' })).map(
      (entry) => entry.key,
    ).length,
    2,
  );
});

test('a stop code missing from the stop table says so', async () => {
  const unknown = normalizeConfig({ stops: '99999', watch_lines: false });
  const [blueprint] = buildBlueprints(createFakeGladys(), unknown);
  await assert.rejects(blueprint.read(unknown), (err) =>
    /n’est pas dans la liste des arrêts HSR/.test(err.userMessage.fr),
  );
});

test('a widget pointing at nothing gets an explanation', () => {
  const gladys = createFakeGladys();
  assert.throws(
    () => findSelectedBlueprint(gladys, '', config, 'transit-stop'),
    (err) => err instanceof DeviceSelectionError && /Choose a stop/.test(err.userMessage.en),
  );
});

test('an open feed has no key to test: no such button', () => {
  assert.equal(ACTIONS.test_api_key, undefined);
  assert.equal(ACTIONS.search_bike_stations, undefined);
  assert.equal(typeof ACTIONS.search_stops, 'function');
});

test('the lines are not built when they are not watched', () => {
  const blueprints = buildBlueprints(
    createFakeGladys(),
    normalizeConfig({ watch_lines: false, stops: '2741' }),
  );
  assert.deepEqual(
    blueprints.map((blueprint) => blueprint.type),
    ['transit-stop'],
  );
});

test('a created device keeps refreshing once it is neither typed nor suggested', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const empty = normalizeConfig({ watch_lines: false });
  gladys.devices = [
    {
      external_id: 'transit-stop:2741@1',
      name: 'Bus to work',
      params: [
        { name: 'stop_code', value: '2741' },
        { name: 'routes', value: '1' },
      ],
    },
  ];
  assert.deepEqual(
    buildDiscoveredDevices(gladys, empty).map((device) => device.external_id),
    ['transit-stop:2741@1'],
  );
  // Not in the configuration, yet decoded: its board is not empty.
  await pollDevice(gladys, { external_id: 'transit-stop:2741@1' }, empty);
  const first = gladys.published.find((state) => state.featureExternalId.endsWith(':departure_1'));
  assert.equal(first.state, 3);
});

test('the real time needs no key, is read every minute, and cannot be turned off', async () => {
  const calls = stubFetch(routes());
  const gladys = createFakeGladys();
  const off = normalizeConfig({ stops: '2741', schedule_without_key: false, watch_lines: false });
  const [stop] = buildDiscoveredDevices(gladys, off);
  assert.equal(stop.poll_frequency, 60_000);
  const [blueprint] = buildBlueprints(gladys, off);
  assert.equal(blueprint.pollIntervalMs(off), 60_000);
  const board = await blueprint.read(off);
  assert.equal(board.departures[0].route, '1');
  assert.equal(board.departures[0].realtime, true);
  // Read again a minute later: the feed, not the timetables (this stop, with nothing
  // due here, and the landmark).
  clearRealtimeCache();
  await blueprint.read(off);
  assert.deepEqual(
    [TRIP_UPDATES, '/v5/stoptimes'].map(
      (path) => calls.filter(({ url }) => url.includes(path)).length,
    ),
    [2, 2],
  );
});

test('search_stops lists the codes with the directions of their routes', async () => {
  stubFetch({ '/v5/stoptimes': stopTimesPayload(Date.now(), [{ minutes: 3.5 }]) });
  const message = await ACTIONS.search_stops(createFakeGladys(), {
    fields: { query: 'king at sherman' },
    config,
  });
  assert.match(message.fr, /^Collez un code dans « Arrêts »/);
  assert.match(message.fr, /2741 — King at Sherman \(1 → Downtown\)/);
});

test('search_stops still lists the stops when Transitous does not answer', async () => {
  stubFetch({ '/v5/stoptimes': { status: 503, body: '' } });
  const message = await ACTIONS.search_stops(createFakeGladys(), {
    fields: { query: '2741' },
    config,
  });
  assert.match(message.en, /^2741 — King at Sherman$/m);
  const none = await ACTIONS.search_stops(createFakeGladys(), {
    fields: { query: 'zzzz qqqq' },
    config,
  });
  assert.match(none.en, /No HSR stop matches/);
});
