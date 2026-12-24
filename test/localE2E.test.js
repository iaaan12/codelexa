const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Alexa = require('ask-sdk-core');

const { createAlexaApp } = require('../server/app');
const { DailyChatService } = require('../server/dailyChat');
const { createDailyChatIntentHandler } = require('../server/dailyChatHandler');
const { sanitizeForSpeech } = require('../server/index');

async function request(app, body) {
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    return await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/alexa',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      }, response => {
        let raw = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { raw += chunk; });
        response.on('end', () => resolve({ statusCode: response.statusCode, body: JSON.parse(raw) }));
      });
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

function envelope(requestId, message) {
  return {
    version: '1.0',
    context: {
      System: {
        application: { applicationId: 'skill-id' },
        user: { userId: 'user-id' },
      },
    },
    request: {
      type: 'IntentRequest',
      requestId,
      timestamp: '2026-08-28T12:00:00.000Z',
      locale: 'en-US',
      intent: {
        name: 'DailyChatIntent',
        slots: { message: { name: 'message', value: message } },
      },
    },
  };
}

test('runs HTTP → Alexa skill → Codex thread → SSML response end to end', async () => {
  const calls = [];
  const thread = {
    id: 'thread-e2e',
    async run(message) {
      calls.push(message);
      return { finalResponse: 'A & B' };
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
  const service = new DailyChatService({ codex, store: new MapStore() });
  const skill = Alexa.SkillBuilders.custom()
    .withSkillId('skill-id')
    .addRequestHandlers(createDailyChatIntentHandler({
      chatService: service,
      speechSanitizer: sanitizeForSpeech,
    }))
    .create();
  const app = createAlexaApp({
    skill,
    verifyRequest: async () => {},
    skillId: 'skill-id',
    allowedUserIds: ['user-id'],
    now: () => Date.parse('2026-08-28T12:00:30.000Z'),
  });

  const first = await request(app, envelope('request-1', 'hola'));
  const second = await request(app, envelope('request-2', 'seguimos'));

  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  assert.equal(first.body.response.outputSpeech.type, 'SSML');
  assert.equal(first.body.response.outputSpeech.ssml, '<speak>A &amp; B</speak>');
  assert.deepEqual(calls.map(call => typeof call === 'string' ? call : call.type), [
    'start',
    'hola',
    'resume',
    'seguimos',
  ]);
});

class MapStore {
  constructor() {
    this.sessions = new Map();
  }

  get(userId) {
    return this.sessions.get(userId) || null;
  }

  set(userId, session) {
    this.sessions.set(userId, session);
  }
}
