const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DailyChatService,
  JsonChatSessionStore,
} = require('../server/dailyChat');

class MemorySessionStore {
  constructor() {
    this.sessions = new Map();
  }

  get(userId) {
    return this.sessions.get(userId) || null;
  }

  set(userId, session) {
    this.sessions.set(userId, session);
  }

  delete(userId) {
    this.sessions.delete(userId);
  }
}

test('creates and reuses one Codex thread per Alexa user', async () => {
  const store = new MemorySessionStore();
  const calls = [];
  let threadNumber = 0;

  const codex = {
    startThread() {
      threadNumber += 1;
      const id = `thread-${threadNumber}`;
      calls.push({ type: 'start', id });
      return {
        id,
        async run(message) {
          calls.push({ type: 'run', id, message });
          return { finalResponse: `respuesta para ${message}` };
        },
      };
    },
    resumeThread(id) {
      calls.push({ type: 'resume', id });
      return {
        id,
        async run(message) {
          calls.push({ type: 'run', id, message });
          return { finalResponse: `respuesta para ${message}` };
        },
      };
    },
  };

  const service = new DailyChatService({ codex, store });

  const first = await service.send({ userId: 'alexa-user-1', message: 'Hola Codex' });
  const second = await service.send({ userId: 'alexa-user-1', message: 'Continuá desde ahí' });
  const otherUser = await service.send({ userId: 'alexa-user-2', message: 'Hola' });

  assert.deepEqual(first, {
    threadId: 'thread-1',
    response: 'respuesta para Hola Codex',
  });
  assert.deepEqual(second, {
    threadId: 'thread-1',
    response: 'respuesta para Continuá desde ahí',
  });
  assert.deepEqual(otherUser, {
    threadId: 'thread-2',
    response: 'respuesta para Hola',
  });
  assert.deepEqual(calls.map(({ type, id, message }) => ({ type, id, message })), [
    { type: 'start', id: 'thread-1', message: undefined },
    { type: 'run', id: 'thread-1', message: 'Hola Codex' },
    { type: 'resume', id: 'thread-1', message: undefined },
    { type: 'run', id: 'thread-1', message: 'Continuá desde ahí' },
    { type: 'start', id: 'thread-2', message: undefined },
    { type: 'run', id: 'thread-2', message: 'Hola' },
  ]);
});

test('serializes turns for the same user', async () => {
  const store = new MemorySessionStore();
  const activeMessages = [];
  let maxActive = 0;

  const codex = {
    thread: null,
    startThread() {
      this.thread = {
        id: 'thread-serial',
        async run(message) {
          activeMessages.push(message);
          maxActive = Math.max(maxActive, activeMessages.length);
          await new Promise(resolve => setTimeout(resolve, 10));
          activeMessages.pop();
          return { finalResponse: message };
        },
      };
      return this.thread;
    },
    resumeThread() {
      return this.thread;
    },
  };

  const service = new DailyChatService({ codex, store });
  const results = await Promise.all([
    service.send({ userId: 'alexa-user-1', message: 'uno' }),
    service.send({ userId: 'alexa-user-1', message: 'dos' }),
  ]);

  assert.equal(maxActive, 1);
  assert.deepEqual(results.map(result => result.response), ['uno', 'dos']);
});

test('passes an AbortSignal through to the Codex turn', async () => {
  const store = new MemorySessionStore();
  let receivedSignal;
  const codex = {
    startThread() {
      return {
        id: 'thread-signal',
        async run(message, options) {
          receivedSignal = options.signal;
          return { finalResponse: message };
        },
      };
    },
    resumeThread() {
      throw new Error('resumeThread should not be called');
    },
  };
  const service = new DailyChatService({ codex, store });
  const signal = new AbortController().signal;

  await service.send({ userId: 'alexa-user-1', message: 'cancelable', signal });

  assert.equal(receivedSignal, signal);
});

