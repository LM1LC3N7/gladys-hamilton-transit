// -----------------------------------------------------------------------------
// The operator's real-time feeds (GTFS-Realtime), read with the user's key —
// or without one when the operator publishes them in the open.
//
// Two consequences of how they are served shape this module:
//
//   - the predictions come as ONE TripUpdates feed covering the whole network:
//     it is read once per refresh interval, decoded for every watched stop at
//     once, and each stop takes its share from that cache. Watching ten stops
//     costs exactly what watching one does. An operator answering stop by
//     stop instead (the TTC's NextBus, `NETWORK.realtime.stopFeed`) is read
//     once per interval and stop, translated to the same stop time updates;
//   - a bad key, a quota and a rate limit come back as HTTP errors: they are
//     turned into a bilingual message the user can act on
//     (`RealtimeApiError`), rather than a bare "HTTP 403".
//
// The key may travel in the URL (TransLink): no URL is ever logged whole.
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
import {
  MAX_ERROR_BODY_BYTES,
  readBody,
  readBodyJson,
  readBodyText,
  recordGone,
  recordHealthy,
  request,
  SourcePausedError,
  TooManyRedirectsError,
} from './http.js';
import { GtfsRealtimeDecodeError, decodeTripUpdates } from './gtfsRealtime.js';
import { NETWORK } from '../network.js';
import { stopByCode } from './stops.js';

const logger = createLogger({ name: 'realtime' });

// A feed whose header is older than this says nothing about now (the alerts, see
// src/api/lines.js, and the TripUpdates by default).
export const STALE_FEED_SECONDS = 10 * 60;

// A TripUpdates feed whose header is older than this has stopped: its
// predictions are not shown, the read fails (`DeadFeedError`), and the outage
// shows after 3 failures. A feed without a header timestamp, or dated in the
// future, cannot be trusted: the same. A night without any trip is not that: the
// header keeps its date. A network rebuilt less often sets its own limit.
export const DEAD_FEED_SECONDS = NETWORK.realtime?.deadFeedSeconds ?? STALE_FEED_SECONDS;

// How far ahead of our clock a feed header may be before it is not believed.
export const FUTURE_TOLERANCE_SECONDS = 5 * 60;

// The floor between two reads of the TripUpdates feed: never read again sooner
// than the operator rebuilds it.
export const FEED_REBUILD_MS = NETWORK.realtime?.rebuildMs ?? 30_000;

// A network without a real-time feed (RTC Québec) never reads one: the label
// only has to exist.
const KEY = NETWORK.realtime?.keyLabel ?? { en: 'API key', fr: 'clé d’API' };

/** Error of the operator's API, with the explanation the user can act on. */
export class RealtimeApiError extends Error {
  /**
   * @param {string} message technical message, for the logs
   * @param {{ status?: number, userMessage?: { en: string, fr: string } }} [details]
   */
  constructor(message, { status, userMessage } = {}) {
    super(message);
    this.name = 'RealtimeApiError';
    this.status = status;
    this.userMessage = userMessage;
  }
}

/** The TripUpdates feed is frozen, or cannot be dated. */
export class DeadFeedError extends RealtimeApiError {
  /** @param {number | null} minutes its age, null without a believable date */
  constructor(minutes) {
    super(
      minutes === null
        ? `${NETWORK.operator} TripUpdates feed without a believable header timestamp`
        : `${NETWORK.operator} TripUpdates feed is ${minutes} minutes old`,
      {
        userMessage:
          minutes === null
            ? {
                en: `The ${NETWORK.operator} real-time feed is not dated: no departure is shown.`,
                fr: `Le flux temps réel de ${NETWORK.operator} n’est pas daté : aucun passage n’est affiché.`,
              }
            : {
                en: `The ${NETWORK.operator} real-time feed has not been updated for ${minutes} min: no departure is shown.`,
                fr: `Le flux temps réel de ${NETWORK.operator} n’est plus mis à jour depuis ${minutes} min : aucun passage n’est affiché.`,
              },
      },
    );
    this.name = 'DeadFeedError';
  }
}

export const MISSING_KEY_MESSAGE = {
  en: `No ${KEY.en}: create one on the ${NETWORK.operator} developer portal and paste it in the configuration.`,
  fr: `Aucune ${KEY.fr} : créez-en une sur le portail développeurs de ${NETWORK.operator} et collez-la dans la configuration.`,
};

