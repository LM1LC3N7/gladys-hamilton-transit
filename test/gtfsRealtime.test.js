// -----------------------------------------------------------------------------
// The hand-written GTFS-Realtime decoder (src/api/gtfsRealtime.js): trip
// updates and service alerts.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALERT_EFFECT,
  decodeAlerts,
  decodeAlertsJson,
  MAX_JSON_ALERTS,
  decodeTripUpdates,
  GtfsRealtimeDecodeError,
  STOP_SCHEDULE_RELATIONSHIP,
  TRIP_SCHEDULE_RELATIONSHIP,
} from '../src/api/gtfsRealtime.js';
import { encodeFeed } from './helpers/gtfsRealtimeEncoder.js';

const NOW = 1_760_100_000;

test('decodes the header timestamp and the stop times of the watched stops only', () => {
  const feed = encodeFeed({
    timestamp: NOW,
    entities: [
      {
        id: 'a',
        tripUpdate: {
          trip: { tripId: 'T1', routeId: '24', directionId: 1, startDate: '20261010' },
          stopTimeUpdates: [
            { stopSequence: 3, stopId: '52743', arrival: { time: NOW + 300, delay: 60 } },
            { stopSequence: 4, stopId: '99999', arrival: { time: NOW + 400 } },
          ],
        },
      },
    ],
  });

  const decoded = decodeTripUpdates(feed, ['52743']);

  assert.equal(decoded.timestamp, NOW);
  assert.deepEqual(decoded.stopTimes, [
    {
      stopId: '52743',
      routeId: '24',
      tripId: 'T1',
      startDate: '20261010',
      startTime: undefined,
      lastListed: false,
      headsign: undefined,
      directionId: 1,
      tripScheduleRelationship: TRIP_SCHEDULE_RELATIONSHIP.SCHEDULED,
      scheduleRelationship: STOP_SCHEDULE_RELATIONSHIP.SCHEDULED,
      stopSequence: 3,
      arrival: { time: NOW + 300, delay: 60 },
      departure: undefined,
    },
  ]);
});

test('reads a negative delay (a bus running early) as a negative number', () => {
  const feed = encodeFeed({
    entities: [
      {
        tripUpdate: {
          trip: { tripId: 'T1', routeId: '24' },
          stopTimeUpdates: [{ stopId: '52743', departure: { time: NOW, delay: -45 } }],
        },
      },
    ],
  });
  assert.equal(decodeTripUpdates(feed, ['52743']).stopTimes[0].departure.delay, -45);
});

test('pairs the trip with its stop times when the trip comes last on the wire', () => {
  const feed = encodeFeed({
    entities: [
      {
        tripLast: true,
        tripUpdate: {
          trip: { tripId: 'T9', routeId: '747', scheduleRelationship: 3 },
          stopTimeUpdates: [{ stopId: '52743', arrival: { time: NOW } }],
        },
      },
    ],
  });
  const [stopTime] = decodeTripUpdates(feed, ['52743']).stopTimes;
  assert.equal(stopTime.routeId, '747');
  assert.equal(stopTime.tripScheduleRelationship, TRIP_SCHEDULE_RELATIONSHIP.CANCELED);
});

test('skips the fields it does not read and the deleted entities', () => {
  const feed = encodeFeed({
    entities: [
      { id: 'vehicle-only', vehicle: { timestamp: NOW } },
      {
        id: 'deleted',
        isDeleted: true,
        tripUpdate: { trip: { tripId: 'gone' }, stopTimeUpdates: [{ stopId: '52743' }] },
      },
      {
        id: 'kept',
        vehicle: { timestamp: NOW },
        tripUpdate: {
          trip: { tripId: 'T2', routeId: '51' },
          stopTimeUpdates: [{ stopId: '52743', scheduleRelationship: 1, arrival: { time: NOW } }],
        },
      },
    ],
  });
  const { stopTimes } = decodeTripUpdates(feed, ['52743']);
  assert.equal(stopTimes.length, 1);
  assert.equal(stopTimes[0].tripId, 'T2');
  assert.equal(stopTimes[0].scheduleRelationship, STOP_SCHEDULE_RELATIONSHIP.SKIPPED);
});

