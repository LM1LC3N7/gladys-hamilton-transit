// -----------------------------------------------------------------------------
// The HSR route table of the day: route_id → the label riders read ("5829" →
// "10"), trip_id → route_id.
//
// Why at run time: the HSR numbers its route_ids and its trip_ids anew at every
// service change (four or five a year: the 2025 winter GTFS and the 2026 fall
// one share none of their 41 route_ids), and its real-time feeds use the ids
// of the current GTFS. A table shipped with the image would name no route a
// few weeks after a release, and the line status could not tell its express
// lines apart. The stop_ids and stop codes are stable (2,261 of 2,262 kept
// their code between the two): the stop table stays shipped (gtfs/).
//
// The archive (5 MB) is read from the City of Hamilton open data server:
//   - once a day at most, with `If-None-Match` / `If-Modified-Since` (it changes
//     a few times a year: a 304 costs nothing), and an hour after a failure;
//   - an hour early when a feed names a route_id the table does not know (a
//     service change happened), never sooner;
//   - the table and the time of the last attempt are kept in
//     /data/route-table.json, so a restart neither downloads it again nor
//     tries again sooner (the attempt is dated in /data before the request);
//   - when /data cannot be read or written, a run never asks the archive in
//     its first 10 minutes: a restart loop downloads nothing (review r1, m1).
// The archive is inflated as a stream, routes.txt and trips.txt bounded in
// bytes and rows (src/api/gtfsZip.js `readCsvColumns`): a broken or hostile
// archive is refused without filling the memory (review r1, I2).
//
// A service change has two orders (review r1, I4): the new archive may come
// before the feeds switch to the new ids, or after. So the table replaced by a
// new version is kept as the previous one: an id is looked up in the table of
// the day, then in the previous one, until the next version replaces both.
// Until a table is read, the one shipped in gtfs/routes.json stands in.
// -----------------------------------------------------------------------------

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createLogger } from '@gladysassistant/integration-sdk';
import { NETWORK } from '../network.js';
import { readBody, request, SourcePausedError } from './http.js';
import { readCsvColumns } from './gtfsZip.js';

const logger = createLogger({ name: 'route-table' });

/** A table checked less than a day ago is not asked again. */
export const ROUTE_TABLE_CHECK_MS = 24 * 60 * 60_000;
/** After a failure, or when a feed names an unknown route: an hour. */
export const ROUTE_TABLE_RETRY_MS = 60 * 60_000;
/** The archive is 5 MB (2026-10); room for a few years of growth, no more. */
export const MAX_ARCHIVE_BYTES = 24 * 1024 * 1024;
/** Two minutes for 5 MB: a slow line, not a stalled one. */
export const ARCHIVE_TIMEOUT_MS = 120_000;
/** The saved table is about 150 KB (2026-10), 300 KB with the previous one. */
export const MAX_SAVED_BYTES = 4 * 1024 * 1024;
/** routes.txt and trips.txt inflate to 0.7 MB (2026-10, 14,245 trips). */
export const MAX_TABLE_FILE_BYTES = 8 * 1024 * 1024;
/** Rows of routes.txt or trips.txt: 7 times the trips of 2026-10. */
export const MAX_TABLE_ROWS = 100_000;
/** /data unreadable or not writable: no archive in the first minutes of a run. */
export const DATA_TROUBLE_WAIT_MS = 10 * 60_000;
/** /data unreadable: read again 10 s later, then twice as late, up to 5 min. */
const LOAD_RETRY_MIN_MS = 10_000;
const LOAD_RETRY_MAX_MS = 5 * 60_000;
/** A label or an id longer than this is not GTFS data. */
const MAX_ID_LENGTH = 64;

/**
 * The label riders read for a row of routes.txt: the network's own rule
 * (`NETWORK.gtfs.routeLabel`), else the short name without its leading zeros
 * ("01" → "1"), else the long name.
 * @param {Record<string, string>} route
 */
export function labelOfRoute(route) {
  const own = NETWORK.gtfs.routeLabel?.(route);
  if (own) return own;
  const short = (route.route_short_name ?? '').replace(/^0+(?=.)/, '');
  return short || route.route_long_name || route.route_id;
}

