/**
 * @module KeyGuard
 * @description Remembers Torn errors that a retry cannot fix, so the pollers do
 * not send the same failing request every 30 seconds. Torn's API page warns that
 * repeated requests with invalid keys can get the IP banned.
 *
 * Shared by every TornApiClient in the process, kept in memory only: a restart
 * tries each key once more, and a replaced key is a new key and works at once.
 * Torn gives no waiting times; the ones below are our own choice.
 */

const { logger } = require('../../utils/logger');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

// scope: what stays paused. 'key' = this key, 'request' = this key with this
// URL, 'all' = every request. ownerCanFix: the key's owner may have just solved
// it, so an explicit "verify this key" is allowed to ask Torn again.
const PAUSES = {
  2: { scope: 'key', ms: 24 * HOUR }, // incorrect key
  5: { scope: 'key', ms: MINUTE }, // too many requests, counted over 60 seconds
  8: { scope: 'all', ms: HOUR }, // IP block
  9: { scope: 'all', ms: 10 * MINUTE }, // API disabled
  10: { scope: 'key', ms: HOUR, ownerCanFix: true }, // owner in federal jail
  13: { scope: 'key', ms: HOUR, ownerCanFix: true }, // owner inactive
  14: { scope: 'key', ms: HOUR }, // daily read limit
  16: { scope: 'request', ms: HOUR }, // access level too low for these selections
  18: { scope: 'key', ms: HOUR, ownerCanFix: true }, // paused by the owner
};

const paused = new Map(); // id -> { until, error, ownerCanFix }

const idFor = (scope, apiKey, url) => JSON.stringify(
  { all: ['all'], key: ['key', apiKey], request: ['request', apiKey, url] }[scope]
);

/**
 * @param {string} apiKey
 * @param {string} url - Request URL without the key
 * @param {Object} [options]
 * @param {boolean} [options.recheckKey] - Ask again when the owner may have fixed it
 * @returns {Object|null} Torn's earlier { error } body while paused, else null
 */
function pausedAnswer(apiKey, url, { recheckKey = false } = {}) {
  for (const scope of ['all', 'key', 'request']) {
    const pause = paused.get(idFor(scope, apiKey, url));
    if (pause && pause.until > Date.now() && !(recheckKey && pause.ownerCanFix)) {
      return { error: { ...pause.error } };
    }
  }
  return null;
}

/**
 * Is this key itself paused, whatever the request? For choosing between keys.
 * @param {string} apiKey
 * @returns {boolean}
 */
function isKeyPaused(apiKey) {
  const pause = paused.get(idFor('key', apiKey));
  return Boolean(pause) && pause.until > Date.now();
}

/**
 * Record Torn's answer to a request that was really sent.
 * @param {string} apiKey
 * @param {string} url - Request URL without the key
 * @param {Object} [error] - Torn's { code, error }, or nothing for a good answer
 */
function noteAnswer(apiKey, url, error) {
  if (!error) {
    // Only a pause that a recheck may skip: a slower good answer must not lift
    // the rate-limit pause that a later request ran into.
    const id = idFor('key', apiKey);
    if (paused.get(id)?.ownerCanFix) paused.delete(id);
    return;
  }

  const rule = PAUSES[error.code];
  if (!rule) return;

  const now = Date.now();
  for (const [id, pause] of paused) {
    if (pause.until <= now) paused.delete(id);
  }

  const id = idFor(rule.scope, apiKey, url);
  // Requests already on their way when the key failed must not shorten a pause.
  const until = Math.max(now + rule.ms, paused.get(id)?.until || 0);
  paused.set(id, { until, error, ownerCanFix: Boolean(rule.ownerCanFix) });

  const what = { all: 'all Torn requests', key: 'this API key', request: `${url} with this API key` };
  logger.warn(`Torn API error ${error.code} (${error.error}): pausing ${what[rule.scope]} until ${new Date(until).toISOString()}`);
}

/** Forget everything (tests). */
function reset() {
  paused.clear();
}

module.exports = { pausedAnswer, isKeyPaused, noteAnswer, reset };
