const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DesktopDirectChatService,
  captureAgentMessagePhase,
  extractCompletedCommentary,
  extractFinalAnswerDelta,
  findRecoveredTurn,
  isActiveWriterError,
  resolveDesktopCodexCommand,
} = require('../server/desktopDirectChat');

test('uses the direct Desktop writer when it is available', async () => {
  const calls = [];
  const service = new DesktopDirectChatService({
    threadId: 'thread-direct',
    commandSpec: { command: 'codex.exe', argsPrefix: [], source: 'test' },
    developerInstructions: 'Prefer Browser/Chrome for web automation.',
    async directTurn(input) {
      calls.push(input);
      return 'DIRECT_OK';
    },
    queueFallback: {
      async send() {
        throw new Error('queue fallback must not be used');
      },
      close() {},
    },
  });

  const onCommentary = () => {};
  const result = await service.send({ userId: 'alexa-user', message: 'hello', onCommentary });

  assert.equal(result.threadId, 'thread-direct');
  assert.equal(result.response, 'DIRECT_OK');
  assert.equal(result.transport, 'direct');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].message, 'hello');
  assert.equal(calls[0].model, 'gpt-5.6-luna');
  assert.equal(calls[0].effort, 'high');
  assert.equal(calls[0].serviceTier, 'priority');
  assert.equal(calls[0].developerInstructions, 'Prefer Browser/Chrome for web automation.');
  assert.equal(calls[0].onCommentary, onCommentary);
});

test('falls back to Desktop queue only when the thread has an active writer', async () => {
  let queued = 0;
  const service = new DesktopDirectChatService({
    threadId: 'thread-direct',
    commandSpec: { command: 'codex.exe', argsPrefix: [], source: 'test' },
    async directTurn() {
      const error = new Error('thread thread-direct already has an active writer');
      error.code = 'CODEX_DESKTOP_ACTIVE_WRITER';
      throw error;
    },
    queueFallback: {
      async send({ message }) {
        queued += 1;
        return { threadId: 'thread-direct', response: `queued:${message}` };
      },
      close() {},
    },
  });

  const result = await service.send({ userId: 'alexa-user', message: 'hello' });

  assert.equal(queued, 1);
  assert.equal(result.response, 'queued:hello');
  assert.equal(result.transport, 'queue-fallback');
});

test('does not hide non-writer failures behind the slower queue fallback', async () => {
  let queued = 0;
  const service = new DesktopDirectChatService({
    threadId: 'thread-direct',
    commandSpec: { command: 'codex.exe', argsPrefix: [], source: 'test' },
    async directTurn() {
      const error = new Error('Not logged in');
      error.code = 'CODEX_AUTH';
      throw error;
    },
    queueFallback: {
      async send() {
        queued += 1;
      },
      close() {},
    },
  });

  await assert.rejects(
    service.send({ userId: 'alexa-user', message: 'hello' }),
    /Not logged in/
  );
  assert.equal(queued, 0);
});

test('serializes direct turns for one shared Desktop thread', async () => {
  let active = 0;
  let maxActive = 0;
  const service = new DesktopDirectChatService({
    threadId: 'thread-direct',
    commandSpec: { command: 'codex.exe', argsPrefix: [], source: 'test' },
    async directTurn({ message }) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 3));
      active -= 1;
      return message;
    },
    queueFallback: { close() {} },
  });

  const results = await Promise.all([
    service.send({ userId: 'u1', message: 'one' }),
    service.send({ userId: 'u1', message: 'two' }),
  ]);

  assert.equal(maxActive, 1);
  assert.deepEqual(results.map(result => result.response), ['one', 'two']);
});

test('recognizes Codex active-writer errors', () => {
  assert.equal(isActiveWriterError(new Error('already has an active writer')), true);
  assert.equal(isActiveWriterError(new Error('401 Unauthorized')), false);
});

test('prefers an explicit Codex executable override', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codelexa-codex-bin-'));
  const executable = path.join(tempDir, 'codex.exe');
  fs.writeFileSync(executable, 'test');
  try {
    const result = resolveDesktopCodexCommand({
      environment: { CODELEXA_CODEX_EXECUTABLE: executable },
    });
    assert.equal(result.command, executable);
    assert.deepEqual(result.argsPrefix, []);
    assert.equal(result.source, 'override');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});


