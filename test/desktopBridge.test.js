'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DesktopBridgeClient } = require('../server/desktopBridgeClient');
const { DesktopBridgeJournal, DesktopBridgeServer } = require('../server/desktopBridgeServer');

function fixture(chatService, serverOptions = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codelexa-bridge-'));
  const pipePath = `\\\\.\\pipe\\codelexa-test-${crypto.randomUUID()}`;
  const secret = crypto.randomBytes(32).toString('hex');
  const journal = new DesktopBridgeJournal(path.join(root, 'journal.json'));
  const server = new DesktopBridgeServer({
    chatService,
    pipePath,
    secret,
    journal,
    logger: { error() {}, warn() {} },
    ...serverOptions,
  });
  const client = new DesktopBridgeClient({ pipePath, secret, connectTimeoutMs: 500, responseTimeoutMs: 5000 });
  return {
    root,
    pipePath,
    secret,
    server,
    client,
    async close() {
      await server.close().catch(() => undefined);
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test('desktop bridge authenticates locally and streams commentary plus final result', async () => {
  const fx = fixture({
    async send({ message, onCommentary, onAnswerDelta }) {
      onCommentary('Revisando la ventana.');
      onAnswerDelta('Respuesta ');
      onAnswerDelta('en curso.');
      return { response: `ok:${message}`, transport: 'direct' };
    },
    close() {},
  });
  try {
    await fx.server.start();
    const commentary = [];
    const answerDeltas = [];
    const result = await fx.client.send({
      requestId: 'job-1',
      userId: 'user-1',
      message: 'mirar',
      onCommentary: text => commentary.push(text),
      onAnswerDelta: text => answerDeltas.push(text),
    });
    assert.deepEqual(commentary, ['Revisando la ventana.']);
    assert.deepEqual(answerDeltas, ['Respuesta ', 'en curso.']);
    assert.equal(result.response, 'ok:mirar');
    assert.equal(result.transport, 'desktop-bridge');
  } finally {
    await fx.close();
  }
});

test('desktop bridge runs post-turn cleanup after a completed request', async () => {
  let cleanups = 0;
  const fx = fixture({
    async send() { return { response: 'done' }; },
    close() {},
  }, {
    async afterTurn() { cleanups += 1; },
  });
  try {
    await fx.server.start();
    await fx.client.send({ requestId: 'job-cleanup', userId: 'u', message: 'x' });
    assert.equal(cleanups, 1);
  } finally {
    await fx.close();
  }
});

test('desktop bridge rejects a client that does not know the local bridge secret', async () => {
  const fx = fixture({ async send() { throw new Error('must not execute'); }, close() {} });
  try {
    await fx.server.start();
    const badClient = new DesktopBridgeClient({
      pipePath: fx.pipePath,
      secret: 'wrong-secret-value-that-is-long-enough',
      connectTimeoutMs: 500,
      responseTimeoutMs: 1000,
    });
    await assert.rejects(
      badClient.send({ requestId: 'job-auth', userId: 'u', message: 'x' }),
      error => error.code === 'CODELEXA_DESKTOP_BRIDGE_AUTH'
    );
  } finally {
    await fx.close();
  }
});

test('desktop bridge serializes accepted desktop turns', async () => {
  let active = 0;
  let maxActive = 0;
  const fx = fixture({
    async send({ message }) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 15));
      active -= 1;
      return { response: message };
    },
    close() {},
  });
  try {
    await fx.server.start();
    const [one, two] = await Promise.all([
      fx.client.send({ requestId: 'job-a', userId: 'u', message: 'one' }),
      fx.client.send({ requestId: 'job-b', userId: 'u', message: 'two' }),
    ]);
    assert.equal(maxActive, 1);
    assert.deepEqual([one.response, two.response], ['one', 'two']);
  } finally {
    await fx.close();
  }
});

test('desktop bridge blocks replay after a request was already accepted', async () => {
  let executions = 0;
  const fx = fixture({
    async send() {
      executions += 1;
      return { response: 'done' };
    },
    close() {},
  });
  try {
    await fx.server.start();
    await fx.client.send({ requestId: 'job-replay', userId: 'u', message: 'once' });
    await assert.rejects(
      fx.client.send({ requestId: 'job-replay', userId: 'u', message: 'once' }),
      error => error.code === 'CODELEXA_DESKTOP_BRIDGE_UNCERTAIN'
    );
    assert.equal(executions, 1);
  } finally {
    await fx.close();
  }
});

