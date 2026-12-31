// -----------------------------------------------------------------------------
// Dashboard widgets: every content must pass the SDK's own validator (the
// vocabulary and the budget the core enforces), and no failure may reach the
// dashboard as an exception.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { validateWidgetContent } from '@gladysassistant/integration-sdk';
import { createFakeGladys } from './helpers/fakeGladys.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { alertsFeed, lineAlert, stopTimesPayload } from './helpers/fixtures.js';
import { encodeFeed } from './helpers/gtfsRealtimeEncoder.js';
import { normalizeConfig } from '../src/config.js';
import { clearReadings } from '../src/devices/readings.js';
import { clearRealtimeCache, FEED_REFUSED_MESSAGE } from '../src/api/realtime.js';
import { clearBoardMemory, TIMETABLE_MISSING } from '../src/api/board.js';
import { clearTransitousCache } from '../src/api/transitous.js';
import { departuresContent } from '../src/widgets/index.js';
import { truncate, WIDGETS } from '../src/widgets/index.js';
import { NETWORK } from '../src/network.js';
import { stopByCode } from '../src/api/stops.js';

const TRIP_UPDATES_PATH = new URL(NETWORK.realtime.tripUpdatesUrl).pathname;
const ALERTS_PATH = new URL(NETWORK.realtime.alertsUrl).pathname;

const config = normalizeConfig({ stops: '2741', language: 'fr' });

function routes(extra = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    '/v5/stoptimes': stopTimesPayload(Date.now(), [{ minutes: 100.5, tripId: 'P' }]),
    [TRIP_UPDATES_PATH]: encodeFeed({
      timestamp: now,
      entities: Array.from({ length: 12 }, (_, index) => ({
        tripUpdate: {
          trip: { tripId: `T${index}`, routeId: index % 2 ? '5829' : '5828' },
          stopTimeUpdates: [
            {
              stopId: '1943',
              departure: { time: now + index * 240, delay: index === 3 ? 600 : 0 },
            },
          ],
        },
      })),
    }),
    [ALERTS_PATH]: alertsFeed([lineAlert('b_line', 'Long closure text. '.repeat(40))]),
    ...extra,
  };
}

function assertValid(content) {
  assert.deepEqual(validateWidgetContent(content), []);
}

beforeEach(() => {
  clearReadings();
  clearRealtimeCache();
  clearTransitousCache();
  clearBoardMemory();
});
afterEach(() => restoreFetch());

test('the departures board is valid and capped', async () => {
  stubFetch(routes());
  const content = await WIDGETS.departures(createFakeGladys(), {
    settings: { stop: 'transit-stop:2741' },
    config,
  });
  assertValid(content);
  const board = content.components.find((component) => component.type === 'status');
  assert.equal(board.items.length, 8);
  assert.equal(board.items[3].color, 'warning');
  // Every bus listed is tracked: nothing to explain.
  assert.equal(content.components.at(-1), board);
});

test('the board says what it misses, and what is not known is never "no departure"', async () => {
  const ask = () =>
    WIDGETS.departures(createFakeGladys(), {
      settings: { stop: 'transit-stop:2741' },
      config,
    });
  const down = { '/v5/stoptimes': { status: 503, body: '' } };
  stubFetch(routes(down));
  const partial = await ask();
  assertValid(partial);
  assert.deepEqual(partial.components.at(-1).text, TIMETABLE_MISSING.partial);
  clearReadings();
  clearRealtimeCache();
  restoreFetch();
  const now = Math.floor(Date.now() / 1000);
  stubFetch(routes({ ...down, [TRIP_UPDATES_PATH]: encodeFeed({ timestamp: now }) }));
  const unknown = await ask();
  assertValid(unknown);
  assert.deepEqual(unknown.components[0].text, TIMETABLE_MISSING.nothing);
  assert.doesNotMatch(JSON.stringify(unknown), /No upcoming|Aucun passage/);
});

