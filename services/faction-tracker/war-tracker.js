/**
 * @module WarTracker
 * @description Tracks war data between factions
 */

const { logger } = require('../../utils/logger');
const { getConnection } = require('../../db/schema');

// A war involves a faction when it is on either side. Ranked wars keep their
// sides in faction_war_factions; faction_id is only whoever was polled last, so
// with both sides tracked the war would otherwise go missing for one of them.
const INVOLVES_FACTION = `(faction_id = ? OR assaulting_faction = ? OR defending_faction = ? OR raiding_faction = ?
        OR (war_type = 'ranked' AND war_id IN (SELECT war_id FROM faction_war_factions WHERE faction_id = ?)))`;
const involvesParams = (factionId) => Array(5).fill(factionId);

const OWN_SCORE = `(SELECT score FROM faction_war_factions side
        WHERE side.war_id = faction_wars.war_id AND side.faction_id = ?) AS own_score`;

// score, assaulting and defending of a raid or territory war are stored for the
// faction polled last. Turn them to the faction that is asked for.
function seenBy(factionId, { own_score: ownScore, ...war }) {
  if (war.war_type === 'ranked' || ownScore === null || ownScore === undefined) return war;
  const defending = Number(war.defending_faction) === Number(factionId);
  return { ...war, score: ownScore, defending: Number(defending), assaulting: Number(!defending) };
}

/**
 * Process war data from faction data
 * @param {number} factionId - Faction ID
 * @param {Object} factionData - Faction data containing war info
 * @returns {Promise<void>}
 */
async function processWarData(factionId, factionData) {
  try {
    logger.debug(`Processing war data for faction ${factionId}`);
    
    const now = new Date().toISOString();
    
    if (factionData.territory_wars && Object.keys(factionData.territory_wars).length > 0) {
      for (const [warId, warData] of Object.entries(factionData.territory_wars)) {
        await processSpecificWarData(factionId, warId, 'territory', warData, now);
      }
    }
    
    if (factionData.raid_wars && Object.keys(factionData.raid_wars).length > 0) {
      for (const [warId, warData] of Object.entries(factionData.raid_wars)) {
        await processSpecificWarData(factionId, warId, 'raid', warData, now);
      }
    }
    
    if (factionData.ranked_wars && Object.keys(factionData.ranked_wars).length > 0) {
      for (const [warId, warData] of Object.entries(factionData.ranked_wars)) {
        await processSpecificWarData(factionId, warId, 'ranked', warData, now);
      }
    }
    
    for (const warType of ['territory', 'raid', 'ranked']) {
      const wars = factionData[`${warType}_wars`];
      if (wars) {
        await closeEndedWars(factionId, warType, Object.keys(wars));
      }
    }
    
    logger.debug(`Successfully processed war data for faction ${factionId}`);
  } catch (error) {
    logger.error(`Error processing war data for faction ${factionId}: ${error.message}`);
  }
}

/**
 * Process specific war data
 * @param {number} factionId - Faction ID
 * @param {number|string} warId - War ID
 * @param {string} warType - Type of war ('territory', 'raid', 'ranked')
 * @param {Object} warData - War data
 * @param {string} [timestamp] - Timestamp for the data
 * @returns {Promise<void>}
 */
async function processSpecificWarData(factionId, warId, warType, warData, timestamp = null) {
  try {
    if (!warData) return;
    
    const now = timestamp || new Date().toISOString();
    
    const warRecord = {
      war_id: warId,
      faction_id: factionId,
      war_type: warType,
      timestamp: now
    };
    
    if (warType === 'ranked') {
      const warDetails = warData.war || {};
      
      warRecord.start_time = warDetails.start || 0;
      warRecord.end_time = warDetails.end || 0;
      warRecord.target = warDetails.target || 0;
      warRecord.winner = warDetails.winner || 0;
      
      await storeWarData(warRecord);
    } else if (warType === 'territory' || warType === 'raid') {
      warRecord.defending = warData.defending || false;
      warRecord.assaulting = warData.assaulting || false;
      warRecord.score = warData.score || 0;
      warRecord.start_time = warData.start || 0;
      warRecord.end_time = warData.end || 0;
      warRecord.territory = warData.territory || '';
      
      if (warType === 'territory') {
        warRecord.assaulting_faction = warData.assaulting_faction || 0;
        warRecord.defending_faction = warData.defending_faction || 0;
        warRecord.winner = warData.winner || 0;
      }
      
      if (warType === 'raid') {
        warRecord.raiding_faction = warData.raiding_faction || 0;
        warRecord.defending_faction = warData.defending_faction || 0;
      }
      
      await storeWarData(warRecord);
    }
    
    for (const [rivalFactionId, factionData] of Object.entries(warData.factions || {})) {
      await storeWarFactionData(warId, rivalFactionId, {
        war_id: warId,
        faction_id: rivalFactionId,
        name: factionData.name,
        score: factionData.score,
        chain: factionData.chain,
        timestamp: now
      });
    }
  } catch (error) {
    logger.error(`Error processing specific war data for war ${warId}: ${error.message}`);
  }
}

