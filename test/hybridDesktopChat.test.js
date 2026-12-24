'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { HybridDesktopChatService } = require('../server/hybridDesktopChat');

test('hybrid desktop chat prefers Session 1 bridge when it is available', async () => {
  let coreCalls = 0;
  const service = new HybridDesktopChatService({
    bridgeClient: { async send() { return { response: 'desktop', transport: 'desktop-bridge' }; } },
    coreService: { async send() { coreCalls += 1; return { response: 'core' }; }, close() {} },
    logger: { log() {} },
  });
  const result = await service.send({ requestId: 'job-1', userId: 'u', message: 'x' });
  assert.equal(result.response, 'desktop');
  assert.equal(coreCalls, 0);
});

test('hybrid desktop chat falls back to Session 0 only before bridge acceptance', async () => {
  let coreCalls = 0;
  const unavailable = Object.assign(new Error('not logged in'), {
    code: 'CODELEXA_DESKTOP_BRIDGE_UNAVAILABLE',
    accepted: false,
  });
  const service = new HybridDesktopChatService({
    bridgeClient: { async send() { throw unavailable; } },
    coreService: { async send() { coreCalls += 1; return { response: 'core', transport: 'direct' }; }, close() {} },
    logger: { log() {} },
  });
  const result = await service.send({ requestId: 'job-2', userId: 'u', message: 'x' });
  assert.equal(result.response, 'core');
  assert.equal(coreCalls, 1);
});

test('hybrid desktop chat never falls back after the bridge accepted a turn', async () => {
  let coreCalls = 0;
  const uncertain = Object.assign(new Error('connection lost after accept'), {
    code: 'CODELEXA_DESKTOP_BRIDGE_UNCERTAIN',
    accepted: true,
  });
  const service = new HybridDesktopChatService({
    bridgeClient: { async send() { throw uncertain; } },
    coreService: { async send() { coreCalls += 1; return { response: 'core' }; }, close() {} },
    logger: { log() {} },
  });
  await assert.rejects(
    service.send({ requestId: 'job-3', userId: 'u', message: 'x' }),
    error => error.code === 'CODELEXA_DESKTOP_BRIDGE_UNCERTAIN'
  );
  assert.equal(coreCalls, 0);
});
