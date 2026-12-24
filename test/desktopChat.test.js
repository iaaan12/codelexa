const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DesktopChatService,
  extractFinalAgentText,
  findCompletedResponse,
} = require('../server/desktopChat');

function turn(id, userText, agentText, status = 'completed') {
  const items = [{
    type: 'userMessage',
    content: [{ type: 'text', text: userText }],
  }];
  if (agentText !== undefined) {
    items.push({ type: 'agentMessage', phase: 'final_answer', text: agentText });
  }
  return { id, status, items };
}

test('finds only a newly completed matching Desktop turn', () => {
  const thread = {
    turns: [
      turn('old', 'same', 'OLD'),
      turn('other', 'different', 'NO'),
      turn('new', 'same', 'NEW'),
    ],
  };

  assert.deepEqual(
    findCompletedResponse(thread, new Set(['old']), 'same'),
    { response: 'NEW' }
  );
});

test('queues into the configured Desktop thread and returns its completed response', async () => {
  const reads = [
    { id: 'desktop-thread', turns: [turn('existing', 'hello', 'hi')] },
    { id: 'desktop-thread', turns: [
      turn('existing', 'hello', 'hi'),
      turn('new-turn', 'Alexa bridge', 'BRIDGE_OK'),
    ] },
  ];
  const queued = [];
  const service = new DesktopChatService({
    threadId: 'desktop-thread',
    pollIntervalMs: 1,
    appServerClient: {
      async readThread() {
        return reads.shift() || reads.at(-1);
      },
      close() {},
    },
    async queueMessage(input) {
      queued.push(input);
      return { queuedSubmissionId: 'queue-1' };
    },
  });

  const result = await service.send({ userId: 'alexa-user', message: 'Alexa bridge' });

  assert.deepEqual(result, { threadId: 'desktop-thread', response: 'BRIDGE_OK' });
  assert.equal(queued.length, 1);
  assert.equal(queued[0].threadId, 'desktop-thread');
  assert.equal(queued[0].message, 'Alexa bridge');
});

test('reports pending instead of claiming cancellation after Desktop accepted a queued message', async () => {
  const controller = new AbortController();
  let queued = false;
  const service = new DesktopChatService({
    threadId: 'desktop-thread',
    pollIntervalMs: 1000,
    appServerClient: {
      async readThread() {
        return { id: 'desktop-thread', turns: [] };
      },
      close() {},
    },
    async queueMessage() {
      queued = true;
      return { queuedSubmissionId: 'queue-1' };
    },
  });

  const pending = service.send({
    userId: 'alexa-user',
    message: 'slow request',
    signal: controller.signal,
  });
  while (!queued) await new Promise(resolve => setImmediate(resolve));
  controller.abort();

  await assert.rejects(pending, error => error.code === 'CODEX_DESKTOP_PENDING');
});

test('can keep a queued Desktop turn alive after Alexa aborts so it can be retrieved later', async () => {
  const controller = new AbortController();
  let queued = false;
  let completed = false;
  const service = new DesktopChatService({
    threadId: 'desktop-thread',
    pollIntervalMs: 1,
    continueAfterAbort: true,
    hardTimeoutMs: 1000,
    appServerClient: {
      async readThread() {
        return {
          id: 'desktop-thread',
          turns: completed ? [turn('new', 'slow request', 'LATE_OK')] : [],
        };
      },
      close() {},
    },
    async queueMessage() {
      queued = true;
      return { queuedSubmissionId: 'queue-1' };
    },
  });

  const pending = service.send({
    userId: 'alexa-user',
    message: 'slow request',
    signal: controller.signal,
  });
  while (!queued) await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  setTimeout(() => { completed = true; }, 5);

  const result = await pending;
  assert.equal(result.response, 'LATE_OK');
});

test('serializes messages that share the same Desktop writer', async () => {
  let active = 0;
  let maxActive = 0;
  let turnNumber = 0;
  const completed = [];
  const service = new DesktopChatService({
    threadId: 'desktop-thread',
    pollIntervalMs: 1,
    appServerClient: {
      async readThread() {
        return { id: 'desktop-thread', turns: [...completed] };
      },
      close() {},
    },
    async queueMessage({ message }) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const id = `turn-${++turnNumber}`;
      await new Promise(resolve => setTimeout(resolve, 3));
      completed.push(turn(id, message, `reply:${message}`));
      active -= 1;
      return { queuedSubmissionId: `queue-${turnNumber}` };
    },
  });

  const [first, second] = await Promise.all([
    service.send({ userId: 'u1', message: 'one' }),
    service.send({ userId: 'u1', message: 'two' }),
  ]);

  assert.equal(maxActive, 1);
  assert.equal(first.response, 'reply:one');
  assert.equal(second.response, 'reply:two');
});


test('falls back to the latest non-empty agent message when final_answer is empty', () => {
  const response = extractFinalAgentText({
    items: [
      { type: 'agentMessage', phase: 'commentary', text: 'Respuesta larga valida.' },
      { type: 'agentMessage', phase: 'final_answer', text: '' },
    ],
  });
  assert.equal(response, 'Respuesta larga valida.');
});