/**
 * @typedef {{ routes: Map<string, string>, trips: Map<string, string>,
 *   etag: string, lastModified: string, feedVersion: string }} RouteTable
 */

/** @type {RouteTable | null} */
let table = null;
/** The table the last new version replaced (see the top of this file). @type {RouteTable | null} */
let previous = null;
/** Monotonic time of the last answer (200 or 304), of the last attempt. */
let checkedAt = -Infinity;
let attemptedAt = -Infinity;
let failed = false;
let inFlight = null;
let loadTimer = null;
let tickTimer = null;
let loading = false;
/** Monotonic time of `startRouteTable`; whether /data failed in this run. */
let startedAt = -Infinity;
let dataTrouble = false;
let graceTimer = null;
/** The delay of the pending read of an unreadable /data, or null. */
let loadRetryMs = null;
// Nothing is read nor written before `startRouteTable`: a test, or a run that
// never started, leaves /data and the network alone.
let stopped = true;
let dataDir = '/data';
let saveQueue = Promise.resolve();
let clock = { now: () => Date.now(), monotonic: () => performance.now() };
/** The reads of /data, replaced by the tests (EIO, EACCES without chmod). */
let readSaved = (file) => readFile(file, 'utf8');

/** Replace the read of /data (tests); no argument puts the real one back. */
export function setRouteTableReader(reader) {
  readSaved = reader ?? ((file) => readFile(file, 'utf8'));
}

/** Where the table is kept (tests). @param {string} dir */
export function setRouteTableDir(dir) {
  dataDir = dir;
}

/** The clocks (tests). */
export function setRouteTableClock(next = {}) {
  clock = { now: () => Date.now(), monotonic: () => performance.now(), ...next };
}

/**
 * The label of a route_id in the table of the day, else in the previous one,
 * or null. @param {string} routeId
 */
export function runtimeRouteLabel(routeId) {
  const id = String(routeId);
  return table?.routes.get(id) ?? previous?.routes.get(id) ?? null;
}

/**
 * The route_id of a trip_id in the table of the day, else in the previous
 * one, or null. @param {string} tripId
 */
export function routeOfTrip(tripId) {
  if (tripId === undefined || tripId === null) return null;
  const id = String(tripId);
  return table?.trips.get(id) ?? previous?.trips.get(id) ?? null;
}

/** The delay of the pending read of an unreadable /data, or null (tests). */
export function pendingLoadRetryMs() {
  return loadTimer ? loadRetryMs : null;
}

/** Whether a table of the day is known (else the shipped one stands in). */
export function hasRouteTable() {
  return table !== null;
}

/** Back to a fresh start (tests). */
export async function resetRouteTable() {
  await saveQueue;
  await inFlight?.catch(() => {});
  table = null;
  previous = null;
  startedAt = -Infinity;
  dataTrouble = false;
  clearTimeout(graceTimer);
  graceTimer = null;
  loadRetryMs = null;
  checkedAt = -Infinity;
  attemptedAt = -Infinity;
  failed = false;
  inFlight = null;
  stopped = true;
  loading = false;
  clearTimeout(loadTimer);
  clearInterval(tickTimer);
  loadTimer = null;
  tickTimer = null;
  clock = { now: () => Date.now(), monotonic: () => performance.now() };
  setRouteTableReader();
}

/**
 * The table out of an archive, its files inflated as a stream and bounded
 * (MAX_TABLE_FILE_BYTES, MAX_TABLE_ROWS): past them, the archive is refused.
 * @param {Uint8Array} zip
 * @returns {Promise<RouteTable>}
 */