test('rejects an empty user or message', async () => {
  const service = new DailyChatService({
    codex: {
      startThread() {},
      resumeThread() {},
    },
    store: new MemorySessionStore(),
  });

  await assert.rejects(
    service.send({ userId: '', message: 'hola' }),
    /userId is required/
  );
  await assert.rejects(
    service.send({ userId: 'alexa-user-1', message: '  ' }),
    /message is required/
  );
});

test('persists chat sessions across store instances with an atomic file update', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codelexa-chat-'));
  const filePath = path.join(tempDir, 'sessions.json');

  try {
    const firstStore = new JsonChatSessionStore(filePath);
    firstStore.set('alexa-user-1', {
      threadId: 'thread-1',
      updatedAt: '2026-08-28T12:00:00.000Z',
    });

    const secondStore = new JsonChatSessionStore(filePath);
    assert.deepEqual(secondStore.get('alexa-user-1'), {
      threadId: 'thread-1',
      updatedAt: '2026-08-28T12:00:00.000Z',
    });

    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.equal(raw.version, 1);
    assert.equal(fs.existsSync(`${filePath}.tmp`), false);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('applies the configured least-privilege policy to every Codex turn', async () => {
  const store = new MemorySessionStore();
  const calls = [];
  const thread = {
    id: 'thread-policy',
    async run() {
      return { finalResponse: 'ok' };
    },
  };
  const codex = {
    startThread(options) {
      calls.push({ type: 'start', options });
      return thread;
    },
    resumeThread(id, options) {
      calls.push({ type: 'resume', id, options });
      return thread;
    },
  };
  const threadOptions = {
    sandboxMode: 'read-only',
    approvalPolicy: 'never',
    workingDirectory: 'C:\\Users\\Ian\\Projects\\codelexa',
  };

  const service = new DailyChatService({ codex, store, threadOptions });
  await service.send({ userId: 'alexa-user-1', message: 'uno' });
  await service.send({ userId: 'alexa-user-1', message: 'dos' });

  assert.deepEqual(calls, [
    { type: 'start', options: threadOptions },
    { type: 'resume', id: 'thread-policy', options: threadOptions },
  ]);
});

test('rejects a turn when the global Codex concurrency limit is full', async () => {
  const store = new MemorySessionStore();
  let releaseFirst;
  const firstTurn = new Promise(resolve => { releaseFirst = resolve; });
  const codex = {
    startThread() {
      return {
        id: 'thread-busy',
        async run(message) {
          if (message === 'first') await firstTurn;
          return { finalResponse: message };
        },
      };
    },
    resumeThread() {
      throw new Error('resumeThread should not be called');
    },
  };
  const service = new DailyChatService({
    codex,
    store,
    maxConcurrentTurns: 1,
    maxQueuedTurns: 0,
  });

  const first = service.send({ userId: 'user-1', message: 'first' });
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(
    service.send({ userId: 'user-2', message: 'second' }),
    error => error.code === 'CODEX_BUSY'
  );
  releaseFirst();
  await first;
});

test('drops an invalid persisted thread mapping after Codex reports it missing', async () => {
  const store = new MemorySessionStore();
  store.set('user-1', { threadId: 'missing-thread' });
  const codex = {
    startThread() {
      throw new Error('startThread should not be called for this request');
    },
    resumeThread() {
      return {
        id: 'missing-thread',
        async run() {
          throw new Error('thread not found');
        },
      };
    },
  };
  const service = new DailyChatService({ codex, store });

  await assert.rejects(
    service.send({ userId: 'user-1', message: 'continue' }),
    /thread not found/
  );
  assert.equal(store.get('user-1'), null);
});

test('deletes a persisted chat session explicitly', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codelexa-chat-delete-'));
  const filePath = path.join(tempDir, 'sessions.json');

  try {
    const store = new JsonChatSessionStore(filePath);
    store.set('user-1', { threadId: 'thread-1' });
    store.delete('user-1');
    assert.equal(store.get('user-1'), null);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
