// -----------------------------------------------------------------------------
// "Departure approaching", when Gladys does not take the event: a refusal is
// tried once more, a lost answer never is (the scene may have run).
// -----------------------------------------------------------------------------

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { GladysApiError, GladysIntegration } from '@gladysassistant/integration-sdk';
import {
  clearSceneMemory,
  forgetSceneReading,
  publishSceneEvents,
} from '../src/scenes/triggers.js';
import { chosen, markOf } from './helpers/scenes.js';

const KEY = 'transit-stop:1';
const blueprint = { type: 'transit-stop', key: KEY, deviceExternalId: () => KEY };

beforeEach(clearSceneMemory);

/** One bus, `minutes` away. */
const bus = (minutes, more = {}) => ({
  run: 'A|20261230',
  tripId: 'A',
  route: '24',
  scheduled: 1_798_650_000,
  time: 1_798_650_000,
  minutes,
  realtime: true,
  ...more,
});

const refusal = () => new GladysApiError(503, 'UNAVAILABLE', 'Not now');
const lost = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError');
const fetchFailed = (cause) =>
  Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(), cause) });

/**
 * A stop read after read. `read(departures, error)` answers what Gladys was
 * sent, as "live:5"; `error` makes the answers fail (all, or those of the marks
 * it returns an error for).
 */
function follower() {
  return async (departures, error) => {
    const sent = [];
    const gladys = {
      async publishSceneEvent(key, data) {
        const mark = markOf(key, data);
        sent.push(mark);
        const failure = error?.(mark.replace('old', 'live'));
        if (failure) throw failure;
      },
    };
    await publishSceneEvents(gladys, blueprint, 'Stop', { departures }, 'en');
    return chosen(sent);
  };
}

test('an answer that is lost: the scene may have run, nothing is sent twice', async () => {
  const read = follower();
  await read([bus(12)]);
  assert.deepEqual(await read([bus(5)], lost), ['all:10', 'all:5', 'live:10', 'live:5']);
  assert.deepEqual(await read([bus(4)], lost), []);
  assert.deepEqual(await read([bus(3)], lost), ['all:3', 'live:3']);
  assert.deepEqual(await read([bus(2)]), ['all:2', 'live:2']);
  assert.deepEqual(await read([bus(2)]), []);
});

test('an event Gladys refused is sent at the next read, once', async () => {
  const read = follower();
  await read([bus(6)]);
  assert.deepEqual(await read([bus(5)], refusal), ['all:5', 'live:5']);
  assert.deepEqual(await read([bus(4)]), ['all:5', 'live:5']);
  assert.deepEqual(await read([bus(4)]), []);

  // One bus on two lines of the board is still one event.
  clearSceneMemory();
  await read([bus(6)]);
  await read([bus(5)], refusal);
  assert.deepEqual(await read([bus(5), bus(5)]), ['all:5', 'live:5']);
});

test('an event refused twice is given up', async () => {
  const read = follower();
  await read([bus(6)]);
  await read([bus(5)], refusal);
  assert.deepEqual(await read([bus(5)], refusal), ['all:5', 'live:5']);
  assert.deepEqual(await read([bus(4)]), []);
  assert.deepEqual(await read([bus(3)]), ['all:3', 'live:3']);
});

test('only the lowest mark is tried again: a lower one makes it stale', async () => {
  let read = follower();
  await read([bus(12)]);
  assert.deepEqual(await read([bus(4)], refusal), ['all:10', 'all:5', 'live:10', 'live:5']);
  assert.deepEqual(await read([bus(4)]), ['all:5', 'live:5']);
  assert.deepEqual(await read([bus(4)]), []);

  // Refused at 9 minutes, back with the bus at the stop: no "10 minutes".
  clearSceneMemory();
  read = follower();
  await read([bus(12)]);
  assert.deepEqual(await read([bus(9)], refusal), ['all:10', 'live:10']);
  const live = (events) => events.filter((event) => event.startsWith('live:'));
  assert.deepEqual(live(await read([bus(0)])), ['live:1', 'live:2', 'live:3', 'live:5']);

  // The lower one was taken in the same read, or before.
  clearSceneMemory();
  read = follower();
  await read([bus(12)]);
  await read([bus(4)], (mark) => (mark.endsWith(':10') ? refusal() : null));
  assert.deepEqual(await read([bus(4)]), []);
});

test('a mark no longer true at the next read is given up', async () => {
  const read = follower();
  await read([bus(6)]);
  await read([bus(5)], refusal);
  assert.deepEqual(await read([bus(6)]), []);
  assert.deepEqual(await read([bus(4)]), []);
});

test('nothing is tried again for a bus that has left', async () => {
  let read = follower();
  await read([bus(6)]);
  await read([bus(5)], refusal);
  // Off the board, then on it again: the second try was for that read.
  assert.deepEqual(await read([]), []);
  assert.deepEqual(await read([bus(5)]), []);

  // Still listed, a few seconds after its time.
  for (const [gone, expected] of [
    [true, []],
    [false, ['all:1', 'live:1']],
  ]) {
    clearSceneMemory();
    read = follower();
    await read([bus(2)]);
    await read([bus(1)], refusal);
    assert.deepEqual(await read([bus(0, { gone })]), expected);
  }
});