test('an empty watch list still walks the feed', () => {
  const feed = encodeFeed({ timestamp: NOW, entities: [{ tripUpdate: { trip: {} } }] });
  assert.deepEqual(decodeTripUpdates(feed, []), {
    timestamp: NOW,
    tripCount: 1,
    stopTimes: [],
    runs: [],
  });
});

test('a truncated payload is reported as a malformed feed', () => {
  const feed = encodeFeed({
    timestamp: NOW,
    entities: [{ tripUpdate: { trip: { tripId: 'T1' }, stopTimeUpdates: [{ stopId: '1' }] } }],
  });
  assert.throws(
    () => decodeTripUpdates(feed.subarray(0, feed.length - 3), ['1']),
    GtfsRealtimeDecodeError,
  );
  // An HTML error page served with a 200 is not a feed either.
  assert.throws(
    () => decodeTripUpdates(new TextEncoder().encode('<html>Maintenance</html>'), ['1']),
    GtfsRealtimeDecodeError,
  );
});

test('decodes a network-sized feed without building the stop times it does not keep', () => {
  // 3,000 trips of 40 stops: the order of magnitude of a large bus network.
  const entities = Array.from({ length: 3000 }, (_, trip) => ({
    id: `e${trip}`,
    tripUpdate: {
      trip: { tripId: `T${trip}`, routeId: String(trip % 200) },
      stopTimeUpdates: Array.from({ length: 40 }, (__, stop) => ({
        stopSequence: stop,
        stopId: String(50000 + ((trip + stop) % 9000)),
        arrival: { time: NOW + stop * 60 },
      })),
    },
  }));
  const feed = encodeFeed({ timestamp: NOW, entities });
  const { stopTimes } = decodeTripUpdates(feed, ['50042']);
  assert.ok(stopTimes.length > 0);
  assert.ok(stopTimes.every((stopTime) => stopTime.stopId === '50042'));
});

// --- Service alerts ------------------------------------------------------------

test('decodes the alerts: periods, entities, effect, severity and translated texts', () => {
  const feed = encodeFeed({
    timestamp: NOW,
    entities: [
      {
        id: 'a1',
        alert: {
          activePeriods: [{ start: NOW - 60, end: NOW + 3600 }, { start: NOW + 7200 }],
          informedEntities: [
            { agencyId: 'TL', routeId: '30053' },
            { routeType: 1, stopId: '8039' },
          ],
          cause: 3,
          effect: 1,
          severity: 4,
          headerText: [
            { text: 'Expo Line disruption', language: 'en' },
            { text: 'Perturbation', language: 'fr' },
          ],
          descriptionText: [{ text: 'Shuttle buses' }],
        },
      },
      // A trip update in the same feed is skipped by the alerts decoder.
      { tripUpdate: { trip: { tripId: 'T1' }, stopTimeUpdates: [{ stopId: '1' }] } },
      { id: 'gone', isDeleted: true, alert: { effect: 1 } },
    ],
  });

  const decoded = decodeAlerts(feed);
  assert.equal(decoded.timestamp, NOW);
  assert.deepEqual(decoded.alerts, [
    {
      id: 'a1',
      activePeriods: [{ start: NOW - 60, end: NOW + 3600 }, { start: NOW + 7200 }],
      informedEntities: [
        { agencyId: 'TL', routeId: '30053' },
        { routeType: 1, stopId: '8039' },
      ],
      cause: 3,
      effect: ALERT_EFFECT.NO_SERVICE,
      severity: 4,
      headerText: [
        { text: 'Expo Line disruption', language: 'en' },
        { text: 'Perturbation', language: 'fr' },
      ],
      descriptionText: [{ text: 'Shuttle buses', language: undefined }],
    },
  ]);
});

test('an empty alerts feed decodes to no alert', () => {
  assert.deepEqual(decodeAlerts(encodeFeed({ timestamp: NOW })), { timestamp: NOW, alerts: [] });
});

// --- Alerts served as JSON (a sister, London: Alert/Alerts.json) ------------------------------

