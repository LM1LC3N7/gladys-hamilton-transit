// -----------------------------------------------------------------------------
// Transitous (https://transitous.org): the timetable of a stop.
//
// Transitous is a free, community-run public transport routing service (MOTIS)
// that loads the operator's timetable among a thousand others, with the same
// trip ids. It needs no key, and it answers what the stop table
// (src/api/stops.js) cannot: which routes call at a stop, which way they go,
// and when the next ones are due. The real-time feed only holds the trips under
// way or about to start: the board of a stop is completed with this timetable
// (src/api/board.js).
//
// Its usage policy (https://transitous.org/api/) asks for a User-Agent naming
// the application and a contact (src/api/http.js sends it), for open-source,
// non-commercial use only, and to stay light: only the stops asked about are
// read, one request each, kept half an hour; a timetable does not move.
//
// Transitous ids are the GTFS ids prefixed with the feed (NETWORK.transitousPrefix).
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
import { readBodyJson, request, SourcePausedError } from './http.js';
import { NETWORK } from '../network.js';
import { routeLabel, stopByCode } from './stops.js';

const logger = createLogger({ name: 'transitous' });

export const TRANSITOUS_API_URL = 'https://api.transitous.org/api';

/** How many departures one read of a timetable asks for. */
export const TIMETABLE_COUNT = 100;
/** A timetable is read again after this. */
export const TIMETABLE_REFRESH_MS = 30 * 60_000;
/** One that is running out is read again sooner, and so is a failed one (`retryAfter`). */
export const TIMETABLE_RETRY_MS = 5 * 60_000;
/** While Transitous does not answer, a timetable older than this is dropped. */
export const TIMETABLE_MAX_MS = 6 * 60 * 60_000;
/** Where the routes of a stop go is asked again after a day. */
export const DESCRIPTION_MAX_MS = 24 * 60 * 60_000;
/** The reads further ahead one refresh allows (`furtherTimetableOf`). */
export const MAX_FURTHER_READS = 3;

/**
 * The first read starts this far back: a late bus is still to come although its
 * time is past, and its planned time tells it from another one.
 */
export const TIMETABLE_PAST_SECONDS = 30 * 60;
/** The departures already read are kept this long after their time. */
const KEEP_PAST_SECONDS = 3 * 60 * 60;

// Only the stop itself: Transitous would otherwise answer for the stops around
// it too (the other bays of a terminal), which would fill the answer.
const STOP_RADIUS_METERS = 5;

/** Error of the Transitous API, with the explanation the user can read. */
export class TransitousError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, paused?: boolean }} [details] `paused`: nothing was
   *   sent, Transitous is left alone after a failure (src/api/http.js)
   */
  constructor(message, { status, paused = false } = {}) {
    super(message);
    this.name = 'TransitousError';
    this.status = status;
    this.paused = paused;
    this.userMessage = {
      en: 'The timetable service (Transitous) is not answering right now: a later refresh will try again.',
      fr: 'Le service d’horaires (Transitous) ne répond pas pour l’instant : un prochain rafraîchissement réessaiera.',
    };
  }
}

/** The departures of one stop as Transitous lists them. */
async function getStopTimes(id, { from, station, around = false }) {
  const query = new URLSearchParams({
    stopId: NETWORK.transitousPrefix + id,
    n: String(TIMETABLE_COUNT),
    ...(around ? {} : { radius: String(STOP_RADIUS_METERS), exactRadius: 'true' }),
    ...(from === undefined ? {} : { time: new Date(from * 1000).toISOString() }),
  });
  let response;
  try {
    response = await request(`${TRANSITOUS_API_URL}/v5/stoptimes?${query}`, {
      headers: { Accept: 'application/json' },
    });
  } catch (err) {
    const paused = err instanceof SourcePausedError;
    throw new TransitousError(`${paused ? '' : 'Transitous unreachable: '}${err.message}`, {
      paused,
    });
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new TransitousError(`Transitous answered HTTP ${response.status}`, {
      status: response.status,
    });
  }
  let payload;
  try {
    payload = await readBodyJson(response);
  } catch (err) {
    throw new TransitousError(`Transitous answered something unreadable: ${err.message}`);
  }
  // An answer of another shape is no empty timetable.
  if (!Array.isArray(payload?.stopTimes)) {
    throw new TransitousError('Transitous answered without a list of departures');
  }
  // A station has no departure of its own when they all leave from its platforms:
  // asked again with the stops around, which the caller sorts out.
  if (payload.stopTimes.length === 0 && station && !around) {
    return getStopTimes(id, { from, station, around: true });
  }
  return payload.stopTimes;
}

