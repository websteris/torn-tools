/**
 * @module CachedData
 * @description Shared SQL for the cached_data table.
 *
 * expires_at is written as an ISO string ("2026-12-07T15:00:00.000Z") while
 * SQLite's datetime('now') is "2026-12-07 15:00:00". Compared as plain text the
 * "T" sorts after the space, so every row written today looked fresh until
 * midnight UTC. Both sides go through datetime() so the comparison is by time.
 */

// WHERE fragment: the row has not expired yet.
const FRESH = "datetime(expires_at) > datetime('now')";

// ORDER BY fragment: newest expiry first, so a fresh row beats older ones.
const NEWEST_FIRST = 'datetime(expires_at) DESC, id DESC';

/**
 * Store one cache row, replacing any earlier rows with the same user_id and
 * data_type. The table has no unique key on that pair, so INSERT OR REPLACE
 * alone never replaced anything and rows piled up.
 *
 * @param {Object} db - sqlite3 connection
 * @param {Array} params - [userId, dataType, json, expiresAtIso, createdAtIso]
 * @param {Function} callback - called with (err) once both statements ran
 */
function writeCachedRow(db, params, callback) {
  const [userId, dataType] = params;
  db.run(
    'DELETE FROM cached_data WHERE user_id = ? AND data_type = ?',
    [userId, dataType],
    (deleteErr) => {
      if (deleteErr) {
        callback(deleteErr);
        return;
      }
      db.run(`
        INSERT INTO cached_data (user_id, data_type, data, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?)
      `, params, callback);
    },
  );
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/**
 * How long a cache row stays fresh. A row that holds several selections lives
 * as long as its shortest-lived one: "user_profile_bars_cooldowns" used to get
 * the 5 minutes of a profile, so bars were shown up to 5 minutes late.
 * @param {string} dataType - e.g. "user_profile_bars", "faction_9_basic"
 * @returns {number} Milliseconds
 */
function expirationMs(dataType) {
  const [section, ...parts] = dataType.split('_');
  const has = (...names) => names.some((name) => parts.includes(name));

  if (section === 'user') {
    if (has('cooldowns', 'bars')) return 30 * SECOND;
    if (has('travel', 'events')) return MINUTE;
  }
  if (section === 'faction') return 10 * MINUTE;
  if (section === 'torn') return 60 * MINUTE;
  return 5 * MINUTE;
}

module.exports = { FRESH, NEWEST_FIRST, writeCachedRow, expirationMs };
