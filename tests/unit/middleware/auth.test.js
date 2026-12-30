/**
 * @jest-environment node
 */

const { authenticate } = require('../../../middleware/auth');
const authService = require('../../../services/auth/auth-service');

// Mock the auth service — the middleware now validates the JWT via verifyToken (#36).
jest.mock('../../../services/auth/auth-service', () => ({
  verifyToken: jest.fn()
}));

jest.mock('../../../utils/logger', () => ({
  logger: { error: jest.fn() }
}));

describe('Module: AuthMiddleware', () => {
  let req, res, next;

  beforeEach(() => {
    jest.clearAllMocks();
    req = { cookies: {} };
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
      clearCookie: jest.fn()
    };
    next = jest.fn();
  });

  test('valid token -> next(), identity from the token (never hard-coded)', async () => {
    req.cookies.session_token = 'valid_token';
    authService.verifyToken.mockResolvedValue({ player_id: 7, username: 'neo', torn_id: 42 });

    await authenticate(req, res, next);

    expect(authService.verifyToken).toHaveBeenCalledWith('valid_token');
    expect(req.userId).toBe(7);          // from the token, not the old req.userId=1
    expect(req.user).toMatchObject({ id: 7, username: 'neo', torn_id: 42 });
    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  test('account without a torn_id column -> torn_id falls back to player_id', async () => {
    // user_accounts rows have no torn_id — player_id IS the Torn player id.
    req.cookies.session_token = 'valid_token';
    authService.verifyToken.mockResolvedValue({ player_id: 7, username: 'neo' });

    await authenticate(req, res, next);

    expect(req.user).toMatchObject({ id: 7, torn_id: 7 });
    expect(next).toHaveBeenCalled();
  });

  test('missing token -> 401, verifyToken not called', async () => {
    req.cookies = {};

    await authenticate(req, res, next);

    expect(authService.verifyToken).not.toHaveBeenCalled();
    // Auth failures now flow to the central error handler via next(AppError) (#40).
    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    const err = next.mock.calls[0][0];
    expect(err).toMatchObject({ code: 'UNAUTHENTICATED', status: 401, message: 'Authentication required' });
  });

  test('invalid/expired token -> 401 and clears the cookie (not a 500)', async () => {
    // verifyToken throws on a bad signature / expiry / missing user. That's a
    // client problem -> 401, not a server error.
    req.cookies.session_token = 'invalid_token';
    authService.verifyToken.mockRejectedValue(
      Object.assign(new Error('jwt expired'), { code: 'INVALID_SESSION' }));

    await authenticate(req, res, next);

    expect(authService.verifyToken).toHaveBeenCalledWith('invalid_token');
    expect(res.clearCookie).toHaveBeenCalledWith('session_token');
    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    const err = next.mock.calls[0][0];
    expect(err).toMatchObject({ code: 'UNAUTHENTICATED', status: 401, message: 'Invalid or expired session' });
  });
});
