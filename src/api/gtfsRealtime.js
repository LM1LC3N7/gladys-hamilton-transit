// -----------------------------------------------------------------------------
// Minimal GTFS-Realtime decoder: the TripUpdates of a handful of stops, and
// the service alerts.
//
// The operator publishes its real-time predictions as a GTFS-Realtime feed, a
// Protocol Buffers message of a few megabytes covering every bus of the
// network. The usual way to read it (`gtfs-realtime-bindings`, built on
// protobufjs) materializes the WHOLE feed as JavaScript objects — tens of
// thousands of stop time updates — to then keep the three departures of the
// stop the user watches. In a container capped at 256 MB, that is the one
// allocation worth avoiding: measured on other Canadian feeds, decoding a 4 MB
// TripUpdates that way peaks well above 150 MB of RSS.
//
// So this module walks the wire format itself, and only builds an object for a
// stop time update whose stop_id is one of the watched stops. Everything else
// is skipped by length, without being decoded. It also keeps the integration
// free of any runtime dependency besides the Gladys SDK.
//
// Only the fields the integration reads are known here (field numbers from the
// official gtfs-realtime.proto, which is stable: fields are only ever added):
//
//   FeedMessage    header = 1, entity = 2
//   FeedHeader     timestamp = 3
//   FeedEntity     id = 1, is_deleted = 2, trip_update = 3, alert = 5
//   TripUpdate     trip = 1, stop_time_update = 2, timestamp = 4,
//                  trip_properties = 6
//   TripProperties trip_id = 1, trip_headsign = 5
//   TripDescriptor trip_id = 1, start_time = 2, start_date = 3,
//                  schedule_relationship = 4, route_id = 5, direction_id = 6,
//                  modified_trip = 7
//   ModifiedTripSelector affected_trip_id = 2
//   StopTimeUpdate stop_sequence = 1, arrival = 2, departure = 3, stop_id = 4,
//                  schedule_relationship = 5
//   StopTimeEvent  delay = 1, time = 2
//   Alert          active_period = 1, informed_entity = 5, cause = 6,
//                  effect = 7, header_text = 10, description_text = 11,
//                  severity_level = 14
//   TimeRange      start = 1, end = 2
//   EntitySelector agency_id = 1, route_id = 2, route_type = 3, stop_id = 5
//   TranslatedString translation = 1;  Translation text = 1, language = 2
//
// Unknown fields — extensions included — are skipped, as protobuf requires.
// -----------------------------------------------------------------------------

/** TripDescriptor.ScheduleRelationship values the integration acts upon. */
export const TRIP_SCHEDULE_RELATIONSHIP = {
  SCHEDULED: 0,
  ADDED: 1,
  UNSCHEDULED: 2,
  CANCELED: 3,
  DELETED: 7,
};

/** StopTimeUpdate.ScheduleRelationship values the integration acts upon. */
export const STOP_SCHEDULE_RELATIONSHIP = { SCHEDULED: 0, SKIPPED: 1, NO_DATA: 2 };

const WIRE = { VARINT: 0, FIXED64: 1, LENGTH_DELIMITED: 2, FIXED32: 5 };

/** Alert.Effect values. */
export const ALERT_EFFECT = {
  NO_SERVICE: 1,
  REDUCED_SERVICE: 2,
  SIGNIFICANT_DELAYS: 3,
  DETOUR: 4,
  ADDITIONAL_SERVICE: 5,
  MODIFIED_SERVICE: 6,
  OTHER_EFFECT: 7,
  UNKNOWN_EFFECT: 8,
  STOP_MOVED: 9,
  NO_EFFECT: 10,
  ACCESSIBILITY_ISSUE: 11,
};

/** Alert.SeverityLevel values. */
export const ALERT_SEVERITY = { UNKNOWN: 1, INFO: 2, WARNING: 3, SEVERE: 4 };

/** Thrown when the payload is not a well-formed protobuf message. */
export class GtfsRealtimeDecodeError extends Error {
  constructor(message) {
    super(`Malformed GTFS-Realtime feed: ${message}`);
    this.name = 'GtfsRealtimeDecodeError';
  }
}

/**
 * A cursor over one protobuf message (a slice of the feed buffer). Reading a
 * nested message only creates a new cursor over the same buffer: no copy.
 */
