/**
 * @module FactionTrackerService
 * @description Coordinates tracking of faction data
 */

const { logger } = require('../../utils/logger');
const factionPoller = require('./faction-poller');
const apiKeyManager = require('./api-key-manager');
const { getConnection } = require('../../db/schema');
const { forbidden } = require('../../middleware/errors');

// The longest time a timer takes (almost 25 days). Node makes 1 ms of anything
// longer, which would poll Torn without a pause.
const MAX_INTERVAL = 2 ** 31 - 1;

class FactionTrackerService {
  constructor() {
    // Map of tracked factions: { factionId: { interval, lastPoll, users: [userId1, userId2] } }
    this.trackedFactions = new Map();
    
    // Default polling interval in milliseconds
    this.defaultPollingInterval = 20 * 1000; // 20 seconds
    
    // Time a target faction was last polled: { targetFactionId: milliseconds }
    this.targetPolls = new Map();
    
    // Is the service running
    this.isRunning = false;
    
    // Goes up whenever trackFaction/stopTracking/stop changes the tracking, so a
    // database reload that was already under way knows its rows are out of date
    this.revision = 0;
    
    // Settles when the last trackFaction/stopTracking is done
    this.lastChange = Promise.resolve();
  }

  /**
   * Start the faction tracker service
   */
  start() {
    if (this.isRunning) {
      logger.info('Faction tracker service is already running');
      return;
    }
    
    logger.info('Starting faction tracker service');
    this.isRunning = true;
    
    // Load active tracking configurations from database (logs its own errors)
    this._checkTrackedFactions();
    
    // Start tracking interval check
    this._startIntervalCheck();
  }

  /**
   * Stop the faction tracker service
   */
  stop() {
    if (!this.isRunning) {
      logger.info('Faction tracker service is not running');
      return;
    }
    
    logger.info('Stopping faction tracker service');
    
    // Clear check interval
    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      this.checkInterval = null;
    }
    
    // Stop all faction polling
    for (const [factionId, trackedFaction] of this.trackedFactions.entries()) {
      if (trackedFaction.interval) {
        clearInterval(trackedFaction.interval);
        trackedFaction.interval = null;
      }
    }
    