/**
 * Turn a refused request into a RealtimeApiError carrying what to do about it.
 * The body is matched loosely and never echoed whole: it is the operator's,
 * not ours.
 *
 * @param {number} status
 * @param {string} body
 * @param {string} feed the feed name, for the logs
 * @returns {RealtimeApiError}
 */
export function realtimeErrorFor(status, body, feed) {
  const text = String(body ?? '').toLowerCase();
  const message = `${NETWORK.operator} ${feed} feed answered HTTP ${status}`;
  // An open feed has no key to refuse nor quota to exhaust: a refusal there
  // is the operator's side failing, which the next refresh may not see.
  const keyed = !NETWORK.realtime?.keyless;
  if (keyed && text.includes('quota')) {
    return new RealtimeApiError(`${message} (quota)`, {
      status,
      userMessage: {
        en: `The quota of your ${KEY.en} is used up. Raise the refresh intervals.`,
        fr: `Le quota de votre ${KEY.fr} est épuisé. Augmentez les intervalles de rafraîchissement.`,
      },
    });
  }
  if (status === 429) {
    return new RealtimeApiError(`${message} (rate limited)`, {
      status,
      userMessage: {
        en: `${NETWORK.operator} is rate limiting requests right now: the next refresh will try again.`,
        fr: `${NETWORK.operator} limite les requêtes en ce moment : le prochain rafraîchissement réessaiera.`,
      },
    });
  }
  // An open feed refused: access restricted by the agency (its terms
  // allow it), never a key to check.
  if (!keyed && (status === 401 || status === 403)) {
    return new RealtimeApiError(`${message} (open feed refused)`, {
      status,
      userMessage: FEED_REFUSED_MESSAGE,
    });
  }
  if (keyed && (status === 401 || status === 403 || text.includes('key'))) {
    return new RealtimeApiError(`${message} (key refused)`, {
      status,
      userMessage: {
        en: `${NETWORK.operator} refused the API key: check it on the developer portal (${NETWORK.realtime?.portal}).`,
        fr: `${NETWORK.operator} a refusé la clé d’API : vérifiez-la sur le portail développeurs (${NETWORK.realtime?.portal}).`,
      },
    });
  }
  // The agency may stop its feeds without notice (its terms): a
  // feed gone is said as such, never shown as a quiet board.
  if (status === 404 || status === 410) {
    return new RealtimeApiError(`${message} (feed gone)`, {
      status,
      userMessage: FEED_GONE_MESSAGE,
    });
  }
  return new RealtimeApiError(message, { status });
}

/** What the user reads when a feed is withdrawn or moved. */
export const FEED_GONE_MESSAGE = {
  en: `The ${NETWORK.operator} open data feed is gone (withdrawn or moved): no departure nor status can be read. Check the open data page (${NETWORK.realtime?.portal}) and the updates of this integration.`,
  fr: `Le flux de données ouvertes de ${NETWORK.operator} a disparu (retiré ou déplacé) : aucun passage ni état ne peut être lu. Consultez la page des données ouvertes (${NETWORK.realtime?.portal}) et les mises à jour de cette intégration.`,
};

/** What the user reads when an open feed is refused (401, 403). */
export const FEED_REFUSED_MESSAGE = {
  en: `The ${NETWORK.operator} open data server refuses the feed (access restricted or withdrawn): no departure nor status can be read. Check the open data page (${NETWORK.realtime?.portal}) and the updates of this integration.`,
  fr: `Le serveur de données ouvertes de ${NETWORK.operator} refuse le flux (accès restreint ou retiré) : aucun passage ni état ne peut être lu. Consultez la page des données ouvertes (${NETWORK.realtime?.portal}) et les mises à jour de cette intégration.`,
};

/** The message of each "gone" reason of src/api/http.js `recordGone`. */
const GONE_MESSAGES = { gone: FEED_GONE_MESSAGE, refused: FEED_REFUSED_MESSAGE };

/**
 * One more "gone" read of a feed (paused from the third in a row, growing up
 * to an hour), as the error the user reads.
 * @param {string} url
 * @param {'gone' | 'refused'} reason
 * @param {RealtimeApiError} error
 */
function gone(url, reason, error) {
  recordGone(url, reason);
  return error;
}