test('a bus already gone starts nothing, however far it was at the read before', async () => {
  for (const realtime of [true, false]) {
    clearSceneMemory();
    const read = follower();
    await read([bus(6, { realtime })]);
    assert.deepEqual(await read([bus(0, { realtime, gone: true })]), []);
    // Expected again, a little later: it is still to come, and starts them.
    const marks = await read([bus(0, { realtime })]);
    assert.deepEqual(
      marks.filter((mark) => mark.startsWith('all:')),
      ['all:1', 'all:2', 'all:3', 'all:5'],
    );
  }
});

test('nothing is tried again across an outage', async () => {
  const read = follower();
  await read([bus(6)]);
  await read([bus(5)], refusal);
  forgetSceneReading(KEY);
  assert.deepEqual(await read([bus(5)]), []);
});

test('each kind of scene has its own second try', async () => {
  let read = follower();
  await read([bus(6)]);
  await read([bus(5)], (mark) => (mark === 'live:5' ? refusal() : null));
  assert.deepEqual(await read([bus(5)]), ['live:5']);

  // Refused on the timetable, tried again on the bus, tracked since.
  clearSceneMemory();
  read = follower();
  await read([bus(6, { realtime: false })]);
  assert.deepEqual(await read([bus(5, { realtime: false })], refusal), ['all:5']);
  assert.deepEqual(await read([bus(5)]), ['all:5', 'live:5']);
  assert.deepEqual(await read([bus(5)]), []);
});

test('what tells a connection never made from one cut', async () => {
  const twoAddresses = {
    code: 'EHOSTUNREACH',
    errors: [{ code: 'EHOSTUNREACH', syscall: 'connect' }],
  };
  for (const [cause, again] of [
    [{ code: 'ECONNREFUSED' }, true],
    [{ code: 'ENOTFOUND', syscall: 'getaddrinfo' }, true],
    [{ code: 'EAI_AGAIN', syscall: 'getaddrinfo' }, true],
    [{ code: 'UND_ERR_CONNECT_TIMEOUT' }, true],
    [{ code: 'EHOSTUNREACH', syscall: 'connect' }, true],
    [{ code: 'ETIMEDOUT', syscall: 'connect' }, true],
    [twoAddresses, true],
    [{ code: 'ETIMEDOUT', syscall: 'read' }, false],
    [{ code: 'ECONNRESET', syscall: 'read' }, false],
    [{ code: 'EPIPE', syscall: 'write' }, false],
    [{ code: 'UND_ERR_SOCKET' }, false],
    [{ code: 'UND_ERR_HEADERS_TIMEOUT' }, false],
  ]) {
    clearSceneMemory();
    const read = follower();
    await read([bus(6)]);
    await read([bus(5)], () => fetchFailed(cause));
    const expected = again ? ['all:5', 'live:5'] : [];
    assert.deepEqual(await read([bus(5)]), expected, JSON.stringify(cause));
  }
});

test('the errors of the SDK itself, against a server that fails in every way', async (t) => {
  /** @type {(request: object, response: object) => void} */
  let answer;
  let received = 0;
  const server = createServer((request, response) => {
    request.resume().on('end', () => {
      received += 1;
      answer(request, response);
    });
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  // A port nobody listens on: taken, then given back.
  const closed = createServer();
  await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const closedPort = closed.address().port;
  await new Promise((resolve) => closed.close(resolve));

  const sdk = (to, requestTimeout = 5_000) =>
    new GladysIntegration({
      hostApiUrl: `http://127.0.0.1:${to}`,
      token: 'test',
      selector: 'test',
      requestTimeout,
    });
  const accept = (_request, response) => response.end('{}');
  const status = (code) => (_request, response) => {
    response.statusCode = code;
    response.end('{}');
  };
  const read = (gladys, minutes) =>
    publishSceneEvents(gladys, blueprint, 'Stop', { departures: [bus(minutes)] }, 'en');

  for (const [name, failing, fails, again] of [
    ['refused', sdk(port), status(503), true],
    ['too many events', sdk(port), status(429), true],
    ['never reached', sdk(closedPort), accept, true],
    ['no answer', sdk(port, 100), () => {}, false],
    ['cut', sdk(port), (request) => request.socket.destroy(), false],
    ['unreadable', sdk(port), (_request, response) => response.end('{'), false],
  ]) {
    clearSceneMemory();
    answer = fails;
    await read(failing, 6);
    await read(failing, 5);
    received = 0;
    answer = accept;
    await read(sdk(port), 4);
    // The first trigger, and the two answers of the second.
    assert.equal(received, again ? 3 : 0, name);
  }
});
