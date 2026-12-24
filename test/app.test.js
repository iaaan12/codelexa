const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { createAlexaApp } = require('../server/app');

async function request(app, { body, rawBody, headers = {} }) {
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
        headers: {
          'content-type': 'application/json',
          ...headers,
        },
      }, response => {
        let raw = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { raw += chunk; });
        response.on('end', () => {
          resolve({
            statusCode: response.statusCode,
            body: raw ? JSON.parse(raw) : null,
          });
        });
      });

      req.on('error', reject);
      req.end(rawBody ?? JSON.stringify(body));
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

function validAlexaBody(overrides = {}) {
  return {
    version: '1.0',
    session: { new: true, sessionId: 'session-1', application: { applicationId: 'skill-id' }, user: { userId: 'user-id' } },
    context: {
      System: {
        application: { applicationId: 'skill-id' },
        user: { userId: 'user-id' },
      },
    },
    request: {
      type: 'LaunchRequest',
      requestId: 'request-1',
      timestamp: '2026-08-28T12:00:00.000Z',
    },
    ...overrides,
  };
}

test('returns 400 and never invokes the skill when Alexa verification fails', async () => {
  let invoked = false;
  const app = createAlexaApp({
    skill: {
      async invoke() {
        invoked = true;
      },
    },
    verifyRequest: async () => {
      throw new Error('invalid Alexa signature');
    },
    skillId: 'skill-id',
    allowedUserIds: ['user-id'],
    now: () => Date.parse('2026-08-28T12:00:30.000Z'),
  });

  const result = await request(app, { body: validAlexaBody() });

  assert.equal(result.statusCode, 400);
  assert.deepEqual(result.body, { error: 'Invalid Alexa request' });
  assert.equal(invoked, false);
});

test('fails temporarily when the certificate verification gate is full', async () => {
  let invoked = false;
  const app = createAlexaApp({
    skill: { async invoke() { invoked = true; } },
    verifyRequest: async () => {},
    verificationGate: {
      run() {
        const error = new Error('verification capacity reached');
        error.code = 'ALEXA_VERIFICATION_BUSY';
        return Promise.reject(error);
      },
    },
    skillId: 'skill-id',
    allowedUserIds: ['user-id'],
    now: () => Date.parse('2026-08-28T12:00:30.000Z'),
  });

  const result = await request(app, { body: validAlexaBody() });

  assert.equal(result.statusCode, 503);
  assert.deepEqual(result.body, { error: 'Alexa verification temporarily unavailable' });
  assert.equal(invoked, false);
});

test('passes the parsed Alexa body and headers to the skill after verification', async () => {
  const calls = [];
  const app = createAlexaApp({
    skill: {
      async invoke(body, headers) {
        calls.push({ body, headers });
        return { version: '1.0', response: { outputSpeech: { type: 'PlainText', text: 'ok' } } };
      },
    },
    verifyRequest: async requestObject => {
      calls.push({ rawBody: requestObject.rawBody });
    },
    skillId: 'skill-id',
    allowedUserIds: ['user-id'],
    now: () => Date.parse('2026-08-28T12:00:30.000Z'),
  });

  const result = await request(app, {
    body: validAlexaBody(),
    headers: { 'signature-256': 'signed-value' },
  });

  assert.equal(result.statusCode, 200);
  assert.equal(calls[0].rawBody, JSON.stringify(validAlexaBody()));
  assert.deepEqual(calls[1].body, validAlexaBody());
  assert.equal(calls[1].headers['signature-256'], 'signed-value');
});

test('returns a JSON 400 for malformed request bodies', async () => {
  let invoked = false;
  const app = createAlexaApp({
    skill: {
      async invoke() {
        invoked = true;
      },
    },
    verifyRequest: async () => {},
    skillId: 'skill-id',
    allowedUserIds: ['user-id'],
    now: () => Date.parse('2026-08-28T12:00:30.000Z'),
  });

  const result = await request(app, { rawBody: '{"version":' });

  assert.equal(result.statusCode, 400);
  assert.deepEqual(result.body, { error: 'Invalid Alexa request' });
  assert.equal(invoked, false);
});

