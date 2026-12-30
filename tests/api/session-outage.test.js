/**
 * @jest-environment node
 *
 * A session with a database that does not answer. Every failure used to count as
 * a bad session: 401, and the cookie deleted, so a short outage signed out
 * everybody who had the page open. Real tokens; only the account lookup is
 * replaced.
 */
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'session-outage-test-secret-0123456789';

jest.mock('../../models/userAccount', () => ({
  getUserAccountById: jest.fn(),
  getUserAccountByUsername: jest.fn(),
}));
jest.mock('../../utils/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const jwt = require('jsonwebtoken');
const request = require('supertest');
const userAccountModel = require('../../models/userAccount');
const app = require('../../server');

const account = { player_id: 7, username: 'neo', password_hash: 'hash' };
const token = (options = {}, secret = process.env.JWT_SECRET) =>
  jwt.sign({ player_id: 7 }, secret, { expiresIn: '1h', ...options });
const profile = (session) =>
  request(app).get('/api/auth/profile').set('Cookie', `session_token=${session}`);

beforeEach(() => jest.clearAllMocks());

test('a database that does not answer is a 500 and keeps the session', async () => {
  const session = token();
  userAccountModel.getUserAccountById.mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:5432'));

  const during = await profile(session);
  expect(during.status).toBe(500);
  expect(during.body).toEqual({
    success: false,
    error: { code: 'INTERNAL', message: 'Internal server error' },
  });
  expect(during.headers['set-cookie']).toBeUndefined();

  userAccountModel.getUserAccountById.mockResolvedValueOnce(account);
  const after = await profile(session);
  expect(after.status).toBe(200);
  expect(after.body.user).toMatchObject({ id: 7, username: 'neo' });
  expect(after.body.user).not.toHaveProperty('password_hash');
});

test.each([
  ['an expired token', () => token({ expiresIn: -10 })],
  ['a token signed with another secret', () => token({}, 'somebody-elses-secret')],
  ['a token that is not valid yet', () => token({ notBefore: 600 })],
  ['text that is no token', () => 'nonsense'],
  ['a token with a damaged header', () => `${Buffer.from('{"alg').toString('base64url')}.e30.AAAA`],
])('%s is a 401 and clears the cookie, without asking the database', async (_name, make) => {
  const res = await profile(make());
  expect(res.status).toBe(401);
  expect(res.body.error).toEqual({ code: 'UNAUTHENTICATED', message: 'Invalid or expired session' });
  expect(res.headers['set-cookie'].join(';')).toMatch(/session_token=;/);
  expect(userAccountModel.getUserAccountById).not.toHaveBeenCalled();
});

test('a token of a deleted account is a 401 and clears the cookie', async () => {
  userAccountModel.getUserAccountById.mockResolvedValue(null);
  const res = await profile(token());
  expect(res.status).toBe(401);
  expect(res.headers['set-cookie'].join(';')).toMatch(/session_token=;/);
});
