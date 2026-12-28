const { logger } = require('./logger');

/**
 * Turn JSON text in these fields of a database row into values, in place.
 * Postgres answers json and jsonb columns as values already; those stay as they are.
 * @param {Object} row - Database row
 * @param {Array<string>} fields - Names of the JSON fields
 * @param {string} owner - What the row is, for the log
 * @returns {Object} The same row
 */
function parseJsonFields(row, fields, owner) {
  for (const field of fields) {
    if (typeof row[field] !== 'string') continue;
    try {
      row[field] = JSON.parse(row[field]);
    } catch (error) {
      logger.warn(`Failed to parse ${field} for ${owner}`);
    }
  }
  return row;
}

module.exports = { parseJsonFields };