class Reader {
  /**
   * @param {Uint8Array} buffer
   * @param {number} start
   * @param {number} end
   */
  constructor(buffer, start = 0, end = buffer.length) {
    this.buffer = buffer;
    this.pos = start;
    this.end = end;
  }

  done() {
    return this.pos >= this.end;
  }

  /**
   * A varint, as a Number. The values of this feed (POSIX times, sequences,
   * enums, small delays) all fit in 2^53; a negative int32 (a train running
   * early) is encoded on ten bytes as a 64-bit two's complement, and is the one
   * case that needs BigInt to come back signed — see `readSignedVarint`.
   */
  readVarint() {
    let result = 0;
    let multiplier = 1;
    for (let i = 0; i < 10; i += 1) {
      if (this.pos >= this.end) {
        throw new GtfsRealtimeDecodeError('truncated varint');
      }
      const byte = this.buffer[this.pos];
      this.pos += 1;
      result += (byte & 0x7f) * multiplier;
      if ((byte & 0x80) === 0) {
        return result;
      }
      multiplier *= 128;
    }
    throw new GtfsRealtimeDecodeError('varint longer than 10 bytes');
  }

  /** A varint read as a signed 64-bit integer (protobuf int32 / int64). */
  readSignedVarint() {
    const start = this.pos;
    const unsigned = this.readVarint();
    if (unsigned <= Number.MAX_SAFE_INTEGER) {
      return unsigned;
    }
    // Re-read the bytes exactly: the Number accumulation above has lost the
    // low bits of a value this large.
    let value = 0n;
    let shift = 0n;
    for (let pos = start; pos < this.pos; pos += 1) {
      value |= BigInt(this.buffer[pos] & 0x7f) << shift;
      shift += 7n;
    }
    return Number(BigInt.asIntN(64, value));
  }

  /** The bounds of a length-delimited field, which the cursor then skips. */
  readLengthDelimited() {
    const length = this.readVarint();
    const start = this.pos;
    const end = start + length;
    if (end > this.end) {
      throw new GtfsRealtimeDecodeError('length-delimited field past the end of its message');
    }
    this.pos = end;
    return { start, end };
  }

  readString() {
    const { start, end } = this.readLengthDelimited();
    return textDecoder.decode(this.buffer.subarray(start, end));
  }

  readMessage() {
    const { start, end } = this.readLengthDelimited();
    return new Reader(this.buffer, start, end);
  }

  /** The next field tag: `{ field, wire }`. */
  readTag() {
    const tag = this.readVarint();
    return { field: Math.floor(tag / 8), wire: tag % 8 };
  }

  /** Skip the value of a field the decoder does not read. */
  skip(wire) {
    switch (wire) {
      case WIRE.VARINT:
        this.readVarint();
        return;
      case WIRE.FIXED64:
        this.advance(8);
        return;
      case WIRE.LENGTH_DELIMITED:
        this.readLengthDelimited();
        return;
      case WIRE.FIXED32:
        this.advance(4);
        return;
      default:
        // Groups (3, 4) are long deprecated and absent from gtfs-realtime.proto.
        throw new GtfsRealtimeDecodeError(`unsupported wire type ${wire}`);
    }
  }

  advance(bytes) {
    if (this.pos + bytes > this.end) {
      throw new GtfsRealtimeDecodeError('fixed-size field past the end of its message');
    }
    this.pos += bytes;
  }
}

const textDecoder = new TextDecoder('utf-8');

/**
 * Iterate over the fields of a message, handing each tag to `onField`, which
 * reads the value itself or returns false to have it skipped.
 *
 * @param {Reader} reader
 * @param {(field: number, wire: number) => boolean | void} onField
 */
function forEachField(reader, onField) {
  while (!reader.done()) {
    const { field, wire } = reader.readTag();
    if (onField(field, wire) === false) {
      reader.skip(wire);
    }
  }
}

const DAY_SECONDS = 24 * 60 * 60;

/**
 * A delay on the right day. Rome counts the trips of after midnight from the wrong
 * one: a delay of a day too much or too little, next to a time that is right.
 * @param {number} delay in seconds
 */
const withinADay = (delay) => delay - Math.round(delay / DAY_SECONDS) * DAY_SECONDS;

