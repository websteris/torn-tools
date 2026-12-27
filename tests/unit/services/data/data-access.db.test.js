/**
 * @jest-environment node
 *
 * Whose key answers a data request and who may read the cached answer, against
 * a real SQLite file and a fake Torn. Faction "stats" is private: Torn gives it
 * only to a key with access to that faction.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'torn-access-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');

jest.mock('../../../../utils/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../../../../db/models/api-key', () => ({ getKeyValue: jest.fn() }));

const sqlite3 = require('sqlite3');
const { initializeSchema } = require('../../../../db/schema');
const apiKeyModel = require('../../../../db/models/api-key');
const dataService = require('../../../../services/data/data-service');
const pollingService = require('../../../../services/polling/polling-service');
const TornApiClient = require('../../../../services/torn-api/client');

const MEMBER = 1; // in faction 9, has a key
const OUTSIDER = 2;
const KEYS = { 1: 'memberkey0000001', 2: 'outsiderkey00002' };

function query(sql, params = []) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(process.env.DB_PATH);
    db.all(sql, params, (err, rows) => {
      db.close();
      if (err) reject(err); else resolve(rows);
    });
  });
}

const addKey = (userId) => query(
  "INSERT INTO api_keys (id, user_id, key_name, key_value, active) VALUES (?, ?, 'k', 'x', 1)",
  [userId, userId],
);

// Every request that reaches Torn, answered like Torn does.
let sent;
let answers;
function fakeTorn(url, { params }) {
  sent.push({ url, key: params.key });
  if (/faction.*stats/.test(url) && params.key !== KEYS[MEMBER]) {
    return Promise.resolve({ data: { error: { code: 7, error: 'Incorrect ID-entity relation' } } });
  }
  answers += 1;
  return Promise.resolve({ data: { answer: answers } });
}

beforeAll(async () => {
  await initializeSchema();
});

beforeEach(async () => {
  await query('DELETE FROM cached_data');
  await query('DELETE FROM api_keys');
  sent = [];
  answers = 0;
  apiKeyModel.getKeyValue.mockImplementation(async (id) => KEYS[id]);
  for (const service of [dataService, pollingService]) {
    jest.spyOn(service.apiClient.http, 'get').mockImplementation(fakeTorn);
  }
});

afterEach(() => jest.restoreAllMocks());
afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

describe('private faction stats', () => {
  test("are never fetched with another user's key", async () => {
    await addKey(MEMBER);
    await expect(dataService.getFactionData(9, ['stats'], { userId: OUTSIDER }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(dataService.getFactionData(9, ['basic', 'stats'], { userId: OUTSIDER }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(sent).toEqual([]);
  });

  test("a member's cached answer is not served to somebody else", async () => {
    await addKey(MEMBER);
    await addKey(OUTSIDER);
    await expect(dataService.getFactionData(9, ['stats'], { userId: MEMBER })).resolves.toEqual({ answer: 1 });
    await expect(dataService.getFactionData(9, ['stats'], { userId: OUTSIDER }))
      .rejects.toMatchObject({ tornCode: 7 });
    // the member still gets the cached copy
    await expect(dataService.getFactionData(9, ['stats'], { userId: MEMBER })).resolves.toEqual({ answer: 1 });
    expect(sent.map((r) => r.key)).toEqual([KEYS[MEMBER], KEYS[OUTSIDER]]);
  });

  test('a shared row left by an older version is ignored', async () => {
    await addKey(OUTSIDER);
    await query(
      "INSERT INTO cached_data (user_id, data_type, data, expires_at) VALUES (0, 'faction_9_stats', '{\"old\":1}', ?)",
      [new Date(Date.now() + 60000).toISOString()],
    );
    await expect(dataService.getFactionData(9, ['stats'], { userId: OUTSIDER }))
      .rejects.toMatchObject({ tornCode: 7 });
  });
});

test('public faction data still works without a key of your own, and is shared', async () => {
  await addKey(MEMBER);
  await expect(dataService.getFactionData(9, ['basic'], { userId: OUTSIDER })).resolves.toEqual({ answer: 1 });
  await expect(dataService.getFactionData(9, ['basic'], { userId: MEMBER })).resolves.toEqual({ answer: 1 });
  expect(sent).toHaveLength(1);
});

describe('fresh data', () => {
  test('bypassCache reaches Torn every time', async () => {
    await addKey(MEMBER);
    const get = () => dataService.getUserData(MEMBER, 1, ['bars'], { bypassCache: true });
    await expect(get()).resolves.toEqual({ answer: 1 });
    await expect(get()).resolves.toEqual({ answer: 2 });
  });

  test('the poller stores a new answer on every poll', async () => {
    jest.spyOn(pollingService, '_getActiveUsers').mockResolvedValue([{ id: MEMBER, apiKey: KEYS[MEMBER] }]);
    await pollingService._pollUserData(['bars']);
    await pollingService._pollUserData(['bars']);
    const rows = await query("SELECT data FROM cached_data WHERE data_type = 'user_bars'");
    expect(rows).toEqual([{ data: '{"answer":2}' }]);
  });

  test.each([
    [['profile', 'bars', 'cooldowns'], 30],
    [['profile', 'travel'], 60],
    [['profile', 'personalstats'], 300],
  ])('%j is kept as long as its shortest-lived part, %i s', async (selections, seconds) => {
    await addKey(MEMBER);
    await dataService.getUserData(MEMBER, 1, selections);
    await pollingService._storeUserData(OUTSIDER, selections, {});
    const rows = await query('SELECT expires_at, created_at FROM cached_data ORDER BY user_id');
    expect(rows.map((r) => (new Date(r.expires_at) - new Date(r.created_at)) / 1000)).toEqual([seconds, seconds]);
  });
});

test('a cache that cannot be read or written does not lose the answer', async () => {
  await addKey(MEMBER);
  await query('ALTER TABLE cached_data RENAME TO cached_data_gone');
  try {
    await expect(dataService.getUserData(MEMBER, 1, ['bars'])).resolves.toEqual({ answer: 1 });
    await expect(dataService.getFactionData(9, ['basic'], { userId: MEMBER })).resolves.toEqual({ answer: 2 });
    await expect(dataService.getTornData(['items'], { userId: MEMBER })).resolves.toEqual({ answer: 3 });
  } finally {
    await query('ALTER TABLE cached_data_gone RENAME TO cached_data');
  }
});

test('two keys that start alike do not share answers in memory', async () => {
  const client = new TornApiClient();
  jest.spyOn(client.http, 'get').mockImplementation(fakeTorn);
  await expect(client.getUserData('samestart0000001', ['bars'])).resolves.toEqual({ answer: 1 });
  await expect(client.getUserData('samestart0000002', ['bars'])).resolves.toEqual({ answer: 2 });
});
