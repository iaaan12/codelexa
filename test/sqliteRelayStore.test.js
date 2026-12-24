'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SqliteRelayStore } = require('../server/sqliteRelayStore');

function tempDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codelexa-sqlite-'));
  return path.join(dir, 'relay.sqlite');
}

function evidence(requestId = 'request-1') {
  return {
    requestId,
    rawBody: '{"signed":true}',
    signature: 'signature',
    signatureCertChainUrl: 'https://example.test/cert.pem',
  };
}

async function leaseAndStart(store, jobId, ownerId = 'agent-1') {
  const leased = await store.claimJob({ ownerId });
  assert.equal(leased.id, jobId);
  assert.equal(leased.status, 'leased');
  assert.ok(leased.leaseToken);
  assert.equal(await store.markStarted(jobId, leased.leaseToken, { ownerId }), true);
  return leased.leaseToken;
}

test('sqlite relay persists encrypted jobs across store restarts', async () => {
  const filePath = tempDbPath();
  const secret = 'q'.repeat(64);

  const first = new SqliteRelayStore({ filePath, secret });
  await first.setAgentOnline({ agentId: 'pc', agentInstanceId: 'instance-1' });
  const created = await first.createJob({
    userId: 'private-alexa-user',
    message: 'revisa el proyecto',
    evidence: evidence(),
  });
  const token = await leaseAndStart(first, created.jobId, 'instance-1');
  assert.equal(
    await first.appendCommentary(created.jobId, 'Revisando.', { leaseToken: token }),
    true
  );
  await first.close();

  const raw = fs.readFileSync(filePath);
  assert.equal(raw.includes(Buffer.from('revisa el proyecto')), false);
  assert.equal(raw.includes(Buffer.from('signature')), false);

  const second = new SqliteRelayStore({ filePath, secret });
  const restored = await second.getJob(created.jobId);
  assert.equal(restored.status, 'started');
  assert.equal(restored.message, 'revisa el proyecto');
  assert.equal(restored.signature, 'signature');
  assert.equal(restored.leaseToken, token);
  assert.deepEqual(await second.getCommentary(created.jobId), ['Revisando.']);

  assert.equal(await second.completeJob(created.jobId, {
    response: 'Terminado.',
    transport: 'direct',
    leaseToken: token,
  }), true);
  await second.close();

  const third = new SqliteRelayStore({ filePath, secret });
  const completed = await third.getJob(created.jobId);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.response, 'Terminado.');
  assert.equal(completed.rawBody, '');
  assert.equal(completed.signature, '');
  await third.close();
});

test('expired lease is fenced so an old agent cannot start after reassignment', async () => {
  let now = Date.now();
  const store = new SqliteRelayStore({
    filePath: tempDbPath(),
    secret: 'w'.repeat(64),
    leaseMs: 10,
    now: () => now,
  });

  const created = await store.createJob({
    userId: 'u1',
    message: 'hola',
    evidence: evidence('lease-race'),
  });
  const leaseA = await store.claimJob({ ownerId: 'agent-A' });
  now += 20;
  await store.recoverExpiredLeases(now);
  const leaseB = await store.claimJob({ ownerId: 'agent-B' });

  assert.equal(leaseA.id, created.jobId);
  assert.equal(leaseB.id, created.jobId);
  assert.notEqual(leaseA.leaseToken, leaseB.leaseToken);
  assert.equal(
    await store.markStarted(created.jobId, leaseA.leaseToken, { ownerId: 'agent-A' }),
    false
  );
  assert.equal(
    await store.markStarted(created.jobId, leaseB.leaseToken, { ownerId: 'agent-B' }),
    true
  );
  await store.close();
});

test('terminal results are immutable and idempotent after ACK loss', async () => {
  const store = new SqliteRelayStore({
    filePath: tempDbPath(),
    secret: 't'.repeat(64),
  });
  const created = await store.createJob({
    userId: 'u1',
    message: 'hazlo',
    evidence: evidence('terminal-request'),
  });
  const token = await leaseAndStart(store, created.jobId);

  assert.equal(await store.completeJob(created.jobId, {
    response: 'resultado original',
    transport: 'direct',
    leaseToken: token,
  }), true);
  assert.equal(await store.completeJob(created.jobId, {
    response: 'resultado duplicado',
    transport: 'direct',
    leaseToken: token,
  }), true);

  const lateError = new Error('ACK was lost');
  lateError.code = 'NETWORK_LOST';
  assert.equal(
    await store.failJob(created.jobId, lateError, { leaseToken: token }),
    false
  );

  const final = await store.getJob(created.jobId);
  assert.equal(final.status, 'completed');
  assert.equal(final.response, 'resultado original');
  await store.close();
});

