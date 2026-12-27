/**
 * @module RateLimiter
 * @description Keeps each Torn API key within its requests per minute. Shared by
 * every TornApiClient in this process: Torn counts all requests made with a key,
 * no matter which part of the server sent them.
 */

const { logger } = require('../../utils/logger');

const WINDOW = 60 * 1000;
const BUFFER = 100; // Torn's clock is not ours

const sentAt = new Map(); // apiKey -> times of its requests in the last minute, oldest first

/**
 * Wait until this key may send a request, and count that request.
 * It is counted before this returns, so requests that start together each see
 * the others.
 * @param {string} apiKey - Torn API key
 * @param {number} limit - Maximum requests per minute
 * @returns {Promise<void>}
 */
async function takeTurn(apiKey, limit) {
  for (;;) {
    const now = Date.now();
    const times = (sentAt.get(apiKey) || []).filter((time) => now - time < WINDOW + BUFFER);
    sentAt.set(apiKey, times);

    if (times.length < limit) {
      times.push(now);
      return;
    }

    // Others may be waiting for the same moment, so look again afterwards
    const wait = times[times.length - limit] + WINDOW + BUFFER - now;
    logger.warn(`Rate limit of ${limit} requests per minute reached for an API key, waiting ${wait}ms`);
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

/** Forget everything (tests). */
function reset() {
  sentAt.clear();
}

module.exports = { takeTurn, reset };
