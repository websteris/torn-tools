/**
 * @module AssertTornOk
 * @description Torn reports application errors (rate limit, bad key, access
 * level) as HTTP 200 with an { error: { code, error } } body, so axios never
 * rejects. Callers that store or return a response check it here first,
 * otherwise "Too many requests" is cached and served as if it were the data.
 */

const { tornApiError } = require('../../middleware/errors');

/**
 * @param {Object} data - Response body from TornApiClient
 * @returns {Object} The same body, when it is not an error
 * @throws {AppError} TORN_API_ERROR, with Torn's own code as tornCode
 */
function assertTornOk(data) {
  if (data && data.error) {
    const { code, error: message } = data.error;
    const err = tornApiError(`Torn API error ${code}: ${message}`);
    err.tornCode = code;
    throw err;
  }
  return data;
}

module.exports = { assertTornOk };
