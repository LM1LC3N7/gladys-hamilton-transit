// -----------------------------------------------------------------------------
// The line status, from the HSR GTFS-Realtime service alerts.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyAlert,
  fetchLineStatus,
  isActive,
  LINE_STATUS,
  parseAlerts,
  pickText,
} from '../src/api/lines.js';
import { clearRealtimeCache } from '../src/api/realtime.js';
import { decodeAlerts } from '../src/api/gtfsRealtime.js';
import { normalizeConfig } from '../src/config.js';
import { NETWORK } from '../src/network.js';
import { alertsFeed, lineAlert, routeOf } from './helpers/fixtures.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';

const NOW_MS = 1_760_100_000_000;
const NOW = NOW_MS / 1000;
const ALERTS = new URL(NETWORK.realtime.alertsUrl).pathname;

const statuses = (status) => Object.fromEntries(status.lines.map((line) => [line.id, line.status]));
const read = (alerts, language = 'en') =>
  parseAlerts(decodeAlerts(alertsFeed(alerts)), { language, now: NOW_MS });

beforeEach(() => clearRealtimeCache());
afterEach(() => restoreFetch());

test('no alert: every line runs normally', () => {
  const status = read([]);
  assert.ok(status.lines.every((line) => line.status === LINE_STATUS.NORMAL && !line.message));
  assert.deepEqual(
    status.lines.map((line) => line.id),
    ['b_line', 'a_line'],
  );
});

test('a line alert disrupts its line only, with its message', () => {
  const status = read([lineAlert('b_line')], 'fr');
  assert.equal(statuses(status).b_line, LINE_STATUS.DISRUPTED);
  assert.equal(statuses(status).a_line, LINE_STATUS.NORMAL);
  // No French text: the English one rather than nothing.
  assert.equal(status.lines[0].message, 'B-Line: no service between two stops.');
});

test('station, accessibility and future alerts leave the line running', () => {
  const status = read([
    // An elevator: an accessibility issue.
    lineAlert('a_line', 'Elevator out of service at the terminal', { effect: 11 }),
    // A stop closed on the line, without the bare route entity.
    lineAlert('b_line', 'Stop closed', {
      effect: 9,
      informedEntities: [{ routeId: routeOf('b_line'), stopId: '1950' }],
    }),
    // Next weekend's closure, announced today.
    lineAlert('b_line', 'Weekend closure', {
      activePeriods: [{ start: NOW + 86_400 * 5, end: NOW + 86_400 * 6 }],
    }),
  ]);
  assert.ok(status.lines.every((line) => line.status === LINE_STATUS.NORMAL));
});

test('a detour is a notice, the worst status wins, messages of that status only', () => {
  const status = read([
    // The HSR way: the stop and the route, then the route alone.
    lineAlert('a_line', 'Detour on Route 20 Eastbound', {
      effect: 4,
      informedEntities: [
        { routeId: routeOf('a_line'), stopId: '1950' },
        { routeId: routeOf('a_line') },
      ],
    }),
    lineAlert('b_line', 'Detour on Route 10 Westbound', { effect: 4 }),
    lineAlert('b_line', 'No service between Eastgate and Queen.'),
  ]);
  assert.equal(statuses(status).a_line, LINE_STATUS.NOTICE);
  const bLine = status.lines.find((line) => line.id === 'b_line');
  assert.equal(bLine.status, LINE_STATUS.DISRUPTED);
  assert.equal(bLine.message, 'No service between Eastgate and Queen.');
});

test('an alert naming a route_id no table knows: the lines it does not mark are unknown', () => {
  const status = read([
    lineAlert('b_line', 'Detour on Route 10', { effect: 4 }),
    {
      effect: 4,
      informedEntities: [{ routeId: '999999' }],
      headerText: [{ text: 'Detour on a route of the next service change', language: 'en' }],
    },
  ]);
  // The B-Line has its notice; the A-Line may be the unknown route: never "normal".
  assert.equal(statuses(status).b_line, LINE_STATUS.NOTICE);
  assert.equal(statuses(status).a_line, LINE_STATUS.UNKNOWN);
  // A route_id named only with a stop is not a line alert: nothing unknown.
  const stopOnly = read([{ effect: 4, informedEntities: [{ routeId: '999999', stopId: '1950' }] }]);
  assert.ok(stopOnly.lines.every((line) => line.status === LINE_STATUS.NORMAL));
});

test('helpers: texts, periods, effects', () => {
  const texts = [
    { text: 'Hello', language: 'en-CA' },
    { text: 'Bonjour', language: 'fr' },
  ];
  assert.equal(pickText(texts, 'fr'), 'Bonjour');
  assert.equal(pickText(texts, 'en'), 'Hello');
  assert.equal(pickText([{ text: 'Only' }], 'fr'), 'Only');
  assert.equal(pickText(undefined, 'fr'), '');
  assert.equal(isActive({ activePeriods: [] }, NOW), true);
  assert.equal(isActive({ activePeriods: [{ start: NOW - 10 }] }, NOW), true);
  assert.equal(isActive({ activePeriods: [{ end: NOW - 10 }] }, NOW), false);
  assert.equal(classifyAlert({ effect: 3 }), LINE_STATUS.DISRUPTED);
  assert.equal(classifyAlert({ effect: 7, severity: 4 }), LINE_STATUS.DISRUPTED);
  assert.equal(classifyAlert({ effect: 7 }), LINE_STATUS.NOTICE);
});

test('the status is read from the open alerts feed, without a key', async () => {
  const calls = stubFetch({ [ALERTS]: alertsFeed([lineAlert('b_line')]) });
  const status = await fetchLineStatus(normalizeConfig(), { now: NOW_MS });
  assert.equal(statuses(status).b_line, LINE_STATUS.DISRUPTED);
  assert.equal(calls[0].url, NETWORK.realtime.alertsUrl);
  // An open data server may refuse a strict protobuf Accept header (HTTP 406).
  assert.match(calls[0].headers.Accept, /\*\/\*/);
});
