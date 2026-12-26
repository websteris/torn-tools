/**
 * @module TornApiClient
 * @description Client for interacting with Torn API with rate limiting, caching, and error handling
 */

// Dependencies
const axios = require('axios');
const NodeCache = require('node-cache');
const keyGuard = require('./key-guard');
const { promisify } = require('util');
const { logger } = require('../../utils/logger');
const config = require('../../config/api-config');

/**
 * TornApiClient class to handle all API interactions with rate limiting and caching
 */
class TornApiClient {
  /**
   * Create a new TornApiClient
   * @param {Object} options - Configuration options
   * @param {string} options.baseUrl - Base URL for Torn API
   * @param {number} options.defaultTtl - Default cache TTL in seconds
   * @param {number} options.rateLimit - Maximum requests per minute
   * @param {number} options.timeout - Request timeout in milliseconds
   */
  constructor(options = {}) {
    this.baseUrl = options.baseUrl || config.tornApi.baseUrl || 'https://api.torn.com';
    this.cache = new NodeCache({ 
      stdTTL: options.defaultTtl || config.tornApi.cacheTtl || 60,
      checkperiod: 120
    });
    
    // Rate limiting configuration
    this.rateLimit = options.rateLimit || config.tornApi.rateLimit || 100; // Default 100 requests per minute
    this.rateLimitWindow = 60 * 1000; // 1 minute in milliseconds
    this.requestTimestamps = [];
    
    // Set up axios instance with defaults
    this.http = axios.create({
      baseURL: this.baseUrl,
      timeout: options.timeout || config.tornApi.timeout || 10000,
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      }
    });