export async function tableFromArchive(zip, { etag = '', lastModified = '' } = {}) {
  const buffer = Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
  const bounds = { maxInflatedBytes: MAX_TABLE_FILE_BYTES, maxRows: MAX_TABLE_ROWS };
  const routes = new Map();
  await readCsvColumns(
    buffer,
    'routes.txt',
    ['route_id', 'route_short_name', 'route_long_name'],
    (row) => {
      if (!row.route_id || row.route_id.length > MAX_ID_LENGTH) return;
      routes.set(row.route_id, String(labelOfRoute(row)).slice(0, MAX_ID_LENGTH));
    },
    bounds,
  );
  if (routes.size === 0) throw new Error('routes.txt lists no route');
  const trips = new Map();
  await readCsvColumns(
    buffer,
    'trips.txt',
    ['route_id', 'trip_id'],
    (row) => {
      if (!row.trip_id || !routes.has(row.route_id) || row.trip_id.length > MAX_ID_LENGTH) return;
      trips.set(row.trip_id, row.route_id);
    },
    bounds,
  );
  let info = null;
  await readCsvColumns(
    buffer,
    'feed_info.txt',
    ['feed_version'],
    (row) => {
      info ??= row;
    },
    { maxInflatedBytes: 64 * 1024, maxRows: 100 },
  ).catch(() => {
    // feed_info.txt is optional: without it, no version to name.
  });
  return {
    routes,
    trips,
    etag,
    lastModified,
    feedVersion: String(info?.feed_version ?? '').slice(0, MAX_ID_LENGTH),
  };
}

// --- /data --------------------------------------------------------------------

/** A table as saved in /data. @param {RouteTable | null} saved */
function savedTable(saved) {
  if (!saved) return null;
  const byRoute = {};
  for (const [trip, route] of saved.trips) (byRoute[route] ??= []).push(trip);
  return {
    etag: saved.etag,
    lastModified: saved.lastModified,
    feedVersion: saved.feedVersion,
    routes: Object.fromEntries(saved.routes),
    trips: byRoute,
  };
}

/**
 * The text of /data/route-table.json, at most MAX_SAVED_BYTES: a file that
 * would be bigger leaves the previous table out, then the table (the attempt
 * times are always kept). A file written is a file the next run can read
 * (review r1, m4).
 */
function serialize() {
  const wallNow = clock.now();
  const monoNow = clock.monotonic();
  const wallOf = (mono) => (Number.isFinite(mono) ? Math.round(wallNow - (monoNow - mono)) : null);
  const base = { version: 1, attemptedAt: wallOf(attemptedAt), checkedAt: wallOf(checkedAt) };
  for (const content of [
    { table: savedTable(table), previous: savedTable(previous) },
    { table: savedTable(table), previous: null },
    { table: null, previous: null },
  ]) {
    const text = `${JSON.stringify({ ...base, ...content })}\n`;
    if (Buffer.byteLength(text) <= MAX_SAVED_BYTES) return text;
    logger.warn('Route table too large for /data: saved without its largest part');
  }
  return `${JSON.stringify({ ...base, table: null, previous: null })}\n`;
}

/**
 * /data failed in this run (unreadable, or not writable): the archive is not
 * asked before DATA_TROUBLE_WAIT_MS of running, then once, by a timer.
 */
function noteDataTrouble() {
  if (dataTrouble || stopped) return;
  dataTrouble = true;
  const left = startedAt + DATA_TROUBLE_WAIT_MS - clock.monotonic();
  if (left > 0) {
    graceTimer = setTimeout(() => refreshRouteTable(), left);
    graceTimer.unref?.();
  }
}

/** One write at a time; a failed write is logged. @returns {Promise<boolean>} written */
function save() {
  if (stopped) return saveQueue.then(() => false);
  const text = serialize();
  const write = saveQueue.then(async () => {
    const file = `${dataDir}/route-table.json`;
    try {
      await mkdir(dataDir, { recursive: true });
      await writeFile(`${file}.tmp`, text);
      await rename(`${file}.tmp`, file);
      return true;
    } catch (err) {
      logger.warn(`Route table not saved to /data: ${err.code ?? err.message}`);
      noteDataTrouble();
      return false;
    }
  });
  saveQueue = write.then(() => {});
  return write;
}

const isId = (value) =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH;

/**
 * A saved table, checked field by field: anything off and it is ignored
 * whole (the shipped table stands in, the archive is read again).
 * @param {any} saved
 * @returns {RouteTable | null}
 */
