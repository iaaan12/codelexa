const test = require('node:test');
const assert = require('node:assert/strict');

const { createCodexClient } = require('../server/codexClient');

test('creates the Codex client without accepting credentials from Alexa', async () => {
  let constructorArguments = 'not-called';

  class FakeCodex {
    constructor(...args) {
      constructorArguments = args;
    }
  }

  const client = await createCodexClient({
    loadSdk: async () => ({ Codex: FakeCodex }),
    accessToken: 'this-must-not-be-used',
  });

  assert.ok(client instanceof FakeCodex);
  assert.equal(constructorArguments.length, 1);
  assert.equal(constructorArguments[0].apiKey, undefined);
});

test('fails clearly when the Codex SDK cannot be loaded', async () => {
  await assert.rejects(
    createCodexClient({
      loadSdk: async () => ({}),
    }),
    /Codex SDK does not export Codex/
  );
});

test('removes API and access-token credentials so local OAuth is selected', async () => {
  let constructorOptions;

  class FakeCodex {
    constructor(options) {
      constructorOptions = options;
    }
  }

  await createCodexClient({
    loadSdk: async () => ({ Codex: FakeCodex }),
    environment: {
      PATH: 'test-path',
      CODEX_HOME: 'C:\\Users\\Ian\\.codex',
      OPENAI_API_KEY: 'api-key-must-not-reach-codex',
      CODEX_API_KEY: 'codex-api-key-must-not-reach-codex',
      CODEX_ACCESS_TOKEN: 'access-token-must-not-reach-codex',
      GITHUB_TOKEN: 'github-token-must-not-reach-codex',
      ALEXA_CLIENT_SECRET: 'alexa-secret-must-not-reach-codex',
      AWS_SECRET_ACCESS_KEY: 'aws-secret-must-not-reach-codex',
    },
  });

  assert.deepEqual(constructorOptions, {
    env: {
      PATH: 'test-path',
      CODEX_HOME: 'C:\\Users\\Ian\\.codex',
    },
  });
});

test('does not pass a blank CODEX_HOME from a template environment', () => {
  const { buildOAuthEnvironment } = require('../server/codexClient');

  assert.deepEqual(buildOAuthEnvironment({ PATH: 'test-path', CODEX_HOME: '' }), {
    PATH: 'test-path',
  });
});
