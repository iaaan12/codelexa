const test = require('node:test');
const assert = require('node:assert/strict');

const {
  BoundedSkillRequestSignatureVerifier,
  verifyAlexaRequest,
} = require('../server/signatureVerifier');

test('bounds Alexa certificate verifier resource limits', () => {
  const verifier = new BoundedSkillRequestSignatureVerifier({
    requestTimeoutMs: 25,
    maxResponseBytes: 1024,
    maxCacheEntries: 2,
  });

  assert.equal(verifier.requestTimeoutMs, 25);
  assert.equal(verifier.maxResponseBytes, 1024);
  assert.equal(verifier.maxCacheEntries, 2);
  assert.equal(verifier.certCacheTtlMs, 300000);
  assert.equal(verifier.certRefreshLeadMs, 60000);
  assert.equal(verifier.certRefreshSweepMs, 30000);
  assert.throws(
    () => new BoundedSkillRequestSignatureVerifier({ requestTimeoutMs: 0 }),
    /requestTimeoutMs/
  );
  assert.throws(
    () => new BoundedSkillRequestSignatureVerifier({ certCacheTtlMs: 0 }),
    /certCacheTtlMs/
  );
});

test('verifies the exact raw Alexa body and request headers', async () => {
  const calls = [];
  const request = {
    rawBody: '{"version":"1.0"}',
    headers: {
      'signature-cert-chain-url': 'https://s3.amazonaws.com/echo.api/cert.pem',
      'signature-256': 'signed-value',
    },
  };

  await verifyAlexaRequest(request, {
    signatureVerifier: {
      async verify(rawBody, headers) {
        calls.push({ type: 'signature', rawBody, headers });
      },
    },
    timestampVerifier: {
      async verify(rawBody) {
        calls.push({ type: 'timestamp', rawBody });
      },
    },
  });

  assert.deepEqual(calls, [
    {
      type: 'signature',
      rawBody: '{"version":"1.0"}',
      headers: request.headers,
    },
    {
      type: 'timestamp',
      rawBody: '{"version":"1.0"}',
    },
  ]);
});

test('rejects Alexa requests without a captured raw body', async () => {
  await assert.rejects(
    verifyAlexaRequest({ headers: {} }, {
      signatureVerifier: { verify() {} },
      timestampVerifier: { verify() {} },
    }),
    /raw body is required/
  );
});

test('propagates signature failures instead of invoking Alexa handlers', async () => {
  let timestampCalled = false;

  await assert.rejects(
    verifyAlexaRequest({ rawBody: 'body', headers: {} }, {
      signatureVerifier: {
        async verify() {
          throw new Error('invalid Alexa signature');
        },
      },
      timestampVerifier: {
        async verify() {
          timestampCalled = true;
        },
      },
    }),
    /invalid Alexa signature/
  );

  assert.equal(timestampCalled, false);
});
test('proactively refreshes and validates a cached Alexa certificate before expiry', async () => {
  const verifier = new BoundedSkillRequestSignatureVerifier({
    certCacheTtlMs: 1000,
    certRefreshLeadMs: 400,
    certRefreshSweepMs: 60000,
  });
  clearInterval(verifier.refreshTimer);

  const url = 'https://s3.amazonaws.com/echo.api/cert.pem';
  const fetchedAt = Date.now() - 700;
  verifier.certCache.set(url, 'old-pem');
  verifier.certFetchedAt.set(url, fetchedAt);

  let urlValidated = false;
  let chainValidated = false;
  verifier._validateCertificateUrl = candidate => {
    urlValidated = candidate === url;
  };
  verifier._getCertChainByUrl = async () => 'new-pem';
  verifier._validateCertChain = pem => {
    chainValidated = pem === 'new-pem';
  };

  assert.equal(await verifier._refreshCertChain(url, fetchedAt), true);
  assert.equal(urlValidated, true);
  assert.equal(chainValidated, true);
  assert.equal(verifier.certCache.get(url), 'new-pem');
  assert.ok(verifier.certFetchedAt.get(url) > fetchedAt);
});

test('failed proactive certificate refresh never extends the existing TTL', async () => {
  const verifier = new BoundedSkillRequestSignatureVerifier({
    certCacheTtlMs: 1000,
    certRefreshLeadMs: 400,
    certRefreshSweepMs: 60000,
  });
  clearInterval(verifier.refreshTimer);

  const url = 'https://s3.amazonaws.com/echo.api/cert.pem';
  const fetchedAt = Date.now() - 700;
  verifier.certCache.set(url, 'old-pem');
  verifier.certFetchedAt.set(url, fetchedAt);
  verifier._validateCertificateUrl = () => {};
  verifier._getCertChainByUrl = async () => 'bad-pem';
  verifier._validateCertChain = () => {
    throw new Error('invalid refreshed chain');
  };

  await assert.rejects(verifier._refreshCertChain(url, fetchedAt), /invalid refreshed chain/);
  assert.equal(verifier.certCache.get(url), 'old-pem');
  assert.equal(verifier.certFetchedAt.get(url), fetchedAt);
});

test('proactive certificate refresh is single-flight per certificate URL', async () => {
  const verifier = new BoundedSkillRequestSignatureVerifier({
    certCacheTtlMs: 1000,
    certRefreshLeadMs: 400,
    certRefreshSweepMs: 60000,
  });
  clearInterval(verifier.refreshTimer);

  const url = 'https://s3.amazonaws.com/echo.api/cert.pem';
  const fetchedAt = Date.now() - 700;
  verifier.certCache.set(url, 'old-pem');
  verifier.certFetchedAt.set(url, fetchedAt);
  verifier._validateCertificateUrl = () => {};

  let resolveFetch;
  let fetches = 0;
  verifier._getCertChainByUrl = () => {
    fetches += 1;
    return new Promise(resolve => { resolveFetch = resolve; });
  };
  verifier._validateCertChain = () => {};

  const first = verifier._refreshCertChain(url, fetchedAt);
  const second = verifier._refreshCertChain(url, fetchedAt);
  assert.equal(first, second);
  assert.equal(fetches, 1);
  resolveFetch('new-pem');
  assert.equal(await first, true);
});

test('stale proactive certificate refresh cannot overwrite a newer foreground cache entry', async () => {
  const verifier = new BoundedSkillRequestSignatureVerifier({
    certCacheTtlMs: 1000,
    certRefreshLeadMs: 400,
    certRefreshSweepMs: 60000,
  });
  clearInterval(verifier.refreshTimer);

  const url = 'https://s3.amazonaws.com/echo.api/cert.pem';
  const fetchedAt = Date.now() - 700;
  verifier.certCache.set(url, 'old-pem');
  verifier.certFetchedAt.set(url, fetchedAt);
  verifier._validateCertificateUrl = () => {};

  let resolveFetch;
  verifier._getCertChainByUrl = () => new Promise(resolve => { resolveFetch = resolve; });
  verifier._validateCertChain = () => {};

  const pending = verifier._refreshCertChain(url, fetchedAt);
  const foregroundFetchedAt = Date.now();
  verifier.certCache.set(url, 'foreground-pem');
  verifier.certFetchedAt.set(url, foregroundFetchedAt);
  resolveFetch('background-pem');

  assert.equal(await pending, false);
  assert.equal(verifier.certCache.get(url), 'foreground-pem');
  assert.equal(verifier.certFetchedAt.get(url), foregroundFetchedAt);
});
