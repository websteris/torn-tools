/**
 * @jest-environment node
 *
 * Starting and stopping the tracking of a faction through the API, against a
 * real SQLite file: what the answer says is what the tracker does, also when
 * the database refuses a change.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'torn-tracker-api-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');

jest.mock('../../utils/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../../services/auth/auth-service', () => ({ verifyToken: jest.fn() }));
jest.mock('../../services/faction-tracker/faction-poller', () => ({ pollFactionData: jest.fn() }));
jest.mock('../../services/faction-tracker/api-key-manager', () => ({
  getApiKeyForUser: jest.fn(),
  getApiKeyForUsers: jest.fn(),
}));

const request = require('supertest');
const sqlite3 = require('sqlite3');
const { initFactionDb } = require('../../scripts/init-faction-db');
const authService = require('../../services/auth/auth-service');
const apiKeyManager = require('../../services/faction-tracker/api-key-manager');
const { pollFactionData } = require('../../services/faction-tracker/faction-poller');
const tracker = require('../../services/faction-tracker/faction-tracker-service');
const app = require('../../server');

const HOUR = 60 * 60 * 1000;

function query(sql) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(process.env.DB_PATH);
    db.all(sql, (err, rows) => {
      db.close();
      if (err) reject(err); else resolve(rows);
    });
  });
}

// The database refuses every change to the tracking until the returned
// function is called
const allowChanges = async () => {
  for (const change of ['INSERT', 'DELETE']) await query(`DROP TRIGGER IF EXISTS refuse_${change}`);
};
async function refuseChanges() {
  for (const change of ['INSERT', 'DELETE']) {
    await query(`CREATE TRIGGER refuse_${change} BEFORE ${change} ON faction_tracking
      BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`);
  }
  return allowChanges;
}

const send = (action, body, player = 1, type = 'json') => {
  authService.verifyToken.mockResolvedValue({ player_id: player, username: 'u', torn_id: player });
  return request(app).post(`/api/faction-tracker/${action}`)
    .set('Cookie', 'session_token=valid').type(type).send(body);
};
const tracked = () => tracker.getTrackedFactions()
  .map(({ factionId, userCount, targetFactionId, pollingInterval }) => ({ factionId, userCount, targetFactionId, pollingInterval }));
const rows = () => query('SELECT faction_id, users FROM faction_tracking');
const polled = () => pollFactionData.mock.calls.map(([id]) => id);

beforeAll(() => initFactionDb());

beforeEach(async () => {
  jest.clearAllMocks();
  await allowChanges(); // left behind when a test fails halfway
  await query('DELETE FROM faction_tracking');
  tracker.targetPolls = new Map();
  apiKeyManager.getApiKeyForUser.mockResolvedValue('key');
  apiKeyManager.getApiKeyForUsers.mockResolvedValue('key');
  pollFactionData.mockResolvedValue({ ID: 1 });
});

afterEach(() => {
  for (const entry of tracker.trackedFactions.values()) clearInterval(entry.interval);
  tracker.trackedFactions = new Map();
});

afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

test('a stop the database refused is an error, and trying again really stops', async () => {
  await send('track', { factionId: 1000, pollingInterval: HOUR });
  const allow = await refuseChanges();
  expect((await send('stop', { factionId: 1000 })).status).toBe(500);
  expect(tracked()).toHaveLength(1);

  await allow();
  expect((await send('stop', { factionId: 1000 })).status).toBe(200);
  await tracker._loadTrackedFactions();
  expect(tracked()).toEqual([]);
  expect(await rows()).toEqual([]);
});

test('a start the database refused is an error, and trying again really starts', async () => {
  const allow = await refuseChanges();
  expect((await send('track', { factionId: 1000, pollingInterval: HOUR })).status).toBe(500);
  expect(tracked()).toEqual([]);
  expect(polled()).toEqual([]);

  await allow();
  expect((await send('track', { factionId: 1000, pollingInterval: HOUR })).status).toBe(200);
  await tracker._loadTrackedFactions();
  expect(tracked()).toHaveLength(1);
  expect(await rows()).toEqual([{ faction_id: 1000, users: '[1]' }]);
});

test('changes to a tracked faction the database refused are not made', async () => {
  await send('track', { factionId: 1000, pollingInterval: HOUR });
  const before = tracked();
  const allow = await refuseChanges();
  const more = { factionId: 1000, targetFactionId: 2000, pollingInterval: 2 * HOUR };
  expect((await send('track', more, 2)).status).toBe(500);
  expect(tracked()).toEqual(before);

  await allow();
  expect((await send('track', more, 2)).status).toBe(200);
  expect(tracked()).toEqual([{ factionId: 1000, userCount: 2, targetFactionId: 2000, pollingInterval: 2 * HOUR }]);
  expect(await rows()).toEqual([{ faction_id: 1000, users: '[1,2]' }]);
});

test('users who start and stop at the same moment do not undo each other', async () => {
  await send('track', { factionId: 1000, pollingInterval: HOUR });
  await Promise.all([
    tracker.trackFaction({ factionId: 1000, userId: 2 }),
    tracker.trackFaction({ factionId: 1000, userId: 3 }),
    tracker.stopTracking({ factionId: 1000, userId: 1 }),
  ]);
  expect(await rows()).toEqual([{ faction_id: 1000, users: '[2,3]' }]);
  expect(tracked()).toMatchObject([{ factionId: 1000, userCount: 2 }]);
});

test('a form post, which sends numbers as text, means the same faction', async () => {
  await send('track', { factionId: 1000, pollingInterval: HOUR });
  await send('track', { factionId: 1000, targetFactionId: 2000 }, 1, 'form');
  expect(tracked()).toEqual([{ factionId: 1000, userCount: 1, targetFactionId: 2000, pollingInterval: HOUR }]);

  expect((await send('stop', { factionId: 1000 }, 1, 'form')).status).toBe(200);
  expect(tracked()).toEqual([]);
});

test('an interval longer than a timer can wait is refused, and never means no wait', async () => {
  const res = await send('track', { factionId: 1000, pollingInterval: 2 ** 31 });
  expect(res.status).toBe(400);
  expect(res.body.error.field).toBe('pollingInterval');

  // One saved before there was a limit
  await query(`INSERT INTO faction_tracking (faction_id, users, polling_interval, last_poll)
    VALUES (1000, '[1]', ${2 ** 31}, 0)`);
  await tracker._loadTrackedFactions();
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(polled()).toEqual([1000]);
});

test('without an active Torn key the answer says so', async () => {
  apiKeyManager.getApiKeyForUser.mockResolvedValue(null);
  const res = await send('track', { factionId: 1000 });
  expect(res.status).toBe(403);
  expect(res.body.error).toEqual({ code: 'FORBIDDEN', message: expect.stringContaining('Torn API key') });
  expect(tracked()).toEqual([]);
});
