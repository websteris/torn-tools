/**
 * Only the integration tests: npm run test:integration
 * What they need, and why they skip without it: tests/setup/live.js
 */
module.exports = {
  ...require('./jest.config'),
  verbose: true, // names what was skipped and why
  testMatch: ['**/*.integration.test.js'],
  testPathIgnorePatterns: ['/node_modules/']
};
