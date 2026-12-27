/**
 * @module V2Faction
 * @description Turns a Torn API v2 faction answer into the shape the faction
 * tracker stores. Field names follow https://www.torn.com/swagger/openapi.json
 * (FactionBasic, FactionMember, FactionWars).
 */

/** v2 selections that hold everything the tracker stores, in one request */
const TRACKER_SELECTIONS = ['basic', 'members', 'wars'];

const byId = (list, idField, convert) => Object.fromEntries(
  (list || []).map((entry) => [entry[idField], convert(entry)])
);

const warSides = (war) => byId(war.factions, 'id', ({ name, score, chain }) => ({ name, score, chain }));

function rankedWar(war) {
  return {
    war: {
      start: war.start,
      end: war.end || 0,
      target: war.target,
      winner: war.winner || 0
    },
    factions: warSides(war)
  };
}

// Raids and territory wars: one aggressor against one defender. `score` is the
// score of the faction that was asked for.
function twoSidedWar(war, factionId, aggressorField) {
  const factions = war.factions || [];
  const aggressor = factions.find((faction) => faction.is_aggressor) || {};
  const defender = factions.find((faction) => !faction.is_aggressor) || {};
  const own = factions.find((faction) => faction.id === Number(factionId)) || {};

  return {
    [aggressorField]: aggressor.id || 0,
    defending_faction: defender.id || 0,
    assaulting: aggressor.id === Number(factionId),
    defending: defender.id === Number(factionId),
    score: own.score || 0,
    start: war.start,
    end: war.end || 0,
    factions: warSides(war)
  };
}

/**
 * @param {number|string} factionId - Faction the data was requested for
 * @param {Object} data - v2 answer with any of basic, members and wars
 * @returns {Object} Only the parts that were in the answer
 */
function fromV2(factionId, { basic, members, wars }) {
  const result = {};

  if (basic) {
    Object.assign(result, {
      ID: basic.id,
      name: basic.name,
      tag: basic.tag,
      tag_image: basic.tag_image,
      leader: basic.leader_id,
      'co-leader': basic.co_leader_id,
      respect: basic.respect,
      age: basic.days_old,
      capacity: basic.capacity,
      best_chain: basic.best_chain,
      rank: basic.rank
    });
  }

  if (members) {
    result.members = byId(members, 'id', (member) => member);
  }

  if (wars) {
    result.ranked_wars = byId(wars.ranked ? [wars.ranked] : [], 'war_id', rankedWar);
    result.raid_wars = byId(wars.raids, 'war_id',
      (war) => twoSidedWar(war, factionId, 'raiding_faction'));
    result.territory_wars = byId(wars.territory, 'war_id', (war) => ({
      ...twoSidedWar(war, factionId, 'assaulting_faction'),
      territory: war.territory,
      winner: war.winner || 0
    }));
  }

  return result;
}

module.exports = { TRACKER_SELECTIONS, fromV2 };
