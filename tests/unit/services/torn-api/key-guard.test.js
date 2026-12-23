/**
 * @jest-environment node
 *
 * Real TornApiClient against a local fake Torn server: a key or IP that Torn
 * refused is not used again until its pause is over.
 */
const http = require('http');

jest.mock('../../../../utils/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const { logger } = require('../../../../utils/logger');
const TornApiClient = require('../../../../services/torn-api/client');
const keyGuard = require('../../../../services/torn-api/key-guard');
const polling = require('../../../../services/polling/polling-service');

const MINUTE = 60 * 1000;
let server;
let baseUrl;
let hits;
let answer; // (url) => [status, body]
let now;

beforeAll((done) => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    hits.push(url.searchParams.get('key'));
    const [status, body] = answer(url);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }).listen(0, () => { // all addresses, like supertest: a 127.0.0.1 listener can share its port
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});

afterAll((done) => {
  server.closeAllConnections();
  server.close(done);
});

beforeEach(() => {
  jest.clearAllMocks();
  keyGuard.reset();
  hits = [];
  now = Date.now();
  jest.spyOn(Date, 'now').mockImplementation(() => now);
});

afterEach(() => jest.restoreAllMocks());

const client = () => new TornApiClient({ baseUrl });
const fail = (code, error = 'nope', status = 200) => () => [status, { error: { code, error } }];
const ok = () => [200, { name: 'x' }];
const ask = (key, selections = ['bars'], options = {}) =>
  client().getUserData(key, selections, { bypassCache: true, ...options });

test('an incorrect key is sent once, by any client, and other keys still work', async () => {
  answer = (url) => (url.searchParams.get('key') === 'bad' ? fail(2, 'Incorrect key')() : ok());

  const first = await ask('bad');
  expect(await ask('bad', ['travel'])).toEqual(first);
  now += 60 * MINUTE;
  await ask('bad', ['events'], { recheckKey: true });
  expect(await ask('good')).toEqual({ name: 'x' });
  expect(hits).toEqual(['bad', 'good']);
});

test('the polling service stops using a refused key', async () => {
  answer = fail(2, 'Incorrect key');
  polling.apiClient = client();
  jest.spyOn(polling, '_getActiveUsers').mockResolvedValue([{ id: 1, apiKey: 'bad' }]);
  const store = jest.spyOn(polling, '_storeUserData').mockResolvedValue();

  for (const selection of ['cooldowns', 'bars', 'travel', 'events', 'cooldowns', 'bars']) {
    await polling._pollUserData([selection]);
  }
  expect(hits).toHaveLength(1);
  expect(store).not.toHaveBeenCalled();
});

test.each([[5, 1], [10, 60], [13, 60], [14, 60], [18, 60]])(
  'error %i pauses the key for %i minutes, then it is tried again', async (code, minutes) => {
    answer = fail(code);
    await ask('k');
    answer = ok;
    now += minutes * MINUTE - 1;
    expect(await ask('k')).toEqual({ error: { code, error: 'nope' } });
    now += 1;
    expect(await ask('k')).toEqual({ name: 'x' });
    expect(hits).toHaveLength(2);
  });

test.each([[8, 60], [9, 10]])('error %i pauses every key for %i minutes', async (code, minutes) => {
  answer = fail(code);
  await ask('a');
  answer = ok;
  await ask('b');
  expect(hits).toEqual(['a']);
  now += minutes * MINUTE;
  await ask('b');
  expect(hits).toEqual(['a', 'b']);
});

test('a too low access level only pauses that request', async () => {
  answer = fail(16);
  await ask('k', ['events']);
  answer = ok;
  await ask('k', ['events']);
  expect(await ask('k', ['bars'])).toEqual({ name: 'x' });
  expect(hits).toHaveLength(2);
});

test('errors a retry can fix are not paused', async () => {
  answer = fail(17);
  await ask('k');
  await ask('k');
  expect(hits).toHaveLength(2);
});

test('recheckKey asks again after the owner unpaused the key and lifts the pause', async () => {
  answer = fail(18);
  await ask('k');
  answer = ok;
  expect(await ask('k', ['basic'], { recheckKey: true })).toEqual({ name: 'x' });
  expect(await ask('k')).toEqual({ name: 'x' });
});

test('a Torn error with an HTTP error status counts too', async () => {
  answer = fail(2, 'Incorrect key', 403);
  await expect(ask('bad')).rejects.toMatchObject({ code: 2 });
  expect(await ask('bad')).toEqual({ error: { code: 2, error: 'Incorrect key' } });
  expect(hits).toHaveLength(1);
});

test('the key is not written to the log', async () => {
  answer = fail(2);
  await ask('SECRETKEY1234567');
  expect(logger.warn).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(Object.values(logger).map((f) => f.mock.calls))).not.toContain('SECRETKEY');
});
