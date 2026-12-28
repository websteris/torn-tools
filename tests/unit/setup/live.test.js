const { databaseProblem, tornProblem } = require('../../setup/live');

describe('Integration tests only run when asked to', () => {
  const database = { NODE_ENV: 'test', TEST_DB_NAME: 'torn_dashboard_test' };
  const torn = { RUN_API_TESTS: 'true', TORN_API_KEY: 'abcdefghij123456' };

  test('a named test database is used', () => {
    expect(databaseProblem(database)).toBeNull();
  });

  test.each([
    ['no name', { TEST_DB_NAME: undefined }, /TEST_DB_NAME is not set/],
    ['a name without "test"', { TEST_DB_NAME: 'torn_dashboard' }, /does not contain "test"/],
    // knexfile.js would then connect to the production database
    ['NODE_ENV=production', { NODE_ENV: 'production' }, /NODE_ENV is "production"/]
  ])('the database is left alone with %s', (_, change, reason) => {
    expect(databaseProblem({ ...database, ...change })).toMatch(reason);
  });

  test('Torn is asked with a key and RUN_API_TESTS=true', () => {
    expect(tornProblem(torn)).toBeNull();
  });

  test.each([
    ['only a key', { RUN_API_TESTS: undefined }, /RUN_API_TESTS/],
    ['no key', { TORN_API_KEY: '' }, /TORN_API_KEY/],
    ['the example key from .env.example', { TORN_API_KEY: 'your_torn_api_key_here' }, /TORN_API_KEY/]
  ])('Torn is not asked with %s', (_, change, reason) => {
    expect(tornProblem({ ...torn, ...change })).toMatch(reason);
  });
});
