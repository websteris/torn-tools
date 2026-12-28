/**
 * @jest-environment node
 *
 * A poll that is slower than its interval (Torn is down: 10 s timeout per user)
 * must not be started again on top of itself. Fake timers and a pretend client.
 */
process.env.NODE_ENV = 'test';

jest.mock('../../../../services/torn-api/client');
jest.mock('../../../../db/models/api-key');
jest.mock('../../../../utils/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const { logger } = require('../../../../utils/logger');
const polling = require('../../../../services/polling/polling-service');

const SECOND = 1000;
const users = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, apiKey: `key-${i + 1}` }));

let answerAfter; // selection -> how long the pretend Torn takes, in ms
let open; // selection -> requests on their way now
let mostOpen;
let asked;

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  answerAfter = {};
  open = {};
  mostOpen = {};
  asked = {};
  polling.apiClient.getUserData.mockImplementation(async (_key, [selection]) => {
    asked[selection] = (asked[selection] || 0) + 1;
    open[selection] = (open[selection] || 0) + 1;
    mostOpen[selection] = Math.max(mostOpen[selection] || 0, open[selection]);
    await new Promise((resolve) => setTimeout(resolve, answerAfter[selection] || 0));
    open[selection] -= 1;
    return { selection };
  });
  jest.spyOn(polling, '_initialPoll').mockResolvedValue();
  jest.spyOn(polling, '_getActiveUsers').mockResolvedValue(users);
  jest.spyOn(polling, '_getActiveFactions').mockResolvedValue([]);
  jest.spyOn(polling, '_getAnyValidApiKey').mockResolvedValue(null);
  jest.spyOn(polling, '_storeUserData').mockResolvedValue();
});

afterEach(async () => {
  polling.stop();
  await jest.advanceTimersByTimeAsync(200 * SECOND); // let an open poll finish
  jest.restoreAllMocks();
  jest.useRealTimers();
});

test('a poll slower than its interval is not started on top of itself, the others go on', async () => {
  answerAfter.bars = 10 * SECOND; // 10 users: 100 s for a poll that is due every 30 s

  polling.start();
  await jest.advanceTimersByTimeAsync(301 * SECOND);

  expect(mostOpen.bars).toBe(1);
  expect(asked.cooldowns).toBe(10 * users.length);
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('user_bars'));
});

test('a slow poll runs again at the next interval after it is done', async () => {
  answerAfter.bars = 10 * SECOND;

  polling.start(); // starts at 30 s, done at 130 s
  await jest.advanceTimersByTimeAsync(131 * SECOND);
  expect(asked.bars).toBe(users.length);

  answerAfter.bars = 0;
  await jest.advanceTimersByTimeAsync(20 * SECOND); // 150 s
  expect(asked.bars).toBe(2 * users.length);
});

test('a poll that throws does not block the next one', async () => {
  const poll = jest.spyOn(polling, '_pollUserData').mockRejectedValue(new Error('boom'));

  polling.start();
  await jest.advanceTimersByTimeAsync(61 * SECOND);

  expect(poll.mock.calls.filter(([[selection]]) => selection === 'bars')).toHaveLength(2);
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('boom'));
});

test('stopping and starting while a poll is still open does not start it twice', async () => {
  answerAfter.bars = 10 * SECOND;

  polling.start();
  await jest.advanceTimersByTimeAsync(35 * SECOND);
  polling.stop();
  polling.start();
  await jest.advanceTimersByTimeAsync(35 * SECOND);

  expect(mostOpen.bars).toBe(1);
});