/** StopTimeEvent -> `{ time, delay }`, either possibly undefined. */
function readStopTimeEvent(reader) {
  const event = {};
  forEachField(reader, (field, wire) => {
    if (field === 1 && wire === WIRE.VARINT) {
      event.delay = withinADay(reader.readSignedVarint());
    } else if (field === 2 && wire === WIRE.VARINT) {
      event.time = reader.readSignedVarint();
    } else {
      return false;
    }
    return true;
  });
  return event;
}

/**
 * The stop_id of a StopTimeUpdate, read without decoding anything else: this
 * is the filter every update of the feed goes through, so it must be cheap.
 */
function peekStopId(reader) {
  const probe = new Reader(reader.buffer, reader.pos, reader.end);
  let stopId;
  forEachField(probe, (field, wire) => {
    if (field === 4 && wire === WIRE.LENGTH_DELIMITED) {
      stopId = probe.readString();
      return true;
    }
    return false;
  });
  return stopId;
}

/** A whole StopTimeUpdate, for a stop the caller watches. */
function readStopTimeUpdate(reader) {
  const update = { scheduleRelationship: STOP_SCHEDULE_RELATIONSHIP.SCHEDULED };
  forEachField(reader, (field, wire) => {
    if (field === 1 && wire === WIRE.VARINT) {
      update.stopSequence = reader.readVarint();
    } else if (field === 2 && wire === WIRE.LENGTH_DELIMITED) {
      update.arrival = readStopTimeEvent(reader.readMessage());
    } else if (field === 3 && wire === WIRE.LENGTH_DELIMITED) {
      update.departure = readStopTimeEvent(reader.readMessage());
    } else if (field === 4 && wire === WIRE.LENGTH_DELIMITED) {
      update.stopId = reader.readString();
    } else if (field === 5 && wire === WIRE.VARINT) {
      update.scheduleRelationship = reader.readVarint();
    } else {
      return false;
    }
    return true;
  });
  return update;
}

/** TripDescriptor -> the fields the departures board needs. */
function readTripDescriptor(reader) {
  const trip = { scheduleRelationship: TRIP_SCHEDULE_RELATIONSHIP.SCHEDULED };
  forEachField(reader, (field, wire) => {
    if (field === 1 && wire === WIRE.LENGTH_DELIMITED) {
      trip.tripId = reader.readString();
    } else if (field === 2 && wire === WIRE.LENGTH_DELIMITED) {
      trip.startTime = reader.readString();
    } else if (field === 3 && wire === WIRE.LENGTH_DELIMITED) {
      trip.startDate = reader.readString();
    } else if (field === 4 && wire === WIRE.VARINT) {
      trip.scheduleRelationship = reader.readVarint();
    } else if (field === 5 && wire === WIRE.LENGTH_DELIMITED) {
      trip.routeId = reader.readString();
    } else if (field === 6 && wire === WIRE.VARINT) {
      trip.directionId = reader.readVarint();
    } else if (field === 7 && wire === WIRE.LENGTH_DELIMITED) {
      // A trip on a detour (trip modifications, ETS) comes without a trip_id. The
      // selector names the trip the detour changes: this one, or the one before it of
      // the same vehicle (`decodeTripUpdates`).
      const selector = reader.readMessage();
      forEachField(selector, (selectorField, selectorWire) => {
        if (selectorField === 2 && selectorWire === WIRE.LENGTH_DELIMITED) {
          trip.affectedTripId = selector.readString();
          return true;
        }
        return false;
      });
    } else {
      return false;
    }
    return true;
  });
  return trip;
}

/** The longest headsign kept from the feed: a destination is a few words. */
const MAX_FEED_HEADSIGN = 200;

/**
 * TripProperties -> its trip_id and trip_headsign. Halifax (a sister) writes the
 * headsign of every trip there ("1 SPRING GARDEN TO MUMFORD TERM"), and the
 * trip_id too: a second TripUpdate of the same vehicle comes with an empty
 * trip descriptor and the trip named here only.
 */
