/**
 * @jest-environment node
 *
 * Which factions get polled, against the real schema in a temporary SQLite file.
 * The query used to read users.faction_id, a column that does not exist, so no
 * faction was ever polled. Only the Torn client is replaced; no network.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'torn-factions-'));
process.env.NODE_ENV = 'test';
process.env.DB_PATH = path.join(tmpDir, 'test.db');

jest.mock('../../../../services/torn-api/client');
jest.mock('../../../../db/models/api-key');
jest.mock('../../../../utils/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const sqlite3 = require('sqlite3');
const { initializeSchema } = require('../../../../db/schema');
const apiKeyModel = require('../../../../db/models/api-key');
const keyGuard = require('../../../../services/torn-api/key-guard');
const polling = require('../../../../services/polling/polling-service');

function query(sql, params = []) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(process.env.DB_PATH);
    db.all(sql, params, (err, rows) => {
      db.close();
      if (err) reject(err); else resolve(rows);
    });
  });
}

async function addUser(id, { active = 1 } = {}) {
  // No row in users: accounts live in Postgres, and the app never fills that table.
  await query('INSERT INTO api_keys (id, user_id, key_name, key_value, active) VALUES (?, ?, ?, ?, ?)',
    [id * 10, id, 'k', 'encrypted', active]);
}

function cache(userId, dataType, json, createdAt = '2026-01-01T00:00:00.000Z') {
  return query('INSERT INTO cached_data (user_id, data_type, data, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
    [userId, dataType, json, createdAt, createdAt]);
}

const profile = (id, name = `Faction ${id}`) =>
  JSON.stringify({ faction: { faction_id: id, faction_name: name } });

beforeAll(() => initializeSchema());

beforeEach(async () => {
  for (const table of ['cached_data', 'api_keys']) await query(`DELETE FROM ${table}`);
  jest.clearAllMocks();
  keyGuard.reset();
  apiKeyModel.getKeyValue.mockImplementation(async (keyId, userId) => `key-${keyId}-${userId}`);
});

afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

test('a poll cycle finds the faction in the profile and caches its data', async () => {
  await addUser(1);
  polling.apiClient.getUserData.mockResolvedValue(JSON.parse(profile(500)));
  polling.apiClient.getFactionData.mockResolvedValue({ ID: 500, name: 'Faction 500' });

  await polling._pollUserData(['profile', 'personalstats']);
  await polling._pollFactionData(['basic']);

  expect(polling.apiClient.getFactionData.mock.calls).toEqual([['key-10-1', 500, ['basic']]]);
  const [row] = await query("SELECT data FROM cached_data WHERE user_id = 0 AND data_type = 'faction_500_basic'");
  expect(JSON.parse(row.data).name).toBe('Faction 500');
});

test('two members of one faction give one poll', async () => {
  await addUser(1);
  await addUser(2);
  await cache(1, 'user_profile_personalstats', profile(500));
  await cache(2, 'user_profile_personalstats', profile(500));
  await expect(polling._getActiveFactions()).resolves.toEqual([
    { faction_id: 500, faction_name: 'Faction 500', apiKey: 'key-10-1' },
  ]);
});

test("another member's key is used when the first cannot be decrypted", async () => {
  await addUser(1);
  await addUser(2);
  await cache(1, 'user_profile_personalstats', profile(500));
  await cache(2, 'user_profile_personalstats', profile(500));
  apiKeyModel.getKeyValue.mockRejectedValueOnce(new Error('bad key'));
  const factions = await polling._getActiveFactions();
  expect(factions.map((f) => f.apiKey)).toEqual(['key-20-2']);
});

test("another member's key is used when Torn refused the first", async () => {
  await addUser(1);
  await addUser(2);
  await cache(1, 'user_profile_personalstats', profile(500));
  await cache(2, 'user_profile_personalstats', profile(500));
  keyGuard.noteAnswer('key-10-1', '/user', { code: 2, error: 'Incorrect key' });
  const factions = await polling._getActiveFactions();
  expect(factions.map((f) => f.apiKey)).toEqual(['key-20-2']);
  keyGuard.noteAnswer('key-20-2', '/user', { code: 2, error: 'Incorrect key' });
  await expect(polling._getActiveFactions()).resolves.toEqual([]);
});

test('the newest profile wins, also when the user has left every faction', async () => {
  await addUser(1);
  await addUser(2);
  for (const id of [1, 2]) await cache(id, 'user_profile_personalstats_cooldowns', profile(500), '2026-01-01T00:00:00.000Z');
  await cache(1, 'user_profile_personalstats', profile(600), '2026-01-02T00:00:00.000Z');
  await cache(2, 'user_profile_personalstats', profile(0, 'None'), '2026-01-02T00:00:00.000Z');
  const factions = await polling._getActiveFactions();
  expect(factions.map((f) => f.faction_id)).toEqual([600]);
});

test('inactive keys, broken rows and rows without a profile are skipped', async () => {
  await addUser(1, { active: 0 });
  await addUser(2);
  await addUser(3);
  await cache(1, 'user_profile_personalstats', profile(500));
  await cache(2, 'user_profile_personalstats', '{cut off');
  await cache(3, 'user_bars', '{"energy":{"current":5}}');
  await cache(0, 'faction_700_basic', profile(700));
  await expect(polling._getActiveFactions()).resolves.toEqual([]);
});

test('Torn data is polled with the oldest key that is active, decrypts and was not refused', async () => {
  await addUser(1, { active: 0 });
  for (const id of [2, 3, 4]) await addUser(id);
  await expect(polling._getAnyValidApiKey()).resolves.toBe('key-20-2');

  keyGuard.noteAnswer('key-20-2', '/user', { code: 2, error: 'Incorrect key' });
  await expect(polling._getAnyValidApiKey()).resolves.toBe('key-30-3');

  apiKeyModel.getKeyValue.mockImplementation(async (keyId, userId) => {
    if (keyId === 30) throw new Error('bad key');
    return `key-${keyId}-${userId}`;
  });
  polling.apiClient.getTornData.mockResolvedValue({ items: {} });
  await polling._pollTornData(['items']);
  expect(polling.apiClient.getTornData.mock.calls).toEqual([['key-40-4', ['items']]]);

  keyGuard.noteAnswer('key-40-4', '/torn', { code: 2, error: 'Incorrect key' });
  await expect(polling._getAnyValidApiKey()).resolves.toBeNull();
});
