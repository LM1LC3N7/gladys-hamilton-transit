// -----------------------------------------------------------------------------
// Regenerate gtfs/stops.json and gtfs/routes.json from the operator's static
// GTFS (`npm run update-stops`).
//
// Why a table shipped with the image rather than a lookup at run time: the
// number riders know is the stop CODE written on the sign ("Stop #50040"),
// while every feed — the real-time one, Transitous — speaks GTFS stop_id, an
// internal number. Nothing keyless answers "which stop_id is code 50040", and
// the static GTFS is a 16 to 70 MB archive: too much to download in a 256 MB
// container to read a 2 MB file out of it. The table also makes the stop
// search and the "near my home" suggestions instant and free of any request.
//
// Run this script before a release when the operator adds stops (a code missing
// from the table is reported to the user as unknown). The key of a stop is the id
// of the devices of the users: a stop already in the table keeps it, whatever the
// operator does of its code (the HSR gave new ones to nearly all its stops in the
// GTFS of 2026-12), and stays when the GTFS has it no more.
//
// No dependency: the archive is read with a minimal ZIP reader (central
// directory + raw inflate, both in node:zlib's reach) and a CSV parser that
// handles the quoted fields of GTFS.
// -----------------------------------------------------------------------------

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { parseCsv, zipEntries } from '../src/api/gtfsZip.js';
import { labelOfRoute } from '../src/api/routeTable.js';
import { NETWORK } from '../src/network.js';
import { USER_AGENT } from '../src/api/http.js';

// The route label riders read: the same rule as the route table of the day.
export { labelOfRoute as routeLabel };
// The archive readers, shared with the run time (src/api/gtfsZip.js).
export { parseCsv, zipEntries };

/**
 * The stop_id behind the one a GTFS made of two services gives a stop whose
 * description changed in between: "1312_merged_2244237" and "1312_merged_2244243"
 * are the 1312 of the real-time feed.
 */
const ownId = (id) => id.replace(/_merged_\d+$/, '');

/**
 * The stop table: one entry per stop code.
 *
 * A code may cover several GTFS stops: the platforms of a station share the
 * station's code at OC Transpo, and a station row (location_type 1) stands
 * for its platforms. `ids` lists every stop_id the real-time feed may use for
 * the code; `query` the ids to ask Transitous (the station when there is
 * one: Transitous answers for a station with the departures of its platforms).
 *
 * The HSR also gives one code to stops that are not one place: in the GTFS of
 * 2026-10, 643 codes are shared by 1,493 stops, most of them hundreds of
 * metres apart on one street (code 2186: Upper Gage at Royalvista, at Rymal,
 * at Sinena). Merging them would show the buses of three stops as one. Such a
 * group (no station, no common parent) is split: each stop gets the key
 * `<code>-<stop_id>` ("2186-2772"), and `shared` lists the keys behind the
 * code, so the code typed alone gets an answer naming them.
 *
 * A 7th element, 1, marks a code whose every stop_id is in `scheduleOnly`:
 * the real-time feed leaves it out, its departures are the timetable.
 *
 * @param {Record<string, string>[]} rows of stops.txt
 * @param {(row: Record<string, string>) => string} stopName
 * @param {Set<string>} [scheduleOnly] stop_ids the real-time feed leaves out
 * @param {{ stops: (string | number | string[])[][], shared: Record<string, string[]> }}
 *   [known] the table as it is: its stops keep their key, found by their stop_ids
 * @returns {{ stops: (string | number | string[])[][], shared: Record<string, string[]> }}
 *   stops: [key, name, lat, lon, ids, query, scheduleOnly?]
 */