/** A JSON alert in the shape London serves, with the fields the integration does not read. */
const jsonEntity = (id, alert, extra = {}) => ({
  id,
  is_deleted: false,
  trip_update: null,
  vehicle: null,
  alert: {
    active_period: [{ start: NOW - 60, end: 32503698000 }],
    informed_entity: [
      { agency_id: '', route_id: '94', route_type: 0, trip: null, stop_id: 'TEGEDUN2' },
    ],
    cause: 10,
    effect: 4,
    url: null,
    header_text: { translation: [{ text: 'DETOUR', language: 'en' }] },
    description_text: { translation: [{ text: 'Route 94 is on detour.\r\n', language: 'en' }] },
    tts_header_text: { translation: [{ text: 'DETOUR', language: 'en' }] },
    severity_level: 3,
    image: null,
    cause_detail: { translation: [{ text: 'Construction', language: 'en' }] },
    ...alert,
  },
  ...extra,
});

test('a JSON alerts feed decodes to the shape of the protobuf one', () => {
  const body = JSON.stringify({
    header: { gtfs_realtime_version: '2.0', incrementality: 0, timestamp: NOW },
    entity: [
      jsonEntity('a1', {}),
      jsonEntity('gone', {}, { is_deleted: true }),
      { id: 'trip', is_deleted: false, trip_update: {}, alert: null },
    ],
  });
  const feed = decodeAlertsJson(new TextEncoder().encode(body));
  assert.equal(feed.timestamp, NOW);
  assert.deepEqual(feed.alerts, [
    {
      id: 'a1',
      activePeriods: [{ start: NOW - 60, end: 32503698000 }],
      // Empty strings are "not set", like an absent protobuf field.
      informedEntities: [{ agencyId: undefined, routeId: '94', stopId: 'TEGEDUN2' }],
      cause: 10,
      effect: 4,
      severity: 3,
      headerText: [{ text: 'DETOUR', language: 'en' }],
      descriptionText: [{ text: 'Route 94 is on detour.\r\n', language: 'en' }],
    },
  ]);
  // camelCase (another JSON export) reads the same.
  const camel = decodeAlertsJson(
    JSON.stringify({
      header: { timestamp: NOW },
      entity: [
        {
          id: 'c',
          alert: {
            informedEntity: [{ routeId: '90' }],
            severityLevel: 4,
            headerText: { translation: [{ text: 'X' }] },
          },
        },
      ],
    }),
  );
  assert.equal(camel.alerts[0].informedEntities[0].routeId, '90');
  assert.equal(camel.alerts[0].severity, 4);
});

test('a JSON alerts feed never reads a string or a fraction as a number', () => {
  const feed = decodeAlertsJson(
    JSON.stringify({
      header: { timestamp: String(NOW) },
      entity: [
        jsonEntity('a', { effect: '1', severity_level: 3.5, active_period: [{ start: '' }] }),
      ],
    }),
  );
  assert.equal(feed.timestamp, undefined);
  assert.equal(feed.alerts[0].effect, undefined);
  assert.equal(feed.alerts[0].severity, undefined);
  assert.deepEqual(feed.alerts[0].activePeriods, [{ start: undefined, end: undefined }]);
});

test('a JSON alerts body that is empty, not JSON or not a feed is refused', () => {
  for (const body of ['', '  \n', '<html>busy</html>', '[]', 'null', '{"entity":{}}']) {
    assert.throws(() => decodeAlertsJson(body), GtfsRealtimeDecodeError, JSON.stringify(body));
  }
  const many = { header: { timestamp: NOW }, entity: Array(MAX_JSON_ALERTS + 1).fill({}) };
  assert.throws(() => decodeAlertsJson(JSON.stringify(many)), /entities/);
});

test('a JSON alerts feed cannot pollute a prototype', () => {
  const body =
    '{"header":{"timestamp":1},"__proto__":{"polluted":1},' +
    '"entity":[{"id":"p","alert":{"__proto__":{"polluted":2},"effect":1,' +
    '"informed_entity":[{"__proto__":{"polluted":3},"route_id":"90"}]}}]}';
  const feed = decodeAlertsJson(body);
  assert.equal({}.polluted, undefined);
  assert.equal(feed.alerts[0].polluted, undefined);
  assert.equal(feed.alerts[0].informedEntities[0].polluted, undefined);
  assert.equal(feed.alerts[0].effect, 1);
});

