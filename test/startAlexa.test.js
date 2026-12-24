const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  extractTunnelUrl,
  getAskInvocation,
  updateManifestEndpoint,
} = require('../scripts/start-alexa');

test('extracts a quick-tunnel URL from cloudflared logs', () => {
  assert.equal(
    extractTunnelUrl('INF + https://example-river.trycloudflare.com ready'),
    'https://example-river.trycloudflare.com'
  );
  assert.equal(extractTunnelUrl('no url here'), null);
});

test('updates only the custom Alexa endpoint and marks the wildcard certificate', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codelexa-manifest-'));
  const file = path.join(dir, 'skill.json');
  fs.writeFileSync(file, JSON.stringify({
    manifest: {
      apis: { custom: { endpoint: { uri: 'https://old.example/alexa' } } },
      publishingInformation: { distributionMode: 'PRIVATE' },
    },
  }), 'utf8');
  try {
    const endpoint = updateManifestEndpoint(file, 'https://fresh-tunnel.trycloudflare.com/alexa');
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(endpoint, 'https://fresh-tunnel.trycloudflare.com/alexa');
    assert.equal(parsed.manifest.apis.custom.endpoint.uri, endpoint);
    assert.equal(parsed.manifest.apis.custom.endpoint.sslCertificateType, 'Wildcard');
    assert.equal(parsed.manifest.publishingInformation.distributionMode, 'PRIVATE');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('refuses non-HTTPS or non-Alexa endpoint paths', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codelexa-manifest-invalid-'));
  const file = path.join(dir, 'skill.json');
  fs.writeFileSync(file, JSON.stringify({
    manifest: { apis: { custom: { endpoint: { uri: 'https://old.example/alexa' } } } },
  }), 'utf8');
  try {
    assert.throws(() => updateManifestEndpoint(file, 'http://example.com/alexa'), /HTTPS/);
    assert.throws(() => updateManifestEndpoint(file, 'https://example.com/not-alexa'), /end in \/alexa/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('builds a Windows cmd invocation that preserves manifest paths with spaces', () => {
  if (process.platform !== 'win32') return;
  const invocation = getAskInvocation([
    '--manifest',
    'file:D:\\My Projects\\Codigo\\skill.json',
  ], { ComSpec: 'C:\\Windows\\System32\\cmd.exe' });
  assert.equal(invocation.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.match(invocation.args.at(-1), /"file:D:\\My Projects\\Codigo\\skill\.json"/);
});