    // Setup response interceptor for error handling
    this.http.interceptors.response.use(
      response => response,
      error => this._handleApiError(error)
    );
  }

  /**
   * Make a request to the Torn API
   * @param {Object} options - Request options
   * @param {string} options.endpoint - API endpoint
   * @param {string} options.apiKey - Torn API key
   * @param {boolean} [options.recheckKey] - Ask Torn even if this key was paused
   *   for something its owner can fix (see key-guard.js)
   * @param {string} options.section - API section (user, faction, etc.)
   * @param {string|number} options.id - ID for the request
   * @param {Object} options.selections - Selections to request
   * @param {boolean} options.bypassCache - Whether to bypass cache
   * @param {number} options.cacheTtl - Cache TTL for this request
   * @param {number} [options.version] - 2 for Torn API v2, otherwise v1
   * @returns {Promise<Object>} API response data
   * @throws {Error} If API request fails
   */
  async request(options) {
    const {
      endpoint = '',
      apiKey,
      section,
      id = '',
      selections = [],
      bypassCache = false,
      cacheTtl,
      version = 1
    } = options;

    if (!apiKey) {
      throw new Error('API key is required');
    }

    if (!section) {
      throw new Error('Section is required');
    }

    // Build request URL
    const url = version === 2
      ? this._buildV2Url(section, id, selections)
      : this._buildUrl(section, id, selections);
    const cacheKey = this._getCacheKey(url, apiKey);

    // Check cache first unless bypass is requested
    if (!bypassCache) {
      const cachedData = this.cache.get(cacheKey);
      if (cachedData) {
        logger.debug(`Cache hit for ${url}`);
        return cachedData;
      }
    }

    // Check rate limits before making request
    await this._checkRateLimit();

    // After the wait, because the key can fail in the meantime. Same body as
    // Torn's own answer, so callers handle it like any other Torn error.
    const pausedAnswer = keyGuard.pausedAnswer(apiKey, url, options);
    if (pausedAnswer) {
      logger.debug(`Not sent, paused after Torn error ${pausedAnswer.error.code}: ${url}`);
      return pausedAnswer;
    }

    try {
      logger.debug(`Making request to ${url}`);
      
      // Track request timestamp for rate limiting
      this.requestTimestamps.push(Date.now());
      
      // Make the actual request
      const response = await this.http.get(url, {
        params: {
          key: apiKey,
          comment: 'TornDashboard'
        }
      });

      keyGuard.noteAnswer(apiKey, url, response.data && response.data.error);

      // Cache successful responses
      if (response.data && !response.data.error) {
        this.cache.set(
          cacheKey, 
          response.data, 
          cacheTtl || this.cache.options.stdTTL
        );
      }

      return response.data;
    } catch (error) {
      // A Torn error sent with an HTTP error status; _handleApiError kept its code
      if (typeof error.code === 'number') {
        keyGuard.noteAnswer(apiKey, url, { code: error.code, error: error.message });
      }

      // All errors should be handled by the interceptor, but just in case
      if (!error.isHandled) {
        logger.error(`Unhandled API error: ${error.message}`);
        throw new Error(`API request failed: ${error.message}`);
      }
      throw error;
    }
  }

  /**
   * Clear all cached data
   */
  clearCache() {
    this.cache.flushAll();
    logger.info('API cache cleared');
  }

  /**
   * Clear specific cached item
   * @param {string} section - API section
   * @param {string|number} id - ID for the request
   * @param {Array<string>} selections - Selections requested
   * @param {string} apiKey - API key used
   */
  clearCacheItem(section, id, selections, apiKey) {
    const url = this._buildUrl(section, id, selections);
    const cacheKey = this._getCacheKey(url, apiKey);
    this.cache.del(cacheKey);
    logger.debug(`Cache cleared for ${url}`);
  }

  /**
   * Build a URL for the API request
   * @private
   * @param {string} section - API section
   * @param {string|number} id - ID for the request
   * @param {Array<string>} selections - Selections to include
   * @returns {string} Formatted URL
   */
  _buildUrl(section, id, selections = []) {
    // SSRF hardening (CodeQL alert 18, js/request-forgery). section/id/selections
    // can reach here unvalidated (e.g. from the polling service), and axios treats
    // an absolute value like `https://evil/` as a full URL — bypassing baseURL and
    // sending the request (with the key) to another host; `../` rewrites the path.
    // encodeURIComponent each segment so a tainted value stays an inert path/query
    // token and can't inject a host, a path segment, or extra query params.
    const path = `/${encodeURIComponent(String(section))}/${encodeURIComponent(String(id))}`;

    // Defense-in-depth: resolve against the fixed base and refuse anything whose
    // origin isn't ours. An empty section yields a protocol-relative `//...` that
    // on the old code resolved to an attacker host — here it's an encoded, invalid
    // authority that new URL() rejects, which we surface as a clean refusal.
    let resolved;
    try {
      resolved = new URL(path, this.baseUrl);
    } catch (err) {
      throw new Error('Refusing to build a Torn API URL from invalid section/id');
    }
    if (resolved.origin !== new URL(this.baseUrl).origin) {
      throw new Error('Refusing to build a Torn API URL that targets a different origin');
    }

    // Base-relative return (path + query) so axios still resolves against baseURL
    // and existing cache keys stay stable. Comma-separate as Torn expects, but
    // encode each selection so it can't smuggle `&`/`#` into the query.
    let url = resolved.pathname;
    if (selections && selections.length > 0) {
      const encoded = selections.map((s) => encodeURIComponent(String(s))).join(',');
      url += `?selections=${encoded}`;
    }

    return url;
  }

  /**
   * Build a v2 URL. The path that takes several selections at once,
   * /v2/<section>, wants the id as a query parameter. Same encoding rules as
   * _buildUrl: no caller value can change the host, path or other parameters.
   * @private
   * @param {string} section - API section
   * @param {string|number} id - ID for the request, empty for the key's owner
   * @param {Array<string>} selections - Selections to include
   * @returns {string} Formatted URL
   */
  _buildV2Url(section, id, selections = []) {
    const encode = (value) => encodeURIComponent(String(value));
    const query = [`selections=${selections.map(encode).join(',')}`];
    if (id !== '') {
      query.push(`id=${encode(id)}`);
    }
    return `/v2/${encode(section)}?${query.join('&')}`;
  }

  /**
   * Generate a cache key for a request
   * @private
   * @param {string} url - Request URL
   * @param {string} apiKey - API key
   * @returns {string} Cache key
   */
  _getCacheKey(url, apiKey) {
    // Include part of the API key in the cache key to separate caches by user
    // but don't include the full key for security reasons
    const apiKeyPrefix = apiKey.substring(0, 8);
    return `${apiKeyPrefix}:${url}`;
  }

  /**
   * Check if we're within rate limits and delay if necessary
   * @private
   * @returns {Promise<void>}
   */
  async _checkRateLimit() {
    const now = Date.now();
    
    // Remove timestamps older than our window
    this.requestTimestamps = this.requestTimestamps.filter(
      timestamp => now - timestamp < this.rateLimitWindow
    );
    
    // If we've hit the rate limit, delay the request
    if (this.requestTimestamps.length >= this.rateLimit) {
      const oldestTimestamp = this.requestTimestamps[0];
      const timeToWait = this.rateLimitWindow - (now - oldestTimestamp);
      
      logger.warn(`Rate limit approached, delaying request by ${timeToWait}ms`);
      
      // Wait until we can make another request
      if (timeToWait > 0) {
        await new Promise(resolve => setTimeout(resolve, timeToWait + 100)); // Add buffer
      }
    }
  }

  /**
   * Handle API errors with specific error types
   * @private
   * @param {Error} error - Axios error
   * @returns {Promise<never>} - Rejected promise with typed error
   */
  _handleApiError(error) {
    // Mark error as handled to prevent double-handling
    error.isHandled = true;

    // Handle Axios request errors
    if (error.request && !error.response) {
      logger.error(`Network error: ${error.message}`);
      const networkError = new Error('Network error, please check your connection');
      networkError.code = 'NETWORK_ERROR';
      networkError.originalError = error;
      networkError.isHandled = true;
      return Promise.reject(networkError);
    }

    // Handle Torn API specific errors
    if (error.response && error.response.data && error.response.data.error) {
      const tornError = new Error(error.response.data.error.error);
      tornError.code = error.response.data.error.code;
      tornError.isHandled = true;
      
      // Log different levels based on error type
      if (tornError.code === 5) {
        // Too many requests - rate limit error
        logger.warn(`Torn API rate limit hit: ${tornError.message}`);
      } else if (tornError.code === 2) {
        // Incorrect key
        logger.error(`Invalid API key: ${tornError.message}`);
      } else {
        logger.error(`Torn API error ${tornError.code}: ${tornError.message}`);
      }
      
      return Promise.reject(tornError);
    }

    // Handle HTTP errors
    if (error.response) {
      const statusError = new Error(`HTTP Error: ${error.response.status} ${error.response.statusText}`);
      statusError.status = error.response.status;
      statusError.isHandled = true;
      logger.error(`HTTP error ${error.response.status}: ${error.response.statusText}`);
      return Promise.reject(statusError);
    }
    
    // Handle any other errors
    logger.error(`Unexpected API error: ${error.message}`);
    return Promise.reject(error);
  }

  /**
   * Helper to make user-related requests
   * @param {string} apiKey - Torn API key
   * @param {Array<string>} selections - Data selections
   * @param {Object} options - Additional request options
   * @returns {Promise<Object>} User data
   */
  async getUserData(apiKey, selections = [], options = {}) {
    return this.request({
      section: 'user',
      apiKey,
      selections,
      ...options
    });
  }

  /**
   * Helper to make faction-related requests
   * @param {string} apiKey - Torn API key
   * @param {string|number} factionId - Faction ID (optional)
   * @param {Array<string>} selections - Data selections
   * @param {Object} options - Additional request options
   * @returns {Promise<Object>} Faction data
   */
  async getFactionData(apiKey, factionId = '', selections = [], options = {}) {
    return this.request({
      section: 'faction',
      id: factionId,
      apiKey,
      selections,
      ...options
    });
  }

  /**
   * Helper to make faction-related requests to Torn API v2, whose selection
   * names and answers differ from v1
   * @param {string} apiKey - Torn API key
   * @param {string|number} factionId - Faction ID
   * @param {Array<string>} selections - v2 data selections
   * @param {Object} options - Additional request options
   * @returns {Promise<Object>} Faction data
   */
  async getFactionDataV2(apiKey, factionId, selections, options = {}) {
    return this.request({
      section: 'faction',
      id: factionId,
      apiKey,
      selections,
      version: 2,
      ...options
    });
  }

  /**
   * Helper to make torn-related requests (global data)
   * @param {string} apiKey - Torn API key
   * @param {Array<string>} selections - Data selections
   * @param {Object} options - Additional request options
   * @returns {Promise<Object>} Torn data
   */
  async getTornData(apiKey, selections = [], options = {}) {
    return this.request({
      section: 'torn',
      apiKey,
      selections,
      ...options
    });
  }
}

