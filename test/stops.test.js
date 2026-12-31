// -----------------------------------------------------------------------------
// The stop table (gtfs/) and the script that generates it.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import {
  fold,
  normalizeRoute,
  routeLabel,
  searchStops,
  sharedStops,
  stopByCode,
  stopsNear,
} from '../src/api/stops.js';
import {
  buildRoutes,
  buildStops,
  parseCsv,
  routeLabel as gtfsRouteLabel,
  zipEntries,
} from '../scripts/update-stops.mjs';
import { NETWORK, tidyName } from '../src/network.js';

test('a stop code gives its name, its position and its GTFS stop_ids', () => {
  const stop = stopByCode('2741');
  assert.equal(stop.name, 'King at Sherman');
  // The HSR stop code is not the stop_id the feeds use.
  assert.deepEqual(stop.ids, ['1943']);
  assert.deepEqual(stop.query, ['1943']);
  assert.equal(stop.scheduleOnly, false);
  assert.equal(stopByCode('00000'), null);
});

test('a code the HSR gives to several stops apart is split, each stop with its own key', () => {
  // Code 2186: three stops on Upper Gage, hundreds of metres apart.
  assert.equal(stopByCode('2186'), null);
  assert.deepEqual(
    sharedStops('2186').map((stop) => [stop.code, stop.name, stop.ids]),
    [
      ['2186-2771', 'Upper Gage at Royalvista', ['2771']],
      ['2186-2772', 'Upper Gage at Rymal', ['2772']],
      ['2186-2776', 'Upper Gage at Sinena', ['2776']],
    ],
  );
  assert.equal(stopByCode('2186-2772').name, 'Upper Gage at Rymal');
  assert.deepEqual(sharedStops('2741'), []);
  // The code typed in the search answers with each of its stops.
  assert.deepEqual(
    searchStops('2186')
      .slice(0, 3)
      .map((stop) => stop.code),
    ['2186-2771', '2186-2772', '2186-2776'],
  );
});

test('route ids become the labels riders use', () => {
  // The shipped table (gtfs/routes.json): the short name without its zeros.
  assert.equal(routeLabel('5828'), '1');
  assert.equal(routeLabel('5829'), '10');
  assert.equal(routeLabel('5823'), 'X IND');
  // The short names map too, with their zeros.
  assert.equal(routeLabel('01'), '1');
  assert.equal(routeLabel('nope'), null);
  assert.equal(normalizeRoute(' 01 '), '1');
  assert.equal(normalizeRoute('0'), '0');
  assert.equal(normalizeRoute('x ind'), 'X IND');
});

test('a route id of the feed is looked up in the table only', () => {
  assert.equal(routeLabel('constructor'), null);
  assert.equal(routeLabel('toString'), null);
});

test('what a sister network says of its routes', (t) => {
  const own = { routeLabel: NETWORK.routeLabel, keepRouteZeros: NETWORK.keepRouteZeros };
  t.after(() => Object.assign(NETWORK, own));
  // Hamilton, Guelph: the table of the day first, then the one shipped.
  NETWORK.routeLabel = (id) => (id === '5829' ? 'new' : null);
  assert.deepEqual(['5829', '5828', 'nope'].map(routeLabel), ['new', '1', null]);
  // Rome: "05" and "5" are two lines.
  NETWORK.keepRouteZeros = true;
  assert.equal(normalizeRoute(' 05b '), '05B');
});

test('the stops near a point come closest first, within the radius', () => {
  const near = stopsNear({ lat: 43.251372, lon: -79.838129 }, 150);
  assert.ok(near.length > 1);
  assert.ok(near.every((stop) => stop.distance <= 150));
  assert.deepEqual(
    near.map((stop) => stop.distance),
    [...near.map((stop) => stop.distance)].sort((a, b) => a - b),
  );
  assert.equal(near[0].code, '2741');
});

test('the search matches every word of the query, or the code itself', () => {
  assert.deepEqual(
    // Two stops of a crossing share a name, not a code.
    searchStops('upper gage at rymal')
      .slice(0, 2)
      .map((stop) => stop.code)
      .sort(),
    ['2186-2772', '2193-2773'],
  );
  assert.equal(searchStops('2741')[0].code, '2741');
  assert.deepEqual(searchStops('   '), []);
  assert.equal(fold('Côte-des-Neiges'), 'cote des neiges');
});

