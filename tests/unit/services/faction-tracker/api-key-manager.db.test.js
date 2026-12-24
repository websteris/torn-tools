/**
 * @jest-environment node
 *
 * Which key the faction tracker polls with, against a real SQLite file and the
 * real key model.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'torn-keys-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');
process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef';

jest.mock('../../../../utils/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const { initializeSchema, getConnection } = require('../../../../db/schema');
const apiKeyModel = require('../../../../db/models/api-key');
const keyGuard = require('../../../../services/torn-api/key-guard');
const { getApiKeyForUser, getApiKeyForUsers } = require('../../../../services/faction-tracker/api-key-manager');

const [A, B, C] = ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb', 'cccccccccccccccc'];
const addKey = (user_id, key_value) => apiKeyModel.create({ user_id, key_name: 'k', key_value });
const run = (sql) => new Promise((resolve, reject) => {
  const db = getConnection();
  db.run(sql, (err) => { db.close(); if (err) reject(err); else resolve(); });
});

beforeAll(() => initializeSchema());
beforeEach(async () => {
  keyGuard.reset();
  await run('DELETE FROM api_keys');
});
afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

test('a deleted, switched off or replaced key is not used again', async () => {
  const first = await addKey(1, A);
  await expect(getApiKeyForUser(1)).resolves.toBe(A);
  await expect(getApiKeyForUsers([1])).resolves.toBe(A);

  await apiKeyModel.update(first.id, 1, { key_value: B });
  await expect(getApiKeyForUser(1)).resolves.toBe(B);
  await expect(getApiKeyForUsers([1])).resolves.toBe(B);

  await apiKeyModel.update(first.id, 1, { active: false });
  await expect(getApiKeyForUsers([1])).resolves.toBeNull();

  await apiKeyModel.update(first.id, 1, { active: true });
  await expect(getApiKeyForUsers([1])).resolves.toBe(B);
  await apiKeyModel.delete(first.id, 1);
  await expect(getApiKeyForUser(1)).resolves.toBeNull();
  await expect(getApiKeyForUsers([1])).resolves.toBeNull();
});

test('polls take turns over the keys of all users', async () => {
  await addKey(1, A);
  await addKey(2, B);
  await addKey(3, C);
  const used = [];
  for (let i = 0; i < 6; i += 1) used.push(await getApiKeyForUsers([1, 2, 3]));
  expect(used).toEqual([A, B, C, A, B, C]);
});

test('an excluded key is left out, and only the users asked for count', async () => {
  await addKey(1, A);
  await addKey(2, B);
  await addKey(3, C);
  await expect(getApiKeyForUsers([1, 2], [A])).resolves.toBe(B);
  await expect(getApiKeyForUsers([1], [A])).resolves.toBeNull();
});

test('a key Torn refused steps aside for a good one', async () => {
  await addKey(1, A);
  await addKey(2, B);
  keyGuard.noteAnswer(A, '/v2/faction', { code: 2, error: 'Incorrect key' });
  for (let i = 0; i < 3; i += 1) {
    await expect(getApiKeyForUsers([1, 2])).resolves.toBe(B);
  }
  // Another good key of the same user counts too
  await addKey(1, C);
  await expect(getApiKeyForUser(1)).resolves.toBe(C);
});

test('with refused keys only, one is still returned so the log shows why Torn refused it', async () => {
  await addKey(1, A);
  keyGuard.noteAnswer(A, '/v2/faction', { code: 2, error: 'Incorrect key' });
  await expect(getApiKeyForUsers([1])).resolves.toBe(A);
});

test('a key that cannot be decrypted is skipped', async () => {
  const broken = await addKey(1, A);
  await run(`UPDATE api_keys SET key_value = 'garbage' WHERE id = ${broken.id}`);
  await addKey(2, B);
  await expect(getApiKeyForUsers([1, 2])).resolves.toBe(B);
  await expect(getApiKeyForUser(1)).resolves.toBeNull();
});
