'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { waitForLocalHealth } = require('../scripts/start-alexa');

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn(server.address().port);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('local readiness rejects unrelated 404 and unrelated HTTP 200 services', async () => {
  await withServer((req, res) => {
    res.statusCode = 404;
    res.end('not codelexa');
  }, async port => {
    await assert.rejects(waitForLocalHealth({ port, timeoutMs: 60 }));
  });

  await withServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ service: 'something-else', status: 'ok' }));
  }, async port => {
    await assert.rejects(waitForLocalHealth({ port, timeoutMs: 60 }));
  });
});

test('local readiness requires the Codelexa health identity', async () => {
  await withServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ service: 'codelexa', status: 'ok' }));
  }, async port => {
    await waitForLocalHealth({ port, timeoutMs: 500 });
  });
});