/**
 * The GTFS id behind a Transitous id: `ca-bc-TransLink_6637` → `6637`. Trip
 * ids carry a date before the prefix (`20261011_04:31_ca-bc-TransLink_1551`).
 * @param {unknown} transitousId
 */
export function gtfsId(transitousId) {
  const value = String(transitousId ?? '');
  const at = value.lastIndexOf(NETWORK.transitousPrefix);
  return at === -1 ? value : value.slice(at + NETWORK.transitousPrefix.length);
}

/**
 * The run behind a Transitous trip id (`20261230_24:22_ca-on-MiWay_3429033`):
 * its trip_id, its day of service (that trip leaves at 00:22 on the 31st) and
 * the time it starts, both written as the real-time feed writes its
 * `start_date` and `start_time`. Undefined when the id carries none.
 * @param {unknown} transitousId
 * @returns {{ tripId: string, date: string | undefined, startTime: string | undefined }}
 */
export function runOf(transitousId) {
  const [, date, startTime] = /^(\d{8})_(\d{1,2}:\d{2})_/.exec(String(transitousId ?? '')) ?? [];
  return { tripId: gtfsId(transitousId), date, startTime };
}

/**
 * The label of the route of a Transitous stop time: the one of the stop table
 * for its route_id, else the names Transitous gives, read as the stop table reads
 * them (`NETWORK.gtfs.routeLabel`).
 * @param {object} entry
 * @returns {string}
 */
function entryRoute(entry) {
  const id = gtfsId(entry?.routeId);
  const short = String(entry?.routeShortName ?? '');
  const row = {
    route_id: id,
    route_short_name: short,
    route_long_name: String(entry?.routeLongName ?? ''),
  };
  return String(
    routeLabel(id) ||
      NETWORK.gtfs.routeLabel?.(row) ||
      short.replace(/^0+(?=.)/, '') ||
      entry?.routeLongName ||
      entry?.displayName ||
      '',
  );
}

/**
 * A headsign without the route it repeats: TransLink writes "3 Main/To Marine
 * Dr Station" and "Canada Line To YVR-Airport", which a board already showing
 * the route reads as "Main/To Marine Dr Station" and "YVR-Airport"; the TTC
 * "Line 1 (Yonge-University) towards Finch Station", read as "Finch Station".
 * @param {string} headsign
 * @param {string} route
 */
