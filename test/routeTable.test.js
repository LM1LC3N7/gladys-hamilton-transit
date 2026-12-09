// -----------------------------------------------------------------------------
// src/api/routeTable.js: the HSR route table of the day, read from the static
// GTFS archive (the HSR renumbers its route_ids and trip_ids at every service
// change), its copy in /data, and the pace of its requests.
// -----------------------------------------------------------------------------

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import {
  hasRouteTable,
  loadRouteTable,
  MAX_ARCHIVE_BYTES,
  noteRouteId,
  refreshRouteTable,
  resetRouteTable,
  ROUTE_TABLE_CHECK_MS,
  ROUTE_TABLE_RETRY_MS,
  routeOfTrip,
  runtimeRouteLabel,
  setRouteTableClock,
  setRouteTableDir,
  startRouteTable,
  stopRouteTable,
  tableFromArchive,
} from '../src/api/routeTable.js';
import { routeLabel } from '../src/api/stops.js';
import { parseAlerts } from '../src/api/lines.js';
import { decodeAlerts } from '../src/api/gtfsRealtime.js';
import { departuresFromFeed } from '../src/api/realtime.js';
import { zipEntries, ZipError } from '../src/api/gtfsZip.js';
import { clearPauses } from '../src/api/http.js';
import { NETWORK } from '../src/network.js';
import { restoreFetch, stubFetch } from './helpers/stubFetch.js';
import { alertsFeed } from './helpers/fixtures.js';
import { gtfsArchive, makeZip } from './helpers/zip.js';

const ARCHIVE = new URL(NETWORK.gtfs.url).pathname;
const silentWarn = console.warn;

let clock;
let dir;

beforeEach(async () => {
  await resetRouteTable();
  clearPauses();
  clock = { mono: 1_000_000, wall: Date.UTC(2026, 11, 9, 12) };
  setRouteTableClock({ now: () => clock.wall, monotonic: () => clock.mono });
  dir = await mkdtemp(join(tmpdir(), 'hsr-routes-'));
  setRouteTableDir(dir);
});

afterEach(async () => {
  await stopRouteTable(100);
  await resetRouteTable();
  restoreFetch();
  console.warn = silentWarn;
  await rm(dir, { recursive: true, force: true });
});

const advance = (ms) => {
  clock.mono += ms;
  clock.wall += ms;
};

const ok = (zip = gtfsArchive(), headers = {}) => ({
  status: 200,
  body: new Uint8Array(zip),
  headers: { etag: '"v1"', 'last-modified': 'Fri, 02 Oct 2026 13:47:12 GMT', ...headers },
});

test('the archive gives the label of each route_id and the route of each trip', () => {
  const table = tableFromArchive(
    gtfsArchive({
      trips: [
        ['T-1', '9001'],
        ['T-x', 'unknown'],
      ],
    }),
  );
  assert.equal(table.routes.get('9001'), '1');
  assert.equal(table.routes.get('9002'), '10');
  assert.equal(table.trips.get('T-1'), '9001');
  // A trip of a route the archive does not list is dropped.
  assert.equal(table.trips.has('T-x'), false);
  assert.equal(table.feedVersion, '2027 Winter');
  assert.throws(() => tableFromArchive(makeZip({ 'stops.txt': 'stop_id\n1\n' })), /routes\.txt/);
});