function readTripProperties(reader) {
  const properties = {};
  forEachField(reader, (field, wire) => {
    if (field === 1 && wire === WIRE.LENGTH_DELIMITED) {
      properties.tripId = reader.readString();
    } else if (field === 5 && wire === WIRE.LENGTH_DELIMITED) {
      properties.headsign = reader.readString().slice(0, MAX_FEED_HEADSIGN);
    } else {
      return false;
    }
    return true;
  });
  return properties;
}

/**
 * One TripUpdate: its trip, and the updates of the watched stops only, those of
 * the last stop it lists marked `lastListed`: the terminus as a rule, but a feed
 * may stop short of it (src/api/board.js decides). `nextScheduled` is the
 * timetable time of the first stop it lists: the next stop, for a feed that drops
 * the stops behind the vehicle. The trip descriptor may come after the stop time
 * updates on the wire (protobuf does not order fields), so the matching updates
 * are collected first and paired with the trip at the end. A stop listed twice in a
 * row (`stop_sequence` too) is one stay: some feeds (Guelph) give the arrival, then the
 * departure, of the stops where a bus waits for its time.
 */
function readTripUpdate(reader, stopIds) {
  let trip;
  let properties = {};
  const updates = [];
  let lastStopId;
  let atLastStop = 0;
  let nextScheduled;
  forEachField(reader, (field, wire) => {
    if (field === 1 && wire === WIRE.LENGTH_DELIMITED) {
      trip = readTripDescriptor(reader.readMessage());
      return true;
    }
    if (field === 6 && wire === WIRE.LENGTH_DELIMITED) {
      properties = readTripProperties(reader.readMessage());
      return true;
    }
    if (field === 2 && wire === WIRE.LENGTH_DELIMITED) {
      const message = reader.readMessage();
      const stopId = peekStopId(message);
      if (stopId !== lastStopId) {
        lastStopId = stopId;
        atLastStop = updates.length;
      }
      if (nextScheduled === undefined) nextScheduled = scheduledTimeOf(message);
      if (stopId !== undefined && stopIds.has(stopId)) {
        const update = readStopTimeUpdate(message);
        const before = updates.at(-1);
        const leaves = update.departure?.time ? update.departure : update.arrival;
        if (
          before?.stopId === update.stopId &&
          update.stopSequence - before.stopSequence <= 1 &&
          before.scheduleRelationship === update.scheduleRelationship &&
          leaves?.time
        ) {
          before.stopSequence = update.stopSequence;
          before.departure = leaves;
        } else {
          updates.push(update);
        }
      }
      return true;
    }
    return false;
  });
  return {
    trip: trip ?? { scheduleRelationship: TRIP_SCHEDULE_RELATIONSHIP.SCHEDULED },
    properties,
    updates: updates.map((update, index) => ({ ...update, lastListed: index >= atLastStop })),
    nextScheduled,
  };
}

/**
 * The timetable time of an event of the feed: its time less its delay. Without a
 * delay, its time is the closest thing the feed says of it.
 */
export function scheduledTime(event) {
  return event?.time ? event.time - (event.delay ?? 0) : undefined;
}

/** The timetable time of a StopTimeUpdate, its cursor left where it was. */
function scheduledTimeOf(message) {
  const update = readStopTimeUpdate(new Reader(message.buffer, message.pos, message.end));
  return scheduledTime(update.departure) ?? scheduledTime(update.arrival);
}

/** FeedEntity -> its trip update, when it carries one that matters. */
function readEntity(reader, stopIds) {
  let deleted = false;
  let tripUpdate = null;
  forEachField(reader, (field, wire) => {
    if (field === 2 && wire === WIRE.VARINT) {
      deleted = reader.readVarint() === 1;
      return true;
    }
    if (field === 3 && wire === WIRE.LENGTH_DELIMITED) {
      tripUpdate = readTripUpdate(reader.readMessage(), stopIds);
      return true;
    }
    return false;
  });
  return deleted ? null : tripUpdate;
}

