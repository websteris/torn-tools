/**
 * @jest-environment node
 *
 * Starts the real server.js in its own process: a start that fails must end the
 * process with exit code 1, not leave one that polls Torn but serves nothing.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const SERVER = path.join(__dirname, '../../server.js');

let dir;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-start-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

// Runs in an empty directory, so the database, logs and .env are never the real ones.
// Resolves when the process ends, or kills it once its output matches `until`.
function start(port, { nodeArgs = [], until } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...nodeArgs, SERVER], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, PORT: String(port) }
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    let output = '';
    const read = (chunk) => {
      output += chunk;
      if (until && until.test(output)) child.kill('SIGKILL');
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

test('port in use: exit code 1, says so, never starts polling', async () => {
  const other = net.createServer();
  await new Promise((resolve) => other.listen(0, resolve));
  try {
    const { port } = other.address();
    const { code, output } = await start(port, { until: /Starting polling service/ });
    expect(output).toContain(`cannot listen on port ${port}`);
    expect(output).toContain('EADDRINUSE');
    expect(output).not.toMatch(/Server running|Starting polling service/);
    expect(code).toBe(1);
  } finally {
    await new Promise((resolve) => other.close(resolve));
  }
});

test('API routes that cannot be loaded: exit code 1, never listens', async () => {
  const breakRoutes = path.join(dir, 'break-routes.js');
  fs.writeFileSync(breakRoutes, `
    const Module = require('module');
    const load = Module._load;
    Module._load = function (request, ...rest) {
      if (request === './api') throw new Error('broken on purpose');
      return load.call(this, request, ...rest);
    };
  `);
  const { code, output } = await start(0, { nodeArgs: ['-r', breakRoutes], until: /Server running/ });
  expect(output).toContain('API routes could not be loaded');
  expect(output).toContain('broken on purpose');
  expect(output).not.toContain('Server running');
  expect(code).toBe(1);
});

test('free port: the server starts', async () => {
  const { output } = await start(0, { until: /Server running/ });
  expect(output).toContain('Server running');
  expect(output).not.toContain('Server not started');
});