test('returns JSON for unsupported request encodings', async () => {
  const app = createAlexaApp({
    skill: { async invoke() { throw new Error('must not be called'); } },
    verifyRequest: async () => {},
    skillId: 'skill-id',
    allowedUserIds: ['user-id'],
  });

  const result = await request(app, {
    rawBody: JSON.stringify(validAlexaBody()),
    headers: { 'content-encoding': 'gzip' },
  });

  assert.equal(result.statusCode, 400);
  assert.deepEqual(result.body, { error: 'Invalid Alexa request' });
});

test('rejects a signed request for a different Alexa skill', async () => {
  let invoked = false;
  const app = createAlexaApp({
    skill: { async invoke() { invoked = true; } },
    verifyRequest: async () => {},
    skillId: 'skill-id',
    allowedUserIds: ['user-id'],
  });

  const result = await request(app, {
    body: validAlexaBody({
      context: { System: { application: { applicationId: 'another-skill' }, user: { userId: 'user-id' } } },
    }),
  });

  assert.equal(result.statusCode, 400);
  assert.deepEqual(result.body, { error: 'Invalid Alexa skill' });
  assert.equal(invoked, false);
});

test('rejects inconsistent session and context application metadata', async () => {
  const app = createAlexaApp({
    skill: { async invoke() { throw new Error('must not be called'); } },
    verifyRequest: async () => {},
    skillId: 'skill-id',
    allowedUserIds: ['user-id'],
    now: () => Date.parse('2026-08-28T12:00:30.000Z'),
  });

  const result = await request(app, {
    body: validAlexaBody({
      session: {
        new: true,
        sessionId: 'session-1',
        application: { applicationId: 'another-skill' },
        user: { userId: 'user-id' },
      },
    }),
  });

  assert.equal(result.statusCode, 400);
  assert.deepEqual(result.body, { error: 'Invalid Alexa skill' });
});

test('rejects a signed request from an unapproved Alexa user', async () => {
  let invoked = false;
  const app = createAlexaApp({
    skill: { async invoke() { invoked = true; } },
    verifyRequest: async () => {},
    skillId: 'skill-id',
    allowedUserIds: ['user-id'],
  });

  const result = await request(app, {
    body: validAlexaBody({
      context: { System: { application: { applicationId: 'skill-id' }, user: { userId: 'other-user' } } },
    }),
  });

  assert.equal(result.statusCode, 403);
  assert.deepEqual(result.body, { error: 'Unauthorized Alexa user' });
  assert.equal(invoked, false);
});

test('rejects replayed Alexa request ids', async () => {
  let invocations = 0;
  const app = createAlexaApp({
    skill: { async invoke() { invocations += 1; return { ok: true }; } },
    verifyRequest: async () => {},
    skillId: 'skill-id',
    allowedUserIds: ['user-id'],
    now: () => Date.parse('2026-08-28T12:00:30.000Z'),
  });
  const body = validAlexaBody();

  const first = await request(app, { body });
  const second = await request(app, { body });

  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 409);
  assert.deepEqual(second.body, { error: 'Duplicate Alexa request' });
  assert.equal(invocations, 1);
});

test('rejects Alexa timestamps outside the accepted clock window', async () => {
  const app = createAlexaApp({
    skill: { async invoke() { return { ok: true }; } },
    verifyRequest: async () => {},
    skillId: 'skill-id',
    allowedUserIds: ['user-id'],
    now: () => Date.parse('2026-08-28T12:00:00.000Z'),
  });

  const result = await request(app, {
    body: validAlexaBody({
      request: { type: 'LaunchRequest', requestId: 'old-request', timestamp: '2026-08-28T11:50:00.000Z' },
    }),
  });

  assert.equal(result.statusCode, 400);
  assert.deepEqual(result.body, { error: 'Invalid Alexa timestamp' });
});