function tableFromSaved(saved) {
  if (!saved || typeof saved !== 'object') return null;
  const routes = new Map();
  for (const [id, label] of Object.entries(saved.routes ?? {})) {
    if (!isId(id) || !isId(label)) return null;
    routes.set(id, label);
  }
  if (routes.size === 0) return null;
  const trips = new Map();
  for (const [route, list] of Object.entries(saved.trips ?? {})) {
    if (!routes.has(route) || !Array.isArray(list)) return null;
    for (const trip of list) {
      if (!isId(trip)) return null;
      trips.set(trip, route);
    }
  }
  const text = (value) => (typeof value === 'string' ? value.slice(0, 256) : '');
  return {
    routes,
    trips,
    etag: text(saved.etag),
    lastModified: text(saved.lastModified),
    feedVersion: text(saved.feedVersion),
  };
}

/**
 * The table and the attempt times of the previous run. A time in the future
 * (a clock set back, a file edited) is ignored. A file that cannot be read now
 * (an error of the file system, not a file that does not exist) is read again
 * 10 s later, then twice as late each time up to 5 minutes, one read at a
 * time, and holds the archive for the first minutes of the run (m1). A file
 * read but invalid (truncated, too large, wrong fields) is not read again: the
 * next download writes it anew (review r1, m3). Nothing waits on it.
 * @returns {Promise<'read' | 'absent' | 'invalid' | 'unreadable' | 'skipped'>}
 */
export async function loadRouteTable() {
  if (loading || stopped) return 'skipped';
  loading = true;
  clearTimeout(loadTimer);
  loadTimer = null;
  try {
    const text = await readSaved(`${dataDir}/route-table.json`);
    if (text.length > MAX_SAVED_BYTES) throw new Error('route-table.json too large');
    const saved = JSON.parse(text);
    if (stopped) return 'skipped';
    const wallNow = clock.now();
    const monoNow = clock.monotonic();
    const monoOf = (wall) => {
      const age = wallNow - Number(wall);
      return Number.isFinite(age) && age >= 0 ? monoNow - age : -Infinity;
    };
    const restored = tableFromSaved(saved?.table);
    // A table read in this run since the start wins over the saved one.
    if (!table && restored) {
      table = restored;
      previous = tableFromSaved(saved?.previous);
      checkedAt = Math.max(checkedAt, monoOf(saved.checkedAt));
      logger.info(
        `Route table ${table.feedVersion || ''} read from /data (${table.routes.size} routes)`,
      );
    }
    attemptedAt = Math.max(attemptedAt, monoOf(saved?.attemptedAt));
    loadRetryMs = null;
    if (restored || saved?.table === null) return 'read';
    logger.warn('Route table in /data ignored (invalid): the next download rewrites it');
    return 'invalid';
  } catch (err) {
    if (stopped) return 'skipped';
    if (err.code === 'ENOENT') return 'absent';
    if (!err.code) {
      logger.warn(`Route table in /data ignored (${err.message}): the next download rewrites it`);
      return 'invalid';
    }
    loadRetryMs = Math.min(
      loadRetryMs === null ? LOAD_RETRY_MIN_MS : loadRetryMs * 2,
      LOAD_RETRY_MAX_MS,
    );
    logger.warn(
      `Route table not read from /data (${err.code}): next try in ${loadRetryMs / 1000} s`,
    );
    loadTimer = setTimeout(() => loadRouteTable(), loadRetryMs);
    loadTimer.unref?.();
    noteDataTrouble();
    return 'unreadable';
  } finally {
    loading = false;
  }
}

// --- The archive --------------------------------------------------------------

/**
 * Whether the archive may be asked now.
 * @param {number} mono
 * @param {boolean} soon a feed named a route_id the table does not know
 */
function due(mono, soon) {
  if (dataTrouble && mono - startedAt < DATA_TROUBLE_WAIT_MS) return false;
  if (mono - attemptedAt < ROUTE_TABLE_RETRY_MS) return false;
  if (!table || failed || soon) return true;
  return mono - checkedAt >= ROUTE_TABLE_CHECK_MS;
}

/** `download` held back: nothing asked, nothing to record. */
const HELD = Symbol('held');

