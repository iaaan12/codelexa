'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  RelayHttpClient,
  verifyRelayJob,
  waitForInitialHeartbeat,
} = require('../server/relayClient');
const { deriveAuthToken } = require('../server/relayCrypto');

test('local relay client authenticates every outbound request and accepts jobs', async () => {
  const calls = [];
  const fakeFetch = async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify({
      id: 'job-1',
      userIdHash: 'hash',
      message: 'revisa',
      status: 'leased',
      leaseToken: 'lease-1',
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const client = new RelayHttpClient({
    baseUrl: 'https://example.up.railway.app/',
    secret: 'a'.repeat(64),
    fetchImpl: fakeFetch,
  });

  const job = await client.nextJob(10, 'instance-1');
  assert.equal(job.id, 'job-1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://example.up.railway.app/relay/jobs/next');
  assert.equal(calls[0].options.headers.authorization, 'Bearer ' + deriveAuthToken('a'.repeat(64)));
  assert.equal(JSON.parse(calls[0].options.body).agentInstanceId, 'instance-1');
  assert.equal(calls[0].options.method, 'POST');
});

test('local relay client treats 204 long-poll responses as no job', async () => {
  const client = new RelayHttpClient({
    baseUrl: 'https://example.up.railway.app',
    secret: 'b'.repeat(64),
    fetchImpl: async () => new Response(null, { status: 204 }),
  });

  assert.equal(await client.nextJob(10), null);
});

test('local agent re-verifies the original signed Alexa request before execution', async () => {
  const envelope = {
    context: {
      System: {
        application: { applicationId: 'skill-1' },
        user: { userId: 'user-1' },
      },
    },
    session: {
      application: { applicationId: 'skill-1' },
      user: { userId: 'user-1' },
    },
    request: {
      type: 'IntentRequest',
      requestId: 'req-1',
      timestamp: new Date().toISOString(),
      locale: 'es-US',
      intent: {
        name: 'DailyChatIntent',
        slots: {
          message: { name: 'message', value: 'revisa el proyecto' },
        },
      },
    },
  };
  const job = {
    requestId: 'req-1',
    rawBody: JSON.stringify(envelope),
    signature: 'amazon-signature',
    signatureCertChainUrl: 'https://example.test/cert.pem',
    message: 'revisa el proyecto',
  };

  let verifierCalled = false;
  const verified = await verifyRelayJob(job, {
    environment: {
      ALEXA_SKILL_ID: 'skill-1',
      CODELEXA_ALLOWED_ALEXA_USERS: 'user-1',
    },
    verifyRequest: async request => {
      verifierCalled = true;
      assert.equal(request.rawBody, job.rawBody);
      assert.equal(request.headers['signature-256'], 'amazon-signature');
    },
  });

  assert.equal(verifierCalled, true);
  assert.equal(verified.userId, 'user-1');
  assert.equal(verified.message, 'revisa el proyecto');

  await assert.rejects(
    verifyRelayJob({ ...job, message: 'comando alterado' }, {
      environment: {
        ALEXA_SKILL_ID: 'skill-1',
        CODELEXA_ALLOWED_ALEXA_USERS: 'user-1',
      },
      verifyRequest: async () => {},
    }),
    error => error.code === 'CODELEXA_RELAY_UNVERIFIED'
  );
});



test('local relay refuses plaintext HTTP endpoints', () => {
  assert.throws(
    () => new RelayHttpClient({
      baseUrl: 'http://example.test',
      secret: 'c'.repeat(64),
      fetchImpl: async () => new Response(null, { status: 204 }),
    }),
    /HTTPS/
  );
});

test('local relay carries the lease token on state-changing events', async () => {
  const calls = [];
  const client = new RelayHttpClient({
    baseUrl: 'https://example.test',
    secret: 'd'.repeat(64),
    fetchImpl: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  await client.started('job-1', 'lease-1', 'instance-1');
  await client.commentary('job-1', 'lease-1', 'revisando');
  await client.complete('job-1', 'lease-1', {
    response: 'listo',
    transport: 'direct',
  });
  await client.fail('job-1', 'lease-1', Object.assign(new Error('fallo'), { code: 'X' }));

  assert.equal(calls.length, 4);
  assert.equal(calls[0].body.leaseToken, 'lease-1');
  assert.equal(calls[0].body.agentInstanceId, 'instance-1');
  assert.equal(calls[1].body.leaseToken, 'lease-1');
  assert.equal(calls[2].body.leaseToken, 'lease-1');
  assert.equal(calls[3].body.leaseToken, 'lease-1');
});

test('local agent retries startup heartbeat quickly until Railway is reachable', async () => {
  const attempts = [];
  const waits = [];
  const warnings = [];
  let count = 0;
  const relayClient = {
    async heartbeat(metadata, timeoutMs) {
      attempts.push({ metadata, timeoutMs });
      count += 1;
      if (count < 3) throw new Error('network not ready');
      return { ok: true };
    },
  };

  const connected = await waitForInitialHeartbeat({
    relayClient,
    metadata: { agentInstanceId: 'instance-boot' },
    logger: { warn: (...args) => warnings.push(args) },
    delayFn: async ms => waits.push(ms),
  });

  assert.equal(connected, true);
  assert.equal(attempts.length, 3);
  assert.deepEqual(waits, [500, 1000]);
  assert.equal(attempts[0].timeoutMs, 3000);
  assert.equal(warnings.length, 2);
});