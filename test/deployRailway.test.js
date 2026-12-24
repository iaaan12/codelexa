'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  extractDomain,
  setEnvValue,
} = require('../scripts/deploy-railway');

test('extracts a Railway HTTPS domain from JSON or CLI text', () => {
  assert.equal(
    extractDomain('{"domain":"codelexa-production.up.railway.app"}'),
    'https://codelexa-production.up.railway.app'
  );
  assert.equal(
    extractDomain('Domain: https://codelexa-other.up.railway.app'),
    'https://codelexa-other.up.railway.app'
  );
});

test('updates one local env value without rewriting unrelated secrets', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codelexa-railway-'));
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, [
    'CODELEXA_RELAY_SECRET=keep-me',
    'CODELEXA_CLOUD_URL=',
    'OTHER=value',
    '',
  ].join('\n'));

  setEnvValue(file, 'CODELEXA_CLOUD_URL', 'https://demo.up.railway.app');
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /CODELEXA_RELAY_SECRET=keep-me/);
  assert.match(text, /CODELEXA_CLOUD_URL=https:\/\/demo\.up\.railway\.app/);
  assert.match(text, /OTHER=value/);
});
