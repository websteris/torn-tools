/**
 * Test servers listen on 127.0.0.1 instead of on all addresses.
 *
 * supertest starts the app with listen(0) for every request. When several test
 * workers do that at the same moment, macOS sometimes gives two of them the same
 * port, and one gets the other's answers: an unrelated test fails, often with a 404,
 * about once in 30 runs. Measured with 8 processes: 32 wrong answers in 88,000
 * requests on all addresses, none in 92,000 on 127.0.0.1.
 *
 * _listen2 is Node's internal name for the step that binds. listen(0, '127.0.0.1')
 * would be the public way, but it binds a moment later, and supertest reads the port
 * at once. If a future Node drops the name, tests just run as they did before.
 * Only http servers are changed: server-start.test.js needs a port taken on all addresses.
 */
const http = require('http');

const proto = http.Server.prototype;
const bind = proto._listen2;

// The prototype outlives a test file, so change it once per worker
if (typeof bind === 'function' && !Object.hasOwn(proto, '_listen2')) {
  proto._listen2 = function (address, port, addressType, ...rest) {
    return !address && port === 0
      ? bind.call(this, '127.0.0.1', 0, 4, ...rest)
      : bind.call(this, address, port, addressType, ...rest);
  };
}
