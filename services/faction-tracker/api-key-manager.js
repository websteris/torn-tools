/**
 * @module ApiKeyManager
 * @description Chooses the API key for a faction tracker poll
 */

const apiKeyModel = require('../../db/models/api-key');
const keyGuard = require('../torn-api/key-guard');
const { logger } = require('../../utils/logger');
const { getConnection } = require('../../db/schema');

// api_keys.id -> number of the turn it was last used in, for the rotation.
// The keys themselves are read from the database every time: kept in memory, a
// key its owner had deleted or replaced was still used for 5 minutes.
const lastTurn = new Map();
let turn = 0;

/**
 * Normalize a user id to a positive safe integer
 * @param {*} value - Candidate user id
 * @returns {number|null} The id, or null if it is not a positive integer
 */
function toUserId(value) {
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) {
    value = Number(value);
  }
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Active keys of these users, without their values
 * @param {Array<number>} ids - User IDs, integers only
 * @returns {Promise<Array<{id: number, user_id: number}>>}
 */
function findActiveKeys(ids) {
  return new Promise((resolve, reject) => {
    const db = getConnection();
    // One bound placeholder per id; ids never go into the SQL text
    const placeholders = ids.map(() => '?').join(',');
    
    db.all(`
      SELECT id, user_id
      FROM api_keys
      WHERE user_id IN (${placeholders}) AND active = 1
      ORDER BY id
    `, ids, (err, rows) => {
      db.close();
      
      if (err) {
        logger.error(`Error getting API keys for users: ${err.message}`);
        reject(err);
        return;
      }
      
      resolve(rows || []);
    });
  });
}

/**
 * Get an API key from a group of users: the one that was not used for the
 * longest time, so the requests are spread over all of them. A key Torn refused
 * is only returned when there is no other; the client does not send it, but
 * answers with Torn's reason.
 * @param {Array<number>} userIds - User IDs to try
 * @param {Array<string>} [excludeKeys=[]] - Keys to exclude
 * @returns {Promise<string|null>} API key or null if none found
 */
async function getApiKeyForUsers(userIds, excludeKeys = []) {
  if (!Array.isArray(userIds) || userIds.length === 0) {
    return null;
  }
  
  // Only integer ids may reach the IN clause. Digit strings (ids that came back
  // from JSON as text) are normalized; anything else rejects the call.
  const ids = userIds.map(toUserId);
  if (ids.some(id => id === null)) {
    logger.warn('getApiKeyForUsers: rejected non-integer user id');
    return null;
  }
  
  const rows = await findActiveKeys(ids);
  const byTurn = rows.sort((a, b) => (lastTurn.get(a.id) || 0) - (lastTurn.get(b.id) || 0));
  
  let refused = null;
  for (const row of byTurn) {
    let apiKey;
    try {
      apiKey = await apiKeyModel.getKeyValue(row.id, row.user_id);
    } catch (error) {
      logger.error(`Error decrypting API key ${row.id}: ${error.message}`);
      continue;
    }
    
    if (!apiKey || excludeKeys.includes(apiKey)) {
      continue;
    }
    
    if (keyGuard.isKeyPaused(apiKey)) {
      refused = refused || apiKey;
      continue;
    }
    
    turn += 1;
    lastTurn.set(row.id, turn);
    return apiKey;
  }
  
  return refused;
}

/**
 * Get an API key for a specific user
 * @param {number} userId - User ID
 * @returns {Promise<string|null>} API key or null if not found
 */
async function getApiKeyForUser(userId) {
  return getApiKeyForUsers([userId]);
}

module.exports = {
  getApiKeyForUser,
  getApiKeyForUsers
};
