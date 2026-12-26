/**
 * @jest-environment node
 *
 * Torn allows 100 requests a minute with one key and answers error 5 above that.
 * The real client with a pretend transport and a pretend clock.
 */
jest.mock('../../../../utils/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const TornApiClient = require('../../../../services/torn-api/client');
const keyGuard = require('../../../../services/torn-api/key-guard');

const MINUTE = 60 * 1000;
let keyNumber = 0;
let key;
let sent; // [time, key] of every request that went out

function client(rateLimit) {
  const c = new TornApiClient({ baseUrl: 'https://torn.invalid', rateLimit });
  c.http.get = jest.fn(async (url, { params }) => {
    sent.push([Date.now(), params.key]);
    return { data: { ok: true } };
  });
  return c;
}

const ask = (c, apiKey = key) => c.getUserData(apiKey, ['bars'], { bypassCache: true });

// The most requests that went out within any 60 seconds
const busiestMinute = () => Math.max(...sent.map(([start]) => (
  sent.filter(([time]) => time >= start && time < start + MINUTE).length
)));

beforeEach(() => {
  jest.useFakeTimers();
  keyGuard.reset();
  sent = [];
  key = `ratelimit${String(++keyNumber).padStart(7, '0')}`;
});

afterEach(() => jest.useRealTimers());

test('requests that start together stay within the limit', async () => {
  const c = client(3);
  const all = Promise.all(Array.from({ length: 8 }, () => ask(c)));

  await jest.advanceTimersByTimeAsync(0);
  expect(sent).toHaveLength(3);

  await jest.advanceTimersByTimeAsync(3 * MINUTE);
  await all;
  expect(sent).toHaveLength(8);
  expect(busiestMinute()).toBe(3);
});

test('two clients count the requests of one key together', async () => {
  const [a, b] = [client(3), client(3)];
  const all = Promise.all([ask(a), ask(b), ask(a), ask(b)]);

  await jest.advanceTimersByTimeAsync(0);
  expect(sent).toHaveLength(3);

  await jest.advanceTimersByTimeAsync(2 * MINUTE);
  await all;
  expect(busiestMinute()).toBe(3);
});

test('a busy key does not hold up another key', async () => {
  const c = client(2);
  const busy = Promise.all([ask(c), ask(c), ask(c)]);
  await ask(c, 'anotherKey000001');

  expect(sent.filter(([, k]) => k === key)).toHaveLength(2);
  expect(sent.filter(([, k]) => k === 'anotherKey000001')).toHaveLength(1);

  await jest.advanceTimersByTimeAsync(2 * MINUTE);
  await busy;
});

test('a key Torn refuses during the wait is not sent again', async () => {
  const c = client(1);
  await ask(c);
  const waiting = ask(c);
  keyGuard.noteAnswer(key, '/user/', { code: 2, error: 'Incorrect key' });

  await jest.advanceTimersByTimeAsync(2 * MINUTE);
  expect(await waiting).toEqual({ error: { code: 2, error: 'Incorrect key' } });
  expect(sent).toHaveLength(1);
});
