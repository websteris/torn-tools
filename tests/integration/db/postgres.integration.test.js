/**
 * The migrations and the Postgres models, on a real database.
 * Drops and creates all tables in it: see tests/setup/live.js.
 */
const { describeWithDatabase } = require('../../setup/live');

const TABLES = ['users', 'user_accounts', 'factions', 'faction_wars'];

describeWithDatabase('Postgres', () => {
  let db;
  let factions;
  let wars;
  let users;
  let accounts;
  let auth;
  let warn;

  const existing = async () => {
    const found = await Promise.all(TABLES.map((table) => db.schema.hasTable(table)));
    return TABLES.filter((_, i) => found[i]);
  };

  // Loaded here and not at the top: db.js connects as soon as it is loaded
  beforeAll(async () => {
    db = require('../../../db');
    factions = require('../../../models/faction');
    wars = require('../../../models/factionWar');
    users = require('../../../models/user');
    accounts = require('../../../models/userAccount');
    auth = require('../../../services/auth/auth-service');
    // Not a rollback: that fails on what an interrupted run left behind
    await db.raw('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await db.migrate.latest();
  });

  beforeEach(async () => {
    await db.raw('TRUNCATE users, user_accounts, factions, faction_wars');
    warn = jest.spyOn(require('../../../utils/logger').logger, 'warn');
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    try {
      await db.migrate.rollback(undefined, true);
    } finally {
      await db.destroy();
    }
  });

  test('the migrations create all tables, remove them, and create them again', async () => {
    expect(await existing()).toEqual(TABLES);
    await db.migrate.rollback(undefined, true);
    expect(await existing()).toEqual([]);
    await db.migrate.latest();
    expect(await existing()).toEqual(TABLES);
  });

  test('factions: create, read, update, upsert, delete', async () => {
    const raw_data = { members: { 1: { name: 'A' } } };
    expect(await factions.createFaction({
      id: 7, name: 'Seven', tag: 'SVN', leader_id: 1, member_count: 1, raw_data
    })).toMatchObject({ id: 7, name: 'Seven', tag: 'SVN', leader_id: 1, raw_data });
    expect(await factions.getFactionById(7)).toMatchObject({ name: 'Seven', raw_data });
    expect(await factions.getFactionByName('Seven')).toMatchObject({ id: 7 });

    expect(await factions.updateFaction(7, { tag: 'S' })).toMatchObject({ name: 'Seven', tag: 'S', raw_data });
    expect(await factions.upsertFaction({ id: 7, name: 'Se7en' })).toMatchObject({ name: 'Se7en', tag: 'S' });
    await factions.upsertFaction({ id: 8, name: 'Eight' });
    expect((await factions.getAllFactions()).map(({ id }) => id).sort()).toEqual([7, 8]);

    await factions.deleteFaction(8);
    expect(await factions.getFactionById(8)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  test('faction wars: create, read, upsert, and go with their faction', async () => {
    await factions.createFaction({ id: 7, name: 'Seven' });
    const start_time = new Date('2026-01-02T03:04:05Z');
    const raw_data = { target: 100 };
    expect(await wars.createFactionWar({
      faction_id: 7, opponent_id: 9, opponent_name: 'Nine', start_time, raw_data
    })).toMatchObject({ opponent_name: 'Nine', start_time, status: 'active', raw_data });

    expect(await wars.upsertFactionWar({ faction_id: 7, opponent_id: 9, faction_score: 5 }))
      .toMatchObject({ opponent_name: 'Nine', faction_score: 5, raw_data });
    await wars.upsertFactionWar({ faction_id: 7, opponent_id: 10, status: 'ended' });
    expect(await wars.getFactionWarsByFactionId(7)).toHaveLength(2);
    expect(await wars.getActiveFactionWarsByFactionId(7)).toHaveLength(1);

    await expect(wars.createFactionWar({ faction_id: 404, opponent_id: 9 })).rejects.toThrow(/foreign key/);
    await factions.deleteFaction(7);
    expect(await wars.getFactionWarByOpponent(7, 9)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  test('users: create, read, update, upsert, delete', async () => {
    await users.createUser({ id: 1, name: 'One', email: 'one@example.com' });
    expect(await users.getUserById(1)).toMatchObject({ name: 'One', role: 'user' });
    expect(await users.updateUser(1, { role: 'admin' })).toMatchObject({ name: 'One', role: 'admin' });
    expect(await users.upsertUser({ id: 1, name: 'Uno', raw_data: { level: 3 } }))
      .toMatchObject({ name: 'Uno', role: 'admin', raw_data: { level: 3 } });
    await users.upsertUser({ id: 2, name: 'Two' });
    expect(await users.getAllUsers()).toHaveLength(2);
    await users.deleteUser(2);
    expect(await users.getUserById(2)).toBeNull();
  });

  test('accounts: create, read, update, upsert, delete', async () => {
    const preferences = { theme: 'dark' };
    const raw_data = { level: 15 };
    expect(await accounts.createUserAccount({
      player_id: 1, name: 'One', username: 'one', password_hash: 'x', preferences, raw_data
    })).toMatchObject({ preferences, raw_data });
    expect(await accounts.getUserAccountByUsername('one')).toMatchObject({ player_id: 1, preferences });

    expect(await accounts.updateUserAccount(1, { name: 'Uno' })).toMatchObject({ name: 'Uno', preferences });
    expect(await accounts.upsertUserAccount({ player_id: 1, preferences: { theme: 'light' } }))
      .toMatchObject({ username: 'one', preferences: { theme: 'light' } });
    await expect(accounts.createUserAccount({
      player_id: 2, name: 'Two', username: 'one', password_hash: 'x'
    })).rejects.toThrow(/unique/);

    await accounts.deleteUserAccount(1);
    expect(await accounts.getUserAccountById(1)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  test('registering and logging in', async () => {
    const user = await auth.registerUser({
      player_id: 5, name: 'Five', username: 'five', password: 'correct horse', preferences: { theme: 'dark' }
    });
    expect(user).toMatchObject({ player_id: 5, preferences: { theme: 'dark' } });
    expect(user).not.toHaveProperty('password_hash');

    const login = await auth.loginUser({ username: 'five', password: 'correct horse' });
    expect(login.token).toEqual(expect.any(String));
    await expect(auth.loginUser({ username: 'five', password: 'wrong' })).rejects.toThrow('Invalid credentials');
    // Every new account logged "Failed to parse preferences" and "raw_data"
    expect(warn).not.toHaveBeenCalled();
  });
});