test('started jobs become uncertain instead of being retried or silently deleted', async () => {
  let now = Date.now();
  const store = new SqliteRelayStore({
    filePath: tempDbPath(),
    secret: 'u'.repeat(64),
    startedUncertainMs: 50,
    now: () => now,
  });
  const created = await store.createJob({
    userId: 'u1',
    message: 'side effect',
    evidence: evidence('uncertain-request'),
  });
  const token = await leaseAndStart(store, created.jobId);

  now += 60;
  const uncertain = await store.getJob(created.jobId);
  assert.equal(uncertain.status, 'uncertain');
  assert.equal(uncertain.errorCode, 'CODELEXA_JOB_UNCERTAIN');
  assert.equal(await store.claimJob({ ownerId: 'agent-2' }), null);
  assert.equal(await store.completeJob(created.jobId, {
    response: 'late result',
    leaseToken: token,
  }), false);
  await store.close();
});

test('sqlite relay deduplicates the same Alexa request id', async () => {
  const store = new SqliteRelayStore({
    filePath: tempDbPath(),
    secret: 'd'.repeat(64),
  });
  const first = await store.createJob({
    userId: 'u1',
    message: 'hola',
    evidence: evidence('same-request'),
  });
  const duplicate = await store.createJob({
    userId: 'u1',
    message: 'hola',
    evidence: evidence('same-request'),
  });
  assert.equal(duplicate.jobId, first.jobId);
  assert.equal(duplicate.duplicate, true);
  await store.close();
});

test('prefers the newest pending result and prunes older terminal results after recovery', async () => {
  const store = new SqliteRelayStore({
    filePath: tempDbPath(),
    secret: 'q'.repeat(64),
  });

  const older = await store.createJob({
    userId: 'u1',
    message: 'older',
    evidence: evidence('older-request'),
  });
  const olderToken = await leaseAndStart(store, older.jobId, 'agent-1');
  await store.completeJob(older.jobId, {
    response: 'older done',
    leaseToken: olderToken,
  });

  const newer = await store.createJob({
    userId: 'u1',
    message: 'newer',
    evidence: evidence('newer-request'),
  });
  const newerToken = await leaseAndStart(store, newer.jobId, 'agent-1');
  await store.completeJob(newer.jobId, {
    response: 'newer done',
    leaseToken: newerToken,
  });

  const pending = await store.getLastJob('u1');
  assert.equal(pending.id, newer.jobId);
  assert.equal(pending.response, 'newer done');

  await store.clearLastJob('u1', newer.jobId);
  assert.equal(await store.getLastJob('u1'), null);
  await store.close();
});

test('pending queue keeps an older slow response recoverable while newer turns complete', async () => {
  const store = new SqliteRelayStore({
    filePath: tempDbPath(),
    secret: 'r'.repeat(64),
  });

  const slow = await store.createJob({
    userId: 'u1',
    message: 'slow',
    evidence: evidence('slow-request'),
  });
  const slowToken = await leaseAndStart(store, slow.jobId, 'agent-1');

  const newer = await store.createJob({
    userId: 'u1',
    message: 'newer',
    evidence: evidence('newer-request'),
  });
  const newerToken = await leaseAndStart(store, newer.jobId, 'agent-1');
  await store.completeJob(newer.jobId, {
    response: 'newer done',
    leaseToken: newerToken,
  });
  await store.clearLastJob('u1', newer.jobId);

  await store.completeJob(slow.jobId, {
    response: 'slow done',
    leaseToken: slowToken,
  });

  const pending = await store.getLastJob('u1');
  assert.equal(pending.id, slow.jobId);
  assert.equal(pending.response, 'slow done');

  await store.clearLastJob('u1', slow.jobId);
  assert.equal(await store.getLastJob('u1'), null);
  await store.close();
});
