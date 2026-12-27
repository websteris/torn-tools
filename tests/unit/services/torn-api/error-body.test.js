/**
 * @jest-environment node
 *
 * Torn answers application errors with HTTP 200 and an { error } body. Such an
 * answer must not be cached, returned or processed as data.
 */
jest.mock('../../../../utils/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../../../../services/faction-tracker/data-processor', () => ({
  processFactionData: jest.fn(),
  processMemberData: jest.fn(),
  processSingleMember: jest.fn(),
}));

const TornApiClient = require('../../../../services/torn-api/client');
const { assertTornOk } = require('../../../../services/torn-api/assert-ok');
const dataService = require('../../../../services/data/data-service');
const polling = require('../../../../services/polling/polling-service');
const factionPoller = require('../../../../services/faction-tracker/faction-poller');
const dataProcessor = require('../../../../services/faction-tracker/data-processor');

const LIMITED = { error: { code: 5, error: 'Too many requests' } };
let request;

beforeEach(() => {
  jest.clearAllMocks();
  request = jest.spyOn(TornApiClient.prototype, 'request').mockResolvedValue(LIMITED);
});

afterEach(() => jest.restoreAllMocks());

test('assertTornOk passes data through and throws a typed error for an error body', () => {
  expect(assertTornOk({ name: 'x' })).toEqual({ name: 'x' });
  expect(assertTornOk(null)).toBeNull();
  expect(() => assertTornOk(LIMITED)).toThrow(
    expect.objectContaining({ code: 'TORN_API_ERROR', status: 502, tornCode: 5 }),
  );
});

test.each([
  ['getUserData', [1, 1, ['bars'], { bypassCache: true }], '_cacheUserData'],
  ['getFactionData', [1000, ['basic'], { bypassCache: true }], '_cacheFactionData'],
  ['getTornData', [['items'], { bypassCache: true }], '_cacheTornData'],
])('data service %s rejects and caches nothing', async (method, args, cacheMethod) => {
  jest.spyOn(dataService, '_getUserApiKey').mockResolvedValue('key');
  jest.spyOn(dataService, '_getApiKey').mockResolvedValue('key');
  const cache = jest.spyOn(dataService, cacheMethod).mockResolvedValue();

  await expect(dataService[method](...args)).rejects.toMatchObject({ code: 'TORN_API_ERROR' });
  expect(cache).not.toHaveBeenCalled();
});

test('the polling service stores nothing', async () => {
  jest.spyOn(polling, '_getActiveUsers').mockResolvedValue([{ id: 1, apiKey: 'key' }]);
  jest.spyOn(polling, '_getActiveFactions').mockResolvedValue([{ faction_id: 1000, apiKey: 'key' }]);
  jest.spyOn(polling, '_getAnyValidApiKey').mockResolvedValue('key');
  const stores = ['_storeUserData', '_storeFactionData', '_storeTornData']
    .map((m) => jest.spyOn(polling, m).mockResolvedValue());

  await polling._pollUserData(['bars']);
  await polling._pollFactionData(['basic']);
  await polling._pollTornData(['items']);

  expect(request).toHaveBeenCalledTimes(3);
  stores.forEach((s) => expect(s).not.toHaveBeenCalled());
});

test('the faction poller rejects instead of reporting a successful poll', async () => {
  await expect(factionPoller.pollFactionData(1000, 'key')).rejects.toMatchObject({ tornCode: 5 });
  expect(dataProcessor.processFactionData).not.toHaveBeenCalled();
});

test('pollMemberData asks for the member, not for the owner of the key', async () => {
  request.mockResolvedValue({ name: 'Member' });
  await factionPoller.pollMemberData(1000, 12345, 'key');
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ section: 'user', id: 12345 }));
  expect(dataProcessor.processSingleMember).toHaveBeenCalledWith(1000, 12345, { name: 'Member' });
});