test('fails closed when the public Alexa endpoint lacks authorization configuration', async () => {
  const app = createAlexaApp({
    skill: { async invoke() { throw new Error('must not be called'); } },
    verifyRequest: async () => {},
  });

  const result = await request(app, { body: validAlexaBody() });

  assert.equal(result.statusCode, 503);
  assert.deepEqual(result.body, { error: 'Alexa endpoint is not configured' });
});

test('rate limits an authorized Alexa user before invoking the skill', async () => {
  let invoked = false;
  const app = createAlexaApp({
    skill: { async invoke() { invoked = true; } },
    verifyRequest: async () => {},
    skillId: 'skill-id',
    allowedUserIds: ['user-id'],
    now: () => Date.parse('2026-08-28T12:00:30.000Z'),
    rateLimiter: { allow: () => false },
  });

  const result = await request(app, { body: validAlexaBody() });

  assert.equal(result.statusCode, 429);
  assert.deepEqual(result.body, { error: 'Too many Alexa requests' });
  assert.equal(invoked, false);
});

test('returns an internal error when the skill produces no response envelope', async () => {
  const app = createAlexaApp({
    skill: { async invoke() {} },
    verifyRequest: async () => {},
    skillId: 'skill-id',
    allowedUserIds: ['user-id'],
    now: () => Date.parse('2026-08-28T12:00:30.000Z'),
  });

  const result = await request(app, {
    body: validAlexaBody({ request: { type: 'LaunchRequest', requestId: 'empty-response', timestamp: '2026-08-28T12:00:00.000Z' } }),
  });

  assert.equal(result.statusCode, 500);
  assert.deepEqual(result.body, { error: 'Internal Server Error' });
});

test('returns an internal error when the skill produces an array response', async () => {
  const app = createAlexaApp({
    skill: { async invoke() { return []; } },
    verifyRequest: async () => {},
    skillId: 'skill-id',
    allowedUserIds: ['user-id'],
    now: () => Date.parse('2026-08-28T12:00:30.000Z'),
  });

  const result = await request(app, { body: validAlexaBody({ request: {
    type: 'LaunchRequest', requestId: 'array-response', timestamp: '2026-08-28T12:00:00.000Z',
  } }) });

  assert.equal(result.statusCode, 500);
  assert.deepEqual(result.body, { error: 'Internal Server Error' });
});

test('verified request hook only receives an already authorized Alexa request', async () => {
  const hookCalls = [];
  let invoked = 0;
  const app = createAlexaApp({
    skill: {
      async invoke() {
        invoked += 1;
        return { version: '1.0', response: { outputSpeech: { type: 'PlainText', text: 'ok' } } };
      },
    },
    verifyRequest: async () => {},
    onVerifiedRequest: async value => {
      hookCalls.push(value);
    },
    skillId: 'skill-id',
    allowedUserIds: ['user-id'],
    now: () => Date.parse('2026-08-28T12:00:30.000Z'),
  });

  const valid = validAlexaBody();
  const ok = await request(app, {
    body: valid,
    headers: {
      signature: 'amazon-signature',
      signaturecertchainurl: 'https://example.test/cert.pem',
    },
  });
  assert.equal(ok.statusCode, 200);
  assert.equal(invoked, 1);
  assert.equal(hookCalls.length, 1);
  assert.equal(hookCalls[0].metadata.requestId, 'request-1');
  assert.equal(hookCalls[0].rawBody, JSON.stringify(valid));
  assert.equal(hookCalls[0].headers.signature, 'amazon-signature');

  const invalidUser = validAlexaBody({
    context: {
      System: {
        application: { applicationId: 'skill-id' },
        user: { userId: 'not-allowed' },
      },
    },
    session: {
      new: true,
      sessionId: 'session-2',
      application: { applicationId: 'skill-id' },
      user: { userId: 'not-allowed' },
    },
    request: {
      type: 'LaunchRequest',
      requestId: 'request-2',
      timestamp: '2026-08-28T12:00:00.000Z',
    },
  });
  const rejected = await request(app, { body: invalidUser });
  assert.equal(rejected.statusCode, 403);
  assert.equal(hookCalls.length, 1);
  assert.equal(invoked, 1);
});
