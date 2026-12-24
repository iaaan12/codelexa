'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MemoryRelayStore } = require('../server/relayStore');
const { openJson, sealJson } = require('../server/relayCrypto');

function evidence(requestId = 'req-1') {
  return {
    requestId,
    rawBody: '{"signed":true}',
    signature: 'sig',
    signatureCertChainUrl: 'https://example.test/cert',
  };
}

test('relay store persists a job and last-job lookup without exposing the Alexa user id', async () => {
  const store = new MemoryRelayStore();
  const created = await store.createJob({
    userId: 'amzn1.ask.account.private-user',
    message: 'revisa el proyecto',
    evidence: evidence(),
  });

  const queued = await store.getLastJob('amzn1.ask.account.private-user');
  assert.equal(queued.id, created.jobId);
  assert.equal(queued.status, 'queued');
  assert.equal(queued.message, 'revisa el proyecto');
  assert.notEqual(queued.userIdHash, 'amzn1.ask.account.private-user');

  const claimed = await store.claimJob();
  assert.equal(claimed.id, created.jobId);
  assert.equal(claimed.status, 'leased');
  assert.equal(await store.markStarted(created.jobId), true);

  await store.completeJob(created.jobId, {
    response: 'Listo.',
    transport: 'direct',
  });
  const completed = await store.getLastJob('amzn1.ask.account.private-user');
  assert.equal(completed.status, 'completed');
  assert.equal(completed.response, 'Listo.');
  assert.equal(completed.transport, 'direct');
  assert.equal(completed.rawBody, '');
  assert.equal(completed.signature, '');

  await store.clearLastJob('amzn1.ask.account.private-user', created.jobId);
  assert.equal(await store.getLastJob('amzn1.ask.account.private-user'), null);
});

test('relay store deduplicates the same signed Alexa request id', async () => {
  const store = new MemoryRelayStore();
  const first = await store.createJob({
    userId: 'u1',
    message: 'revisa',
    evidence: evidence('same-request'),
  });
  const second = await store.createJob({
    userId: 'u1',
    message: 'revisa',
    evidence: evidence('same-request'),
  });

  assert.equal(second.jobId, first.jobId);
  assert.equal(second.duplicate, true);
  const claimed = await store.claimJob();
  assert.equal(claimed.id, first.jobId);
  assert.equal(await store.claimJob(), null);
});

test('expired pre-start lease is safely requeued, but started jobs are not', async () => {
  const store = new MemoryRelayStore({ leaseMs: 5 });
  const first = await store.createJob({
    userId: 'u1',
    message: 'revisa',
    evidence: evidence('lease-request'),
  });
  const lease = await store.claimJob();
  assert.equal(lease.id, first.jobId);
  assert.equal(lease.status, 'leased');

  await store.recoverExpiredLeases(Date.now() + 10);
  const retried = await store.claimJob();
  assert.equal(retried.id, first.jobId);
  assert.equal(await store.markStarted(first.jobId), true);

  await store.recoverExpiredLeases(Date.now() + 60_000);
  assert.equal(await store.claimJob(), null);
  assert.equal((await store.getJob(first.jobId)).status, 'started');
});

test('relay store tracks agent heartbeat and commentary', async () => {
  const store = new MemoryRelayStore({ heartbeatTtlMs: 1000 });
  assert.equal(await store.isAgentOnline(), false);
  await store.setAgentOnline();
  assert.equal(await store.isAgentOnline(), true);

  const { jobId } = await store.createJob({
    userId: 'u1',
    message: 'hola',
    evidence: evidence('commentary-request'),
  });
  await store.appendCommentary(jobId, 'Estoy revisando.');
  await store.appendCommentary(jobId, 'Ya casi termino.');
  assert.deepEqual(await store.getCommentary(jobId, 1), ['Ya casi termino.']);
});

test('relay payload encryption detects tampering and does not expose plaintext', () => {
  const secret = 's'.repeat(64);
  const sealed = sealJson({
    message: 'archivo privado',
    token: 'amazon-signature',
  }, secret);

  assert.equal(sealed.includes('archivo privado'), false);
  assert.deepEqual(openJson(sealed, secret), {
    message: 'archivo privado',
    token: 'amazon-signature',
  });

  const parts = sealed.split('.');
  const ciphertext = Buffer.from(parts[3], 'base64url');
  ciphertext[0] ^= 0x01;
  const tampered = [parts[0], parts[1], parts[2], ciphertext.toString('base64url')].join('.');
  assert.throws(() => openJson(tampered, secret));
});