// Get API key from environment or config
const getApiKey = () => {
  try {
    const config = require('../../config/test-config');
    return config.apiKeys.test;
  } catch (error) {
    return process.env.TORN_API_KEY || 'mock-api-key-for-tests';
  }
};

/**
 * Get user data from Torn API
 * @param {string} [apiKey] - Optional API key, will use default if not provided
 * @param {Array<string>} [selections] - Optional selections to request
 * @returns {Promise<Object>} User data
 */
// A shared hardened client so the standalone helpers get _buildUrl's origin +
// per-segment encoding checks (the SSRF fix from #48/#51), plus its rate limiting
// and caching — instead of the old raw `https://api.torn.com/...${id}` fetch that
// bypassed all of it (#56). Lazily created; the signatures below are unchanged so
// data-puller's apiKey-first callers keep working.
let _sharedClient = null;
function _client() {
  if (!_sharedClient) {
    _sharedClient = new TornApiClient();
  }
  return _sharedClient;
}

async function getUserData(apiKey = getApiKey(), selections = []) {
  const data = await _client().getUserData(apiKey, selections);
  // Torn returns application errors as a 200 with an { error } body; preserve the
  // helpers' original throw-on-error contract that callers rely on.
  if (data && data.error) {
    throw new Error(`API Error: ${data.error.error}`);
  }
  return data;
}