async function download(mono) {
  const attemptBefore = attemptedAt;
  attemptedAt = mono;
  // The attempt is dated in /data before the request: a restart loop never
  // asks the archive more than once an hour. A slow /data holds the request
  // 2 s at most. A /data that refuses the write cannot date it: the request
  // waits for the first minutes of the run (m1).
  let timer;
  const saved = await Promise.race([
    save(),
    new Promise((resolve) => (timer = setTimeout(() => resolve(null), 2_000))),
  ]);
  clearTimeout(timer);
  if (stopped) return HELD;
  if (saved === false && clock.monotonic() - startedAt < DATA_TROUBLE_WAIT_MS) {
    attemptedAt = attemptBefore;
    return HELD;
  }
  const headers = { Accept: 'application/zip, application/octet-stream;q=0.9, */*;q=0.8' };
  if (table?.etag) headers['If-None-Match'] = table.etag;
  if (table?.lastModified) headers['If-Modified-Since'] = table.lastModified;
  const response = await request(NETWORK.gtfs.url, { headers, timeoutMs: ARCHIVE_TIMEOUT_MS });
  if (response.status === 304 && table) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${response.status}`);
  }
  // The archive is bounded as it streams in (with or without a
  // Content-Length): past MAX_ARCHIVE_BYTES, it is cut and refused.
  const zip = await readBody(response, MAX_ARCHIVE_BYTES);
  return tableFromArchive(zip, {
    etag: (response.headers.get('etag') ?? '').slice(0, 256),
    lastModified: (response.headers.get('last-modified') ?? '').slice(0, 256),
  });
}

/**
 * Read the archive when it is due (see the top of this file). Never throws;
 * concurrent callers share one request.
 * @param {{ soon?: boolean }} [options]
 * @returns {Promise<void>}
 */
export function refreshRouteTable({ soon = false } = {}) {
  if (stopped) return Promise.resolve();
  if (inFlight) return inFlight;
  const mono = clock.monotonic();
  if (!due(mono, soon)) return Promise.resolve();
  inFlight = download(mono)
    .then(async (next) => {
      if (stopped || next === HELD) return;
      failed = false;
      checkedAt = clock.monotonic();
      if (next) {
        // A new version keeps the one it replaces as the previous table; the
        // same version served again keeps the previous one as it was.
        if (table && !(next.feedVersion && next.feedVersion === table.feedVersion)) {
          previous = table;
        }
        table = next;
        logger.info(
          `Route table ${next.feedVersion || ''} read: ${next.routes.size} routes, ${next.trips.size} trips`,
        );
      }
      await save();
    })
    .catch((err) => {
      failed = true;
      const why = err instanceof SourcePausedError ? 'source paused' : err.message;
      logger.warn(`Route table not read (${why}): next try in an hour`);
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

/**
 * A feed named this route_id: when the table of the day does not know it, the
 * HSR has probably changed its service; ask the archive early (an hour after
 * the last attempt at most).
 * @param {string | undefined} routeId
 */
export function noteRouteId(routeId) {
  if (!routeId || runtimeRouteLabel(routeId) !== null) return;
  refreshRouteTable({ soon: true });
}

/**
 * Read the saved table, then the archive when due, then check every hour.
 * @returns {Promise<void>} the first read and check (nothing waits on it but
 *   the tests)
 */
export function startRouteTable() {
  stopped = false;
  startedAt = clock.monotonic();
  clearInterval(tickTimer);
  tickTimer = setInterval(() => refreshRouteTable(), ROUTE_TABLE_RETRY_MS);
  tickTimer.unref?.();
  return loadRouteTable().finally(() => refreshRouteTable());
}

/**
 * Stop the timers; the last save gets at most `maxWaitMs`, never more.
 * @param {number} [maxWaitMs]
 */
export async function stopRouteTable(maxWaitMs = 2_000) {
  stopped = true;
  clearTimeout(loadTimer);
  clearInterval(tickTimer);
  clearTimeout(graceTimer);
  loadTimer = null;
  tickTimer = null;
  graceTimer = null;
  let timer;
  await Promise.race([
    saveQueue,
    new Promise((resolve) => {
      timer = setTimeout(resolve, maxWaitMs);
    }),
  ]);
  clearTimeout(timer);
}