test('a JSON alert keeps at most 16 translations and 256 entries per list', () => {
  const translation = Array.from({ length: 17 }, (_, index) => ({
    text: `t${index}`,
    language: 'en',
  }));
  const entity = (index) => ({ route_id: String(index) });
  const feed = decodeAlertsJson(
    JSON.stringify({
      header: { timestamp: NOW },
      entity: [
        jsonEntity('big', {
          header_text: { translation },
          informed_entity: Array.from({ length: 257 }, (_, index) => entity(index)),
          active_period: Array.from({ length: 257 }, (_, index) => ({ start: index })),
        }),
      ],
    }),
  );
  const [alert] = feed.alerts;
  assert.equal(alert.headerText.length, 16);
  assert.equal(alert.headerText[15].text, 't15');
  assert.equal(alert.informedEntities.length, 256);
  assert.equal(alert.informedEntities[255].routeId, '255');
  assert.equal(alert.activePeriods.length, 256);
  assert.equal(alert.activePeriods[255].start, 255);
});

test('a negative time is not a time, and a numeric id is read as its text', () => {
  const feed = decodeAlertsJson(
    JSON.stringify({
      header: { timestamp: NOW },
      entity: [
        jsonEntity('n', {
          active_period: [{ start: NOW, end: -1 }],
          informed_entity: [{ route_id: 91, stop_id: 1402, agency_id: 1.5 }],
        }),
      ],
    }),
  );
  assert.deepEqual(feed.alerts[0].activePeriods, [{ start: NOW, end: undefined }]);
  assert.deepEqual(feed.alerts[0].informedEntities, [
    { agencyId: undefined, routeId: '91', stopId: '1402' },
  ]);
});

test('trip_properties: the trip_id of an empty descriptor, the headsign bounded', () => {
  const feed = encodeFeed({
    timestamp: NOW,
    entities: [
      {
        tripUpdate: {
          trip: { tripId: '', routeId: '' },
          tripProperties: { tripId: '4700326', tripHeadsign: `8 ${'X'.repeat(5_000)}` },
          stopTimeUpdates: [{ stopId: '1402', departure: { time: NOW + 60 } }],
        },
        // The properties after the stop times: protobuf does not order fields.
        tripLast: true,
      },
      {
        tripUpdate: {
          trip: { tripId: 'T2', routeId: '1' },
          tripProperties: { tripId: 'OTHER', tripHeadsign: 'TO CIVIC CENTER' },
          stopTimeUpdates: [{ stopId: '1402', departure: { time: NOW + 120 } }],
        },
      },
    ],
  });
  const [twin, named] = decodeTripUpdates(feed, ['1402']).stopTimes;
  assert.equal(twin.tripId, '4700326');
  assert.equal(twin.routeId, undefined);
  assert.equal(twin.headsign.length, 200);
  assert.ok(twin.headsign.startsWith('8 XXX'));
  // The descriptor's trip_id wins over the properties'.
  assert.equal(named.tripId, 'T2');
  assert.equal(named.routeId, '1');
  assert.equal(named.headsign, 'TO CIVIC CENTER');
});

test('a trip on a detour and the next one of its vehicle: one selector, two trips', () => {
  const update = (tripProperties, minutes) => ({
    tripUpdate: {
      trip: { affectedTripId: 'DETOURED' },
      tripProperties,
      stopTimeUpdates: [{ stopId: '1402', departure: { time: NOW + minutes * 60 } }],
    },
  });
  const { stopTimes, runs } = decodeTripUpdates(
    encodeFeed({
      timestamp: NOW,
      entities: [
        update({ tripId: 'DETOURED' }, 1),
        update({ tripId: 'NEXT' }, 30),
        // The selector is all there is.
        update(undefined, 2),
        update({ tripId: '' }, 3),
      ],
    }),
    ['1402'],
  );
  const expected = ['DETOURED', 'NEXT', 'DETOURED', 'DETOURED'];
  assert.deepEqual(
    stopTimes.map(({ tripId }) => tripId),
    expected,
  );
  assert.deepEqual(
    runs.map(({ tripId }) => tripId),
    expected,
  );
});

