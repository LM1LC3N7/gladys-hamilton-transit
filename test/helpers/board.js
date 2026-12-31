// -----------------------------------------------------------------------------
// The board of a stop from a feed and a timetable written by hand, through the
// real HTTP clients, decoder and caches.
//
// A trip of the feed is written as MiWay sends it: its day of service, no
// `delay`. What the other networks add (a delay, a start time) is given case by
// case.
// -----------------------------------------------------------------------------

import { clearBoardMemory, fetchBoard } from '../../src/api/board.js';
import { clearRealtimeCache } from '../../src/api/realtime.js';
import { stopByCode } from '../../src/api/stops.js';
import { clearTransitousCache } from '../../src/api/transitous.js';
import { normalizeConfig } from '../../src/config.js';
import { NETWORK } from '../../src/network.js';
import { encodeFeed } from './gtfsRealtimeEncoder.js';
import { stopTimesPayload } from './fixtures.js';
import { restoreFetch, stubFetch } from './stubFetch.js';

export const NOW_MS = Date.UTC(2026, 9, 11, 16, 0, 0);
export const NOW = NOW_MS / 1000;
export const TODAY = '20261011';
export const YESTERDAY = '20261010';
export const STOP = '2741';
/** Its stop_id: another number on some networks (Hamilton). */
export const STOP_ID = stopByCode(STOP).ids[0];
export const FEED = new URL(NETWORK.realtime.tripUpdatesUrl).pathname;
export const TIMETABLE = '/v5/stoptimes';
export const config = normalizeConfig({ stops: STOP });

/** A stop update of the feed, `minutes` from NOW; `delay` in minutes, if any. */
export const call = (minutes, { stopId = STOP_ID, delay, ...rest } = {}) => ({
  stopId,
  departure: { time: NOW + minutes * 60, delay: delay === undefined ? undefined : delay * 60 },
  ...rest,
});

/** A trip of the feed; `endsHere`: its last stop is the last one given. */
export const trip = (tripId, stopTimeUpdates, { endsHere, properties, ...descriptor } = {}) => ({
  tripUpdate: {
    trip: { tripId, routeId: '5828', startDate: TODAY, ...descriptor },
    tripProperties: properties,
    stopTimeUpdates,
    endsHere,
  },
});

/** Forget what was read, and what the feed said before. */
export const forget = () => {
  clearRealtimeCache();
  clearTransitousCache();
  clearBoardMemory();
};

/**
 * The board of a stop, `at` seconds after NOW. What the feed said before is
 * remembered from one call to the next (`forget` clears it).
 * @param {object[]} entities the trips of the feed
 * @param {object[] | object} timetable departures, or an answer as `stubFetch` takes it
 */
export async function boardAt(
  entities,
  timetable,
  { routes = [], at = 0, stop = STOP, source = 'realtime' } = {},
) {
  clearRealtimeCache();
  clearTransitousCache();
  restoreFetch();
  stubFetch({
    [FEED]: encodeFeed({ timestamp: NOW + Math.floor(at), entities }),
    [TIMETABLE]: Array.isArray(timetable) ? stopTimesPayload(NOW_MS, timetable) : timetable,
  });
  return fetchBoard(
    config,
    { id: stop, routes },
    { source, now: NOW_MS + at * 1000, mono: 1_000_000 },
  );
}

/** A board as "A 5" (tracked) and "B ~12" (scheduled). */
export const lines = ({ departures }) =>
  departures.map(({ tripId, minutes, realtime }) => `${tripId} ${realtime ? '' : '~'}${minutes}`);
