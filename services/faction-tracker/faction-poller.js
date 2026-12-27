/**
 * @module FactionPoller
 * @description Handles polling faction data from Torn API
 */

const TornApiClient = require('../torn-api/client');
const { assertTornOk } = require('../torn-api/assert-ok');
const { TRACKER_SELECTIONS, fromV2 } = require('./v2-faction');
const dataProcessor = require('./data-processor');
const warTracker = require('./war-tracker');
const { logger } = require('../../utils/logger');

const apiClient = new TornApiClient();

/**
 * Poll faction data from Torn API
 * @param {number} factionId - Faction ID to poll
 * @param {string} apiKey - API key to use
 * @param {Array<string>} [selections] - API v2 selections to fetch
 * @returns {Promise<Object>} Faction data
 */
async function pollFactionData(factionId, apiKey, selections = null) {
  try {
    logger.debug(`Polling faction data for faction ${factionId}`);
    
    // Default selections if not specified
    const dataSelections = selections || TRACKER_SELECTIONS;
    
    // Fetch data from Torn API
    // Always ask Torn: the client keeps answers for 60 s, longer than the time
    // between two polls, and an old answer would be stored again as if it were new
    const answer = assertTornOk(
      await apiClient.getFactionDataV2(apiKey, factionId, dataSelections, { bypassCache: true })
    );
    
    if (!answer) {
      throw new Error(`No data returned for faction ${factionId}`);
    }
    
    const factionData = fromV2(factionId, answer);
    
    // Process and store the faction data
    if (answer.basic) {
      await dataProcessor.processFactionData(factionId, factionData);
    }
    
    // Process war data if available
    if (answer.wars) {
      await warTracker.processWarData(factionId, factionData);
    }
    
    // Process member data if available
    if (factionData.members) {
      await dataProcessor.processMemberData(factionId, factionData.members);
    }
    
    logger.debug(`Successfully polled and processed data for faction ${factionId}`);
    return factionData;
  } catch (error) {
    logger.error(`Error polling faction data for ${factionId}: ${error.message}`);
    throw error;
  }
}

/**
 * Poll specific faction member data
 * @param {number} factionId - Faction ID
 * @param {number} memberId - Member ID to poll
 * @param {string} apiKey - API key to use
 * @returns {Promise<Object>} Member data
 */
async function pollMemberData(factionId, memberId, apiKey) {
  try {
    logger.debug(`Polling member data for member ${memberId} in faction ${factionId}`);
    
    // Without the id Torn answers for the key's owner, whose data was then
    // stored under this member. (crimes is only readable for the key's owner.)
    const userData = assertTornOk(
      await apiClient.getUserData(apiKey, ['profile', 'personalstats'], { id: memberId })
    );
    
    if (!userData) {
      throw new Error(`No data returned for member ${memberId}`);
    }
    
    // Process and store the member data
    await dataProcessor.processMemberData(factionId, { [memberId]: userData });
    
    logger.debug(`Successfully polled and processed data for member ${memberId}`);
    return userData;
  } catch (error) {
    logger.error(`Error polling member data for ${memberId}: ${error.message}`);
    throw error;
  }
}

/**
 * Poll war-specific data
 * @param {number} factionId - Faction ID
 * @param {number} warId - War ID to poll
 * @param {string} warType - Type of war ('territory', 'raid', 'ranked')
 * @param {string} apiKey - API key to use
 * @returns {Promise<Object>} War data
 */
async function pollWarData(factionId, warId, warType, apiKey) {
  try {
    logger.debug(`Polling ${warType} war data for war ${warId} of faction ${factionId}`);
    
    if (!['territory', 'raid', 'ranked'].includes(warType)) {
      throw new Error(`Invalid war type: ${warType}`);
    }
    
    const answer = assertTornOk(await apiClient.getFactionDataV2(apiKey, factionId, ['wars']));
    
    if (!answer || !answer.wars) {
      throw new Error(`No ${warType} war data returned for faction ${factionId}`);
    }
    
    // Process war data
    const specificWarData = fromV2(factionId, answer)[`${warType}_wars`][warId] || null;
    if (specificWarData) {
      await warTracker.processSpecificWarData(factionId, warId, warType, specificWarData);
    } else {
      logger.warn(`War ${warId} not found in the current ${warType} wars of faction ${factionId}`);
    }
    
    logger.debug(`Successfully polled and processed ${warType} war data for war ${warId}`);
    return specificWarData;
  } catch (error) {
    logger.error(`Error polling war data for ${warId}: ${error.message}`);
    throw error;
  }
}

module.exports = {
  pollFactionData,
  pollMemberData,
  pollWarData
};
