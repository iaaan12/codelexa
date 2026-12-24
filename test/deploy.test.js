const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  deploy,
  validatePublicEndpoint,
  getAskCommand,
  getAskDeployArgs,
} = require('../scripts/deploy');

test('accepts only a public HTTPS Alexa endpoint', () => {
  assert.equal(
    validatePublicEndpoint('https://voice.example.com/alexa'),
    'https://voice.example.com/alexa'
  );
  assert.throws(() => validatePublicEndpoint('http://voice.example.com/alexa'), /HTTPS/);
  assert.throws(() => validatePublicEndpoint('https://voice.example.com:8443/alexa'), /port 443/);
  assert.throws(() => validatePublicEndpoint('https://localhost:4090/alexa'), /public/);
  assert.throws(() => validatePublicEndpoint('https://127.0.0.1/alexa'), /public/);
  assert.throws(() => validatePublicEndpoint('https://[fd00::1]/alexa'), /public/);
  assert.throws(
    () => validatePublicEndpoint('https://user:password@voice.example.com/alexa'),
    /credentials/
  );
});

test('uses the platform-specific ASK CLI executable', () => {
  assert.equal(getAskCommand('win32'), 'npx.cmd');
  assert.equal(getAskCommand('linux'), 'npx');
  assert.deepEqual(getAskDeployArgs('default'), [
    '--yes',
    'ask-cli@2.30.7',
    'deploy',
    '--target',
    'skill-metadata',
    '--profile',
    'default',
  ]);
});

test('deploys the manifest and interaction models together', () => {
  const projectRoot = path.resolve(__dirname, '..');
  const manifestPath = path.join(projectRoot, 'skill-package', 'skill.json');
  const originalManifest = fs.readFileSync(manifestPath, 'utf8');
  const previousEndpoint = process.env.CODELEXA_PUBLIC_ENDPOINT;
  const calls = [];

  try {
    process.env.CODELEXA_PUBLIC_ENDPOINT = 'https://voice.example.com/alexa';
    deploy({
      env: process.env,
      spawnSyncImpl: (...args) => {
        calls.push(args);
        return { status: 0 };
      },
    });
    assert.deepEqual(calls[0].slice(0, 2), [
      getAskCommand(process.platform),
      getAskDeployArgs('default'),
    ]);
    assert.equal(calls[0][2].shell, process.platform === 'win32');
  } finally {
    fs.writeFileSync(manifestPath, originalManifest, 'utf8');
    if (previousEndpoint === undefined) delete process.env.CODELEXA_PUBLIC_ENDPOINT;
    else process.env.CODELEXA_PUBLIC_ENDPOINT = previousEndpoint;
  }
});