test('desktop bridge treats a transport loss after acceptance as uncertain', async () => {
  let releaseTurn;
  let startedResolve;
  const started = new Promise(resolve => { startedResolve = resolve; });
  const fx = fixture({
    async send() {
      startedResolve();
      await new Promise(resolve => { releaseTurn = resolve; });
      return { response: 'late-result' };
    },
    close() {},
  });
  try {
    await fx.server.start();
    const pending = fx.client.send({ requestId: 'job-drop', userId: 'u', message: 'x' });
    await started;
    const closing = fx.server.close();
    await assert.rejects(pending, error => error.code === 'CODELEXA_DESKTOP_BRIDGE_UNCERTAIN');
    releaseTurn();
    await closing;
  } finally {
    await fx.close();
  }
});

test('desktop bridge journal blocks replay after a bridge restart', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codelexa-bridge-restart-'));
  const pipePath = `\\\\.\\pipe\\codelexa-test-${crypto.randomUUID()}`;
  const secret = crypto.randomBytes(32).toString('hex');
  const journalPath = path.join(root, 'journal.json');
  let executions = 0;
  const chatService = { async send() { executions += 1; return { response: 'ok' }; }, close() {} };
  const firstServer = new DesktopBridgeServer({
    chatService,
    pipePath,
    secret,
    journal: new DesktopBridgeJournal(journalPath),
    logger: { error() {} },
  });
  const client = new DesktopBridgeClient({ pipePath, secret, connectTimeoutMs: 500, responseTimeoutMs: 2000 });
  try {
    await firstServer.start();
    await client.send({ requestId: 'job-restart', userId: 'u', message: 'once' });
    await firstServer.close();

    const secondServer = new DesktopBridgeServer({
      chatService,
      pipePath,
      secret,
      journal: new DesktopBridgeJournal(journalPath),
      logger: { error() {} },
    });
    await secondServer.start();
    try {
      await assert.rejects(
        client.send({ requestId: 'job-restart', userId: 'u', message: 'once' }),
        error => error.code === 'CODELEXA_DESKTOP_BRIDGE_UNCERTAIN'
      );
      assert.equal(executions, 1);
    } finally {
      await secondServer.close();
    }
  } finally {
    await firstServer.close().catch(() => undefined);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('desktop bridge treats disconnect after dispatch before acceptance as uncertain', async () => {
  const pipePath = `\\\\.\\pipe\\codelexa-test-${crypto.randomUUID()}`;
  const secret = crypto.randomBytes(32).toString('hex');
  const net = require('node:net');
  const rawServer = net.createServer(socket => {
    socket.once('data', () => socket.destroy());
  });
  await new Promise((resolve, reject) => {
    rawServer.once('error', reject);
    rawServer.listen(pipePath, resolve);
  });
  const client = new DesktopBridgeClient({ pipePath, secret, connectTimeoutMs: 500, responseTimeoutMs: 1000 });
  try {
    await assert.rejects(
      client.send({ requestId: 'job-dispatched', userId: 'u', message: 'x' }),
      error => error.code === 'CODELEXA_DESKTOP_BRIDGE_UNCERTAIN' && error.dispatched === true
    );
  } finally {
    await new Promise(resolve => rawServer.close(() => resolve()));
  }
});

test('desktop bridge reports unavailable only when it cannot dispatch the request', async () => {
  const pipePath = `\\\\.\\pipe\\codelexa-test-${crypto.randomUUID()}`;
  const secret = crypto.randomBytes(32).toString('hex');
  const client = new DesktopBridgeClient({ pipePath, secret, connectTimeoutMs: 100, responseTimeoutMs: 500 });
  await assert.rejects(
    client.send({ requestId: 'job-unavailable', userId: 'u', message: 'x' }),
    error => error.code === 'CODELEXA_DESKTOP_BRIDGE_UNAVAILABLE' && error.dispatched === false
  );
});

test('desktop bridge maps a post-dispatch direct failure to uncertain', async () => {
  const fx = fixture({
    async send() {
      const error = new Error('app-server exited after turn/start');
      error.code = 'CODEX_DESKTOP_TURN_UNCERTAIN';
      error.dispatched = true;
      throw error;
    },
    close() {},
  });

  try {
    await fx.server.start();
    await assert.rejects(
      fx.client.send({ requestId: 'job-post-dispatch', userId: 'u', message: 'x' }),
      error => error.code === 'CODELEXA_DESKTOP_BRIDGE_UNCERTAIN'
        && error.accepted === true
        && error.remoteCode === 'CODEX_DESKTOP_TURN_UNCERTAIN'
    );
  } finally {
    await fx.close();
  }
});