/**
 * Torn only lists current wars, so a war that ends just disappears from the
 * list. Give such a war the current time as its end, otherwise it stays active.
 * @param {number} factionId - Faction ID
 * @param {string} warType - Type of war ('territory', 'raid', 'ranked')
 * @param {Array<string>} currentWarIds - Wars of this type Torn still lists
 * @returns {Promise<void>}
 */
async function closeEndedWars(factionId, warType, currentWarIds) {
  const db = getConnection();
  
  return new Promise((resolve, reject) => {
    db.run(`
      UPDATE faction_wars SET end_time = ?
      WHERE war_type = ? AND end_time = 0 AND ${INVOLVES_FACTION}
      AND war_id NOT IN (${currentWarIds.map(() => '?').join(', ')})
    `, [
      Math.floor(Date.now() / 1000),
      warType,
      ...involvesParams(factionId),
      ...currentWarIds.map(Number)
    ], (err) => {
      db.close();
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

/**
 * Store war data in database
 * @param {Object} warData - Processed war data
 * @returns {Promise<void>}
 */
async function storeWarData(warData) {
  try {
    const db = getConnection();
    
    return new Promise((resolve, reject) => {
      const fields = Object.keys(warData);
      const placeholders = fields.map(() => '?').join(', ');
      const values = fields.map(field => warData[field]);
      
      const query = `
        INSERT OR REPLACE INTO faction_wars 
        (${fields.join(', ')})
        VALUES (${placeholders})
      `;
      
      db.run(query, values, function(err) {
        db.close();
        if (err) {
          logger.error(`Error storing war data: ${err.message}`);
          reject(err);
          return;
        }
        resolve();
      });
    });
  } catch (error) {
    logger.error(`Error in storeWarData: ${error.message}`);
  }
}

/**
 * Store war faction data in database
 * @param {number|string} warId - War ID
 * @param {number} factionId - Faction ID
 * @param {Object} factionData - Processed faction data for the war
 * @returns {Promise<void>}
 */
async function storeWarFactionData(warId, factionId, factionData) {
  try {
    const db = getConnection();
    
    return new Promise((resolve, reject) => {
      const fields = Object.keys(factionData);
      const placeholders = fields.map(() => '?').join(', ');
      const values = fields.map(field => factionData[field]);
      
      const query = `
        INSERT OR REPLACE INTO faction_war_factions 
        (${fields.join(', ')})
        VALUES (${placeholders})
      `;
      
      db.run(query, values, function(err) {
        db.close();
        if (err) {
          logger.error(`Error storing war faction data: ${err.message}`);
          reject(err);
          return;
        }
        resolve();
      });
    });
  } catch (error) {
    logger.error(`Error in storeWarFactionData: ${error.message}`);
  }
}

/**
 * Get active wars for a faction
 * @param {number} factionId - Faction ID
 * @returns {Promise<Array<Object>>} Active wars
 */
async function getActiveWars(factionId) {
  try {
    const db = getConnection();

    return new Promise((resolve, reject) => {
      db.all(`
        SELECT *, ${OWN_SCORE} FROM faction_wars
        WHERE ${INVOLVES_FACTION}
        AND (end_time = 0 OR end_time > ?)
        ORDER BY start_time DESC
      `, [factionId, ...involvesParams(factionId), Math.floor(Date.now() / 1000)], (err, rows) => {
        db.close();
        if (err) {
          logger.error(`Error getting active wars: ${err.message}`);
          resolve([]);
          return;
        }
        resolve((rows || []).map((war) => seenBy(factionId, war)));
      });
    }).catch(() => []);
  } catch (error) {
    logger.error(`Error in getActiveWars: ${error.message}`);
    return [];
  }
}

/**
 * Get war history for a faction
 * @param {number} factionId - Faction ID
 * @param {number} [limit=10] - Maximum number of wars to return
 * @returns {Promise<Array<Object>>} War history
 */
async function getWarHistory(factionId, limit = 10) {
  try {
    const db = getConnection();
    
    return new Promise((resolve, reject) => {
      db.all(`
        SELECT *, ${OWN_SCORE} FROM faction_wars 
        WHERE ${INVOLVES_FACTION}
        ORDER BY start_time DESC
        LIMIT ?
      `, [factionId, ...involvesParams(factionId), limit], (err, rows) => {
        db.close();
        if (err) {
          logger.error(`Error getting war history: ${err.message}`);
          reject(err);
          return;
        }
        resolve((rows || []).map((war) => seenBy(factionId, war)));
      });
    });
  } catch (error) {
    logger.error(`Error in getWarHistory: ${error.message}`);
    return [];
  }
}

/**
 * Get detailed information for a specific war
 * @param {number|string} warId - War ID
 * @param {string} warType - Type of war ('territory', 'raid', 'ranked')
 * @returns {Promise<Object|null>} War details
 */
async function getWarDetails(warId, warType) {
  try {
    const db = getConnection();
    
    return new Promise((resolve, reject) => {
      db.get(`
        SELECT * FROM faction_wars 
        WHERE war_id = ? AND war_type = ?
      `, [warId, warType], (err, warRow) => {
        if (err) {
          db.close();
          logger.error(`Error getting war details: ${err.message}`);
          reject(err);
          return;
        }
        
        if (!warRow) {
          db.close();
          resolve(null);
          return;
        }
        
        db.all(`
          SELECT * FROM faction_war_factions
          WHERE war_id = ?
        `, [warId], (err, factionsRows) => {
          db.close();
          if (err) {
            logger.error(`Error getting war faction details: ${err.message}`);
            reject(err);
            return;
          }
          warRow.factions = factionsRows || [];
          resolve(warRow);
        });
      });
    });
  } catch (error) {
    logger.error(`Error in getWarDetails: ${error.message}`);
    return null;
  }
}

/**
 * Get factions currently at war with a faction
 * @param {number} factionId - Faction ID
 * @returns {Promise<Array<Object>>} War opponents
 */
async function getWarOpponents(factionId) {
  try {
    logger.debug(`Getting war opponents for faction ${factionId}`);
    const activeWars = await getActiveWars(factionId);
    const opponents = [];

    for (const war of activeWars) {
      let opponentId = null;
      let opponentName = null;
      let warType = war.war_type;
      let userScore = null;
      let opponentScore = null;

      if (warType === 'territory' || warType === 'raid') {
        const aggressorId = warType === 'raid' ? war.raiding_faction : war.assaulting_faction;
        if (parseInt(war.defending_faction) === parseInt(factionId)) {
          opponentId = aggressorId;
          userScore = war.score;
        } else if (parseInt(aggressorId) === parseInt(factionId)) {
          opponentId = war.defending_faction;
          userScore = war.score;
        }
        
        const details = await getWarDetails(war.war_id, warType);
        const opponent = (details?.factions || [])
          .find((side) => Number(side.faction_id) === Number(opponentId));
        opponentName = opponent?.name ?? null;
        opponentScore = opponent?.score ?? null;
      } else if (warType === 'ranked') {
        const warDetails = await getWarDetails(war.war_id, warType);
        if (warDetails && warDetails.factions) {
          const factionsData = warDetails.factions;
          // Handle both array and object formats
          if (Array.isArray(factionsData)) {
            for (const factionData of factionsData) {
              const factionIdNum = parseInt(factionData.faction_id);
              if (factionIdNum === parseInt(factionId)) {
                userScore = factionData.score;
              } else {
                opponentId = factionIdNum;
                opponentName = factionData.name;
                opponentScore = factionData.score;
              }
            }
          } else {
            // Handle object format where keys are faction IDs
            for (const [key, factionData] of Object.entries(factionsData)) {
              const factionIdNum = parseInt(key);
              if (factionIdNum === parseInt(factionId)) {
                userScore = factionData.score;
              } else {
                opponentId = factionIdNum;
                opponentName = factionData.name;
                opponentScore = factionData.score;
              }
            }
          }
        }
      }

      if (opponentId) {
        opponents.push({
          war_id: war.war_id,
          opponent_id: opponentId,
          opponent_name: opponentName,
          war_type: warType,
          user_score: userScore,
          opponent_score: opponentScore
        });
      }
    }

    logger.debug(`Found ${opponents.length} war opponents for faction ${factionId}`);
    return opponents;
  } catch (error) {
    logger.error(`Error in getWarOpponents: ${error.message}`);
    return [];
  }
}

module.exports = {
  processWarData,
  processSpecificWarData,
  getActiveWars,
  getWarHistory,
  getWarDetails,
  getWarOpponents
};