test('the feed names, in capitals, read in mixed case; acronyms stay', () => {
  assert.equal(tidyName('ABERDEEN at CHEDOKE'), 'Aberdeen at Chedoke');
  assert.equal(tidyName('EASTGATE TERMINAL PLATFORM 2'), 'Eastgate Terminal Platform 2');
  assert.equal(tidyName('RYMAL at WEST 5TH'), 'Rymal at West 5th');
  assert.equal(tidyName('HAMILTON GO CENTRE PLATFORM 17'), 'Hamilton GO Centre Platform 17');
  assert.equal(tidyName('MACNAB at DUKE'), 'MacNab at Duke');
  assert.equal(tidyName('MCMASTER UNIVERSITY'), 'McMaster University');
  assert.equal(tidyName("KING at O'NEIL"), "King at O'Neil");
  // A name already in mixed case is the operator's choice.
  assert.equal(tidyName('MacNab Transit Terminal'), 'MacNab Transit Terminal');
  assert.equal(stopByCode('1077').name, 'Hamilton GO Centre Platform 17');
  assert.equal(gtfsRouteLabel({ route_id: '5829', route_short_name: '10' }), '10');
  assert.equal(gtfsRouteLabel({ route_id: '5828', route_short_name: '01' }), '1');
});

test('the CSV parser handles quotes, commas in fields and a byte order mark', () => {
  const rows = parseCsv('﻿stop_id,stop_name\r\n1,"Main St, ""North"""\n2,Plain\n');
  assert.deepEqual(
    rows.map((row) => ({ ...row })),
    [
      { stop_id: '1', stop_name: 'Main St, "North"' },
      { stop_id: '2', stop_name: 'Plain' },
    ],
  );
  // A column named __proto__ stays data: no prototype is touched.
  const [row] = parseCsv('__proto__,x\n{},1\n');
  assert.equal(row['__proto__'], '{}');
  assert.equal({}.x, undefined);
});

test('the stop table groups the platforms of a station under its code, splits a shared code', () => {
  const rows = parseCsv(
    [
      'stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type,parent_station',
      'S,3009,RIDEAU,45.4262,-75.6917,1,',
      'A,3009,RIDEAU A,45.4261,-75.6916,0,S',
      'B,3009,RIDEAU B,45.4263,-75.6918,0,S',
      'E,,RIDEAU ENTRANCE,45.4263,-75.6918,2,S',
      'P,4000,PLATFORM 1,45.1,-75.1,0,T',
      'Q,4000,PLATFORM 2,45.1,-75.1,0,T',
      'X,0513,WOODROFFE / STRANDHERD,45.27,-75.75,0,',
      'Y,0513,STRANDHERD / WOODROFFE,45.28,-75.75,0,',
      'Z,,NO CODE,45,-75,0,',
    ].join('\n'),
  );
  const { stops, shared } = buildStops(rows, (row) => row.stop_name);
  assert.deepEqual(stops, [
    ['0513-X', 'WOODROFFE / STRANDHERD', 45.27, -75.75, ['X'], ['X']],
    ['0513-Y', 'STRANDHERD / WOODROFFE', 45.28, -75.75, ['Y'], ['Y']],
    ['3009', 'RIDEAU', 45.4262, -75.6917, ['S', 'A', 'B'], ['S']],
    // The platforms of one parent keep their shared code.
    ['4000', 'PLATFORM 1', 45.1, -75.1, ['P', 'Q'], ['T']],
  ]);
  assert.deepEqual(shared, { '0513': ['0513-X', '0513-Y'] });
  assert.equal(gtfsRouteLabel({ route_id: '1', route_short_name: '099' }), '99');
  // A network renumbering its route_ids: the short name maps too.
  assert.deepEqual(
    buildRoutes([
      { route_id: '5828', route_short_name: '01' },
      { route_id: '5219', route_short_name: '01' },
      { route_id: '7', route_short_name: '7' },
    ]),
    { 7: '7', '01': '1', 5219: '1', 5828: '1' },
  );
  assert.equal(
    gtfsRouteLabel({ route_id: '2', route_short_name: '', route_long_name: 'Expo Line' }),
    'Expo Line',
  );
});

test('the ZIP reader finds a deflated file in an archive', () => {
  const name = Buffer.from('stops.txt');
  const content = Buffer.from('stop_id\n1\n');
  const data = deflateRawSync(content);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(content.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(0, 42);
  const centralOffset = local.length + name.length + data.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(centralOffset, 16);
  const zip = Buffer.concat([local, name, data, central, name, end]);
  const entries = zipEntries(zip);
  assert.equal(entries.get('stops.txt')().toString(), 'stop_id\n1\n');
  assert.throws(() => zipEntries(Buffer.alloc(40)), /Not a ZIP/);
});