test('a stop without real time says that its timetable is not answering', async (t) => {
  // No such stop at MiWay: one made of a plain stop, for its sisters.
  const stop = stopByCode('2741');
  t.after(() => {
    stop.scheduleOnly = false;
  });
  stop.scheduleOnly = true;
  stubFetch(routes({ '/v5/stoptimes': { status: 503, body: '' } }));
  const content = await WIDGETS.departures(createFakeGladys(), {
    settings: { stop: 'transit-stop:2741' },
    config,
  });
  assertValid(content);
  assert.match(content.components[0].text.en, /timetable service \(Transitous\) is not answering/);
  assert.match(content.components[0].text.fr, /Transitous\) ne répond pas/);
});

test('the line card is valid, and truncates a long message to the budget', async () => {
  stubFetch(routes());
  const content = await WIDGETS.line_status(createFakeGladys(), { settings: {}, config });
  assertValid(content);
  const status = content.components.find((component) => component.type === 'status');
  assert.deepEqual(
    status.items.map((item) => item.color),
    ['danger', 'success'],
  );
  // No bike share in Hamilton: no bike card.
  assert.deepEqual(Object.keys(WIDGETS).sort(), ['departures', 'line_status']);
});

test('failures become a card that says what is wrong', async () => {
  stubFetch(routes({ [TRIP_UPDATES_PATH]: { status: 403, body: '' } }));
  const refused = await WIDGETS.departures(createFakeGladys(), {
    settings: { stop: 'transit-stop:2741' },
    config,
  });
  assertValid(refused);
  // An open feed: nothing about a key.
  assert.deepEqual(refused.components[0].text, FEED_REFUSED_MESSAGE);

  const unset = await WIDGETS.departures(createFakeGladys(), { settings: {}, config });
  assertValid(unset);
  assert.match(unset.components[0].text.en, /Choose a stop/);

  const notWatched = await WIDGETS.line_status(createFakeGladys(), {
    settings: {},
    config: normalizeConfig({ watch_lines: false }),
  });
  assert.match(notWatched.components[0].text.fr, /pas surveillées/);
});

test('a slow API gets a loading card rather than a dashboard error', async () => {
  // An answer that comes, but long after the card's deadline.
  globalThis.fetch = () =>
    new Promise((resolve) =>
      setTimeout(() => resolve({ ok: false, status: 503, text: async () => '' }), 100),
    );
  const content = await WIDGETS.departures(
    createFakeGladys(),
    { settings: { stop: 'transit-stop:2741' }, config },
    { deadlineMs: 10 },
  );
  assertValid(content);
  assert.match(content.components[0].text.en, /longer than usual/);
});

test('truncate', () => {
  assert.equal(truncate('abc', 5), 'abc');
  assert.equal(truncate('abcdef', 5), 'abcd…');
});

test('a scheduled board is grey, marked "~", and asks for no key', () => {
  const now = Math.floor(Date.now() / 1000);
  const departures = [
    { route: '1', headsign: 'Downtown', minutes: 5, time: now + 300, realtime: false },
  ];
  const content = departuresContent('Arrêt', { departures, incomplete: null });
  assertValid(content);
  const board = content.components.find((component) => component.type === 'status');
  assert.equal(board.items[0].color, 'neutral');
  assert.match(board.items[0].value, /^~5 min$/);
  assert.equal(content.components.at(-1).text.fr, '~ horaire prévu.');
  // Neither source names the route.
  const unnamed = departuresContent('Arrêt', {
    departures: [{ ...departures[0], route: '' }],
    incomplete: null,
  });
  assert.deepEqual(unnamed.components[1].label, {
    en: 'Route ? → Downtown',
    fr: 'Ligne ? → Downtown',
  });
  // The core drops a third text: one caption, what is missing first.
  const partial = departuresContent('Arrêt', { departures, incomplete: TIMETABLE_MISSING.partial });
  assertValid(partial);
  const texts = partial.components.filter((component) => component.type === 'text');
  assert.deepEqual(texts.at(-1).text, TIMETABLE_MISSING.partial);
  assert.equal(texts.length, 2);
});

test('an empty board says so', () => {
  const content = departuresContent('Arrêt', { departures: [], incomplete: null });
  assertValid(content);
  assert.match(content.components[1].text.fr, /Aucun passage/);
});
