// -----------------------------------------------------------------------------
// Payloads shared by the suites. The Transitous ones follow
// api.transitous.org (trimmed to the fields the integration reads); the
// alerts are GTFS-Realtime, encoded by the test encoder.
//
// Stops are network landmarks of the stop table (gtfs/stops.json, HSR GTFS of
// 2026-10), where the key is the stop code of the sign:
//   2741   King at Sherman               (routes 1 and 10, the B-Line)
//   2746   King at Wellington            (routes 1 and 10)
//   2744   King at Wentworth             (routes 1 and 10)
//   2390   Eastgate Terminal Platform 1  (route 44)
//   2186   a code the HSR gives to three stops on Upper Gage: keys
//          2186-2771, 2186-2772, 2186-2776
// Route ids are renumbered at every service change: 5828 is the 1 (King),
// 5829 the 10 (B-Line Express), 5793 the 20 (A-Line Express), 5807 the 44,
// in the table shipped in gtfs/routes.json.
// -----------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { NETWORK } from '../../src/network.js';
import { encodeFeed } from './gtfsRealtimeEncoder.js';

// --- Service alerts ------------------------------------------------------------

/** The route_id of a line of NETWORK.lines, in the shipped route table. */
export const routeOf = (lineId) =>
  ({ b_line: '5829', a_line: '5793' })[lineId] ?? assert.fail(`no route_id for the line ${lineId}`);

/** An alert about a whole line, the way the HSR writes them. */
export function lineAlert(lineId, text = 'B-Line: no service between two stops.', extra = {}) {
  return {
    effect: 1, // NO_SERVICE
    severity: 3,
    informedEntities: [{ routeId: routeOf(lineId) }],
    headerText: [{ text, language: 'en' }],
    ...extra,
  };
}

/**
 * An alerts feed, encoded. Dated now by default: a feed older than 10 minutes
 * makes every line unknown (src/api/lines.js).
 */
export function alertsFeed(alerts = [], timestamp = Math.floor(Date.now() / 1000)) {
  return encodeFeed({
    timestamp,
    entities: alerts.map((alert, index) => ({ id: `alert-${index}`, alert })),
  });
}

// --- Transitous ---------------------------------------------------------------

/**
 * /v5/stoptimes for one stop: departures `minutes` from `now` (ms). The
 * default route is the 1, leaving from King at Sherman.
 */
export function stopTimesPayload(now, entries) {
  const iso = (ms) => new Date(ms).toISOString();
  const prefix = NETWORK.transitousPrefix;
  return {
    stopTimes: entries.map(
      (
        {
          minutes,
          routeId = '5828',
          shortName = '01',
          headsign = 'Downtown',
          stopId = '1943',
          delayMinutes = 0,
          cancelled = false,
          realTime = false,
          pickupType = 'NORMAL',
          tripId,
          date = '20261011',
          startTime = '04:31',
        },
        index,
      ) => ({
        place: {
          name: 'King at Sherman',
          stopId: `${prefix}${stopId}`,
          departure: iso(now + (minutes + delayMinutes) * 60_000),
          scheduledDeparture: iso(now + minutes * 60_000),
          pickupType,
        },
        realTime,
        headsign,
        tripId: `${date}_${startTime}_${prefix}${tripId ?? `T${index}`}`,
        routeId: `${prefix}${routeId}`,
        routeShortName: shortName,
        cancelled,
        tripCancelled: false,
      }),
    ),
  };
}