/**
 * A body that is a document (a web page, an XML or JSON error) rather than a
 * GTFS-Realtime feed: a feed never starts so (its first byte is a field tag,
 * `<` and `{` are none), whatever the Content-Type says.
 * @param {Uint8Array} bytes
 */
export function looksLikeDocument(bytes) {
  const head = new TextDecoder().decode(bytes.subarray(0, 256));
  return /^(?:[ \t\r\n]*<(?:!doctype|html|\?xml|head|body)\b|<[A-Za-z!?]|[ \t\r\n]*\{\s*"[^"]{1,64}"\s*:)/i.test(
    head,
  );
}

/**
 * GET one feed with the user's key (none for an open feed).
 *
 * @param {{ api_key: string }} config
 * @param {string} url
 * @param {string} feed the feed name, for the logs and the errors
 * @param {string} accept the media type asked for
 * @returns {Promise<Response>} an OK response
 */
async function get(config, url, feed, accept) {
  if (!config.api_key && !NETWORK.realtime.keyless) {
    throw new RealtimeApiError('No API key configured', { userMessage: MISSING_KEY_MESSAGE });
  }
  const authorized = NETWORK.realtime.authorize(url, config.api_key);
  let response;
  try {
    response = await request(authorized.url, {
      headers: { ...authorized.headers, Accept: accept },
    });
  } catch (err) {
    if (err instanceof SourcePausedError && GONE_MESSAGES[err.gone]) {
      throw new RealtimeApiError(`${NETWORK.operator} ${feed} feed: ${err.message} (${err.gone})`, {
        userMessage: GONE_MESSAGES[err.gone],
      });
    }
    if (err instanceof TooManyRedirectsError) {
      throw gone(
        authorized.url,
        'gone',
        new RealtimeApiError(`${NETWORK.operator} ${feed} feed: ${err.message} (moved)`, {
          userMessage: FEED_GONE_MESSAGE,
        }),
      );
    }
    if (err instanceof SourcePausedError) {
      const minutes = Math.max(1, Math.ceil(err.retryInMs / 60_000));
      throw new RealtimeApiError(`${NETWORK.operator} ${feed} feed: ${err.message}`, {
        userMessage: {
          en: `${NETWORK.operator} did not answer well lately: next try in ${minutes} min.`,
          fr: `${NETWORK.operator} a mal répondu ces derniers temps : prochain essai dans ${minutes} min.`,
        },
      });
    }
    // A network error message may quote the URL, and the URL may hold the key.
    throw new RealtimeApiError(
      `${NETWORK.operator} ${feed} feed unreachable: ${redact(err.message, config.api_key)}`,
    );
  }
  if (!response.ok) {
    const body = await readBodyText(response, MAX_ERROR_BODY_BYTES).catch(() => '');
    const error = realtimeErrorFor(response.status, body, feed);
    const reason = Object.keys(GONE_MESSAGES).find(
      (key) => GONE_MESSAGES[key] === error.userMessage,
    );
    throw reason ? gone(authorized.url, reason, error) : error;
  }
  // A web page served in place of the feed (a portal page after a redirect,
  // a "dataset removed" notice) is the feed gone, never an empty board.
  if (/^\s*text\/html\b/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel().catch(() => {});
    throw gone(
      authorized.url,
      'gone',
      new RealtimeApiError(
        `${NETWORK.operator} ${feed} feed answered a web page (feed gone or moved)`,
        { status: response.status, userMessage: FEED_GONE_MESSAGE },
      ),
    );
  }
  return { response, url: authorized.url };
}

/**
 * GET one GTFS-Realtime feed, as bytes.
 *
 * @param {{ api_key: string }} config
 * @param {string} url
 * @param {string} feed the feed name, for the logs and the errors
 * @param {string} [accept] the Accept header
 * @returns {Promise<Uint8Array>}
 */
export async function readFeed(
  config,
  url,
  feed,
  // ETS answers 406 to a strict application/x-protobuf: its feeds are served
  // as application/protocol-buffer.
  accept = 'application/x-protobuf, application/octet-stream;q=0.9, */*;q=0.8',
) {
  const { response, url: sent } = await get(config, url, feed, accept);
  const bytes = await readBody(response);
  // A web page or an error document served as a feed (any Content-Type) is
  // the feed gone, never a feed that failed to decode. Not for a JSON feed.
  if (!/json/i.test(accept) && looksLikeDocument(bytes)) {
    throw gone(
      sent,
      'gone',
      new RealtimeApiError(
        `${NETWORK.operator} ${feed} feed answered a document, not a feed (feed gone or moved)`,
        { status: response.status, userMessage: FEED_GONE_MESSAGE },
      ),
    );
  }
  if (bytes.length > 0) recordHealthy(sent);
  return bytes;
}

