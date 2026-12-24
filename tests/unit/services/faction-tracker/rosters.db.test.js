/**
 * @jest-environment node
 *
 * Member lists of tracked factions in a real SQLite file: what the API reads
 * back after several polls, and what stays in the table.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'torn-rosters-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');

jest.mock('../../../../utils/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const sqlite3 = require('sqlite3');
const { initializeSchema } = require('../../../../db/schema');
const dataProcessor = require('../../../../services/faction-tracker/data-processor');

const START = Date.parse('2026-12-01T12:00:00Z');
const MINUTE = 60 * 1000;
let clock;

function query(sql, params = []) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(process.env.DB_PATH);
    db.all(sql, params, (err, rows) => {
      db.close();
      if (err) reject(err); else resolve(rows);
    });
  });
}

const roster = (...names) => Object.fromEntries(
  names.map((name) => [name.charCodeAt(0), { name, level: 10, status: { state: 'Okay' } }])
);
const poll = (minutes, factionId, members) => {
  clock.mockReturnValue(START + minutes * MINUTE);
  return dataProcessor.processMemberData(factionId, members);
};
const names = async (factionId) =>
  (await dataProcessor.getLatestMembersData(factionId)).map((member) => member.name);
const count = async (factionId) =>
  (await query('SELECT COUNT(*) AS n FROM faction_members WHERE faction_id = ?', [factionId]))[0].n;

beforeAll(async () => {
  await initializeSchema();
  await initializeSchema(); // runs at every server start, must be repeatable
});
beforeEach(async () => {
  clock = jest.spyOn(Date, 'now');
  await query('DELETE FROM faction_members');
});
afterEach(() => clock.mockRestore());
afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

test('each member is listed once, as of the last poll', async () => {
  await poll(0, 1, roster('Ann', 'Bo'));
  await poll(1, 1, { 65: { name: 'Ann', level: 11 }, 66: { name: 'Bo', level: 10 } });

  const members = await dataProcessor.getLatestMembersData(1);
  expect(members.map((m) => [m.member_id, m.name, m.level])).toEqual([[65, 'Ann', 11], [66, 'Bo', 10]]);
});

test('a member who left is no longer listed', async () => {
  await poll(0, 1, roster('Ann', 'Bo'));
  await poll(1, 1, roster('Ann', 'Cy'));
  expect(await names(1)).toEqual(['Ann', 'Cy']);
});

test('member lists older than an hour are removed, only for the polled faction', async () => {
  await poll(0, 1, roster('Ann', 'Bo'));
  await poll(0, 2, roster('Di'));
  await poll(30, 1, roster('Ann', 'Bo'));
  await poll(60, 1, roster('Ann', 'Bo'));
  expect(await count(1)).toBe(6); // exactly an hour old is kept

  await poll(61, 1, roster('Ann', 'Bo'));
  expect(await count(1)).toBe(6);
  expect(await names(2)).toEqual(['Di']); // not polled for an hour, still there
});

test('a list that cannot be stored completely changes nothing', async () => {
  await poll(0, 1, roster('Ann', 'Bo'));
  await query(`CREATE TRIGGER refuse BEFORE INSERT ON faction_members
    WHEN NEW.name = 'Cy' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
  try {
    await expect(poll(90, 1, roster('Ann', 'Cy'))).rejects.toThrow('refused');
  } finally {
    await query('DROP TRIGGER refuse');
  }
  expect(await names(1)).toEqual(['Ann', 'Bo']);
  expect(await count(1)).toBe(2);
});

test('polling one member updates that member and keeps the others listed', async () => {
  await poll(0, 1, roster('Ann', 'Bo'));
  clock.mockReturnValue(START + MINUTE);
  await dataProcessor.processSingleMember(1, 66, { name: 'Bo', level: 20 });

  const members = await dataProcessor.getLatestMembersData(1);
  expect(members.map((m) => [m.name, m.level])).toEqual([['Ann', 10], ['Bo', 20]]);
});

test('factions polled at the same moment all get their member list stored', async () => {
  const factions = Array.from({ length: 12 }, (_, i) => i + 1);
  const full = Object.fromEntries(
    Array.from({ length: 100 }, (_, i) => [i + 1, { name: `Member ${i + 1}`, level: 10 }])
  );
  await Promise.all(factions.map((id) => poll(0, id, full)));
  // The second round also removes the first one's lists
  const results = await Promise.allSettled(factions.map((id) => poll(61, id, full)));

  expect(results.filter((r) => r.status === 'rejected').map((r) => r.reason.message)).toEqual([]);
  expect(await Promise.all(factions.map(count))).toEqual(factions.map(() => 100));
}, 30000);
