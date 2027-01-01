/**
 * @jest-environment node
 *
 * Ordinary mistakes get an answer that says what is wrong. Each of these used to
 * be a bare 500 "Internal server error". Real routes, services and SQLite file;
 * only the Postgres account model and the session check are replaced.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'torn-answers-'));
process.env.NODE_ENV = 'test';
process.env.DB_PATH = path.join(tmpDir, 'test.db');
process.env.CORS_ORIGIN = 'https://one.example, https://two.example';

// The encryption key must be 32 bytes; the built-in default is not.
process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef';

jest.mock('../../models/userAccount', () => ({
  getUserAccountById: jest.fn(), getUserAccountByUsername: jest.fn(), createUserAccount: jest.fn(),
}));

const request = require('supertest');
const accounts = require('../../models/userAccount');
const authService = require('../../services/auth/auth-service');
const TornApiClient = require('../../services/torn-api/client');
const { initializeSchema } = require('../../db/schema');
const app = require('../../server');

const send = (method, url, body) =>
  request(app)[method](url).set('Cookie', 'session_token=t').send(body);

beforeAll(() => initializeSchema());
afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(authService, 'verifyToken').mockResolvedValue({ player_id: 7, username: 'neo' });
  accounts.getUserAccountById.mockResolvedValue(null);
  accounts.getUserAccountByUsername.mockResolvedValue(null);
  accounts.createUserAccount.mockImplementation(async (user) => user);
});

describe('register', () => {
  const register = (body) =>
    request(app).post('/api/auth/register').send({ username: 'neo', password: 'pw', ...body });

  test.each([[undefined], [99999999999]])('player_id %s -> 400 naming player_id', async (player_id) => {
    const res = await register({ player_id });
    expect(res.status).toBe(400);
    expect(res.body.error.field).toBe('player_id');
    expect(accounts.createUserAccount).not.toHaveBeenCalled();
  });

  test('without a name the username is used', async () => {
    const res = await register({ player_id: 7 });
    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({ player_id: 7, name: 'neo', raw_data: { name: 'neo' } });
    expect(res.body.user).not.toHaveProperty('password_hash');
  });

  test('a username another player has -> 400 naming username', async () => {
    accounts.getUserAccountByUsername.mockResolvedValue({ player_id: 8, username: 'neo' });
    const res = await register({ player_id: 7 });
    expect(res.status).toBe(400);
    expect(res.body.error).toEqual({
      code: 'VALIDATION_ERROR', message: 'Username already taken', field: 'username',
    });
    expect(accounts.createUserAccount).not.toHaveBeenCalled();
  });
});

test.each(['/api/data/user', '/api/data/torn', '/api/data/faction/5'])(
  '%s without an active key -> 403 that says so', async (url) => {
    const res = await send('get', url);
    expect(res.status).toBe(403);
    expect(res.body.error.message).toMatch(/No active Torn API key/);
  });

test('verifying a key that does not exist -> 404', async () => {
  expect((await send('post', '/api/keys/77/verify', {})).status).toBe(404);
});

test('a key that is switched off stays in the list, and can be switched on again', async () => {
  const ask = jest.spyOn(TornApiClient.prototype, 'request').mockResolvedValue({ player_id: 7 });
  const { id } = (await send('post', '/api/keys', { key_name: 'main', key_value: 'abcdefghijklmnop' })).body.key;

  await send('put', `/api/keys/${id}`, { active: false });
  expect((await send('get', '/api/keys')).body.keys).toEqual([
    expect.objectContaining({ id, active: 0 }),
  ]);
  const off = await send('post', `/api/keys/${id}/verify`, {});
  expect(off.status).toBe(400);
  expect(off.body.error.message).toMatch(/switched off/);
  expect(ask).not.toHaveBeenCalled();

  await send('put', `/api/keys/${id}`, { active: true });
  expect((await send('post', `/api/keys/${id}/verify`, {})).body.valid).toBe(true);
});

test.each(['https://one.example', 'https://two.example'])('CORS allows %s from the list', async (origin) => {
  const res = await request(app).get('/health').set('Origin', origin);
  expect(res.headers['access-control-allow-origin']).toBe(origin);
});

test('CORS does not allow an origin outside the list', async () => {
  const res = await request(app).get('/health').set('Origin', 'https://evil.example');
  expect(res.headers).not.toHaveProperty('access-control-allow-origin');
});
