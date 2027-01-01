/**
 * @jest-environment node
 *
 * The faction poller with the real client and a real SQLite file, against a
 * local server that answers like Torn API v2. Field names and types come from
 * https://www.torn.com/swagger/openapi.json, version 6.29.2. Like Torn, the
 * server refuses selections it does not know, with HTTP 200.
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'torn-v2-'));
process.env.DB_PATH = path.join(tmpDir, 'test.db');

jest.mock('../../../../utils/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../../../../config/api-config', () => ({
  tornApi: { baseUrl: 'http://127.0.0.1:1', cacheTtl: 60, rateLimit: 1000, timeout: 15000 },
}));

const sqlite3 = require('sqlite3');
const config = require('../../../../config/api-config');
const { logger } = require('../../../../utils/logger');
const { initializeSchema } = require('../../../../db/schema');
const { initFactionDb } = require('../../../../scripts/init-faction-db');
const dataProcessor = require('../../../../services/faction-tracker/data-processor');
const warTracker = require('../../../../services/faction-tracker/war-tracker');

const V2_FACTION_SELECTIONS = ['basic', 'members', 'wars', 'rankedwars', 'raids', 'territorywars'];
const START = 1766000000;

const member = (id, name) => ({
  id, name, position: 'Leader', level: 80, days_in_faction: 900,
  is_revivable: false, is_on_wall: false, is_in_oc: false, has_early_discharge: false,
  last_action: { status: 'Online', timestamp: START, relative: '1 minute ago' },
  status: { description: 'Okay', details: null, state: 'Okay', color: 'green', until: null },
  revive_setting: 'No one',
});

const basic = (id, name) => ({
  id, name, tag: 'TST', tag_image: 'tag.png', banner_image: 'banner.png',
  leader_id: 11, co_leader_id: 12, respect: 5000, days_old: 1200, capacity: 100,
  members: 2, is_enlisted: null, best_chain: 1000,
  rank: { level: 9, name: 'Gold', division: 2, position: 30, wins: 14 },
});

const side = (id, score, extra) => ({ id, name: `Faction ${id}`, score, chain: 5, ...extra });

const allWars = () => ({
  ranked: {
    war_id: 501, start: START, end: null, target: 3000, winner: null,
    template: { mode: null, rules: [] },
    factions: [side(1000, 700), side(2000, 650)],
  },
  raids: [{
    war_id: 601, start: START, end: null,
    factions: [side(1000, 40, { is_aggressor: true }), side(3000, 20, { is_aggressor: false })],
  }],
  territory: [{
    war_id: 701, territory: 'QHD', start: START, end: null, target: 9000, winner: null,
    factions: [
      side(4000, 111, { is_aggressor: true, playerIds: [1] }),
      side(1000, 222, { is_aggressor: false, playerIds: [] }),
    ],
  }],
});
const noWars = () => ({ ranked: null, raids: [], territory: [] });

let server;
let poller;
let wars;     // per faction id
let requests; // URLs the server saw

function answer(url) {
  const asked = (url.searchParams.get('selections') || '').split(',');
  if (url.pathname !== '/v2/faction') return { error: { code: 3, error: 'Wrong type' } };
  if (!asked.every((name) => V2_FACTION_SELECTIONS.includes(name))) {
    return { error: { code: 4, error: 'Wrong fields' } };
  }
  const id = Number(url.searchParams.get('id'));
  const body = {};
  if (asked.includes('basic')) body.basic = basic(id, `Faction ${id}`);
  if (asked.includes('members')) body.members = [member(11, 'Ann'), member(12, 'Bo')];
  if (asked.includes('wars')) Object.assign(body, { pacts: [], wars: wars[id] || noWars() });
  return body;
}

function query(sql, params = []) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(process.env.DB_PATH);
    db.all(sql, params, (err, rows) => {
      db.close();
      if (err) reject(err); else resolve(rows);
    });
  });
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://torn');
    requests.push(url);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(answer(url)));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  config.tornApi.baseUrl = `http://127.0.0.1:${server.address().port}`;
  poller = require('../../../../services/faction-tracker/faction-poller');

  // Same order as an installation: the app's schema, then the faction tables
  await initializeSchema();
  await initFactionDb();
});

beforeEach(async () => {
  jest.clearAllMocks();
  requests = [];
  wars = {};
  await query('DELETE FROM faction_wars');
  await query('DELETE FROM faction_war_factions');
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// Every poll gets its own key
let keyNumber = 0;
const newKey = () => `${String(++keyNumber).padStart(8, '0')}abcdefgh`;

test('one v2 request stores the faction, its rank and its members', async () => {
  await poller.pollFactionData(1000, newKey());

  expect(requests).toHaveLength(1);
  expect(requests[0].searchParams.get('selections')).toBe('basic,members,wars');
  expect(requests[0].searchParams.get('id')).toBe('1000');

  expect(await dataProcessor.getLatestFactionData(1000)).toMatchObject({
    faction_id: 1000, name: 'Faction 1000', tag: 'TST', leader: 11, co_leader: 12,
    respect: 5000, age: 1200, capacity: 100, best_chain: 1000,
  });
  expect(await query('SELECT * FROM faction_ranks')).toEqual([
    expect.objectContaining({ faction_id: 1000, level: 9, name: 'Gold', division: 2, wins: 14 }),
  ]);
  const members = await dataProcessor.getLatestMembersData(1000);
  expect(members.map((m) => [m.member_id, m.name]).sort()).toEqual([[11, 'Ann'], [12, 'Bo']]);
  expect(members[0]).toMatchObject({ level: 80, last_action_status: 'Online', status_state: 'Okay' });
  expect(logger.error).not.toHaveBeenCalled();
});

test('all three kinds of war are stored with their sides and scores', async () => {
  wars[1000] = allWars();
  await poller.pollFactionData(1000, newKey());

  const active = await warTracker.getActiveWars(1000);
  const byType = Object.fromEntries(active.map((war) => [war.war_type, war]));
  expect(active).toHaveLength(3);
  expect(byType.ranked).toMatchObject({ war_id: 501, start_time: START, end_time: 0, target: 3000 });
  expect(byType.raid).toMatchObject({
    war_id: 601, raiding_faction: 1000, defending_faction: 3000, assaulting: 1, defending: 0, score: 40,
  });
  expect(byType.territory).toMatchObject({
    war_id: 701, territory: 'QHD', assaulting_faction: 4000, defending_faction: 1000,
    assaulting: 0, defending: 1, score: 222,
  });

  const opponents = await warTracker.getWarOpponents(1000);
  expect(opponents.map((o) => [o.war_type, Number(o.opponent_id), o.user_score]).sort()).toEqual([
    ['raid', 3000, 40], ['ranked', 2000, 700], ['territory', 4000, 222],
  ]);
  expect(logger.error).not.toHaveBeenCalled();
});

test('a ranked war is active for both sides, whoever was polled last', async () => {
  wars[1000] = { ...noWars(), ranked: allWars().ranked };
  wars[2000] = wars[1000];
  await poller.pollFactionData(1000, newKey());
  await poller.pollFactionData(2000, newKey());

  expect((await warTracker.getActiveWars(1000)).map((war) => war.war_id)).toEqual([501]);
  expect((await warTracker.getActiveWars(2000)).map((war) => war.war_id)).toEqual([501]);
  expect((await warTracker.getWarHistory(1000)).map((war) => war.war_id)).toEqual([501]);
});

test('raid and territory scores belong to the faction asked for, whoever was polled last', async () => {
  const { raids, territory } = allWars();
  wars[1000] = { ...noWars(), raids, territory };
  wars[3000] = { ...noWars(), raids };
  wars[4000] = { ...noWars(), territory };
  const view = (list) => list.map((war) => [war.war_type, war.score, war.assaulting, war.defending]).sort();
  const opponents = async (id) => (await warTracker.getWarOpponents(id))
    .map((o) => [o.opponent_id, o.opponent_name, o.user_score, o.opponent_score]).sort();

  for (const order of [[1000, 3000, 4000], [4000, 3000, 1000]]) {
    for (const id of order) await poller.pollFactionData(id, newKey());

    expect(view(await warTracker.getActiveWars(1000))).toEqual([['raid', 40, 1, 0], ['territory', 222, 0, 1]]);
    expect(view(await warTracker.getWarHistory(3000))).toEqual([['raid', 20, 0, 1]]);
    expect(view(await warTracker.getActiveWars(4000))).toEqual([['territory', 111, 1, 0]]);
    expect(await opponents(1000)).toEqual([[3000, 'Faction 3000', 40, 20], [4000, 'Faction 4000', 222, 111]]);
    expect(await opponents(3000)).toEqual([[1000, 'Faction 1000', 20, 40]]);
  }
  const details = await warTracker.getWarDetails(601, 'raid');
  expect(details.factions.map((side) => [side.faction_id, side.score])).toEqual([[1000, 40], [3000, 20]]);
});

test('a war Torn no longer lists is ended, wars of other factions are not', async () => {
  wars[1000] = allWars();
  wars[8000] = { ...noWars(), raids: [{ ...allWars().raids[0], war_id: 602,
    factions: [side(8000, 1, { is_aggressor: true }), side(9000, 2, { is_aggressor: false })] }] };
  await poller.pollFactionData(1000, newKey());
  await poller.pollFactionData(8000, newKey());

  wars[1000] = { ...allWars(), ranked: null, raids: [] };
  await poller.pollFactionData(1000, newKey());

  expect((await warTracker.getActiveWars(1000)).map((war) => war.war_id)).toEqual([701]);
  expect((await warTracker.getActiveWars(8000)).map((war) => war.war_id)).toEqual([602]);
  const [raid] = await query('SELECT * FROM faction_wars WHERE war_id = 601');
  expect(raid.end_time).toBeGreaterThan(START);
});

test('a refused request is an error and ends no wars', async () => {
  wars[1000] = allWars();
  await poller.pollFactionData(1000, newKey());

  await expect(poller.pollFactionData(1000, newKey(), ['basic', 'ranked_wars']))
    .rejects.toThrow('Wrong fields');
  expect(await warTracker.getActiveWars(1000)).toHaveLength(3);
});

test('an answer without wars ends no wars', async () => {
  wars[1000] = allWars();
  await poller.pollFactionData(1000, newKey());
  await poller.pollFactionData(1000, newKey(), ['members']);
  expect(await warTracker.getActiveWars(1000)).toHaveLength(3);
});

describe('pollWarData', () => {
  test.each([['ranked', 501], ['raid', 601], ['territory', 701]])('stores one %s war', async (type, id) => {
    wars[1000] = allWars();
    expect(await poller.pollWarData(1000, id, type, newKey())).toMatchObject({});
    expect((await warTracker.getActiveWars(1000)).map((war) => war.war_id)).toEqual([id]);
  });

  test('null for a war that is not listed, an error for an unknown type', async () => {
    expect(await poller.pollWarData(1000, 999, 'raid', newKey())).toBeNull();
    await expect(poller.pollWarData(1000, 999, 'chain', newKey())).rejects.toThrow('Invalid war type');
  });
});

test('v2 URLs: caller values cannot change the host, path or parameters', () => {
  const TornApiClient = require('../../../../services/torn-api/client');
  const client = new TornApiClient();
  const resolve = (...args) => new URL(client._buildV2Url(...args), client.baseUrl);
  const evil = resolve('faction', '1&key=x#', ['basic&key=y', 'https://evil.example/']);
  expect(evil.origin).toBe(new URL(client.baseUrl).origin);
  expect(evil.pathname).toBe('/v2/faction');
  expect([...evil.searchParams.keys()]).toEqual(['selections', 'id']);
  expect(resolve('//evil.example', 1, []).origin).toBe(new URL(client.baseUrl).origin);
});

test('every poll asks Torn, also with the same key within a minute', async () => {
  const key = newKey();
  await poller.pollFactionData(1000, key);
  await poller.pollFactionData(1000, key);
  expect(requests).toHaveLength(2);
});
