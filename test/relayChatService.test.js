'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CloudRelayChatService } = require('../server/relayChatService');
const { MemoryRelayStore } = require('../server/relayStore');

test('cloud relay refuses to enqueue a full-access task while the Windows agent is offline', async () => {
  const store = new MemoryRelayStore();
  const service = new CloudRelayChatService({ store, pollIntervalMs: 1, hardTimeoutMs: 100 });

  await assert.rejects(
    service.send({ userId: 'u1', message: 'hace esto' }),
    error => error.code === 'CODELEXA_AGENT_OFFLINE'
  );

  assert.equal(await store.getLastJob('u1'), null);
});

test('cloud relay returns local Codex result and forwards commentary', async () => {
  const store = new MemoryRelayStore();
  await store.setAgentOnline();
  const service = new CloudRelayChatService({ store, pollIntervalMs: 1, hardTimeoutMs: 1000 });
  const commentary = [];
  let createdJobId = '';

  const turn = service.send({
    userId: 'u1',
    message: 'revisa',
    evidence: { requestId: 'req-1', rawBody: '{}', signature: 'sig', signatureCertChainUrl: 'https://example.test/cert' },
    onJobCreated: jobId => { createdJobId = jobId; },
    onCommentary: text => commentary.push(text),
  });

  await new Promise(resolve => setImmediate(resolve));
  const job = await store.claimJob();
  assert.ok(job);
  assert.equal(createdJobId, job.id);
  await store.appendCommentary(job.id, 'Revisando archivos.');
  await new Promise(resolve => setTimeout(resolve, 5));
  await store.completeJob(job.id, { response: 'Terminado.', transport: 'direct' });

  const result = await turn;
  assert.equal(result.response, 'Terminado.');
  assert.equal(result.transport, 'direct');
  assert.deepEqual(commentary, ['Revisando archivos.']);
});



test('cloud relay forwards typed answer deltas separately from commentary', async () => {
  const store = new MemoryRelayStore();
  await store.setAgentOnline();
  const service = new CloudRelayChatService({ store, pollIntervalMs: 1, hardTimeoutMs: 1000 });
  const commentary = [];
  const answerDeltas = [];
  const turn = service.send({
    userId: 'u-stream',
    message: 'responde',
    evidence: { requestId: 'req-stream', rawBody: '{}', signature: 'sig', signatureCertChainUrl: 'https://example.test/cert' },
    onCommentary: text => commentary.push(text),
    onAnswerDelta: text => answerDeltas.push(text),
  });
  await new Promise(resolve => setImmediate(resolve));
  const job = await store.claimJob();
  assert.ok(job);
  await store.appendProgressiveEvent(job.id, { kind: 'commentary', text: 'Pensando.' });
  await store.appendProgressiveEvent(job.id, { kind: 'answer_delta', text: 'Respuesta ' });
  await store.appendProgressiveEvent(job.id, { kind: 'answer_delta', text: 'en vivo.' });
  await store.completeJob(job.id, { response: 'Respuesta en vivo.', transport: 'direct' });
  const result = await turn;
  assert.equal(result.response, 'Respuesta en vivo.');
  assert.deepEqual(commentary, ['Pensando.']);
  assert.deepEqual(answerDeltas, ['Respuesta ', 'en vivo.']);
});