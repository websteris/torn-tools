/**
 * @jest-environment node
 *
 * Which users get polled, against the real schema in a temporary SQLite file.
 * The query used to join the SQLite users table. Accounts live in Postgres and
 * nothing fills that table, so no user was ever polled.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'torn-users-'));
process.env.NODE_ENV = 'test';
process.env.DB_PATH = path.join(tmpDir, 'test.db');
process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef';

jest.mock('../../../../services/torn-api/client');
jest.mock('../../../../utils/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const { initializeSchema } = require('../../../../db/schema');
const apiKeyModel = require('../../../../db/models/api-key');
const dataService = require('../../../../services/data/data-service');
const keyGuard = require('../../../../services/torn-api/key-guard');
const polling = require('../../../../services/polling/polling-service');

const A = 'A'.repeat(16);
const B = 'B'.repeat(16);
const C = 'C'.repeat(16);
const addKey = (user_id, key_value, active = true) =>
  apiKeyModel.create({ user_id, key_name: 'k', key_value, active });

beforeAll(() => initializeSchema());
beforeEach(async () => {
  for (const user of [7, 8, 9]) await apiKeyModel.deleteAllForUser(user);
  jest.restoreAllMocks();
  jest.clearAllMocks();
});
afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

test('a key added through the API is polled, and its owner reads the answer from the cache', async () => {
  await addKey(7, A);
  polling.apiClient.getUserData.mockResolvedValue({ energy: { current: 5 } });

  await polling._pollUserData(['bars']);

  expect(polling.apiClient.getUserData.mock.calls).toEqual([[A, ['bars']]]);
  await expect(dataService.getUserData(7, 7, ['bars'])).resolves.toEqual({ energy: { current: 5 } });
  expect(dataService.apiClient.getUserData).not.toHaveBeenCalled();
});

test('a user with several keys is polled once, with the oldest active one', async () => {
  await addKey(7, A, false);
  await addKey(7, B);
  await addKey(8, C);
  await addKey(7, C);
  await expect(polling._getActiveUsers()).resolves.toEqual([
    { id: 7, apiKey: B }, { id: 8, apiKey: C },
  ]);
});

test('a key Torn refused is passed over, and a user with no other key is left out', async () => {
  await addKey(7, A);
  await addKey(7, B);
  await addKey(8, A);
  jest.spyOn(keyGuard, 'isKeyPaused').mockImplementation((key) => key === A);
  await expect(polling._getActiveUsers()).resolves.toEqual([{ id: 7, apiKey: B }]);
});

test('a key that cannot be decrypted does not stop the others', async () => {
  await addKey(7, A);
  await addKey(7, B);
  await addKey(8, C);
  jest.spyOn(apiKeyModel, 'getKeyValue').mockRejectedValueOnce(new Error('bad key'));
  await expect(polling._getActiveUsers()).resolves.toEqual([
    { id: 7, apiKey: B }, { id: 8, apiKey: C },
  ]);
});
