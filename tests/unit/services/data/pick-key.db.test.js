/**
 * @jest-environment node
 *
 * Which API key page data is fetched with, against the real schema in a temporary
 * SQLite file. It was always the first active key, also when Torn had refused it
 * and the user had added a working one. Only the HTTP call is replaced; no network.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'torn-pick-key-'));
process.env.NODE_ENV = 'test';
process.env.DB_PATH = path.join(tmpDir, 'test.db');
process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef';

jest.mock('../../../../utils/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const { initializeSchema } = require('../../../../db/schema');
const apiKeyModel = require('../../../../db/models/api-key');
const keyGuard = require('../../../../services/torn-api/key-guard');
const dataService = require('../../../../services/data/data-service');

const A = 'A'.repeat(16);
const B = 'B'.repeat(16);
const C = 'C'.repeat(16);
const addKey = (user_id, key_value, active = true) =>
  apiKeyModel.create({ user_id, key_name: 'k', key_value, active });
const refuse = (key) => keyGuard.noteAnswer(key, '/user', { code: 2, error: 'Incorrect key' });

beforeAll(() => initializeSchema());
beforeEach(async () => {
  for (const user of [7, 8, 9]) await apiKeyModel.deleteAllForUser(user);
  jest.restoreAllMocks();
  jest.spyOn(dataService.apiClient.http, 'get').mockRejectedValue(new Error('no network in tests'));
  keyGuard.reset();
});
afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

test('page data moves on to the next key after Torn refused the first', async () => {
  await addKey(7, A);
  await addKey(7, B);
  const send = jest.spyOn(dataService.apiClient.http, 'get').mockImplementation(async (url, { params }) => (
    params.key === A
      ? { data: { error: { code: 2, error: 'Incorrect key' } } }
      : { data: { level: 50 } }
  ));

  await expect(dataService.getUserData(7, 7, ['profile'])).rejects.toThrow('Incorrect key');
  await expect(dataService.getUserData(7, 7, ['profile'])).resolves.toEqual({ level: 50 });
  expect(send).toHaveBeenCalledTimes(2);
});

test('inactive and undecryptable keys are passed over', async () => {
  await addKey(7, A, false);
  await addKey(7, B);
  await addKey(7, C);
  await expect(dataService._getUserApiKey(7)).resolves.toBe(B);
  jest.spyOn(apiKeyModel, 'getKeyValue').mockRejectedValueOnce(new Error('bad key'));
  await expect(dataService._getUserApiKey(7)).resolves.toBe(C);
});

test("a user whose keys were all refused gets Torn's reason, not somebody else's key", async () => {
  await addKey(8, C);
  await addKey(7, A);
  await addKey(7, B);
  refuse(A);
  refuse(B);
  await expect(dataService._getUserApiKey(7)).resolves.toBe(A);
  await expect(dataService._getApiKey(7)).resolves.toBe(A);
});

test('shared data for a user without a key uses the oldest key that works', async () => {
  await addKey(7, A);
  await addKey(8, B);
  await expect(dataService._getApiKey(9)).resolves.toBe(A);
  refuse(A);
  await expect(dataService._getApiKey(9)).resolves.toBe(B);
  await expect(dataService._getUserApiKey(9)).resolves.toBeNull();
  await expect(dataService._getUserApiKey(undefined)).resolves.toBeNull();
});
