/**
 * @jest-environment node
 *
 * cached_data freshness and replacement, against a real SQLite file.
 * expires_at is stored as an ISO string; it used to be compared to
 * datetime('now') as text, so an expired row stayed "fresh" until midnight UTC,
 * and rows were never replaced because the table has no unique key.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'torn-cache-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');

jest.mock('../../../utils/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const sqlite3 = require('sqlite3');
const { initializeSchema } = require('../../../db/schema');
const dataService = require('../../../services/data/data-service');
const pollingService = require('../../../services/polling/polling-service');

function query(sql, params = []) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(process.env.DB_PATH);
    db.all(sql, params, (err, rows) => {
      db.close();
      if (err) reject(err); else resolve(rows);
    });
  });
}

function insertRow(userId, dataType, data, expiresAt) {
  return query(
    'INSERT INTO cached_data (user_id, data_type, data, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
    [userId, dataType, JSON.stringify(data), expiresAt.toISOString(), new Date().toISOString()],
  );
}

beforeAll(async () => {
  await initializeSchema();
});

beforeEach(async () => {
  await query('DELETE FROM cached_data');
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('a row that expired a second ago is not served', async () => {
  await insertRow(7, 'user_bars', { energy: 1 }, new Date(Date.now() - 1000));
  await expect(dataService._getCachedUserData(7, ['bars'])).resolves.toBeNull();
});

test('a row that expires in a minute is served', async () => {
  await insertRow(7, 'user_bars', { energy: 1 }, new Date(Date.now() + 60000));
  await expect(dataService._getCachedUserData(7, ['bars'])).resolves.toEqual({ energy: 1 });
});

test('expired faction and Torn rows are not served', async () => {
  const past = new Date(Date.now() - 1000);
  await insertRow(0, 'faction_9_basic', { name: 'old' }, past);
  await insertRow(0, 'torn_items', { items: 'old' }, past);
  await expect(dataService._getCachedFactionData(9, ['basic'])).resolves.toBeNull();
  await expect(dataService._getCachedTornData(['items'])).resolves.toBeNull();
});

test('caching the same key twice keeps one row and serves the newest data', async () => {
  await dataService._cacheUserData(7, ['bars'], { energy: 1 });
  await dataService._cacheUserData(7, ['bars'], { energy: 2 });
  const rows = await query("SELECT data FROM cached_data WHERE user_id = 7 AND data_type = 'user_bars'");
  expect(rows).toHaveLength(1);
  await expect(dataService._getCachedUserData(7, ['bars'])).resolves.toEqual({ energy: 2 });
});

test('with leftover duplicate rows the freshest one wins', async () => {
  await insertRow(7, 'user_profile', { v: 'later' }, new Date(Date.now() + 120000));
  await insertRow(7, 'user_profile', { v: 'sooner' }, new Date(Date.now() + 60000));
  await expect(dataService._getCachedUserData(7, ['profile'])).resolves.toEqual({ v: 'later' });
});

test('replacing one key leaves other users and types alone', async () => {
  await dataService._cacheUserData(7, ['bars'], { energy: 1 });
  await dataService._cacheUserData(8, ['bars'], { energy: 5 });
  await dataService._cacheFactionData(9, ['basic'], { name: 'f' });
  await dataService._cacheUserData(7, ['bars'], { energy: 3 });
  const rows = await query('SELECT user_id, data_type FROM cached_data ORDER BY user_id, data_type');
  expect(rows).toEqual([
    { user_id: 0, data_type: 'faction_9_basic' },
    { user_id: 7, data_type: 'user_bars' },
    { user_id: 8, data_type: 'user_bars' },
  ]);
  await expect(dataService._getCachedUserData(8, ['bars'])).resolves.toEqual({ energy: 5 });
});

test('the poller replaces its rows too, and the data service reads them', async () => {
  await pollingService._storeUserData(7, ['bars'], { energy: 1 });
  await pollingService._storeUserData(7, ['bars'], { energy: 4 });
  await pollingService._storeFactionData(9, ['basic'], { name: 'a' });
  await pollingService._storeFactionData(9, ['basic'], { name: 'b' });
  await pollingService._storeTornData(['items'], { n: 1 });
  await pollingService._storeTornData(['items'], { n: 2 });
  const rows = await query('SELECT COUNT(*) AS n FROM cached_data');
  expect(rows[0].n).toBe(3);
  await expect(dataService._getCachedUserData(7, ['bars'])).resolves.toEqual({ energy: 4 });
  await expect(dataService._getCachedFactionData(9, ['basic'])).resolves.toEqual({ name: 'b' });
  await expect(dataService._getCachedTornData(['items'])).resolves.toEqual({ n: 2 });
});
