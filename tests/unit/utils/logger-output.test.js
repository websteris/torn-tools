/**
 * What the logger really writes, with the real winston (logger.test.js mocks it).
 */

const { Writable } = require('stream');
const winston = require('winston');
const express = require('express');
const request = require('supertest');
const loggerApi = require('../../../utils/logger');
const { errorHandler, tornApiError } = require('../../../middleware/errors');

describe('Logger output', () => {
  let output;
  let extra;
  let consoleTransport;

  beforeEach(() => {
    output = '';
    // Same format as the console, written to memory
    [consoleTransport] = loggerApi.winston.transports;
    extra = new winston.transports.Stream({
      stream: new Writable({
        write(chunk, encoding, done) {
          output += chunk;
          done();
        },
      }),
      format: consoleTransport.format,
    });
    consoleTransport.silent = true;
    loggerApi.winston.add(extra);
  });

  afterEach(() => {
    loggerApi.winston.remove(extra);
    consoleTransport.silent = false;
  });

  test('writes the extra fields of a log call', () => {
    loggerApi.error('save failed', { code: 'E1', table: 'wars' });
    loggerApi.createLogger('polling').warn('slow', { seconds: 7 });

    expect(output).toContain('save failed {"code":"E1","table":"wars"}');
    expect(output).toContain('[polling] slow {"seconds":7}');
  });

  test('adds nothing when there are no extra fields', () => {
    loggerApi.info('ready');
    expect(output).toMatch(/\] ready\r?\n$/);
  });

  test('writes the stack on its own lines', () => {
    const error = new Error('no such table');
    loggerApi.error('query failed', { stack: error.stack });
    expect(output).toContain(`query failed\n${error.stack}`);
  });

  test('keeps color codes intact, so a terminal shows the whole line', () => {
    loggerApi.error('colored');
    expect(output).toContain('\u001b[31mERROR\u001b[39m');
    expect(output).not.toMatch(/\u001b\[\d+M/);
  });

  test('hides keys and passwords, in fields and in addresses', () => {
    loggerApi.error('request to https://api.torn.com/user/?key=abcSECRET1&selections=bars failed', {
      apiKey: 'SECRET2',
      user: { password: 'SECRET3', name: 'Ann' },
      stack: 'FetchError: https://api.torn.com/user/?key=SECRET4\n    at fetch',
    });
    expect(output).not.toContain('SECRET');
    expect(output).toContain('?key=[hidden]&selections=bars');
    expect(output).toContain('"name":"Ann"');
  });

  test('does not throw on fields that are not JSON', () => {
    const loop = {};
    loop.self = loop;
    expect(() => loggerApi.error('odd', { loop })).not.toThrow();
    expect(output).toContain('odd (details not shown: loop)');
  });

  test('a failed request leaves its address and stack in the log, not in the answer', async () => {
    const app = express();
    app.get('/api/things/:id', () => {
      throw new Error('database is locked');
    });
    app.get('/api/torn', () => {
      throw tornApiError('Torn is down');
    });
    app.use(errorHandler);

    const res = await request(app).get('/api/things/5?key=SECRET');
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('locked');
    expect(output).toContain('[INTERNAL] GET /api/things/5: database is locked');
    expect(output).toMatch(/\n\s+at .*logger-output\.test\.js/);
    expect(output).not.toContain('SECRET');

    await request(app).get('/api/torn').expect(502);
    expect(output).toContain('[TORN_API_ERROR] GET /api/torn: Torn is down');
  });
});