/**
 * GET one text feed of the operator (the NextBus XML).
 *
 * @param {{ api_key: string }} config
 * @param {string} url
 * @param {string} feed the feed name, for the logs and the errors
 * @returns {Promise<string>}
 */
export async function readText(config, url, feed) {
  const { response, url: sent } = await get(config, url, feed, 'text/xml');
  const text = await readBodyText(response);
  recordHealthy(sent);
  return text;
}

/**
 * GET one JSON feed of the operator (the TTC live alerts).
 *
 * @param {{ api_key: string }} config
 * @param {string} url
 * @param {string} feed the feed name, for the logs and the errors
 * @returns {Promise<any>}
 */
export async function readJson(config, url, feed) {
  const { response, url: sent } = await get(config, url, feed, 'application/json');
  try {
    const json = await readBodyJson(response);
    recordHealthy(sent);
    return json;
  } catch {
    throw new RealtimeApiError(
      `${NETWORK.operator} ${feed} feed answered something else than JSON`,
    );
  }
}

/**
 * A text with the key masked: what may reach the logs.
 * @param {string} text
 * @param {string} key
 */
export function redact(text, key) {
  const value = String(text ?? '');
  return key ? value.split(key).join('***') : value;
}

// --- Departures --------------------------------------------------------------

/**
 * The decoded feed, shared by every stop for one refresh interval.
 * @type {{ at: number, key: string, stopTimes: object[], timestamp?: number } | null}
 */
let feedCache = null;
/** @type {{ key: string, promise: Promise<object> } | null} */
let feedInFlight = null;

/**
 * Every stop the integration polls: the typed ones, but also the suggested
 * ones and the devices created from a suggestion, which the configuration
 * does not list. The decoder keeps the stop time updates of these stops only,
 * so the device registry hands them over (src/devices/index.js).
 * @type {{ id: string }[]}
 */
let polledStops = [];

/** @param {{ id: string }[]} stops every stop the devices poll */
export function setPolledStops(stops) {
  polledStops = stops;
}

/** Forget the cached feed (configuration change, tests). */
export function clearRealtimeCache() {
  stopFeeds.clear();
  feedCache = null;
  feedInFlight = null;
  polledStops = [];
}

/** The GTFS stop_ids of the watched stop codes: what the decoder keeps. */
function watchedStopIds(stops) {
  const ids = new Set();
  for (const stop of stops) {
    for (const id of stopByCode(stop.id)?.ids ?? []) ids.add(id);
  }
  return [...ids].sort();
}

/**
 * How long the last good read of the feed stands in for a feed served cut
 * short or empty. The Calgary open data portal publishes such a file for 30 s
 * to a minute or more, now and then (2026-10), while it rewrites it; the times
 * of the feed are absolute, so a reading of a few minutes still gives the
 * right waits.
 */
export const STALE_FEED_MAX_MS = 5 * 60_000;

/**
 * Read and decode the network feed for every watched stop.
 * @param {ReturnType<import('../config.js').normalizeConfig>} config
 * @param {{ id: string }[]} stops
 */
async function readTripUpdates(config, stops) {
  const stopIds = watchedStopIds(stops);
  const buffer = await readFeed(config, NETWORK.realtime.tripUpdatesUrl, 'TripUpdates');
  // An empty body decodes as a feed without any trip: every board would go
  // blank.
  if (buffer.length === 0) throw new GtfsRealtimeDecodeError('empty feed');
  const decoded = decodeTripUpdates(buffer, stopIds);
  logger.debug(
    `TripUpdates: ${buffer.length} bytes, ${decoded.stopTimes.length} stop time(s) ` +
      `for ${stopIds.length} watched stop id(s)`,
  );
  return decoded;
}

/**
 * The decoded feed, read at most once per refresh interval whatever the
 * number of stops asking, and once for concurrent askers.
 *
 * @param {ReturnType<import('../config.js').normalizeConfig>} config
 * @param {{ now?: number, fresh?: boolean, stops?: { id: string }[] }} [options]
 *   `fresh` skips the cache (the connection test must reach the API, not the
 *   last poll); `stops` the stops to decode (every polled one)
 */