test('started on an empty /data: read once, labels and trips of the day, saved', async () => {
  const calls = stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  assert.equal(calls.length, 1);
  assert.match(calls[0].headers['User-Agent'], /^gladys-hamilton-transit\//);
  assert.equal(calls[0].headers['If-None-Match'], undefined);
  assert.equal(hasRouteTable(), true);
  // The table of the day wins over the shipped one.
  assert.equal(runtimeRouteLabel('9002'), '10');
  assert.equal(routeLabel('9002'), '10');
  assert.equal(routeLabel('5829'), '10');
  assert.equal(routeOfTrip('T-10'), '9002');
  const saved = JSON.parse(await readFile(join(dir, 'route-table.json'), 'utf8'));
  assert.equal(saved.table.routes['9003'], '20');
  assert.deepEqual(saved.table.trips['9001'], ['T-1']);
  assert.equal(saved.attemptedAt, clock.wall);
  assert.equal(saved.table.etag, '"v1"');
});

test('checked once a day at most, conditionally; a 304 keeps the table', async () => {
  const calls = stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  advance(ROUTE_TABLE_CHECK_MS - 60_000);
  await refreshRouteTable();
  assert.equal(calls.length, 1);
  advance(60_000);
  stubFetch({ [ARCHIVE]: { status: 304, body: '' } });
  const again = stubFetch({ [ARCHIVE]: { status: 304, body: '' } });
  await refreshRouteTable();
  assert.equal(again.length, 1);
  assert.equal(again[0].headers['If-None-Match'], '"v1"');
  assert.equal(again[0].headers['If-Modified-Since'], 'Fri, 02 Oct 2026 13:47:12 GMT');
  assert.equal(runtimeRouteLabel('9002'), '10');
  // The 304 counts as a check: nothing for another day.
  advance(ROUTE_TABLE_CHECK_MS - 1);
  await refreshRouteTable();
  assert.equal(again.length, 1);
});

test('a failure is tried again an hour later, never sooner; the shipped table stands in', async () => {
  console.warn = () => {};
  const calls = stubFetch({ [ARCHIVE]: { status: 404, body: '<html>gone</html>' } });
  await startRouteTable();
  assert.equal(calls.length, 1);
  assert.equal(hasRouteTable(), false);
  assert.equal(routeLabel('5829'), '10');
  advance(ROUTE_TABLE_RETRY_MS - 1);
  await refreshRouteTable();
  noteRouteId('424242');
  await refreshRouteTable({ soon: true });
  assert.equal(calls.length, 1);
  advance(1);
  const next = stubFetch({ [ARCHIVE]: ok() });
  await refreshRouteTable();
  assert.equal(next.length, 1);
  assert.equal(routeLabel('9001'), '1');
});

test('a route_id no table knows asks the archive early, an hour after the last try at most', async () => {
  const calls = stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  // A known route asks nothing.
  noteRouteId('9002');
  await refreshRouteTable();
  assert.equal(calls.length, 1);
  advance(ROUTE_TABLE_RETRY_MS - 1);
  noteRouteId('424242');
  await refreshRouteTable({ soon: true });
  assert.equal(calls.length, 1);
  advance(1);
  const next = stubFetch({
    [ARCHIVE]: ok(
      gtfsArchive({
        routes: [
          ['424242', '10'],
          ['424243', '20'],
        ],
        trips: [],
      }),
      { etag: '"v2"' },
    ),
  });
  noteRouteId('424242');
  await refreshRouteTable({ soon: true });
  assert.equal(next.length, 1);
  assert.equal(runtimeRouteLabel('424242'), '10');
  // The table of the previous service change is gone whole.
  assert.equal(runtimeRouteLabel('9002'), null);
});

test('a restart reads /data: no request for a table checked today, nor within an hour of a try', async () => {
  stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  await stopRouteTable();
  await resetRouteTable();
  setRouteTableClock({ now: () => clock.wall, monotonic: () => clock.mono });
  advance(2 * 60 * 60_000);
  const calls = stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  assert.equal(calls.length, 0);
  assert.equal(runtimeRouteLabel('9002'), '10');
  assert.equal(routeOfTrip('T-1'), '9001');

  // A run whose try failed: the next run waits for the hour too.
  console.warn = () => {};
  await stopRouteTable();
  await resetRouteTable();
  await rm(join(dir, 'route-table.json'));
  setRouteTableClock({ now: () => clock.wall, monotonic: () => clock.mono });
  const failing = stubFetch({ [ARCHIVE]: { status: 503, body: '' } });
  await startRouteTable();
  assert.equal(failing.length, 1);
  await stopRouteTable();
  await resetRouteTable();
  clearPauses();
  setRouteTableClock({ now: () => clock.wall, monotonic: () => clock.mono });
  advance(10 * 60_000);
  const after = stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  assert.equal(after.length, 0);
});

test('/data truncated, a folder, too big, or dated in the future: ignored, no crash', async () => {
  console.warn = () => {};
  const file = join(dir, 'route-table.json');
  for (const bad of [
    '{"version":1,"table":{"rou',
    JSON.stringify({ table: { routes: { 1: '' } } }),
  ]) {
    await writeFile(file, bad);
    await loadRouteTable();
    assert.equal(hasRouteTable(), false);
  }
  await writeFile(file, ' '.repeat(4 * 1024 * 1024 + 1));
  await loadRouteTable();
  assert.equal(hasRouteTable(), false);
  await rm(file);
  await mkdir(file);
  await loadRouteTable();
  assert.equal(hasRouteTable(), false);
  await rm(file, { recursive: true });
  // An attempt dated after now (a clock set back) does not hold the read.
  await writeFile(file, JSON.stringify({ version: 1, attemptedAt: clock.wall + 3_600_000 }));
  const calls = stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  assert.equal(calls.length, 1);
});

test('an archive too big or broken is refused, and tried again an hour later', async () => {
  console.warn = () => {};
  // A valid archive announced too big: refused before it is read.
  const calls = stubFetch({
    [ARCHIVE]: {
      status: 200,
      body: new Uint8Array(gtfsArchive()),
      headers: { 'content-length': String(MAX_ARCHIVE_BYTES + 1) },
    },
  });
  await startRouteTable();
  assert.equal(calls.length, 1);
  assert.equal(hasRouteTable(), false);
  advance(ROUTE_TABLE_RETRY_MS);
  const broken = stubFetch({ [ARCHIVE]: ok(Buffer.from('not a zip at all, sorry')) });
  await refreshRouteTable();
  assert.equal(broken.length, 1);
  assert.equal(hasRouteTable(), false);
});

test('a stop during the save of the attempt: the archive is not asked', async () => {
  console.warn = () => {};
  const calls = stubFetch({ [ARCHIVE]: { status: 404, body: '' } });
  await startRouteTable();
  assert.equal(calls.length, 1);
  advance(ROUTE_TABLE_RETRY_MS);
  const pending = refreshRouteTable();
  await stopRouteTable();
  await pending;
  assert.equal(calls.length, 1);
});

test('stopped: nothing is asked any more, and the stop never waits without end', async () => {
  const calls = stubFetch({ [ARCHIVE]: ok() });
  await stopRouteTable(50);
  noteRouteId('424242');
  await refreshRouteTable({ soon: true });
  assert.equal(calls.length, 0);
});

test('a trip without its route_id gets it from the table; the label is the one of the day', async () => {
  stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  const now = 1_800_000_000;
  const board = departuresFromFeed(
    {
      stopTimes: [
        { stopId: '1943', tripId: 'T-10', departure: { time: now + 120 } },
        { stopId: '1943', tripId: 'T-1', routeId: '9001', departure: { time: now + 300 } },
      ],
    },
    { id: '2741', routes: [] },
    now,
  );
  assert.deepEqual(
    board.map((departure) => departure.route),
    ['10', '1'],
  );
});

test('the line status reads the route_ids of the day', async () => {
  stubFetch({ [ARCHIVE]: ok() });
  await startRouteTable();
  const status = parseAlerts(
    decodeAlerts(
      alertsFeed([
        {
          effect: 1,
          informedEntities: [{ routeId: '9002' }],
          headerText: [{ text: 'No B-Line service', language: 'en' }],
        },
      ]),
    ),
    { language: 'en', now: Date.now() },
  );
  assert.deepEqual(
    status.lines.map((line) => [line.id, line.status]),
    [
      ['b_line', 'disrupted'],
      ['a_line', 'normal'],
    ],
  );
});

test('the ZIP reader refuses offsets out of bounds and files inflating past the bound', () => {
  const zip = makeZip({ 'routes.txt': 'route_id\n1\n' });
  // The central directory points past the end.
  const lying = Buffer.from(zip);
  lying.writeUInt32LE(zip.length + 100, zip.length - 6);
  assert.throws(() => zipEntries(lying), ZipError);
  // A local offset past the end, read on demand.
  const far = Buffer.from(zip);
  const central = far.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  far.writeUInt32LE(0x7fffffff, central + 42);
  assert.throws(() => zipEntries(far).get('routes.txt')(), ZipError);
  // A small deflated file of 2 MB of zeros, bounded at 1 MB.
  const bomb = makeZip({ 'trips.txt': '0'.repeat(2 * 1024 * 1024) });
  assert.throws(
    () => zipEntries(bomb, { maxInflatedBytes: 1024 * 1024 }).get('trips.txt')(),
    ZipError,
  );
  assert.ok(deflateRawSync(Buffer.alloc(10)).length > 0);
});