export function tidyHeadsign(headsign, route) {
  // A headsign is a few words: the cap keeps the regexes below linear on a
  // hostile one (80 000 spaces).
  let value = String(headsign ?? '')
    .trim()
    .slice(0, MAX_HEADSIGN);
  // The spaces of the route as they come: the "58U" is "58 U Edinburgh" at Guelph.
  const letters = [...String(route ?? '').replace(/\s+/g, '')].map((letter) =>
    letter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
  );
  if (letters.length > 0) {
    value = value.replace(new RegExp(`^${letters.join('\\s?')}\\s+`, 'i'), '');
  }
  // OC Transpo writes both languages, "Hospital ~ Hôpital": the "~" would
  // read as the scheduled-time mark of the boards.
  value = value.replace(/\s+~\s+/g, ' / ');
  // The TTC writes the direction, the route and its name before the
  // destination: "East - 114 Queens Quay East towards Carlaw".
  const towards = /\btowards\s+(.+)$/i.exec(value);
  if (towards) value = towards[1];
  // Calgary Transit writes its headsigns in capitals, "RICHMOND RD SW": they
  // read better as "Richmond Rd SW" (the city quadrants stay in capitals).
  // Opt-in: elsewhere a headsign in capitals is an acronym, "UBC".
  if (NETWORK.titleCaseHeadsigns && !/[a-z]/.test(value)) {
    value = value
      .toLowerCase()
      .replace(/(^|[\s/(-])\p{L}/gu, (letter) => letter.toUpperCase())
      .replace(/\b(Nw|Ne|Sw|Se)\b/g, (quadrant) => quadrant.toUpperCase());
  }
  value = value.replace(/^to\s+/i, '').trim();
  // A network may write its headsigns its own way (MiWay: "N Bristol To
  // Meadowvale", read "Meadowvale (N)").
  if (NETWORK.tidyHeadsign) value = NETWORK.tidyHeadsign(value);
  return value || String(headsign ?? '').trim();
}

/** The longest headsign read; the rest is cut. */
const MAX_HEADSIGN = 200;

/**
 * @typedef {{ tripId: string, date: string | undefined, startTime: string | undefined,
 *   route: string, headsign: string, scheduled: number, cancelled: boolean,
 *   boarding: boolean }} ScheduledDeparture
 *   `date` is the day of service, `startTime` when the trip starts (its first
 *   stop), `scheduled` when it leaves this stop (POSIX seconds, a whole minute),
 *   `boarding` false where nobody gets on (a stop to alight only)
 */

/** When an entry leaves, as planned (POSIX seconds), or null. */
function timeOf(entry) {
  const at = Date.parse(entry?.place?.scheduledDeparture ?? entry?.place?.departure);
  return Number.isFinite(at) ? Math.floor(at / 1000) : null;
}

/**
 * One scheduled departure, or null for an entry that is none.
 * @param {object} entry
 * @returns {ScheduledDeparture | null}
 */
function readEntry(entry) {
  const { place } = entry;
  const scheduled = timeOf(entry);
  if (scheduled === null) return null;
  const route = entryRoute(entry);
  return {
    ...runOf(entry.tripId),
    route,
    headsign: tidyHeadsign(entry.headsign, route),
    scheduled,
    cancelled: entry.cancelled === true || entry.tripCancelled === true || place.cancelled === true,
    boarding: place.pickupType !== 'NOT_ALLOWED',
  };
}

/**
 * The timetable of a stop, and how far it is known (`until`, POSIX seconds): an
 * answer with all the departures asked for stops at its last one, a shorter one
 * holds all there is.
 * @param {import('./stops.js').Stop} stop
 * @param {number} [from] POSIX seconds, now when left out
 */
async function readTimetable(stop, from) {
  const ids = new Set(stop.ids);
  const lists = await Promise.all(
    stop.query.map((id) => {
      const station = stop.ids.some((own) => own !== id);
      return getStopTimes(id, { from, station });
    }),
  );
  return {
    until: Math.min(
      ...lists.map((list) =>
        list.length < TIMETABLE_COUNT ? Infinity : (timeOf(list.at(-1)) ?? -Infinity),
      ),
    ),
    departures: lists
      .flat()
      // Transitous may answer for a place: the sign of bay 2 is not the sign of
      // bay 1.
      .filter((entry) => ids.has(gtfsId(entry?.place?.stopId)))
      .map(readEntry)
      .filter(Boolean),
  };
}

/** One call of one run, whichever read it comes from. */
const callOf = ({ tripId, date, scheduled }) => `${tripId}|${date}|${scheduled}`;

/** Two lists of departures as one, soonest first, each call once. */
function merge(departures, more) {
  const calls = new Map([...departures, ...more].map((entry) => [callOf(entry), entry]));
  return [...calls.values()].sort((a, b) => a.scheduled - b.scheduled);
}

/**
 * What a stop is, out of its timetable: its routes with their directions, and
 * the trips, which name the route and the direction of a real-time prediction.
 * @param {import('./stops.js').Stop} stop
 * @param {ScheduledDeparture[]} departures
 */
function describe(stop, departures) {
  // A route may call in both directions at a terminus or on a loop: keep
  // every direction, in order of appearance.
  const byRoute = new Map();
  const trips = new Map();
  for (const { tripId, route, headsign, boarding } of departures) {
    if (!boarding) continue;
    trips.set(tripId, { route, headsign });
    if (!route) continue;
    const headsigns = byRoute.get(route) ?? [];
    if (headsign && !headsigns.includes(headsign)) headsigns.push(headsign);
    byRoute.set(route, headsigns);
  }
  const routes = [...byRoute]
    .map(([route, headsigns]) => ({ route, headsigns }))
    .sort((a, b) => a.route.localeCompare(b.route, 'en', { numeric: true }));
  return { code: stop.code, name: stop.name, routes, trips };
}

/**
 * The timetables read, per stop code. `at` (the last good read) and `attempt`
 * (the last read) are on the monotonic clock; `failures` counts those of this
 * stop in a row; `further` counts the reads further ahead since the last good read.
 * @type {Map<string, { at: number, attempt: number, departures: ScheduledDeparture[] | null,
 *   until: number, further: number, failures: number, description: object | null,
 *   error: TransitousError | null,
 *   pending: Promise<void> | null }>}
 */
const timetables = new Map();

/** Forget every timetable (tests). */
export function clearTransitousCache() {
  timetables.clear();
}

/** Whether a timetable still says what comes next. */
function usable(entry, nowSeconds, mono) {
  if (!entry.departures) return false;
  const age = mono - entry.at;
  if (age < 0 || age >= TIMETABLE_MAX_MS) return false;
  // Run out: unknown, not "no departure".
  return entry.until >= nowSeconds;
}

/**
 * How long a stop waits after a read that failed. All the stops share the pause of
 * Transitous (src/api/http.js), so one refused each time must not use up every end
 * of it: it waits 5, 10, 20 then 30 minutes, when a read the pause held back is made
 * as soon as it ends.
 * @param {{ error: TransitousError, failures: number }} entry
 */
function retryAfter({ error, failures }) {
  if (error.paused) return 0;
  // A stop Transitous does not know will not be there in five minutes.
  if (error.status === 404) return TIMETABLE_REFRESH_MS;
  // `due` caps it at half an hour, as for any timetable.
  return TIMETABLE_RETRY_MS * 2 ** (failures - 1);
}

/**
 * Whether a stop leaves the end of a pause to another one. Whoever asks first pauses
 * Transitous again when it is refused, for longer each time: after a failure of
 * everything, a stop refused for good and first in the list would keep the others
 * waiting for hours. The one refused the least goes first.
 * @param {{ failures: number }} entry
 */
function letsOthersGo(entry, mono) {
  return [...timetables.values()].some(
    ({ error, failures, attempt }) =>
      error?.paused && failures < entry.failures && mono - attempt < TIMETABLE_REFRESH_MS,
  );
}

/** Whether a timetable is to be read (again) now. */
function due(entry, nowSeconds, mono) {
  if (letsOthersGo(entry, mono)) return false;
  const sinceAttempt = mono - entry.attempt;
  // Monotonic age; a negative one is stale.
  if (sinceAttempt < 0 || sinceAttempt >= TIMETABLE_REFRESH_MS) return true;
  if (entry.error) return sinceAttempt >= retryAfter(entry);
  if (sinceAttempt < TIMETABLE_RETRY_MS) return false;
  if (!usable(entry, nowSeconds, mono)) return true;
  return entry.until < nowSeconds + TIMETABLE_REFRESH_MS / 1000;
}

/**
 * Read a timetable into its cache entry; a failure is kept there, never thrown.
 * @param {object} entry
 * @param {import('./stops.js').Stop} stop
 * @param {{ from?: number, nowSeconds: number, mono: number, further?: boolean }} read
 */
function refresh(entry, stop, { from, nowSeconds, mono, further = false }) {
  entry.pending = readTimetable(stop, from)
    .then(({ departures, until }) => {
      // The runs whose time is past leave the answers: a late one is still to come.
      const kept = (entry.departures ?? []).filter(({ scheduled }) =>
        further ? true : scheduled < nowSeconds && scheduled >= nowSeconds - KEEP_PAST_SECONDS,
      );
      entry.departures = merge(kept, departures);
      entry.until = until;
      entry.error = null;
      entry.failures = 0;
      entry.further = further ? entry.further + 1 : 0;
      if (!further) entry.at = mono;
      entry.description = describe(stop, entry.departures);
    })
    .catch((err) => {
      entry.error = err;
      if (!err.paused) entry.failures += 1;
      // A read held back by the pause is tried again at every refresh: not a line each.
      logger[err.paused ? 'debug' : 'warn'](
        `Timetable of stop ${stop.code} not read: ${err.message}`,
      );
    })
    .finally(() => {
      entry.pending = null;
    });
  return entry.pending;
}

/**
 * The scheduled departures of a stop, soonest first, read again when due: those
 * of the last hours too, for the late buses. A timetable that still says what
 * comes next is given at once, its refresh going on behind; a failed refresh
 * leaves it in place (`failing`).
 *
 * @param {string} code the stop code of the sign
 * @param {{ mono?: number, now?: number }} [options] `mono` ages the cache
 *   (monotonic clock), `now` is the wall clock, in ms
 * @returns {Promise<{ departures: ScheduledDeparture[], failing: boolean, until: number }>}
 *   `until`: how far the timetable is known (Infinity: to its end)
 * @throws {TransitousError} when nothing is known of what comes next
 */
export async function timetableOf(code, { mono = performance.now(), now = Date.now() } = {}) {
  const stop = stopByCode(code);
  if (!stop) throw new TransitousError(`Stop ${code} is not in the stop table`);
  const nowSeconds = Math.floor(now / 1000);
  let entry = timetables.get(stop.code);
  if (!entry) {
    // The stops nobody asks about any more (a search, a deleted device).
    for (const [other, { attempt }] of timetables) {
      if (mono - attempt >= DESCRIPTION_MAX_MS) timetables.delete(other);
    }
    entry = {
      at: mono,
      attempt: -Infinity,
      departures: null,
      until: -Infinity,
      further: 0,
      failures: 0,
      description: null,
      error: null,
      pending: null,
    };
    timetables.set(stop.code, entry);
  }
  if (!entry.pending && due(entry, nowSeconds, mono)) {
    // What was read before says what is late now; the first read has to ask.
    const from = usable(entry, nowSeconds, mono) ? undefined : nowSeconds - TIMETABLE_PAST_SECONDS;
    entry.attempt = mono;
    refresh(entry, stop, { from, nowSeconds, mono });
  }
  if (entry.pending && !usable(entry, nowSeconds, mono)) await entry.pending;
  if (usable(entry, nowSeconds, mono)) return shared(entry);
  throw entry.error ?? new TransitousError(`The timetable of stop ${stop.code} has run out`);
}

/** A cache entry as the callers read it. */
const shared = ({ departures, error, until }) => ({ departures, failing: error !== null, until });

/**
 * The same timetable, read further ahead: at a busy terminal a hundred
 * departures are an hour and a half, in which a rare route may not show at all
 * (nor may a quiet stop next to a busy one, which Transitous answers for too).
 * As it was when the limit of a refresh is reached (MAX_FURTHER_READS).
 * @param {string} code
 * @param {{ mono?: number, now?: number }} [options]
 * @returns {ReturnType<typeof timetableOf>}
 */
export async function furtherTimetableOf(
  code,
  { mono = performance.now(), now = Date.now() } = {},
) {
  const stop = stopByCode(code);
  const entry = timetables.get(stop?.code);
  if (!entry) return timetableOf(code, { mono, now });
  const { until } = entry;
  while (entry.pending) await entry.pending;
  // Read by somebody else meanwhile: maybe as far as the caller needs.
  if (entry.until > until) return shared(entry);
  if (entry.until !== Infinity && !entry.error && entry.further < MAX_FURTHER_READS) {
    const nowSeconds = Math.floor(now / 1000);
    await refresh(entry, stop, {
      from: entry.until,
      nowSeconds,
      mono,
      further: true,
    });
  }
  return shared(entry);
}

/**
 * Whether the timetable knows the hours ahead at all. A feed Transitous has not
 * renewed answers "nothing" for every stop: an empty stop only means "no
 * departure" when another one has some. The timetables already read tell, else
 * the busiest stop of the network (`NETWORK.timetableLandmark`) is asked.
 * @param {number} until POSIX seconds
 * @param {{ mono?: number, now?: number }} [options]
 * @returns {Promise<boolean | null>} null when that stop could not be read: nobody
 *   knows
 */
export async function timetableCovers(until, { mono = performance.now(), now = Date.now() } = {}) {
  const nowSeconds = Math.floor(now / 1000);
  const ahead = ({ departures }) =>
    departures.some(({ scheduled }) => scheduled >= nowSeconds && scheduled < until);
  for (const entry of timetables.values()) {
    if (usable(entry, nowSeconds, mono) && ahead(entry)) return true;
  }
  try {
    return ahead(await timetableOf(NETWORK.timetableLandmark, { mono, now }));
  } catch {
    return null;
  }
}

/**
 * The routes calling at a stop, each with its direction — what tells
 * "Davie St @ Bidwell St (6 → Downtown)" from the stop across the street.
 * `null` when Transitous cannot answer and never did (the caller falls back on
 * the stop name).
 *
 * @param {string} code
 * @param {{ mono?: number, now?: number }} [options]
 * @returns {Promise<{ code: string, name: string,
 *   routes: { route: string, headsigns: string[] }[],
 *   trips: Map<string, { route: string, headsign: string }> } | null>}
 */
export async function describeStop(code, options) {
  // A stop only suggested or searched is not read every half hour.
  const { at, description } = timetables.get(stopByCode(code)?.code) ?? {};
  const age = (options?.mono ?? performance.now()) - at;
  if (description && age >= 0 && age < DESCRIPTION_MAX_MS) return description;
  try {
    await timetableOf(code, options);
  } catch (err) {
    logger.debug(`Stop ${code} could not be described: ${err.message}`);
  }
  return knownStop(code);
}

/** The description already known for a stop, without any request. */
export function knownStop(code) {
  return timetables.get(stopByCode(code)?.code)?.description ?? null;
}

/**
 * "6 → Downtown, 50 → Waterfront": the routes of a stop with their directions.
 * @param {{ routes: { route: string, headsigns: string[] }[] } | null} description
 */
export function formatRoutes(description) {
  return (description?.routes ?? [])
    .map(({ route, headsigns }) =>
      headsigns?.length ? `${route} → ${headsigns.join('/')}` : route,
    )
    .join(', ');
}
