'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  FastCloudChatService,
  parseControlToken,
  sanitizeProviderText,
} = require('../server/fastCloudChat');

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return body; },
  };
}

test('routes a normal Groq answer through the fast path', async () => {
  const calls = [];
  const service = new FastCloudChatService({
    groqApiKey: 'groq-test-key',
    geminiApiKey: 'gemini-test-key',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return response(200, { choices: [{ message: { content: '136' } }] });
    },
  });

  const result = await service.answer({ message: 'cuanto es 17 por 8' });
  assert.equal(result.route, 'fast');
  assert.equal(result.provider, 'groq');
  assert.equal(result.response, '136');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /groq\.com/);
  assert.ok(calls[0].options.headers.authorization.startsWith('Bearer '));
});

test('honors a Groq decision to delegate to Codex without asking Gemini', async () => {
  let calls = 0;
  const service = new FastCloudChatService({
    groqApiKey: 'groq-test-key',
    geminiApiKey: 'gemini-test-key',
    fetchImpl: async () => {
      calls += 1;
      return response(200, { choices: [{ message: { content: 'DELEGAR_CODEX' } }] });
    },
  });

  const result = await service.answer({ message: 'abri Chrome' });
  assert.equal(result.route, 'codex');
  assert.equal(result.provider, 'groq');
  assert.equal(result.reason, 'provider_delegated');
  assert.equal(calls, 1);
});

test('honors a provider decision to query the pending job', async () => {
  const service = new FastCloudChatService({
    groqApiKey: 'groq-test-key',
    fetchImpl: async () => response(200, {
      choices: [{ message: { content: 'CONSULTAR_PENDIENTE.' } }],
    }),
  });

  const result = await service.answer({ message: 'que respondio Codex' });
  assert.equal(result.route, 'pending');
  assert.equal(result.provider, 'groq');
});

test('falls back from Groq to Gemini', async () => {
  const calls = [];
  const service = new FastCloudChatService({
    groqApiKey: 'groq-test-key',
    geminiApiKey: 'gemini-test-key',
    fetchImpl: async url => {
      calls.push(url);
      if (url.includes('groq.com')) return response(429, {});
      return response(200, {
        candidates: [{ content: { parts: [{ text: 'Paris' }] } }],
      });
    },
  });

  const result = await service.answer({ message: 'capital de Francia' });
  assert.equal(result.route, 'fast');
  assert.equal(result.provider, 'gemini');
  assert.equal(result.response, 'Paris');
  assert.equal(calls.length, 2);
});

test('falls back to Codex when no fast provider is configured', async () => {
  let called = false;
  const service = new FastCloudChatService({
    fetchImpl: async () => {
      called = true;
      return response(500, {});
    },
    groqApiKey: '',
    geminiApiKey: '',
  });

  const result = await service.answer({ message: 'hola' });
  assert.equal(result.route, 'codex');
  assert.equal(result.reason, 'no_fast_provider');
  assert.equal(called, false);
});

test('does not turn a normal question into Codex work when every fast provider fails', async () => {
  const service = new FastCloudChatService({
    groqApiKey: 'groq-test-key',
    geminiApiKey: 'gemini-test-key',
    fetchImpl: async () => response(503, {}),
  });

  const result = await service.answer({ message: 'hola' });
  assert.equal(result.route, 'unavailable');
  assert.equal(result.reason, 'fast_providers_unavailable');
});

test('passes only bounded recent history to providers', async () => {
  let requestBody;
  const service = new FastCloudChatService({
    groqApiKey: 'groq-test-key',
    fetchImpl: async (url, options) => {
      requestBody = JSON.parse(options.body);
      return response(200, { choices: [{ message: { content: 'ok' } }] });
    },
  });

  const history = Array.from({ length: 10 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user',
    text: 'turno-' + index,
  }));
  await service.answer({ message: 'seguimos', history });

  const conversational = requestBody.messages.filter(item => item.role !== 'system');
  assert.equal(conversational.length, 7);
  assert.equal(conversational[0].content, 'turno-4');
  assert.equal(conversational.at(-1).content, 'seguimos');
});

test('normalizes only exact control tokens', () => {
  assert.equal(parseControlToken('DELEGAR_CODEX.'), 'DELEGAR_CODEX');
  assert.equal(parseControlToken('"CONSULTAR_PENDIENTE"'), 'CONSULTAR_PENDIENTE');
  assert.equal(parseControlToken('Creo que hay que DELEGAR_CODEX'), '');
  assert.equal(sanitizeProviderText('  hola\n mundo  '), 'hola mundo');
});
