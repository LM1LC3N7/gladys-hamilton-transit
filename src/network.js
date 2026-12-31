// -----------------------------------------------------------------------------
// The transit network this integration serves: the Hamilton Street Railway
// (HSR, the City of Hamilton's buses, Ontario), with its express lines.
//
// Everything that names the operator, its feeds or its lines lives here, so
// the rest of the code reads "the network", "the bike share", "the lines" —
// and the sister integrations (York Region Transit, TransLink, OC Transpo,
// RTC Québec, TTC, Calgary Transit, ETS Edmonton) differ from this one by this
// file, their gtfs/ folder and their texts, not by their logic.
// -----------------------------------------------------------------------------

import { noteRouteId, routeOfTrip, runtimeRouteLabel } from './api/routeTable.js';

/** The City of Hamilton open data server: open GTFS and GTFS-Realtime, no key. */
const OPEN_DATA = 'https://opendata.hamilton.ca';

/** Words of the stop names that stay in capitals once tidied. */
const ACRONYMS = new Set([
  'HSR',
  'GO',
  'YMCA',
  'YWCA',
  'CN',
  'CP',
  'II',
  'III',
  'IV',
  'QEW',
  'LRT',
]);

/** Names whose capitals are not the first letter only. */
const NAMES = new Map([['MACNAB', 'MacNab']]);

/**
 * A name of the feed, its street names written in capitals ("ABERDEEN at
 * CHEDOKE", "EASTGATE TERMINAL PLATFORM 2"), as riders read it: "Aberdeen at
 * Chedoke", "Eastgate Terminal Platform 2". The small words the feed already
 * writes in lower case ("at", "opposite") and the names already in mixed case
 * ("MacNab Transit Terminal") are kept.
 * @param {string} text
 */
export function tidyName(text) {
  return String(text ?? '')
    .trim()
    .replace(/\p{L}[\p{L}\p{N}'’]*|\p{N}+\p{L}+/gu, (word) => {
      if (/\p{Ll}/u.test(word)) return word;
      if (ACRONYMS.has(word)) return word;
      if (NAMES.has(word)) return NAMES.get(word);
      // A number with a suffix: "5TH" → "5th".
      if (/^\p{N}/u.test(word)) return word.toLowerCase();
      const lower = word.toLowerCase();
      // "MCMASTER" → "McMaster".
      if (/^mc\p{L}{2,}/u.test(lower)) return `Mc${lower.charAt(2).toUpperCase()}${lower.slice(3)}`;
      // "O'NEIL" → "O'Neil".
      return (lower.charAt(0).toUpperCase() + lower.slice(1)).replace(
        /^([OD]['’])(\p{Ll})/u,
        (_, head, letter) => head + letter.toUpperCase(),
      );
    });
}

export const NETWORK = {
  /** The operator, as riders call it. */
  operator: 'HSR',
  /** The device names start with it: "HSR – MacNab Transit Terminal". */
  stopPrefix: 'HSR – ',
  /** The language of the texts when the user did not choose one. */
  defaultLanguage: 'en',

  /**
   * The data licence: its attribution statement is required wherever the data
   * is shown (City of Hamilton Open Data Licence v1.1, January 2017).
   */
  attribution:
    "Contains public sector Data made available under the City of Hamilton's Open Data Licence",

  /**
   * The static GTFS the stop table (gtfs/stops.json, gtfs/routes.json) is
   * generated from, by `npm run update-stops`, and the route table is read
   * from at run time (src/api/routeTable.js): the HSR numbers its route_ids
   * and trip_ids anew at every service change, its stop_ids are stable.
   */
  gtfs: {
    url: `${OPEN_DATA}/GTFS-Static/google_transit.zip`,
    // The feed writes the street names in capitals: tidied once, here.
    stopName: (row) => tidyName(row.stop_name),
    // Every stop of the feed is an HSR stop.
    keepStop: () => true,
    // Every route is in the TripUpdates.
    scheduleOnlyRoutes: [],
    // The default label: the short name without its zeros ("01" → "1").
    routeLabel: null,
  },

  /**
   * "16 - MEADOWLANDS TERMINAL via WILSON": without its route, the dash is left.
   * A variant stays: "16f - MEADOWLANDS TERMINAL via FIDDLERS GREEN".
   */
  tidyHeadsign: (headsign) => headsign.replace(/^-\s+/, ''),

  /** Transitous ids are the GTFS ids behind this prefix: `ca-on-Hamilton-Street-Railway_1005`. */
  transitousPrefix: 'ca-on-Hamilton-Street-Railway_',

  /**
   * A stop served every day, all day long: when it has no departure either, the
   * timetable does not cover today (src/api/transitous.js `timetableCovers`).
   * John at Jackson: 663 to 1,161 departures a day in the GTFS of September 2026
   * to April 2027, never 8 hours without one (Christmas night).
   */
  timetableLandmark: '1092',

  /**
   * The HSR renumbers its route_ids at every service change: the route table of
   * the day (src/api/routeTable.js) comes before the one shipped in gtfs/.
   * @param {string} routeId
   */
  routeLabel: (routeId) => runtimeRouteLabel(routeId),

  /**
   * The HSR real time, open: no key, no account. The GTFS-Realtime
   * TripUpdates cover every route with the stop_ids and trip_ids of the
   * static GTFS (some trips without their route_id: the route table gives
   * it); the service alerts come from `GTFS_ServiceAlerts.pb`.
   */
  realtime: {
    keyless: true,
    keyLabel: null,
    portal: 'https://open.hamilton.ca',
    tripUpdatesUrl: `${OPEN_DATA}/GTFS-RT/GTFS_TripUpdates.pb`,
    alertsUrl: `${OPEN_DATA}/GTFS-RT/GTFS_ServiceAlerts.pb`,
    /**
     * The TripUpdates are never read again sooner. The HSR rebuilds them every 60 s
     * (Last-Modified 11:22:26 then 11:23:26 on 2026-12-09), less the tenth of
     * tolerance of the poll schedule: at the 60 s minimum interval, one read per
     * rebuild, never two, and never a tick late.
     */
    rebuildMs: 54_000,
    /**
     * The route_id of a departure. Some HSR trips come without theirs: the route
     * table of the day knows the route of every trip_id. A route_id no table knows
     * makes it look for a new service.
     * @param {{ routeId?: string, tripId?: string }} stopTime
     */
    routeId: ({ routeId, tripId }) => {
      const id = routeId ?? routeOfTrip(tripId) ?? undefined;
      noteRouteId(id);
      return id;
    },
    /**
     * The request of one feed: nothing to add.
     * @param {string} url
     */
    authorize: (url) => ({ url, headers: {} }),
  },

  /**
   * The express lines whose alerts make the "lines" device. The HSR changes
   * its route_ids at every service change: a line is named by the route
   * short name riders read ("10"), which the route table turns into the
   * route_ids of the day. The `id` keys are forever: Gladys keys the
   * features, the history and the scenes on them.
   */
  lines: [
    { id: 'b_line', routes: ['10'], name: { en: 'B-Line Express', fr: 'B-Line Express' } },
    { id: 'a_line', routes: ['20'], name: { en: 'A-Line Express', fr: 'A-Line Express' } },
  ],
  /** "Express lines" in the device and widget names. */
  linesName: { en: 'Express lines', fr: 'Lignes express' },

  /** No docked bike share in this integration (Hamilton Bike Share is not read). */
  bike: null,

  /** The search example of the "Find a stop" answers: a network landmark. */
  examples: { search: 'King at Sherman' },
};