    this.isRunning = false;
    this.revision++; // a load still under way must not start pollers again
  }

  /**
   * Run changes to the tracking one after the other. Each is saved first and
   * only then made in memory, so the next one must not start in between.
   * @param {Function} change - The change to make
   * @returns {Promise<*>} What the change returns
   * @private
   */
  _inTurn(change) {
    const result = this.lastChange.then(change);
    this.lastChange = result.catch(() => {});
    return result;
  }

  /**
   * Start tracking a faction
   * @param {Object} options - Tracking options
   * @param {number} options.factionId - Faction ID to track
   * @param {number} options.userId - User ID requesting tracking
   * @param {number} [options.targetFactionId] - Target faction ID (war opponent)
   * @param {number} [options.pollingInterval] - Custom polling interval
   * @returns {Promise<boolean>} Success status. When false nothing has changed.
   * @throws {AppError} FORBIDDEN when the user has no active Torn API key
   */
  async trackFaction(options) {
    const { factionId, userId } = options;
    
    if (!factionId || !userId) {
      logger.error('Faction ID and User ID are required for tracking');
      return false;
    }
    
    let apiKey;
    try {
      apiKey = await apiKeyManager.getApiKeyForUser(userId);
    } catch (error) {
      logger.error(`Error tracking faction ${factionId}: ${error.message}`);
      return false;
    }
    
    if (!apiKey) {
      logger.warn(`No valid API key found for user ${userId}`);
      throw forbidden('No active Torn API key: add one, or switch one on, to track a faction');
    }
    
    try {
      await this._inTurn(() => this._track(options));
      return true;
    } catch (error) {
      logger.error(`Error tracking faction ${factionId}: ${error.message}`);
      return false;
    }
  }

  /**
   * Save the tracking a user asked for, then use it
   * @param {Object} options - See trackFaction
   * @private
   */
  async _track({ factionId, userId, targetFactionId, pollingInterval }) {
    const before = this.trackedFactions.get(factionId);
    const users = before ? before.users : [];
    
    // What was not asked for stays as it is
    const wanted = {
      users: users.includes(userId) ? users : [...users, userId],
      pollingInterval: pollingInterval || (before && before.pollingInterval) || this.defaultPollingInterval,
      targetFactionId: targetFactionId || (before && before.targetFactionId) || null,
      lastPoll: before ? before.lastPoll : 0
    };
    
    if (before
        && wanted.users === before.users
        && wanted.pollingInterval === before.pollingInterval
        && wanted.targetFactionId === (before.targetFactionId || null)) {
      return;
    }
    
    // Bumped on both sides: a reload that read the table before this row was
    // written must not drop the faction again.
    this.revision++;
    await this._saveTrackedFaction(factionId, wanted);
    this.revision++;
    
    // Looked up again, a reload during the save may have loaded the row already
    const existing = this.trackedFactions.get(factionId);
    const entry = existing || { lastPoll: 0, interval: null };
    const restart = !existing || existing.pollingInterval !== wanted.pollingInterval;
    const newTarget = wanted.targetFactionId !== ((before && before.targetFactionId) || null);
    entry.users = wanted.users;
    entry.pollingInterval = wanted.pollingInterval;
    entry.targetFactionId = wanted.targetFactionId;
    this.trackedFactions.set(factionId, entry);
    
    if (restart) {
      // Polls the faction at once, and its target along with it
      this._startPollingFaction(factionId);
    } else if (newTarget) {
      // Poll the new target now, later it goes along with this faction
      this._pollTargetFaction(factionId, entry);
    }
  }

  /**
   * Stop tracking a faction for a user
   * @param {Object} options - Options
   * @param {number} options.factionId - Faction ID
   * @param {number} options.userId - User ID
   * @returns {Promise<boolean>} Success status. When false nothing has changed.
   */
  async stopTracking(options) {
    const { factionId, userId } = options;
    
    if (!factionId || !userId) {
      logger.error('Faction ID and User ID are required to stop tracking');
      return false;
    }
    
    try {
      await this._inTurn(() => this._untrack(options));
      return true;
    } catch (error) {
      logger.error(`Error stopping faction tracking ${factionId}: ${error.message}`);
      return false;
    }
  }

  /**
   * Save that a user no longer tracks a faction, then stop polling it if that
   * was the last one
   * @param {Object} options - See stopTracking
   * @private
   */
  async _untrack({ factionId, userId }) {
    const before = this.trackedFactions.get(factionId);
    
    if (!before) {
      return; // Already not tracking
    }
    
    const users = before.users.filter((id) => id !== userId);
    
    this.revision++;
    if (users.length === 0) {
      await this._removeTrackedFaction(factionId);
    } else {
      await this._saveTrackedFaction(factionId, { ...before, users });
    }
    this.revision++;
    
    // Looked up again, a reload during the save may have dropped it already
    const entry = this.trackedFactions.get(factionId);
    if (!entry) {
      return;
    }
    
    entry.users = users;
    if (users.length === 0) {
      clearInterval(entry.interval);
      entry.interval = null;
      this.trackedFactions.delete(factionId);
    }
  }

  /**
   * Get all currently tracked factions
   * @returns {Array<Object>} Tracked factions info
   */
  getTrackedFactions() {
    const trackedFactions = [];
    
    for (const [factionId, trackedFaction] of this.trackedFactions.entries()) {
      trackedFactions.push({
        factionId,
        targetFactionId: trackedFaction.targetFactionId,
        userCount: trackedFaction.users.length,
        pollingInterval: trackedFaction.pollingInterval,
        lastPoll: trackedFaction.lastPoll
      });
    }
    
    return trackedFactions;
  }

  /**
   * Bring the tracked factions in line with the database. Runs at start and then
   * every minute, so factions that did not change keep their timer: replacing
   * the entries without clearing the old timers added one more poller per
   * faction every minute, until Torn's rate limit was hit.
   * @private
   */
  async _loadTrackedFactions() {
    try {
      const db = getConnection();
      const revision = this.revision;
      
      return new Promise((resolve, reject) => {
        db.all(`
          SELECT * FROM faction_tracking
        `, [], async (err, rows) => {
          db.close();
          
          if (err) {
            logger.error(`Error loading tracked factions: ${err.message}`);
            reject(err);
            return;
          }
          
          // Tracking changed while the query ran; the next check picks it up
          if (this.revision !== revision) {
            resolve();
            return;
          }
          
          const current = this.trackedFactions;
          const loaded = new Map();
          
          // Process each tracked faction
          for (const row of rows) {
            try {
              const factionId = row.faction_id;
              const users = JSON.parse(row.users || '[]');
              
              if (users.length === 0) {
                // Skip if no users
                continue;
              }
              
              // Reuse the entry we have, a poll may be holding on to it
              const trackedFaction = current.get(factionId) || { lastPoll: 0, interval: null };
              const pollingInterval = row.polling_interval || this.defaultPollingInterval;
              
              if (trackedFaction.interval && trackedFaction.pollingInterval !== pollingInterval) {
                clearInterval(trackedFaction.interval);
                trackedFaction.interval = null;
              }
              
              trackedFaction.pollingInterval = pollingInterval;
              trackedFaction.lastPoll = Math.max(trackedFaction.lastPoll || 0, row.last_poll || 0);
              trackedFaction.users = users;
              trackedFaction.targetFactionId = row.target_faction_id || null;
              loaded.set(factionId, trackedFaction);
            } catch (error) {
              logger.error(`Error processing tracked faction: ${error.message}`);
              // Continue with next faction
            }
          }
          
          // Stop polling the factions that are no longer in the database
          for (const [factionId, trackedFaction] of current.entries()) {
            if (!loaded.has(factionId) && trackedFaction.interval) {
              clearInterval(trackedFaction.interval);
              trackedFaction.interval = null;
            }
          }
          
          this.trackedFactions = loaded;
          
          // Start polling the factions that have no timer yet
          for (const [factionId, trackedFaction] of loaded.entries()) {
            if (!trackedFaction.interval) {
              this._startPollingFaction(factionId);
            }
          }
          
          logger.debug(`Loaded ${this.trackedFactions.size} tracked factions`);
          resolve();
        });
      });
    } catch (error) {
      logger.error(`Error in _loadTrackedFactions: ${error.message}`);
    }
  }

  /**
   * Save tracked faction to database
   * @param {number} factionId - Faction ID
   * @param {Object} trackedFaction - Tracked faction data
   * @private
   */
  async _saveTrackedFaction(factionId, trackedFaction) {
    try {
      const db = getConnection();
      
      return new Promise((resolve, reject) => {
        db.run(`
          INSERT OR REPLACE INTO faction_tracking 
          (faction_id, target_faction_id, users, polling_interval, last_poll)
          VALUES (?, ?, ?, ?, ?)
        `, [
          factionId,
          trackedFaction.targetFactionId,
          JSON.stringify(trackedFaction.users),
          trackedFaction.pollingInterval,
          trackedFaction.lastPoll
        ], function(err) {
          db.close();
          
          if (err) {
            logger.error(`Error saving tracked faction: ${err.message}`);
            reject(err);
            return;
          }
          
          resolve();
        });
      });
    } catch (error) {
      logger.error(`Error in _saveTrackedFaction: ${error.message}`);
      throw error;
    }
  }

  /**
   * Save only the time of the last poll. An UPDATE, not the full row: when
   * tracking was stopped while the poll ran, writing the row would bring the
   * faction back, and it would undo a change to its users.
   * @param {number} factionId - Faction ID
   * @param {number} lastPoll - Time of the last poll in milliseconds
   * @private
   */
  async _saveLastPoll(factionId, lastPoll) {
    const db = getConnection();
    
    return new Promise((resolve, reject) => {
      db.run(`
        UPDATE faction_tracking SET last_poll = ? WHERE faction_id = ?
      `, [lastPoll, factionId], function(err) {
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
   * Remove tracked faction from database
   * @param {number} factionId - Faction ID
   * @private
   */
  async _removeTrackedFaction(factionId) {
    try {
      const db = getConnection();
      
      return new Promise((resolve, reject) => {
        db.run(`
          DELETE FROM faction_tracking 
          WHERE faction_id = ?
        `, [factionId], function(err) {
          db.close();
          
          if (err) {
            logger.error(`Error removing tracked faction: ${err.message}`);
            reject(err);
            return;
          }
          
          resolve();
        });
      });
    } catch (error) {
      logger.error(`Error in _removeTrackedFaction: ${error.message}`);
      throw error;
    }
  }

  /**
   * Start interval check for tracked factions
   * @private
   */
  _startIntervalCheck() {
    // Check every minute for changes in tracked factions
    this.checkInterval = setInterval(() => {
      this._checkTrackedFactions();
    }, 60 * 1000);
  }

  /**
   * Check tracked factions for changes
   * @private
   */
  async _checkTrackedFactions() {
    try {
      // Reload tracked factions from database to pick up changes
      await this._loadTrackedFactions();
    } catch (error) {
      logger.error(`Error checking tracked factions: ${error.message}`);
    }
  }

  /**
   * Start polling a specific faction
   * @param {number} factionId - Faction ID to poll
   * @private
   */
  _startPollingFaction(factionId) {
    const trackedFaction = this.trackedFactions.get(factionId);
    
    if (!trackedFaction) {
      return;
    }
    
    // Clear existing interval if any
    if (trackedFaction.interval) {
      clearInterval(trackedFaction.interval);
    }
    
    // Start new polling interval
    trackedFaction.interval = setInterval(async () => {
      await this._pollFaction(factionId);
    }, Math.min(trackedFaction.pollingInterval, MAX_INTERVAL));
    
    // Poll immediately
    this._pollFaction(factionId);
  }

  /**
   * Poll a faction and its target
   * @param {number} factionId - Faction ID to poll
   * @private
   */
  async _pollFaction(factionId) {
    const trackedFaction = this.trackedFactions.get(factionId);
    
    // Skip this turn if the last poll is still waiting (slow answer, rate limit)
    if (!trackedFaction || trackedFaction.users.length === 0 || trackedFaction.polling) {
      return;
    }
    
    trackedFaction.polling = true;
    try {
      const factionData = await this._pollOwnFaction(factionId, trackedFaction);
      await this._pollTargetFaction(factionId, trackedFaction);
      return factionData;
    } finally {
      trackedFaction.polling = false;
    }
  }

  /**
   * Poll the tracked faction itself. Logs its errors, so that the target is
   * polled even when this fails.
   * @param {number} factionId - Faction ID to poll
   * @param {Object} trackedFaction - Its tracking entry
   * @private
   */
  async _pollOwnFaction(factionId, trackedFaction) {
    try {
      // Get an API key from one of the tracking users
      const apiKey = await apiKeyManager.getApiKeyForUsers(trackedFaction.users);
      
      if (!apiKey) {
        logger.error(`No valid API key found for faction ${factionId}`);
        return;
      }
      
      // Poll faction data
      const factionData = await factionPoller.pollFactionData(factionId, apiKey);
      
      // Update last poll time
      trackedFaction.lastPoll = Date.now();
      await this._saveLastPoll(factionId, trackedFaction.lastPoll);
      
      return factionData;
    } catch (error) {
      logger.error(`Error polling faction ${factionId}: ${error.message}`);
    }
  }

  /**
   * Poll the target (war opponent) of a tracked faction. The target has no
   * tracking entry of its own: with one, it was still polled after its faction
   * was stopped or had got another target.
   * @param {number} factionId - The faction whose target to poll
   * @param {Object} trackedFaction - Its tracking entry
   * @private
   */
  async _pollTargetFaction(factionId, trackedFaction) {
    const { targetFactionId } = trackedFaction;
    
    // Not if tracking was stopped in the meantime, and not if somebody tracks
    // the target itself, because then it has its own timer
    if (!targetFactionId
        || this.trackedFactions.get(factionId) !== trackedFaction
        || this.trackedFactions.has(targetFactionId)) {
      return;
    }
    
    // Another faction with the same target may just have polled it. Half the
    // interval, because polls do not come at exact times.
    const sinceLastPoll = Date.now() - (this.targetPolls.get(targetFactionId) || 0);
    if (sinceLastPoll < trackedFaction.pollingInterval / 2) {
      return;
    }
    this.targetPolls.set(targetFactionId, Date.now());
    
    try {
      // The keys take turns, so this is another one than for the faction itself
      // if there are several
      const apiKey = await apiKeyManager.getApiKeyForUsers(trackedFaction.users);
      
      if (!apiKey) {
        logger.error(`No valid API key found for target faction ${targetFactionId}`);
        return;
      }
      
      await factionPoller.pollFactionData(targetFactionId, apiKey);
    } catch (error) {
      logger.error(`Error polling target faction ${targetFactionId}: ${error.message}`);
    }
  }
}

module.exports = new FactionTrackerService();