export async function getTripUpdates(
  config,
  {
    now = Date.now(),
    mono = performance.now(),
    fresh = false,
    stops = [...config.watched.stops, ...polledStops],
  } = {},
) {
  const key = `${config.api_key}\u0000${watchedStopIds(stops).join(',')}`;
  // A tenth of the interval of tolerance, like the poll schedule: the poll of
  // the last stop of a cycle must not trigger a second read of the feed. But
  // never under FEED_REBUILD_MS: at the 30 s minimum, the tolerance would
  // read every 27 s a feed the operator rebuilds every 30 s.
  const maxAgeMs = Math.max(config.departures_poll_frequency * 1000 * 0.9, FEED_REBUILD_MS);
  // The age of the cache is read on the monotonic clock (`mono`): a wall
  // clock set back must not keep an old feed "fresh" until it catches up.
  if (!fresh && feedCache && feedCache.key === key && mono - feedCache.mono < maxAgeMs) {
    return feedCache;
  }
  if (!fresh && feedInFlight && feedInFlight.key === key) {
    return feedInFlight.promise;
  }
  const promise = readTripUpdates(config, stops)
    .then((decoded) => {
      feedCache = { at: now, mono, key, ...decoded };
      return feedCache;
    })
    .catch((err) => {
      const lastGood = feedCache?.key === key ? feedCache : null;
      if (
        err instanceof GtfsRealtimeDecodeError &&
        lastGood &&
        mono - lastGood.mono < STALE_FEED_MAX_MS
      ) {
        // The cache keeps its age: the next poll reads the feed again.
        logger.debug(`TripUpdates: ${err.message}, the last good read stands in`);
        return lastGood;
      }
      throw err;
    })
    .finally(() => {
      if (feedInFlight?.promise === promise) {
        feedInFlight = null;
      }
    });
  feedInFlight = { key, promise };
  return promise;
}

/**
 * The predictions of one stop, for an operator read stop by stop
 * (`NETWORK.realtime.stopFeed`, the TTC's NextBus): at most once per refresh
 * interval and stop, and once for concurrent askers (the poll and a widget).
 * @type {Map<string, { at: number, feed?: object, promise?: Promise<object> }>}
 */
const stopFeeds = new Map();

/**
 * @param {ReturnType<import('../config.js').normalizeConfig>} config
 * @param {{ id: string }} stop
 * @param {{ now?: number }} [options]
 * @returns {Promise<{ stopTimes: object[] }>}
 */
export async function getStopFeed(config, stop, { now = Date.now() } = {}) {
  const { stopFeed } = NETWORK.realtime;
  const maxAgeMs = config.departures_poll_frequency * 1000 * 0.9;
  const cached = stopFeeds.get(stop.id);
  if (cached?.feed && now - cached.at < maxAgeMs) return cached.feed;
  if (cached?.promise) return cached.promise;
  const promise = readText(config, stopFeed.url(stop.id), 'Predictions')
    .then((text) => {
      const feed = stopFeed.parse(text, stop.id);
      stopFeeds.set(stop.id, { at: now, feed });
      return feed;
    })
    .catch((err) => {
      stopFeeds.delete(stop.id);
      throw err;
    });
  stopFeeds.set(stop.id, { at: now, promise });
  return promise;
}

/**
 * The feed holding the predictions of a stop, refused when it is frozen or
 * cannot be dated.
 *
 * @param {ReturnType<import('../config.js').normalizeConfig>} config
 * @param {{ id: string, routes: string[] }} stop
 * @param {{ now: number, mono: number, stops?: { id: string }[] }} options
 *   `now` dates the feed (wall clock), `mono` ages the cache
 */
export async function fetchFeed(config, stop, { now, mono, stops }) {
  if (NETWORK.realtime.stopFeed) {
    return { runs: [], ...(await getStopFeed(config, stop, { now })) };
  }
  const feed = await getTripUpdates(config, {
    now,
    mono,
    stops: stops ?? [...config.watched.stops, ...polledStops, stop],
  });
  const age = Math.floor(now / 1000) - Number(feed.timestamp || NaN);
  if (!(age >= -FUTURE_TOLERANCE_SECONDS)) throw new DeadFeedError(null);
  if (age > DEAD_FEED_SECONDS) throw new DeadFeedError(Math.round(age / 60));
  return feed;
}
