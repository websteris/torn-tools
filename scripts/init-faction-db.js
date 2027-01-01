/**
 * @module InitFactionDbScript
 * @description Initialize database tables for faction tracking
 */

const { initializeSchema } = require('../db/schema');
const { logger } = require('../utils/logger');

/**
 * Initialize faction tracking database tables. They are part of the one schema
 * in db/schema.js; this script had its own, different faction_wars, and which
 * of the two a database got depended on which script ran first.
 */
async function initFactionDb() {
  try {
    await initializeSchema();
  } catch (error) {
    logger.error(`Failed to initialize faction tracking database: ${error.message}`);
    console.error(error);
    process.exit(1);
  }
}

// Run the initialization
if (require.main === module) {
  initFactionDb()
    .then(() => process.exit(0))
    .catch(() => process.exit(1));
}

module.exports = { initFactionDb };