test('extracts only completed commentary messages from the active turn', () => {
  const base = {
    method: 'item/completed',
    params: {
      threadId: 'thread-direct',
      turnId: 'turn-1',
      item: { type: 'agentMessage', phase: 'commentary', text: '  Voy revisando esto.  ' },
    },
  };
  assert.equal(extractCompletedCommentary(base, { threadId: 'thread-direct', turnId: 'turn-1' }), 'Voy revisando esto.');
  assert.equal(extractCompletedCommentary({ ...base, params: { ...base.params, turnId: 'turn-2' } }, { threadId: 'thread-direct', turnId: 'turn-1' }), '');
  assert.equal(extractCompletedCommentary({ ...base, params: { ...base.params, item: { type: 'agentMessage', phase: 'final_answer', text: 'FINAL' } } }, { threadId: 'thread-direct', turnId: 'turn-1' }), '');
  assert.equal(extractCompletedCommentary({ ...base, params: { ...base.params, item: { type: 'reasoning', text: 'PRIVATE' } } }, { threadId: 'thread-direct', turnId: 'turn-1' }), '');
});

test('never substitutes another thread turn when recovering an empty final response', () => {
  const thread = {
    turns: [
      { id: 'turn-old', items: [{ type: 'agentMessage', phase: 'final_answer', text: 'respuesta vieja' }] },
      { id: 'turn-other', items: [{ type: 'agentMessage', phase: 'final_answer', text: 'respuesta ajena' }] },
    ],
  };
  assert.equal(findRecoveredTurn(thread, 'turn-current'), null);
  assert.equal(findRecoveredTurn(thread, ''), null);
  assert.equal(findRecoveredTurn(thread, 'turn-old')?.id, 'turn-old');
});
test('streams only final_answer deltas from the active turn', () => {
  const phases = new Map();
  const startedFinal = {
    method: 'item/started',
    params: {
      threadId: 'thread-direct',
      turnId: 'turn-1',
      item: { id: 'item-final', type: 'agentMessage', phase: 'final_answer', text: '' },
    },
  };
  const startedCommentary = {
    method: 'item/started',
    params: {
      threadId: 'thread-direct',
      turnId: 'turn-1',
      item: { id: 'item-commentary', type: 'agentMessage', phase: 'commentary', text: '' },
    },
  };
  captureAgentMessagePhase(startedFinal, { threadId: 'thread-direct', turnId: 'turn-1', phases });
  captureAgentMessagePhase(startedCommentary, { threadId: 'thread-direct', turnId: 'turn-1', phases });

  const finalDelta = {
    method: 'item/agentMessage/delta',
    params: { threadId: 'thread-direct', turnId: 'turn-1', itemId: 'item-final', delta: 'La respuesta ' },
  };
  const commentaryDelta = {
    method: 'item/agentMessage/delta',
    params: { threadId: 'thread-direct', turnId: 'turn-1', itemId: 'item-commentary', delta: 'Voy pensando...' },
  };
  assert.equal(extractFinalAnswerDelta(finalDelta, { threadId: 'thread-direct', turnId: 'turn-1', phases }), 'La respuesta ');
  assert.equal(extractFinalAnswerDelta(commentaryDelta, { threadId: 'thread-direct', turnId: 'turn-1', phases }), '');
  assert.equal(extractFinalAnswerDelta({ ...finalDelta, params: { ...finalDelta.params, turnId: 'turn-2' } }, { threadId: 'thread-direct', turnId: 'turn-1', phases }), '');
});

test('app-server exit after turn/start dispatch is uncertain', async () => {
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const { runDirectDesktopTurn } = require('../server/desktopDirectChat');

  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  child.stdin = {
    writable: true,
    write(line) {
      const message = JSON.parse(String(line));
      if (message.method === 'initialize' && message.id === 0) {
        setImmediate(() => child.stdout.write(JSON.stringify({ id: 0, result: {} }) + String.fromCharCode(10)));
      } else if (message.method === 'thread/resume' && message.id === 1) {
        setImmediate(() => child.stdout.write(JSON.stringify({ id: 1, result: { thread: { id: 'thread-direct' } } }) + String.fromCharCode(10)));
      } else if (message.method === 'turn/start' && message.id === 2) {
        setImmediate(() => child.emit('exit', 1));
      }
      return true;
    },
  };

  await assert.rejects(
    runDirectDesktopTurn({
      threadId: 'thread-direct',
      message: 'test message',
      commandSpec: { command: 'codex.exe', argsPrefix: [], source: 'test' },
      spawnProcess: () => child,
      hardTimeoutMs: 1000,
    }),
    error => error.code === 'CODEX_DESKTOP_TURN_UNCERTAIN' && error.dispatched === true
  );
});

