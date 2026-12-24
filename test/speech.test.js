const test = require('node:test');
const assert = require('node:assert/strict');

const { sanitizeForSpeech } = require('../server/index');

test('escapes XML-sensitive characters without double-escaping entities', () => {
  assert.equal(
    sanitizeForSpeech('A & B, R&D, already &amp; safe'),
    'A &amp; B, R&amp;D, already &amp; safe'
  );
});

test('redacts common credentials before sending text to Alexa', () => {
  const speech = sanitizeForSpeech([
    'GITHUB_TOKEN=ghp_1234567890abcdef',
    'AWS_SECRET_ACCESS_KEY: secret-value-123456789',
    'CODEX_REFRESH_TOKEN="refresh token with spaces"',
    '"oauth_token": "oauth value with spaces"',
    '"apiKey": "api key value with spaces"',
    'AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE',
    'Bearer super-long-bearer-token-value-123456789',
    '-----BEGIN RSA PRIVATE KEY-----',
    'private-material',
    '-----END RSA PRIVATE KEY-----',
  ].join('\n'));

  assert.equal(speech.includes('ghp_1234567890abcdef'), false);
  assert.equal(speech.includes('secret-value-123456789'), false);
  assert.equal(speech.includes('refresh token with spaces'), false);
  assert.equal(speech.includes('oauth value with spaces'), false);
  assert.equal(speech.includes('api key value with spaces'), false);
  assert.equal(speech.includes('AKIAIOSFODNN7EXAMPLE'), false);
  assert.equal(speech.includes('super-long-bearer-token-value-123456789'), false);
  assert.equal(speech.includes('private-material'), false);
  assert.match(speech, /\[redacted\]/);
});