/**
 * Decode the stop time updates of the watched stops out of a TripUpdates feed.
 *
 * @param {Uint8Array} buffer the raw protobuf payload
 * @param {Iterable<string>} watchedStopIds GTFS stop_id values
 * @returns {{
 *   timestamp: number | undefined,
 *   tripCount: number,
 *   stopTimes: {
 *     stopId: string, routeId: string | undefined, tripId: string | undefined,
 *     headsign: string | undefined,
 *     directionId: number | undefined, tripScheduleRelationship: number,
 *     scheduleRelationship: number, stopSequence: number | undefined,
 *     arrival: { time?: number, delay?: number } | undefined,
 *     departure: { time?: number, delay?: number } | undefined,
 *     startDate: string | undefined, startTime: string | undefined, lastListed: boolean,
 *   }[],
 *   runs: { tripId: string, startDate: string | undefined, startTime: string | undefined,
 *     cancelled: boolean, nextScheduled: number | undefined }[],
 * }} the feed timestamp (POSIX seconds), the trip updates of the whole feed, the
 *   matching stop times, and every trip the feed names, calling at a watched stop
 *   or not
 */
export function decodeTripUpdates(buffer, watchedStopIds) {
  const stopIds = new Set(watchedStopIds);
  const reader = new Reader(buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer));
  let timestamp;
  let tripCount = 0;
  const stopTimes = [];
  // Every trip, watched stop or not: the twin update of a cancelled one (same
  // trip, no relationship) must not show it, nor must the timetable; and a trip
  // past a watched stop is told from one the feed does not know.
  const runs = [];

  forEachField(reader, (field, wire) => {
    if (field === 1 && wire === WIRE.LENGTH_DELIMITED) {
      const header = reader.readMessage();
      forEachField(header, (headerField, headerWire) => {
        if (headerField === 3 && headerWire === WIRE.VARINT) {
          timestamp = header.readVarint();
          return true;
        }
        return false;
      });
      return true;
    }
    if (field === 2 && wire === WIRE.LENGTH_DELIMITED) {
      // An empty watch list still walks the entities, for the header and the
      // well-formedness check: the connection test relies on it.
      const tripUpdate = readEntity(reader.readMessage(), stopIds);
      // An empty string is no trip (Halifax's twin updates). The properties come before
      // the selector: with the same selector, the vehicle on a detour also sends its next
      // trip, which only they name (Guelph, Halifax, Edmonton).
      const tripId =
        tripUpdate?.trip.tripId ||
        tripUpdate?.properties.tripId ||
        tripUpdate?.trip.affectedTripId ||
        undefined;
      const startDate = tripUpdate?.trip.startDate || undefined;
      const startTime = tripUpdate?.trip.startTime || undefined;
      if (tripUpdate) tripCount += 1;
      if (tripId) {
        const relationship = tripUpdate.trip.scheduleRelationship;
        runs.push({
          tripId,
          startDate,
          startTime,
          cancelled:
            relationship === TRIP_SCHEDULE_RELATIONSHIP.CANCELED ||
            relationship === TRIP_SCHEDULE_RELATIONSHIP.DELETED,
          nextScheduled: tripUpdate.nextScheduled,
        });
      }
      for (const update of tripUpdate?.updates ?? []) {
        stopTimes.push({
          stopId: update.stopId,
          routeId: tripUpdate.trip.routeId || undefined,
          tripId,
          startDate,
          startTime,
          lastListed: update.lastListed,
          headsign: tripUpdate.properties.headsign || undefined,
          directionId: tripUpdate.trip.directionId,
          tripScheduleRelationship: tripUpdate.trip.scheduleRelationship,
          scheduleRelationship: update.scheduleRelationship,
          stopSequence: update.stopSequence,
          arrival: update.arrival,
          departure: update.departure,
        });
      }
      return true;
    }
    return false;
  });

  return { timestamp, tripCount, stopTimes, runs };
}

// --- Service alerts ------------------------------------------------------------

/** TranslatedString -> `[{ text, language }]`. */
function readTranslatedString(reader) {
  const translations = [];
  forEachField(reader, (field, wire) => {
    if (field !== 1 || wire !== WIRE.LENGTH_DELIMITED) return false;
    const translation = reader.readMessage();
    const entry = { text: '', language: undefined };
    forEachField(translation, (subField, subWire) => {
      if (subField === 1 && subWire === WIRE.LENGTH_DELIMITED) {
        entry.text = translation.readString();
      } else if (subField === 2 && subWire === WIRE.LENGTH_DELIMITED) {
        entry.language = translation.readString();
      } else {
        return false;
      }
      return true;
    });
    translations.push(entry);
    return true;
  });
  return translations;
}