test('every trip is told with its day, its state and the first stop it still lists', () => {
  const feed = encodeFeed({
    entities: [
      {
        tripUpdate: {
          trip: { tripId: 'A', startDate: '20261010', startTime: '24:05:00' },
          stopTimeUpdates: [
            { stopId: '1' },
            { stopId: '2', departure: { time: NOW + 60, delay: -120 } },
            { stopId: '3', departure: { time: NOW + 600 } },
          ],
        },
      },
      { tripUpdate: { trip: { tripId: 'B', scheduleRelationship: 3 } } },
      { tripUpdate: { trip: { tripId: 'C', scheduleRelationship: 7 } } },
    ],
  });
  assert.deepEqual(decodeTripUpdates(feed, []).runs, [
    {
      tripId: 'A',
      startDate: '20261010',
      startTime: '24:05:00',
      cancelled: false,
      nextScheduled: NOW + 180,
    },
    ...['B', 'C'].map((tripId) => ({
      tripId,
      startDate: undefined,
      startTime: undefined,
      cancelled: true,
      nextScheduled: undefined,
    })),
  ]);
  assert.equal(decodeTripUpdates(feed, []).tripCount, 3);
});

test('a call keeps when its trip started, and whether it is the last one listed', () => {
  const feed = encodeFeed({
    entities: [
      {
        tripUpdate: {
          trip: { tripId: 'A', startDate: '20261010', startTime: '24:05:00' },
          // The last stop twice, as some feeds double it, and once on the way.
          stopTimeUpdates: [{ stopId: '9' }, { stopId: '2' }, { stopId: '9' }, { stopId: '9' }],
          endsHere: true,
        },
      },
      {
        tripUpdate: { trip: { tripId: 'B' }, stopTimeUpdates: [{ stopId: '9' }, { stopId: '2' }] },
      },
    ],
  });
  assert.deepEqual(
    decodeTripUpdates(feed, ['9']).stopTimes.map(({ tripId, startTime, lastListed }) => [
      tripId,
      startTime,
      lastListed,
    ]),
    [
      ['A', '24:05:00', false],
      ['A', '24:05:00', true],
      ['A', '24:05:00', true],
      ['B', undefined, false],
    ],
  );
});

test('a delay counted from the wrong day is put back on the right one', () => {
  // Rome, after midnight: the time is right, the delay a day out.
  const delays = [90 - 86_400, 90 + 86_400, 90, -600, 43_000, undefined];
  const feed = encodeFeed({
    entities: delays.map((delay, index) => ({
      tripUpdate: {
        trip: { tripId: `T${index}` },
        stopTimeUpdates: [{ stopId: '9', departure: { time: NOW + 600, delay } }],
      },
    })),
  });
  const { stopTimes, runs } = decodeTripUpdates(feed, ['9']);
  assert.deepEqual(
    stopTimes.map(({ departure }) => departure.delay),
    [90, 90, 90, -600, 43_000, undefined],
  );
  assert.equal(runs[0].nextScheduled, NOW + 510);
});

test('a stop listed twice in a row is one stay, two stops in a row are two', () => {
  const feed = encodeFeed({
    entities: [
      {
        tripUpdate: {
          trip: { tripId: 'A' },
          stopTimeUpdates: [
            { stopId: '9', stopSequence: 1, arrival: { time: 100 }, departure: { time: 110 } },
            { stopId: '9', stopSequence: 2, arrival: { time: 400 } },
            { stopId: '2', stopSequence: 3, departure: { time: 500 } },
          ],
        },
      },
    ],
  });
  assert.deepEqual(
    decodeTripUpdates(feed, ['9', '2']).stopTimes.map(({ stopId, arrival, departure }) => [
      stopId,
      arrival?.time,
      departure.time,
    ]),
    [
      ['9', 100, 400],
      ['2', undefined, 500],
    ],
  );
});
