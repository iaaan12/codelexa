'use strict';

async function loadCodexSdk() {
  return import('@openai/codex-sdk');
}

async function createCodexClient({ loadSdk = loadCodexSdk, environment = process.env } = {}) {
  let sdk;
  try {
    sdk = await loadSdk();
  } catch (error) {
    throw new Error(`Unable to load the Codex SDK: ${error.message}`);
  }

  if (!sdk || typeof sdk.Codex !== 'function') {
    throw new Error('Codex SDK does not export Codex');
  }

  return new sdk.Codex({
    env: buildOAuthEnvironment(environment),
  });
}

function buildOAuthEnvironment(environment) {
  const allowedNames = new Set([
    'PATH',
    'USERPROFILE',
    'HOME',
    'HOMEDRIVE',
    'HOMEPATH',
    'APPDATA',
    'LOCALAPPDATA',
    'TEMP',
    'TMP',
    'SYSTEMROOT',
    'COMSPEC',
    'PATHEXT',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'CODEX_HOME',
    'CODEX_PROFILE',
    'CODEX_CA_CERTIFICATE',
    'SSL_CERT_FILE',
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'LANG',
    'LC_ALL',
    'TERM',
    'NO_COLOR',
    'CI',
  ]);
  const sanitized = {};

  for (const [key, value] of Object.entries(environment || {})) {
    if (allowedNames.has(key.toUpperCase()) && typeof value === 'string' && value !== '') {
      sanitized[key] = value;
    }
  }

  return sanitized;
}

module.exports = { buildOAuthEnvironment, createCodexClient };