/** EntitySelector -> the fields that say what an alert is about. */
function readEntitySelector(reader) {
  const entity = {};
  forEachField(reader, (field, wire) => {
    if (field === 1 && wire === WIRE.LENGTH_DELIMITED) {
      entity.agencyId = reader.readString();
    } else if (field === 2 && wire === WIRE.LENGTH_DELIMITED) {
      entity.routeId = reader.readString();
    } else if (field === 3 && wire === WIRE.VARINT) {
      entity.routeType = reader.readSignedVarint();
    } else if (field === 5 && wire === WIRE.LENGTH_DELIMITED) {
      entity.stopId = reader.readString();
    } else {
      return false;
    }
    return true;
  });
  return entity;
}

/** TimeRange -> `{ start, end }`, either possibly undefined (open bound). */
function readTimeRange(reader) {
  const range = {};
  forEachField(reader, (field, wire) => {
    if (field === 1 && wire === WIRE.VARINT) {
      range.start = reader.readVarint();
    } else if (field === 2 && wire === WIRE.VARINT) {
      range.end = reader.readVarint();
    } else {
      return false;
    }
    return true;
  });
  return range;
}

/** Alert -> a plain object. */
function readAlert(reader) {
  const alert = {
    activePeriods: [],
    informedEntities: [],
    cause: undefined,
    effect: undefined,
    severity: undefined,
    headerText: [],
    descriptionText: [],
  };
  forEachField(reader, (field, wire) => {
    if (field === 1 && wire === WIRE.LENGTH_DELIMITED) {
      alert.activePeriods.push(readTimeRange(reader.readMessage()));
    } else if (field === 5 && wire === WIRE.LENGTH_DELIMITED) {
      alert.informedEntities.push(readEntitySelector(reader.readMessage()));
    } else if (field === 6 && wire === WIRE.VARINT) {
      alert.cause = reader.readVarint();
    } else if (field === 7 && wire === WIRE.VARINT) {
      alert.effect = reader.readVarint();
    } else if (field === 10 && wire === WIRE.LENGTH_DELIMITED) {
      alert.headerText = readTranslatedString(reader.readMessage());
    } else if (field === 11 && wire === WIRE.LENGTH_DELIMITED) {
      alert.descriptionText = readTranslatedString(reader.readMessage());
    } else if (field === 14 && wire === WIRE.VARINT) {
      alert.severity = reader.readVarint();
    } else {
      return false;
    }
    return true;
  });
  return alert;
}

/**
 * Decode every alert of a service alerts feed. An alerts feed is small (a few
 * dozen alerts for a whole network): everything is materialized.
 *
 * @param {Uint8Array} buffer the raw protobuf payload
 * @returns {{ timestamp: number | undefined, alerts: (ReturnType<typeof readAlert> & { id?: string })[] }}
 */
export function decodeAlerts(buffer) {
  const reader = new Reader(buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer));
  let timestamp;
  const alerts = [];
  forEachField(reader, (field, wire) => {
    if (field === 1 && wire === WIRE.LENGTH_DELIMITED) {
      const header = reader.readMessage();
      forEachField(header, (headerField, headerWire) => {
        if (headerField === 3 && headerWire === WIRE.VARINT) {
          timestamp = header.readVarint();
          return true;
        }
        return false;
      });
      return true;
    }
    if (field === 2 && wire === WIRE.LENGTH_DELIMITED) {
      const entity = reader.readMessage();
      let id;
      let deleted = false;
      let alert = null;
      forEachField(entity, (entityField, entityWire) => {
        if (entityField === 1 && entityWire === WIRE.LENGTH_DELIMITED) {
          id = entity.readString();
        } else if (entityField === 2 && entityWire === WIRE.VARINT) {
          deleted = entity.readVarint() === 1;
        } else if (entityField === 5 && entityWire === WIRE.LENGTH_DELIMITED) {
          alert = readAlert(entity.readMessage());
        } else {
          return false;
        }
        return true;
      });
      if (alert && !deleted) alerts.push({ id, ...alert });
      return true;
    }
    return false;
  });
  return { timestamp, alerts };
}

/** The most alerts read out of a JSON alerts feed: a whole network has a few dozen. */
export const MAX_JSON_ALERTS = 2_000;