/**
 * Get war opponents from Torn API
 * @param {string} [apiKey] - Optional API key, will use default if not provided
 * @returns {Promise<Array>} War opponents
 */
async function getWarOpponents(apiKey = getApiKey()) {
  // faction/?selections=rankedwars, via the hardened client (no id).
  const data = await _client().getFactionData(apiKey, '', ['rankedwars']);

  if (data && data.error) {
    throw new Error(`API Error: ${data.error.error}`);
  }

  // Accept either an already-shaped array of opponents or the raw Torn API
  // response ({ ranked_wars: { ... } }).
  if (Array.isArray(data)) {
    return data;
  }
  return data && data.ranked_wars ? Object.values(data.ranked_wars) : [];
}

/**
 * Get faction data from Torn API
 * @param {string} [apiKey] - Optional API key, will use default if not provided
 * @param {string|number} [factionId] - Faction ID (defaults to the key's own faction)
 * @param {Array<string>} [selections] - Optional selections to request
 * @returns {Promise<Object>} Faction data
 */
async function getFactionData(apiKey = getApiKey(), factionId = '', selections = []) {
  const data = await _client().getFactionData(apiKey, factionId, selections);

  if (data && data.error) {
    throw new Error(`API Error: ${data.error.error}`);
  }

  return data;
}

// The class is the primary export so consumers can `new TornApiClient()`.
// The standalone helpers are attached as named exports for callers that
// import them directly (e.g. `const { getUserData } = require('./client')`).
module.exports = TornApiClient;
module.exports.TornApiClient = TornApiClient;
module.exports.getUserData = getUserData;
module.exports.getWarOpponents = getWarOpponents;
module.exports.getFactionData = getFactionData;