export function buildStops(
  rows,
  stopName,
  scheduleOnly = new Set(),
  known = { stops: [], shared: {} },
) {
  const keyOf = new Map(
    known.stops.flatMap(([key, , , , ids]) => ids.map((id) => [ownId(id), key])),
  );
  const knownRows = new Map(known.stops.map(([key]) => [key, []]));
  const byCode = new Map();
  const children = new Map();
  for (const row of rows) {
    const key = keyOf.get(ownId(row.stop_id));
    if (key !== undefined) {
      knownRows.get(key).push(row);
      continue;
    }
    // A station stands for its platforms (location_type 0), not for its
    // entrances (2): only a platform has departures.
    if (row.parent_station && ['', '0'].includes(row.location_type ?? '')) {
      const list = children.get(row.parent_station) ?? [];
      list.push(row.stop_id);
      children.set(row.parent_station, list);
    }
    // Entrances, generic nodes and boarding areas have no departures.
    if (!row.stop_code || !['', '0', '1'].includes(row.location_type ?? '')) continue;
    const list = byCode.get(row.stop_code) ?? [];
    list.push(row);
    byCode.set(row.stop_code, list);
  }
  const stops = [];
  const shared = Object.fromEntries(
    Object.entries(known.shared).map(([code, keys]) => [code, [...keys]]),
  );
  const entryOf = (key, group, station) => {
    const main = station ?? group[0];
    const ids = new Set(group.map((row) => row.stop_id));
    if (station) {
      for (const child of children.get(station.stop_id) ?? []) ids.add(child);
    }
    const parents = new Set(group.map((row) => row.parent_station || row.stop_id));
    const query = station
      ? [station.stop_id]
      : parents.size === 1 && group.length > 1
        ? [...parents]
        : group.map((row) => row.stop_id);
    const entry = [
      key,
      stopName(main),
      Number(Number(main.stop_lat).toFixed(6)),
      Number(Number(main.stop_lon).toFixed(6)),
      [...ids],
      query,
    ];
    if ([...ids].every((id) => scheduleOnly.has(id))) entry.push(1);
    return entry;
  };
  for (const old of known.stops) {
    const [key, , , , ids, query] = old;
    const found = knownRows.get(key);
    if (found.length === 0) {
      stops.push(old);
      continue;
    }
    // The description the key comes from, when the GTFS has several.
    const main = found.find((row) => key.split('-')[0] === row.stop_code) ?? found[0];
    const given = found.map((row) => row.stop_id);
    const entry = entryOf(key, [main], undefined);
    // The feed says "1312", Transitous one or the other of the merged ids, whichever
    // is asked.
    entry[4] = [...new Set([...ids.filter((id) => id === ownId(id)), ...given])];
    entry[5] = query.every((id) => given.includes(id)) ? query : [main.stop_id];
    stops.push(entry);
  }
  for (const [code, group] of byCode) {
    const station = group.find((row) => row.location_type === '1');
    const parents = new Set(group.map((row) => row.parent_station));
    const oneParent = parents.size === 1 && !parents.has('');
    // A code of the table is not given to another stop.
    const taken = knownRows.has(code) || Object.hasOwn(shared, code);
    if (!taken && (group.length === 1 || station || oneParent)) {
      stops.push(entryOf(code, group, station));
      continue;
    }
    shared[code] ??= [];
    for (const row of group) {
      const key = `${code}-${row.stop_id}`;
      shared[code].push(key);
      stops.push(entryOf(key, [row], undefined));
    }
  }
  const byKey = (a, b) => a.localeCompare(b, 'en', { numeric: true });
  return {
    stops: stops.sort((a, b) => byKey(a[0], b[0])),
    shared: Object.fromEntries(Object.entries(shared).sort(([a], [b]) => byKey(a, b))),
  };
}

/**
 * The route table: route_id → label, plus the short name → label when no
 * route_id takes it. Calgary Transit versions its route_ids ("201-20786",
 * "201-20801" are the Red Line of two service periods) while its real-time
 * feeds name the route by its short name ("201").
 * @param {Record<string, string>[]} rows routes.txt
 * @returns {Record<string, string>}
 */
export function buildRoutes(rows) {
  const routes = new Map(rows.map((route) => [route.route_id, labelOfRoute(route)]));
  for (const route of rows) {
    const short = route.route_short_name ?? '';
    if (short && !routes.has(short)) routes.set(short, labelOfRoute(route));
  }
  return Object.fromEntries(
    [...routes].sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true })),
  );
}

