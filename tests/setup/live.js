/**
 * Integration tests use a real Postgres or send real requests to Torn. They only
 * do that when asked to; otherwise they are skipped and say what is missing.
 *
 * Postgres: TEST_DB_NAME names the database, and the name has to contain "test",
 * because the tests drop and create all tables in it.
 * Torn: RUN_API_TESTS=true and a real key in TORN_API_KEY. A key alone is not
 * enough: the server's own .env has one too.
 */
require('dotenv').config({ quiet: true });

function databaseProblem(env = process.env) {
  if (!env.TEST_DB_NAME) return 'TEST_DB_NAME is not set';
  if (!/test/i.test(env.TEST_DB_NAME)) return 'the name in TEST_DB_NAME does not contain "test"';
  // knexfile.js picks the database by NODE_ENV; jest only sets it when it is empty
  if (env.NODE_ENV !== 'test') return `NODE_ENV is "${env.NODE_ENV}", not "test"`;
  return null;
}

function tornProblem(env = process.env) {
  if (env.RUN_API_TESTS !== 'true') return 'RUN_API_TESTS is not "true"';
  if (!env.TORN_API_KEY || env.TORN_API_KEY === 'your_torn_api_key_here') return 'TORN_API_KEY is not set';
  return null;
}

const describeUnless = (problem) => (name, tests) => (
  problem ? describe.skip(`${name} (skipped: ${problem})`, tests) : describe(name, tests)
);

module.exports = {
  databaseProblem,
  tornProblem,
  describeWithDatabase: describeUnless(databaseProblem()),
  describeWithTorn: describeUnless(tornProblem())
};
