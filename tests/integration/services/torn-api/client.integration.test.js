/**
 * Sends a few real requests to Torn with your key: see tests/setup/live.js.
 */
const { describeWithTorn } = require('../../../setup/live');
const TornApiClient = require('../../../../services/torn-api/client');

describeWithTorn('Torn API', () => {
  const apiKey = process.env.TORN_API_KEY;

  test('the client class reads the profile of the key\'s owner', async () => {
    const user = await new TornApiClient().getUserData(apiKey, ['profile']);
    expect(user).toMatchObject({
      player_id: expect.any(Number), name: expect.any(String), level: expect.any(Number)
    });
  });

  test('the standalone helper reads the same profile', async () => {
    const user = await TornApiClient.getUserData(apiKey, ['profile']);
    expect(user).toMatchObject({ player_id: expect.any(Number), name: expect.any(String) });
  });

  test('the key owner\'s faction can be read', async () => {
    const client = new TornApiClient();
    const { faction } = await client.getUserData(apiKey, ['profile']);
    if (!faction?.faction_id) return; // not in a faction
    expect(await client.getFactionData(apiKey, faction.faction_id, ['basic']))
      .toMatchObject({ ID: faction.faction_id, name: expect.any(String) });
  });

  test('the faction\'s ranked wars are a list', async () => {
    expect(await TornApiClient.getWarOpponents(apiKey)).toEqual(expect.any(Array));
  });
});