/**
 * The stop_ids served by the trips of some routes. stop_times.txt is the big
 * file of a GTFS (200 MB at the TTC): it is scanned line by line rather than
 * parsed into objects, which would take gigabytes. Its fields are never
 * quoted in practice; a quoted line would only be missed, not misread.
 *
 * @param {string} trips the text of trips.txt
 * @param {string} stopTimes the text of stop_times.txt
 * @param {string[]} routeIds
 * @returns {Set<string>}
 */
export function stopsServedOnlyBy(trips, stopTimes, routeIds) {
  const routes = new Set(routeIds);
  const tripRoute = new Map(parseCsv(trips).map((trip) => [trip.trip_id, trip.route_id]));
  const lines = stopTimes.replace(/^\uFEFF/, '').split(/\r?\n/);
  const header = lines[0].split(',').map((key) => key.trim());
  const tripColumn = header.indexOf('trip_id');
  const stopColumn = header.indexOf('stop_id');
  const inside = new Set();
  const outside = new Set();
  for (let i = 1; i < lines.length; i += 1) {
    if (!lines[i]) continue;
    const fields = lines[i].split(',');
    const stop = fields[stopColumn];
    (routes.has(tripRoute.get(fields[tripColumn])) ? inside : outside).add(stop);
  }
  return new Set([...inside].filter((stop) => !outside.has(stop)));
}

async function main() {
  const { url, stopName } = NETWORK.gtfs;
  console.log(`Downloading ${url}…`);
  const response = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
  const entries = zipEntries(Buffer.from(await response.arrayBuffer()));
  const read = (name) => {
    const entry = entries.get(name);
    if (!entry) throw new Error(`${name} missing from the archive`);
    return parseCsv(entry().toString('utf8'));
  };

  const generated = new Date().toISOString().slice(0, 10);
  // stop_times.txt is only read when it is needed: the one of the HSR is past what
  // the ZIP reader takes.
  const scheduleOnly = NETWORK.gtfs.scheduleOnlyRoutes?.length
    ? stopsServedOnlyBy(
        entries.get('trips.txt')().toString('utf8'),
        entries.get('stop_times.txt')().toString('utf8'),
        NETWORK.gtfs.scheduleOnlyRoutes,
      )
    : new Set();
  // A regional feed (ETS) also lists the stops of its neighbours: only the
  // operator's own are kept.
  const keepStop = NETWORK.gtfs.keepStop ?? (() => true);
  const table = 'gtfs/stops.json';
  const known = existsSync(table) ? JSON.parse(readFileSync(table, 'utf8')) : undefined;
  const rows = read('stops.txt').filter(keepStop);
  const { stops, shared } = buildStops(rows, stopName, scheduleOnly, known);
  const routes = buildRoutes(read('routes.txt'));

  mkdirSync('gtfs', { recursive: true });
  // One stop per line: the diff of a regeneration then reads stop by stop.
  writeFileSync(
    table,
    `{"generated":"${generated}","source":${JSON.stringify(url)},"stops":[\n` +
      stops.map((stop) => JSON.stringify(stop)).join(',\n') +
      `\n],"shared":${JSON.stringify(shared)}}\n`,
  );
  writeFileSync(
    'gtfs/routes.json',
    `${JSON.stringify({ generated, source: url, routes }, null, 1)}\n`,
  );
  const inGtfs = new Set(rows.map((row) => row.stop_id));
  const gone = stops.filter(([, , , , ids]) => !ids.some((id) => inGtfs.has(id)));
  if (gone.length > 0) {
    console.log(`Kept, though not in the GTFS any more: ${gone.map(([key]) => key).join(', ')}`);
  }
  console.log(
    `${stops.length} stops (${Object.keys(shared).length} codes shared by several stops, ` +
      `${stops.filter((stop) => stop[6]).length} timetable only), ` +
      `${Object.keys(routes).length} routes written to gtfs/`,
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
