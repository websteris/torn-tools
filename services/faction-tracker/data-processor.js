/**
 * @module DataProcessor
 * @description Processes and stores faction data
 */

const { logger } = require('../../utils/logger');
const { getConnection } = require('../../db/schema');

// Every poll stores the whole roster again (100 members every 20 seconds is
// 432,000 rows a day), so rosters older than this are removed.
const MEMBER_HISTORY_MS = 60 * 60 * 1000;

/**
 * Process and store faction data
 * @param {number} factionId - Faction ID
 * @param {Object} factionData - Faction data from API
 * @returns {Promise<void>}
 */
async function processFactionData(factionId, factionData) {
  try {
    logger.debug(`Processing faction data for faction ${factionId}`);
    
    if (!factionData || !factionData.ID) {
      logger.warn(`Invalid faction data for faction ${factionId}`);
      return;
    }
    
    const now = new Date().toISOString();
    
    // Extract basic faction data
    const factionBasicData = {
      id: factionData.ID,
      name: factionData.name,
      tag: factionData.tag,
      tag_image: factionData.tag_image,
      leader: factionData.leader,
      co_leader: factionData['co-leader'],
      respect: factionData.respect,
      age: factionData.age,
      capacity: factionData.capacity,
      best_chain: factionData.best_chain,
      timestamp: now
    };
    
    // Store in database
    await storeFactionData(factionId, factionBasicData);
    
    // Process and store rank data if available
    if (factionData.rank) {
      await processRankData(factionId, factionData.rank);
    }
    
    logger.debug(`Successfully processed faction data for faction ${factionId}`);
  } catch (error) {
    logger.error(`Error processing faction data for ${factionId}: ${error.message}`);
    throw error;
  }
}

/**
 * Process and store the full member list of a faction
 * @param {number} factionId - Faction ID
 * @param {Object} membersData - Members data from API
 * @returns {Promise<void>}
 */
async function processMemberData(factionId, membersData) {
  try {
    const members = Object.entries(membersData || {}).filter(([, memberData]) => memberData);
    logger.debug(`Processing ${members.length} members for faction ${factionId}`);
    
    if (members.length === 0) {
      logger.warn(`No member data for faction ${factionId}`);
      return;
    }
    
    const now = Date.now();
    await storeRoster(factionId, members, new Date(now).toISOString(),
      new Date(now - MEMBER_HISTORY_MS).toISOString());
    
    logger.debug(`Successfully processed members for faction ${factionId}`);
  } catch (error) {
    logger.error(`Error processing member data for faction ${factionId}: ${error.message}`);
    throw error;
  }
}

/**
 * Process and store one member. The row goes into the newest stored roster:
 * with a time of its own it would look like a roster of one member.
 * @param {number} factionId - Faction ID
 * @param {number} memberId - Member ID
 * @param {Object} memberData - Member data from API
 * @returns {Promise<void>}
 */
async function processSingleMember(factionId, memberId, memberData) {
  const db = getConnection();
  try {
    const newest = await new Promise((resolve, reject) => {
      db.get(`
        SELECT MAX(timestamp) AS timestamp FROM faction_members WHERE faction_id = ?
      `, [factionId], (err, row) => (err ? reject(err) : resolve(row && row.timestamp)));
    });
    await run(db, insertMembers(1),
      memberRow(factionId, memberId, memberData, newest || new Date().toISOString()));
  } catch (error) {
    logger.error(`Error processing member ${memberId}: ${error.message}`);
    throw error;
  } finally {
    db.close();
  }
}

/**
 * Process rank data for a faction
 * @param {number} factionId - Faction ID
 * @param {Object} rankData - Rank data from API
 * @returns {Promise<void>}
 */
async function processRankData(factionId, rankData) {
  try {
    if (!rankData) {
      return;
    }
    
    const now = new Date().toISOString();
    
    // Extract rank data
    const rankRecord = {
      faction_id: factionId,
      level: rankData.level,
      name: rankData.name,
      division: rankData.division,
      position: rankData.position,
      wins: rankData.wins,
      timestamp: now
    };
    
    // Store in database
    await storeRankData(factionId, rankRecord);
  } catch (error) {
    logger.error(`Error processing rank data for faction ${factionId}: ${error.message}`);
  }
}

/**
 * Store faction data in database
 * @param {number} factionId - Faction ID
 * @param {Object} factionData - Processed faction data
 * @returns {Promise<void>}
 */
