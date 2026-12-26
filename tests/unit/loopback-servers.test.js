/**
 * @jest-environment node
 *
 * tests/setup/loopback-servers.js: a test server must not share its port.
 */
const express = require('express');
const http = require('http');

test('a server started like supertest does listens on 127.0.0.1 only, at once', async () => {
  for (const app of [express(), http.createServer()]) {
    const server = app.listen(0);
    expect(server.address()).toMatchObject({ address: '127.0.0.1', port: expect.any(Number) });
    await new Promise((resolve) => server.close(resolve));
  }
});
