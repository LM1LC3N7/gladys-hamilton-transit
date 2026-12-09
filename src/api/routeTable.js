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
//     tries again sooner (the attempt is dated in /data before the request).
// Until a table is read, the one shipped in gtfs/routes.json stands in.
// -----------------------------------------------------------------------------

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createLogger } from '@gladysassistant/integration-sdk';
import { NETWORK } from '../network.js';
import { readBody, request, SourcePausedError } from './http.js';
import { parseCsv, zipEntries } from './gtfsZip.js';

const logger = createLogger({ name: 'route-table' });

/** A table checked less than a day ago is not asked again. */
export const ROUTE_TABLE_CHECK_MS = 24 * 60 * 60_000;
/** After a failure, or when a feed names an unknown route: an hour. */
export const ROUTE_TABLE_RETRY_MS = 60 * 60_000;
/** The archive is 5 MB (2026-10); room for a few years of growth, no more. */
export const MAX_ARCHIVE_BYTES = 24 * 1024 * 1024;
/** Two minutes for 5 MB: a slow line, not a stalled one. */
export const ARCHIVE_TIMEOUT_MS = 120_000;
/** The saved table is about 400 KB. */
const MAX_SAVED_BYTES = 4 * 1024 * 1024;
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
/** Monotonic time of the last answer (200 or 304), of the last attempt. */
let checkedAt = -Infinity;
let attemptedAt = -Infinity;
let failed = false;
let inFlight = null;
let loadTimer = null;
let tickTimer = null;
let loading = false;
// Nothing is read nor written before `startRouteTable`: a test, or a run that
// never started, leaves /data and the network alone.
let stopped = true;
let dataDir = '/data';
let saveQueue = Promise.resolve();
let clock = { now: () => Date.now(), monotonic: () => performance.now() };

/** Where the table is kept (tests). @param {string} dir */
export function setRouteTableDir(dir) {
  dataDir = dir;
}

/** The clocks (tests). */
export function setRouteTableClock(next = {}) {
  clock = { now: () => Date.now(), monotonic: () => performance.now(), ...next };
}

/** The label of a route_id in the table of the day, or null. @param {string} routeId */
export function runtimeRouteLabel(routeId) {
  return table?.routes.get(String(routeId)) ?? null;
}

/** The route_id of a trip_id in the table of the day, or null. @param {string} tripId */
export function routeOfTrip(tripId) {
  if (tripId === undefined || tripId === null) return null;
  return table?.trips.get(String(tripId)) ?? null;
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
}

/**
 * The table out of an archive.
 * @param {Uint8Array} zip
 * @returns {RouteTable}
 */
export function tableFromArchive(zip, { etag = '', lastModified = '' } = {}) {
  const entries = zipEntries(Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength));
  const read = (name) => {
    const entry = entries.get(name);
    if (!entry) throw new Error(`${name} missing from the archive`);
    return parseCsv(entry().toString('utf8'));
  };
  const routes = new Map();
  for (const row of read('routes.txt')) {
    if (!row.route_id || row.route_id.length > MAX_ID_LENGTH) continue;
    routes.set(row.route_id, String(labelOfRoute(row)).slice(0, MAX_ID_LENGTH));
  }
  if (routes.size === 0) throw new Error('routes.txt lists no route');
  const trips = new Map();
  for (const row of read('trips.txt')) {
    if (!row.trip_id || !routes.has(row.route_id) || row.trip_id.length > MAX_ID_LENGTH) continue;
    trips.set(row.trip_id, row.route_id);
  }
  const info = entries.has('feed_info.txt') ? read('feed_info.txt')[0] : null;
  return {
    routes,
    trips,
    etag,
    lastModified,
    feedVersion: String(info?.feed_version ?? '').slice(0, MAX_ID_LENGTH),
  };
}

// --- /data --------------------------------------------------------------------

function serialize() {
  const byRoute = {};
  for (const [trip, route] of table?.trips ?? []) (byRoute[route] ??= []).push(trip);
  const wallNow = clock.now();
  const monoNow = clock.monotonic();
  const wallOf = (mono) => (Number.isFinite(mono) ? Math.round(wallNow - (monoNow - mono)) : null);
  return `${JSON.stringify({
    version: 1,
    attemptedAt: wallOf(attemptedAt),
    checkedAt: wallOf(checkedAt),
    table: table && {
      etag: table.etag,
      lastModified: table.lastModified,
      feedVersion: table.feedVersion,
      routes: Object.fromEntries(table.routes),
      trips: byRoute,
    },
  })}\n`;
}

/** One write at a time; a failed write is only logged. */
function save() {
  if (stopped) return saveQueue;
  const text = serialize();
  saveQueue = saveQueue.then(async () => {
    const file = `${dataDir}/route-table.json`;
    try {
      await mkdir(dataDir, { recursive: true });
      await writeFile(`${file}.tmp`, text);
      await rename(`${file}.tmp`, file);
    } catch (err) {
      logger.warn(`Route table not saved to /data: ${err.code ?? err.message}`);
    }
  });
  return saveQueue;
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
 * (not one that does not exist) is read again 10 s later, one read at a time;
 * nothing waits on it.
 */
export async function loadRouteTable() {
  if (loading || stopped) return;
  loading = true;
  clearTimeout(loadTimer);
  loadTimer = null;
  try {
    const text = await readFile(`${dataDir}/route-table.json`, 'utf8');
    if (text.length > MAX_SAVED_BYTES) throw new Error('route-table.json too large');
    const saved = JSON.parse(text);
    if (stopped) return;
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
      checkedAt = Math.max(checkedAt, monoOf(saved.checkedAt));
      logger.info(
        `Route table ${table.feedVersion || ''} read from /data (${table.routes.size} routes)`,
      );
    }
    attemptedAt = Math.max(attemptedAt, monoOf(saved?.attemptedAt));
  } catch (err) {
    if (err.code !== 'ENOENT' && !stopped) {
      logger.warn(`Route table not read from /data (${err.code ?? err.message}): next try in 10 s`);
      loadTimer = setTimeout(() => loadRouteTable(), 10_000);
      loadTimer.unref?.();
    }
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
  if (mono - attemptedAt < ROUTE_TABLE_RETRY_MS) return false;
  if (!table || failed || soon) return true;
  return mono - checkedAt >= ROUTE_TABLE_CHECK_MS;
}

async function download(mono) {
  attemptedAt = mono;
  // The attempt is dated in /data before the request: a restart loop never
  // asks the archive more than once an hour. A slow /data holds the request
  // 2 s at most.
  let timer;
  await Promise.race([save(), new Promise((resolve) => (timer = setTimeout(resolve, 2_000)))]);
  clearTimeout(timer);
  if (stopped) return null;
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
      if (stopped) return;
      failed = false;
      checkedAt = clock.monotonic();
      if (next) {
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
  loadTimer = null;
  tickTimer = null;
  let timer;
  await Promise.race([
    saveQueue,
    new Promise((resolve) => {
      timer = setTimeout(resolve, maxWaitMs);
    }),
  ]);
  clearTimeout(timer);
}