function createPersistentAppServerFake({ resumeError = '', exitAfterTurnStart = false } = {}) {
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const stats = { spawns: 0, initializes: 0, resumes: 0, starts: 0, kills: 0 };

  const spawnProcess = () => {
    stats.spawns += 1;
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => {
      if (child.killed) return;
      child.killed = true;
      stats.kills += 1;
      setImmediate(() => child.emit('exit', 0));
    };
    child.stdin = {
      writable: true,
      write(line) {
        const message = JSON.parse(String(line));
        const reply = payload => setImmediate(() => {
          if (!child.killed) child.stdout.write(JSON.stringify(payload) + String.fromCharCode(10));
        });

        if (message.method === 'initialize') {
          stats.initializes += 1;
          reply({ id: message.id, result: {} });
        } else if (message.method === 'thread/resume') {
          stats.resumes += 1;
          if (resumeError) {
            reply({ id: message.id, error: { message: resumeError } });
          } else {
            reply({ id: message.id, result: { thread: { id: 'thread-direct' } } });
          }
        } else if (message.method === 'turn/start') {
          stats.starts += 1;
          if (exitAfterTurnStart) {
            setImmediate(() => child.emit('exit', 1));
            return true;
          }
          const turnId = 'turn-' + stats.starts;
          const answer = 'ok-' + stats.starts;
          reply({ id: message.id, result: { turn: { id: turnId } } });
          setTimeout(() => {
            if (!child.killed) {
              child.stdout.write(JSON.stringify({
                method: 'turn/completed',
                params: {
                  threadId: 'thread-direct',
                  turn: {
                    id: turnId,
                    status: 'completed',
                    items: [{ type: 'agentMessage', phase: 'final_answer', text: answer }],
                  },
                },
              }) + String.fromCharCode(10));
            }
          }, 2);
        }
        return true;
      },
    };
    return child;
  };

  return { spawnProcess, stats };
}

test('prewarms app-server without acquiring the writer and reuses it during a short burst', async () => {
  const fake = createPersistentAppServerFake();
  const service = new DesktopDirectChatService({
    threadId: 'thread-direct',
    commandSpec: { command: 'codex.exe', argsPrefix: [], source: 'test' },
    spawnProcess: fake.spawnProcess,
    appServerIdleMs: 20,
    queueFallback: { close() {} },
  });

  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(fake.stats.spawns, 1);
  assert.equal(fake.stats.initializes, 1);
  assert.equal(fake.stats.resumes, 0);
  assert.equal(fake.stats.starts, 0);

  const first = await service.send({ userId: 'u', message: 'one' });
  const second = await service.send({ userId: 'u', message: 'two' });

  assert.equal(first.response, 'ok-1');
  assert.equal(second.response, 'ok-2');
  assert.equal(fake.stats.spawns, 1);
  assert.equal(fake.stats.resumes, 1);
  assert.equal(fake.stats.starts, 2);

  await new Promise(resolve => setTimeout(resolve, 35));
  assert.equal(fake.stats.kills, 1);
  assert.equal(fake.stats.spawns, 2);
  assert.equal(fake.stats.initializes, 2);
  assert.equal(fake.stats.resumes, 1);

  const third = await service.send({ userId: 'u', message: 'three' });
  assert.equal(third.response, 'ok-3');
  assert.equal(fake.stats.spawns, 2);
  assert.equal(fake.stats.initializes, 2);
  assert.equal(fake.stats.resumes, 2);
  service.close();
});

test('persistent app-server falls back only when resume reports an active writer', async () => {
  const fake = createPersistentAppServerFake({
    resumeError: 'thread thread-direct already has an active writer',
  });
  let queued = 0;
  const service = new DesktopDirectChatService({
    threadId: 'thread-direct',
    commandSpec: { command: 'codex.exe', argsPrefix: [], source: 'test' },
    spawnProcess: fake.spawnProcess,
    appServerIdleMs: 20,
    queueFallback: {
      async send({ message }) {
        queued += 1;
        return { threadId: 'thread-direct', response: 'queued:' + message };
      },
      close() {},
    },
  });

  const result = await service.send({ userId: 'u', message: 'one' });
  assert.equal(result.transport, 'queue-fallback');
  assert.equal(result.response, 'queued:one');
  assert.equal(queued, 1);
  assert.equal(fake.stats.resumes, 1);
  assert.equal(fake.stats.starts, 0);
  service.close();
});

test('persistent app-server blocks fallback when the process exits after turn/start dispatch', async () => {
  const fake = createPersistentAppServerFake({ exitAfterTurnStart: true });
  let queued = 0;
  const service = new DesktopDirectChatService({
    threadId: 'thread-direct',
    commandSpec: { command: 'codex.exe', argsPrefix: [], source: 'test' },
    spawnProcess: fake.spawnProcess,
    appServerIdleMs: 20,
    queueFallback: {
      async send() {
        queued += 1;
        return { threadId: 'thread-direct', response: 'must-not-run' };
      },
      close() {},
    },
  });

  await assert.rejects(
    service.send({ userId: 'u', message: 'one' }),
    error => error.code === 'CODEX_DESKTOP_TURN_UNCERTAIN' && error.dispatched === true
  );
  assert.equal(fake.stats.starts, 1);
  assert.equal(queued, 0);
  service.close();
});