/** A field of a JSON feed: snake_case as the reference JSON export writes it, or camelCase. */
const pick = (object, snake, camel) => {
  if (!object || typeof object !== 'object') return undefined;
  if (Object.hasOwn(object, snake)) return object[snake];
  return Object.hasOwn(object, camel) ? object[camel] : undefined;
};

/** A non-negative integer of a JSON feed, else undefined (never a string read as a number). */
const jsonInteger = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : undefined);

/** A non-empty string of a JSON feed, else undefined. */
const jsonString = (value) => (typeof value === 'string' && value !== '' ? value : undefined);

/**
 * An id of a JSON feed: a string, or a safe integer read as its decimal text
 * (a route written 91 and not "91" is still the route 91, never ignored).
 */
const jsonId = (value) => {
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  return jsonString(value);
};

/** A TranslatedString of a JSON feed: `{ translation: [{ text, language }] }`. */
function jsonTranslated(value) {
  const list = pick(value, 'translation', 'translation');
  if (!Array.isArray(list)) return [];
  return list
    .slice(0, 16)
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry) => ({
      text: typeof entry.text === 'string' ? entry.text : '',
      language: jsonString(entry.language),
    }));
}

/** One alert of a JSON feed, in the shape `decodeAlerts` gives. */
function jsonAlert(value) {
  const list = (snake, camel) => {
    const found = pick(value, snake, camel);
    return Array.isArray(found) ? found.slice(0, 256) : [];
  };
  return {
    activePeriods: list('active_period', 'activePeriod')
      .filter((period) => period && typeof period === 'object')
      .map((period) => ({ start: jsonInteger(period.start), end: jsonInteger(period.end) })),
    informedEntities: list('informed_entity', 'informedEntity')
      .filter((entity) => entity && typeof entity === 'object')
      .map((entity) => ({
        agencyId: jsonId(pick(entity, 'agency_id', 'agencyId')),
        routeId: jsonId(pick(entity, 'route_id', 'routeId')),
        stopId: jsonId(pick(entity, 'stop_id', 'stopId')),
      })),
    cause: jsonInteger(pick(value, 'cause', 'cause')),
    effect: jsonInteger(pick(value, 'effect', 'effect')),
    severity: jsonInteger(pick(value, 'severity_level', 'severityLevel')),
    headerText: jsonTranslated(pick(value, 'header_text', 'headerText')),
    descriptionText: jsonTranslated(pick(value, 'description_text', 'descriptionText')),
  };
}

/**
 * Decode a service alerts feed served as JSON (the GTFS-Realtime message in
 * its JSON form: `{ header: { timestamp }, entity: [{ id, is_deleted, alert }] }`),
 * into the shape of `decodeAlerts`. A body that is not such a JSON object is
 * refused; an empty body too (never read as "no alert").
 *
 * @param {Uint8Array | string} body
 * @returns {{ timestamp: number | undefined, alerts: object[] }}
 */
export function decodeAlertsJson(body) {
  const text = typeof body === 'string' ? body : new TextDecoder().decode(body);
  if (text.trim() === '') throw new GtfsRealtimeDecodeError('empty alerts feed');
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new GtfsRealtimeDecodeError('alerts feed is not JSON');
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new GtfsRealtimeDecodeError('alerts feed is not a GTFS-Realtime JSON object');
  }
  const header = pick(json, 'header', 'header');
  const entities = pick(json, 'entity', 'entity') ?? [];
  if (!Array.isArray(entities)) {
    throw new GtfsRealtimeDecodeError('alerts feed without an entity list');
  }
  if (entities.length > MAX_JSON_ALERTS) {
    throw new GtfsRealtimeDecodeError(`alerts feed with ${entities.length} entities`);
  }
  const alerts = [];
  for (const entity of entities) {
    if (!entity || typeof entity !== 'object') continue;
    if (pick(entity, 'is_deleted', 'isDeleted') === true) continue;
    const alert = pick(entity, 'alert', 'alert');
    if (!alert || typeof alert !== 'object') continue;
    alerts.push({ id: jsonString(entity.id), ...jsonAlert(alert) });
  }
  return { timestamp: jsonInteger(pick(header, 'timestamp', 'timestamp')), alerts };
}
