// -----------------------------------------------------------------------------
// "Near my home": the stops and stations suggested from the house location,
// and the connection status that tells the user what to do next.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { stopTimesPayload } from './helpers/fixtures.js';
import { normalizeConfig } from '../src/config.js';
import {
  clearSuggestions,
  getSuggestions,
  refreshSuggestions,
  suggestedStopLabel,
} from '../src/devices/suggestions.js';
import { buildDiscoveredDevices } from '../src/devices/index.js';
import { clearTransitousCache } from '../src/api/transitous.js';
import { describeStatus, inventory } from '../src/status.js';

function routes() {
  return {
    '/v5/stoptimes': stopTimesPayload(Date.now(), [{ minutes: 3.5 }, { minutes: 9.5 }]),
  };
}

beforeEach(() => {
  clearSuggestions();
  clearTransitousCache();
});
afterEach(() => restoreFetch());

test('the closest stops are suggested, named the way people know them', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const config = normalizeConfig({ nearby_stops: 3, watch_lines: false });

  const found = await refreshSuggestions(gladys, config);

  assert.equal(found.status, 'ok');
  // King at Sherman, at the house, first; a stop of a shared code comes with
  // its own key.
  assert.deepEqual(
    found.stops.slice(0, 2).map((stop) => stop.id),
    ['2741', '1078-3135'],
  );
  assert.equal(found.stops.length, 3);
  // No docked bike share read in Hamilton.
  assert.deepEqual(found.bikeStations, []);

  // Without typing anything, the Discovery screen offers them.
  const names = buildDiscoveredDevices(gladys, config).map((device) => device.name);
  assert.match(names[0], /^HSR – King at Sherman/);
  assert.ok(names.every((name) => name.startsWith('HSR – ')));
});

test('the logs say neither the name of the house nor the stops around it', async (t) => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const logged = [];
  for (const level of ['log', 'warn', 'error']) {
    t.mock.method(console, level, (...parts) => logged.push(parts.join(' ')));
  }
  gladys.houses[0].name = 'Chez Camille';
  const { stops } = await refreshSuggestions(gladys, normalizeConfig({ nearby_stops: 3 }));
  const text = logged.join('\n');
  assert.match(text, /Near the house: 3 stop\(s\)/);
  for (const secret of ['Chez Camille', ...stops.map(({ label }) => label)]) {
    assert.ok(!text.includes(secret), secret);
  }
});

test('no located house, no permission, nothing wanted: each has its own status', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const config = normalizeConfig({});

  gladys.houses = [{ id: 'h', name: 'Home', latitude: null, longitude: null }];
  assert.equal((await refreshSuggestions(gladys, config)).status, 'no_location');

  gladys.houses = new Error('HTTP 403');
  assert.equal((await refreshSuggestions(gladys, config)).status, 'no_house');

  const off = normalizeConfig({ nearby_stops: 0, nearby_bike_stations: 0 });
  assert.equal((await refreshSuggestions(gladys, off)).status, 'disabled');
});

test('a house far from the network gets nothing to suggest, without failing', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  gladys.houses = [{ id: 'h', name: 'Cottage', latitude: 51.18, longitude: -115.57 }];
  const found = await refreshSuggestions(gladys, normalizeConfig({}));
  assert.equal(found.status, 'ok');
  assert.deepEqual(getSuggestions().stops, []);
});

test('a name the user typed is never prefixed', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const config = normalizeConfig({ stops: '2741:My bus, 2746', nearby_stops: 0 });
  await refreshSuggestions(gladys, config);
  assert.deepEqual(
    buildDiscoveredDevices(gladys, config).map((device) => device.name),
    ['HSR – Express lines', 'My bus', 'HSR – King at Wellington'],
  );
});

test('a suggested label: the name, then the first routes and their direction', () => {
  assert.equal(suggestedStopLabel({ code: '1', name: 'Main St' }, null), 'Main St');
  assert.equal(suggestedStopLabel({ code: '1', name: '' }, null), '1');
  const busy = {
    name: 'Hub',
    routes: Array.from({ length: 12 }, (_, index) => ({
      route: String(index + 1),
      headsigns: ['Somewhere far away'],
    })),
  };
  const label = suggestedStopLabel({ code: '1', name: 'Hub' }, busy);
  assert.match(label, /^Hub \(1 → Somewhere far away, 2 → Somewhere far away, …\)$/);
});

test('status: nothing found asks to locate the house', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  gladys.houses = [];
  const nothing = normalizeConfig({ watch_lines: false });
  await refreshSuggestions(gladys, nothing);
  const status = describeStatus(gladys, nothing);
  assert.equal(status.connected, false);
  assert.match(status.message.fr, /Paramètres → Maisons/);

  // The line device needs no house: it is offered, and the house still asked for.
  const lines = describeStatus(gladys, normalizeConfig({}));
  assert.equal(lines.connected, true);
  assert.match(lines.message.en, /^Ready: the lines to add\..*Settings → Houses/);
});

test('status: devices waiting point to the Discovery tab, no key to ask for', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const config = normalizeConfig({ nearby_stops: 2 });
  await refreshSuggestions(gladys, config);

  const status = describeStatus(gladys, config);
  assert.equal(status.connected, true);
  assert.equal(
    status.message.fr,
    'Prêt : 2 arrêts et les lignes à ajouter. Ouvrez l’onglet « Découverte » de cette ' +
      'intégration et cliquez sur « Ajouter ».',
  );
});

test('status: once everything is added, what is watched (no quota to count)', async () => {
  stubFetch(routes());
  const gladys = createFakeGladys();
  const config = normalizeConfig({ nearby_stops: 1 });
  await refreshSuggestions(gladys, config);
  gladys.devices = buildDiscoveredDevices(gladys, config);

  const status = describeStatus(gladys, config);
  // The statement of the data licence closes the line, quoted as written.
  assert.equal(
    status.message.en,
    "Connected. Watching 1 stop and the lines. Contains public sector Data made available under the City of Hamilton's Open Data Licence.",
  );
  assert.match(
    status.message.fr,
    /^Connecté\. Surveille 1 arrêt et les lignes\. « Contains public sector Data made available under the City of Hamilton's Open Data Licence »\.$/,
  );
});

test('status: the open feed never waits for a key', () => {
  const config = normalizeConfig({ stops: '2741', schedule_without_key: false });
  const status = describeStatus(createFakeGladys(), config);
  assert.equal(status.connected, true);
  assert.doesNotMatch(status.message.en, /key/);
});

test('inventory', () => {
  assert.deepEqual(inventory({ stops: 3, stations: 0, lines: false }), {
    en: '3 stops',
    fr: '3 arrêts',
  });
  assert.deepEqual(inventory({ stops: 1, stations: 0, lines: true }), {
    en: '1 stop and the lines',
    fr: '1 arrêt et les lignes',
  });
});
