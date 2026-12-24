'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isContextualFollowUp,
  isPendingRecoveryPhrase,
  isSessionRecoveryPhrase,
  normalizeVoiceCommand,
  resolveDirectPendingJob,
  shouldForceCodexRoute,
  unwrapNaturalCodexRequest,
  waitForJobSettlement,
} = require('../server/cloud');

test('recognizes pending-response recovery phrases even when free-form dialog captures them', () => {
  assert.equal(isPendingRecoveryPhrase('ya'), true);
  assert.equal(isPendingRecoveryPhrase('LISTO'), true);
  assert.equal(isPendingRecoveryPhrase('seguí'), false);
  assert.equal(isPendingRecoveryPhrase('esperá'), false);
  assert.equal(isPendingRecoveryPhrase('¿Qué respondió Codex?'), true);
  assert.equal(isPendingRecoveryPhrase('ya terminó'), true);
  assert.equal(isPendingRecoveryPhrase('respondió Codex'), true);
  assert.equal(isPendingRecoveryPhrase('Codex respondió'), true);
  assert.equal(isPendingRecoveryPhrase('seguí con el proyecto'), false);
  assert.equal(isPendingRecoveryPhrase('qué dijo Codex y abrí Chrome'), false);
  assert.equal(isPendingRecoveryPhrase('terminó el partido'), false);
  assert.equal(isSessionRecoveryPhrase('hola'), false);
  assert.equal(isSessionRecoveryPhrase('dale'), true);
  assert.equal(isSessionRecoveryPhrase('¿cómo va?'), true);
  assert.equal(isSessionRecoveryPhrase('¿terminaste?'), true);
  assert.equal(isSessionRecoveryPhrase('abrí chrome'), false);
  assert.equal(normalizeVoiceCommand('¿Qué respondió Codex?'), 'que respondio codex');
});

test('waits briefly for the pending job so a just-finished response is returned in the same recovery turn', async () => {
  let reads = 0;
  const store = {
    async getJob(jobId) {
      assert.equal(jobId, 'job-1');
      reads += 1;
      if (reads < 2) return { id: 'job-1', status: 'started' };
      return { id: 'job-1', status: 'completed', response: 'respuesta lista' };
    },
    async getLastJob() {
      throw new Error('recovery must stay pinned to the exact job id');
    },
  };

  const result = await waitForJobSettlement(
    store,
    'user-1',
    { id: 'job-1', status: 'started' },
    { waitMs: 100, pollMs: 1 }
  );

  assert.equal(result.status, 'completed');
  assert.equal(result.response, 'respuesta lista');
  assert.ok(reads >= 2);
});
test('unwraps optional natural wrappers without requiring them', () => {
  assert.equal(unwrapNaturalCodexRequest('pregúntale qué día es hoy'), 'qué día es hoy');
  assert.equal(unwrapNaturalCodexRequest('Preguntale a Codex: cuánto es 2 más 2'), 'cuánto es 2 más 2');
  assert.equal(unwrapNaturalCodexRequest('decile a Codex cuál es la capital de Francia'), 'cuál es la capital de Francia');
  assert.equal(unwrapNaturalCodexRequest('qué día es hoy'), 'qué día es hoy');
  assert.equal(unwrapNaturalCodexRequest('seguí con el proyecto'), 'seguí con el proyecto');
});

test('forces explicit local and Codex work to the persistent Codex route', () => {
  assert.equal(shouldForceCodexRoute('abrí Chrome y buscá el clima', 'DailyChatIntent'), true);
  assert.equal(shouldForceCodexRoute('cerrá Spotify en mi computadora', 'DailyChatIntent'), true);
  assert.equal(shouldForceCodexRoute('revisa el proyecto', 'DailyChatIntent'), true);
  assert.equal(shouldForceCodexRoute('busca el clima de Salta', 'DailyChatIntent'), true);
  assert.equal(shouldForceCodexRoute('qué es fotosíntesis', 'DailyChatIntent'), false);
  assert.equal(shouldForceCodexRoute('naranja', 'RememberIntent'), true);
});

test('only treats short elliptical phrases as contextual follow-ups', () => {
  assert.equal(isContextualFollowUp('seguí con eso'), true);
  assert.equal(isContextualFollowUp('por qué'), true);
  assert.equal(isContextualFollowUp('explicalo mejor'), true);
  assert.equal(isContextualFollowUp('contame la historia completa de Roma'), false);
});

test('direct pending lookup never falls through from a missing pinned job to a newer job', async () => {
  const attrs = { codelexaPendingJobId: 'job-a' };
  let lastJobReads = 0;
  const input = {
    attributesManager: {
      getSessionAttributes() { return attrs; },
      setSessionAttributes(value) { for (const key of Object.keys(attrs)) delete attrs[key]; Object.assign(attrs, value); },
    },
    requestEnvelope: { session: { attributes: attrs } },
  };
  const store = {
    async getJob(jobId) { assert.equal(jobId, 'job-a'); return null; },
    async getLastJob() { lastJobReads += 1; return { id: 'job-b', status: 'completed' }; },
  };
  const result = await resolveDirectPendingJob(input, 'user-1', store);
  assert.equal(result.hadPin, true);
  assert.equal(result.job, null);
  assert.equal(lastJobReads, 0);
  assert.equal(attrs.codelexaPendingJobId, undefined);
});

test('direct pending lookup pins the latest job only when the Alexa session had no pin', async () => {
  const attrs = {};
  let lastJobReads = 0;
  const input = {
    attributesManager: {
      getSessionAttributes() { return attrs; },
      setSessionAttributes(value) { for (const key of Object.keys(attrs)) delete attrs[key]; Object.assign(attrs, value); },
    },
    requestEnvelope: { session: { attributes: attrs } },
  };
  const store = {
    async getJob() { throw new Error('getJob must not be used without a pin'); },
    async getLastJob(userId) { assert.equal(userId, 'user-1'); lastJobReads += 1; return { id: 'job-a', status: 'started' }; },
  };
  const result = await resolveDirectPendingJob(input, 'user-1', store);
  assert.equal(result.hadPin, false);
  assert.equal(result.job.id, 'job-a');
  assert.equal(lastJobReads, 1);
  assert.equal(attrs.codelexaPendingJobId, 'job-a');
});
