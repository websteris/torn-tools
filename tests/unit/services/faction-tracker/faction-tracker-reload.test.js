/**
 * @jest-environment node
 *
 * The tracker reloads its factions from the database every minute. Against a
 * real SQLite file: a reload must not add pollers, and a poll or reload that
 * overlaps with stopTracking must not bring the faction back.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'torn-tracker-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');

jest.mock('../../../../utils/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../../../../services/faction-tracker/faction-poller', () => ({ pollFactionData: jest.fn() }));
jest.mock('../../../../services/faction-tracker/api-key-manager', () => ({
  getApiKeyForUser: jest.fn(),
  getApiKeyForUsers: jest.fn(),
}));

const sqlite3 = require('sqlite3');
const { initFactionDb } = require('../../../../scripts/init-faction-db');
const { pollFactionData } = require('../../../../services/faction-tracker/faction-poller');
const apiKeyManager = require('../../../../services/faction-tracker/api-key-manager');
const tracker = require('../../../../services/faction-tracker/faction-tracker-service');

const HOUR = 60 * 60 * 1000;

function query(sql, params = []) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(process.env.DB_PATH);
    db.all(sql, params, (err, rows) => {
      db.close();
      if (err) reject(err); else resolve(rows);
    });
  });
}

const addRow = (id, users = [1], interval = HOUR, target = null) => query(
  'INSERT INTO faction_tracking (faction_id, target_faction_id, users, polling_interval, last_poll) VALUES (?, ?, ?, ?, 0)',
  [id, target, JSON.stringify(users), interval],
);

// A promise settled by hand, to hold a poll open
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

let live; // timers started and not cleared
let setSpy;
let clearSpy;

beforeAll(() => initFactionDb());

beforeEach(async () => {
  jest.clearAllMocks();
  await query('DELETE FROM faction_tracking');
  tracker.trackedFactions = new Map();
  tracker.targetPolls = new Map();
  apiKeyManager.getApiKeyForUser.mockResolvedValue('key');
  apiKeyManager.getApiKeyForUsers.mockResolvedValue('key');
  pollFactionData.mockResolvedValue({ ID: 1 });

  live = new Set();
  const realSet = global.setInterval;
  const realClear = global.clearInterval;
  setSpy = jest.spyOn(global, 'setInterval').mockImplementation((...args) => {
    const timer = realSet(...args);
    live.add(timer);
    return timer;
  });
  clearSpy = jest.spyOn(global, 'clearInterval').mockImplementation((timer) => {
    live.delete(timer);
    realClear(timer);
  });
});

afterEach(() => {
  for (const timer of [...live]) clearInterval(timer);
  setSpy.mockRestore();
  clearSpy.mockRestore();
});

afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

test('repeated reloads keep one timer per faction and do not poll again', async () => {
  await addRow(1000);
  await addRow(2000);
  for (let i = 0; i < 5; i++) await tracker._loadTrackedFactions();

  expect(live.size).toBe(2);
  await new Promise((resolve) => setImmediate(resolve));
  expect(pollFactionData).toHaveBeenCalledTimes(2); // the first load only
});

test('a reload picks up added, changed and removed factions', async () => {
  await addRow(1000);
  await addRow(2000);
  await tracker._loadTrackedFactions();

  await query('DELETE FROM faction_tracking WHERE faction_id = 1000');
  await query('UPDATE faction_tracking SET polling_interval = ?, users = ? WHERE faction_id = 2000', [2 * HOUR, '[1,7]']);
  await addRow(3000);
  await tracker._loadTrackedFactions();

  expect([...tracker.trackedFactions.keys()].sort()).toEqual([2000, 3000]);
  expect(tracker.trackedFactions.get(2000)).toMatchObject({ pollingInterval: 2 * HOUR, users: [1, 7] });
  expect(live.size).toBe(2);
});

test('stop() while the first load is still running starts no pollers', async () => {
  await addRow(1000);
  tracker.isRunning = true;
  const load = tracker._loadTrackedFactions();
  tracker.stop();
  await load;

  expect(live.size).toBe(0);
  expect(pollFactionData).not.toHaveBeenCalled();
});

test('stopTracking during a poll: the faction stays gone and its target is not polled', async () => {
  await addRow(1000, [1], HOUR, 2000);
  const poll = deferred();
  pollFactionData.mockReturnValue(poll.promise);
  tracker.trackedFactions.set(1000, {
    users: [1], pollingInterval: HOUR, lastPoll: 0, targetFactionId: 2000, interval: null,
  });
  const running = tracker._pollFaction(1000);

  await tracker.stopTracking({ factionId: 1000, userId: 1 });
  poll.resolve({ ID: 1000 });
  await running;

  expect(await query('SELECT * FROM faction_tracking')).toEqual([]);
  expect(pollFactionData).toHaveBeenCalledTimes(1);
});

test('stopTracking during a reload: the faction stays gone', async () => {
  await addRow(1000);
  await tracker._loadTrackedFactions();
  const load = tracker._loadTrackedFactions();
  await tracker.stopTracking({ factionId: 1000, userId: 1 });
  await load;

  expect(tracker.trackedFactions.size).toBe(0);
  expect(live.size).toBe(0);
});

test('a slow poll is not started a second time, and the next one runs after it', async () => {
  await addRow(1000);
  const poll = deferred();
  pollFactionData.mockReturnValue(poll.promise);
  tracker.trackedFactions.set(1000, { users: [1], pollingInterval: HOUR, lastPoll: 0, interval: null });

  const first = tracker._pollFaction(1000);
  await tracker._pollFaction(1000);
  await Promise.resolve();
  expect(pollFactionData).toHaveBeenCalledTimes(1);

  poll.resolve({ ID: 1000 });
  await first;
  const [row] = await query('SELECT last_poll FROM faction_tracking');
  expect(row.last_poll).toBeGreaterThan(0);

  await tracker._pollFaction(1000);
  expect(pollFactionData).toHaveBeenCalledTimes(2);
});

test('tracking again with another interval changes it, also in the database', async () => {
  await tracker.trackFaction({ factionId: 1000, userId: 1, pollingInterval: HOUR });
  await tracker.trackFaction({ factionId: 1000, userId: 1, pollingInterval: 2 * HOUR });

  expect(tracker.getTrackedFactions()).toMatchObject([{ factionId: 1000, pollingInterval: 2 * HOUR }]);
  expect(setSpy).toHaveBeenLastCalledWith(expect.any(Function), 2 * HOUR);
  expect(live.size).toBe(1);
  expect(await query('SELECT polling_interval FROM faction_tracking')).toEqual([{ polling_interval: 2 * HOUR }]);
});

test('tracking again without an interval keeps the one that was set', async () => {
  await tracker.trackFaction({ factionId: 1000, userId: 1, pollingInterval: HOUR });
  await tracker.trackFaction({ factionId: 1000, userId: 2 });

  expect(tracker.getTrackedFactions()).toMatchObject([{ pollingInterval: HOUR, userCount: 2 }]);
  expect(await query('SELECT polling_interval FROM faction_tracking')).toEqual([{ polling_interval: HOUR }]);
});

test('a target with its own timer is not polled a second time', async () => {
  const entry = (targetFactionId) => ({
    users: [1], pollingInterval: HOUR, lastPoll: 0, targetFactionId, interval: null,
  });
  tracker.trackedFactions.set(1000, entry(2000));
  tracker.trackedFactions.set(2000, entry(null));
  await tracker._pollFaction(1000);
  expect(pollFactionData.mock.calls.map(([id]) => id)).toEqual([1000]);

  // Nobody tracks the target itself any more: it goes along with the faction
  tracker.trackedFactions.delete(2000);
  await tracker._pollFaction(1000);
  expect(pollFactionData.mock.calls.map(([id]) => id)).toEqual([1000, 1000, 2000]);
});

// Polls started by trackFaction or a timer run on their own; wait for them
const settle = async () => {
  while ([...tracker.trackedFactions.values()].some((entry) => entry.polling)) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};
const polled = () => pollFactionData.mock.calls.map(([id]) => id);

test('the target is polled with the faction, also with a single key, and is no entry of its own', async () => {
  await tracker.trackFaction({ factionId: 1000, userId: 1, targetFactionId: 2000, pollingInterval: HOUR });
  await settle();

  expect(polled()).toEqual([1000, 2000]);
  expect(live.size).toBe(1);
  expect(tracker.getTrackedFactions()).toMatchObject([{ factionId: 1000, targetFactionId: 2000 }]);
  // The only key must not be excluded
  expect(apiKeyManager.getApiKeyForUsers.mock.calls).toEqual([[[1]], [[1]]]);
});

test('stopping a faction stops its target too, also after a reload', async () => {
  await tracker.trackFaction({ factionId: 1000, userId: 1, targetFactionId: 2000, pollingInterval: HOUR });
  await settle();
  await tracker.stopTracking({ factionId: 1000, userId: 1 });
  await tracker._loadTrackedFactions();

  expect(tracker.getTrackedFactions()).toEqual([]);
  expect(live.size).toBe(0);
  expect(await query('SELECT * FROM faction_tracking')).toEqual([]);
});

test('a target somebody tracks itself stays when the faction is stopped', async () => {
  await tracker.trackFaction({ factionId: 2000, userId: 1, pollingInterval: HOUR });
  await tracker.trackFaction({ factionId: 1000, userId: 1, targetFactionId: 2000, pollingInterval: HOUR });
  await settle();
  await tracker.stopTracking({ factionId: 1000, userId: 1 });

  expect(polled().sort()).toEqual([1000, 2000]);
  expect(tracker.getTrackedFactions()).toMatchObject([{ factionId: 2000 }]);
  expect(live.size).toBe(1);
});

test('a new target is polled at once and the old one no longer', async () => {
  await tracker.trackFaction({ factionId: 1000, userId: 1, targetFactionId: 2000, pollingInterval: HOUR });
  await settle();
  await tracker.trackFaction({ factionId: 1000, userId: 1, targetFactionId: 3000 });
  await new Promise((resolve) => setImmediate(resolve));
  expect(polled()).toEqual([1000, 2000, 3000]);

  tracker.targetPolls.clear(); // an interval later
  await tracker._pollFaction(1000);
  expect(polled()).toEqual([1000, 2000, 3000, 1000, 3000]);
  expect(live.size).toBe(1);
});

test('two factions with the same target poll it once', async () => {
  await tracker.trackFaction({ factionId: 1000, userId: 1, targetFactionId: 3000, pollingInterval: HOUR });
  await tracker.trackFaction({ factionId: 2000, userId: 2, targetFactionId: 3000, pollingInterval: HOUR });
  await settle();

  expect(polled().sort()).toEqual([1000, 2000, 3000]);
});

test('the target is polled even when the poll of the faction fails', async () => {
  pollFactionData.mockRejectedValueOnce(new Error('Torn is down'));
  await tracker.trackFaction({ factionId: 1000, userId: 1, targetFactionId: 2000, pollingInterval: HOUR });
  await settle();

  expect(polled()).toEqual([1000, 2000]);
});