async function storeFactionData(factionId, factionData) {
  try {
    const db = getConnection();
    
    return new Promise((resolve, reject) => {
      db.run(`
        INSERT OR REPLACE INTO faction_data 
        (faction_id, name, tag, tag_image, leader, co_leader, respect, age, capacity, best_chain, timestamp)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        factionData.id,
        factionData.name,
        factionData.tag,
        factionData.tag_image,
        factionData.leader,
        factionData.co_leader,
        factionData.respect,
        factionData.age,
        factionData.capacity,
        factionData.best_chain,
        factionData.timestamp
      ], function(err) {
        db.close();
        
        if (err) {
          logger.error(`Error storing faction data: ${err.message}`);
          reject(err);
          return;
        }
        
        resolve();
      });
    });
  } catch (error) {
    logger.error(`Error in storeFactionData: ${error.message}`);
  }
}

// One statement for any number of members (SQLite allows 32,766 values, 15 per member)
const insertMembers = (count) => `
  INSERT OR REPLACE INTO faction_members 
  (member_id, faction_id, name, level, days_in_faction, position, 
   last_action_status, last_action_timestamp, last_action_relative,
   status_state, status_description, status_details, status_color, status_until,
   timestamp)
  VALUES ${Array(count).fill('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}
`;

function memberRow(factionId, memberId, memberData, timestamp) {
  return [
    memberId,
    factionId,
    memberData.name,
    memberData.level,
    memberData.days_in_faction,
    memberData.position,
    memberData.last_action?.status,
    memberData.last_action?.timestamp,
    memberData.last_action?.relative,
    memberData.status?.state,
    memberData.status?.description,
    memberData.status?.details,
    memberData.status?.color,
    memberData.status?.until,
    timestamp
  ];
}

function run(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, (err) => (err ? reject(err) : resolve()));
  });
}

/**
 * Store a roster, all or nothing, so a reader never sees a half-written one, and
 * then remove the faction's old ones.
 *
 * These are two single statements on purpose, not a transaction: a write lock
 * held between statements makes the other factions' polls wait for it on all of
 * Node's worker threads, so the holder cannot go on and polls fail as locked.
 * @param {number} factionId - Faction ID
 * @param {Array<[string, Object]>} members - Member IDs with their API data
 * @param {string} timestamp - Time of this roster
 * @param {string} keepFrom - Rosters before this time are removed
 * @returns {Promise<void>}
 */
async function storeRoster(factionId, members, timestamp, keepFrom) {
  const db = getConnection();
  try {
    await run(db, insertMembers(members.length), members.flatMap(
      ([memberId, memberData]) => memberRow(factionId, memberId, memberData, timestamp)));
    await run(db, 'DELETE FROM faction_members WHERE faction_id = ? AND timestamp < ?',
      [factionId, keepFrom]);
  } finally {
    db.close();
  }
}

/**
 * Store rank data in database
 * @param {number} factionId - Faction ID
 * @param {Object} rankData - Processed rank data
 * @returns {Promise<void>}
 */
async function storeRankData(factionId, rankData) {
  try {
    const db = getConnection();
    
    return new Promise((resolve, reject) => {
      db.run(`
        INSERT OR REPLACE INTO faction_ranks 
        (faction_id, level, name, division, position, wins, timestamp)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, [
        rankData.faction_id,
        rankData.level,
        rankData.name,
        rankData.division,
        rankData.position,
        rankData.wins,
        rankData.timestamp
      ], function(err) {
        db.close();
        
        if (err) {
          logger.error(`Error storing rank data: ${err.message}`);
          reject(err);
          return;
        }
        
        resolve();
      });
    });
  } catch (error) {
    logger.error(`Error in storeRankData: ${error.message}`);
  }
}

/**
 * Get the latest faction data
 * @param {number} factionId - Faction ID
 * @returns {Promise<Object|null>} Latest faction data or null
 */
async function getLatestFactionData(factionId) {
  try {
    const db = getConnection();
    
    return new Promise((resolve, reject) => {
      db.get(`
        SELECT * FROM faction_data 
        WHERE faction_id = ?
        ORDER BY timestamp DESC
        LIMIT 1
      `, [factionId], (err, row) => {
        db.close();
        
        if (err) {
          logger.error(`Error getting latest faction data: ${err.message}`);
          resolve(null);
          return;
        }
        
        resolve(row || null);
      });
    }).catch(() => null);
  } catch (error) {
    logger.error(`Error in getLatestFactionData: ${error.message}`);
    return null;
  }
}

/**
 * Get the members of a faction as of the last poll
 * @param {number} factionId - Faction ID
 * @returns {Promise<Array<Object>>} Latest member data
 */
async function getLatestMembersData(factionId) {
  try {
    const db = getConnection();
    
    return new Promise((resolve, reject) => {
      db.all(`
        SELECT * FROM faction_members 
        WHERE faction_id = ?1
        AND timestamp = (SELECT MAX(timestamp) FROM faction_members WHERE faction_id = ?1)
        ORDER BY member_id
      `, [factionId], (err, rows) => {
        db.close();
        
        if (err) {
          logger.error(`Error getting latest members data: ${err.message}`);
          resolve([]);
          return;
        }
        
        resolve(rows || []);
      });
    }).catch(() => []);
  } catch (error) {
    logger.error(`Error in getLatestMembersData: ${error.message}`);
    return [];
  }
}

module.exports = {
  processFactionData,
  processMemberData,
  processSingleMember,
  processRankData,
  getLatestFactionData,
  getLatestMembersData
};
