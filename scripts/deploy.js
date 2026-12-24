'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const projectRoot = path.resolve(__dirname, '..');
const skillManifestPath = path.join(projectRoot, 'skill-package', 'skill.json');
const ASK_CLI_VERSION = '2.30.7';

function validatePublicEndpoint(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('CODELEXA_PUBLIC_ENDPOINT is required');
  }

  let endpoint;
  try {
    endpoint = new URL(value.trim());
  } catch (error) {
    throw new Error('CODELEXA_PUBLIC_ENDPOINT must be a valid public HTTPS URL');
  }

  if (endpoint.protocol !== 'https:') {
    throw new Error('CODELEXA_PUBLIC_ENDPOINT must use HTTPS');
  }
  if (endpoint.username || endpoint.password) {
    throw new Error('CODELEXA_PUBLIC_ENDPOINT must not contain credentials');
  }
  if (isPrivateOrLocalHost(endpoint.hostname)) {
    throw new Error('CODELEXA_PUBLIC_ENDPOINT must use a public hostname');
  }
  if (endpoint.port && endpoint.port !== '443') {
    throw new Error('CODELEXA_PUBLIC_ENDPOINT must use HTTPS on port 443');
  }
  if (!['/alexa', '/alexa/'].includes(endpoint.pathname)) {
    throw new Error('CODELEXA_PUBLIC_ENDPOINT must end with /alexa');
  }
  if (endpoint.search || endpoint.hash) {
    throw new Error('CODELEXA_PUBLIC_ENDPOINT must not include a query or fragment');
  }

  endpoint.pathname = '/alexa';
  return endpoint.toString();
}

function isPrivateOrLocalHost(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return true;
  }
  if (host === '::1' || host === '0.0.0.0' || host === '[::]' || host.includes(':')) {
    return true;
  }

  const octets = host.split('.').map(Number);
  if (octets.length !== 4 || octets.some(octet => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return false;
  }

  return octets[0] === 10
    || octets[0] === 127
    || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
    || (octets[0] === 192 && octets[1] === 168)
    || (octets[0] === 169 && octets[1] === 254);
}

function getAskCommand(platform = process.platform) {
  return platform === 'win32' ? 'npx.cmd' : 'npx';
}

function getAskDeployArgs(profile = 'default') {
  return [
    '--yes',
    `ask-cli@${ASK_CLI_VERSION}`,
    'deploy',
    '--target',
    'skill-metadata',
    '--profile',
    profile,
  ];
}

function deploy({
  env = process.env,
  spawnSyncImpl = spawnSync,
  manifestPath = skillManifestPath,
  platform = process.platform,
} = {}) {
  const endpoint = validatePublicEndpoint(env.CODELEXA_PUBLIC_ENDPOINT);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.manifest.apis.custom.endpoint.uri = endpoint;
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  const result = spawnSyncImpl(getAskCommand(platform), getAskDeployArgs(env.ASK_PROFILE || 'default'), {
    cwd: projectRoot,
    stdio: 'inherit',
    shell: platform === 'win32',
  });

  if (result.error?.code === 'ENOENT') {
    throw new Error('npm/npx is required to run the pinned ASK CLI');
  }
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exitCode = result.status || 1;
  }
}

if (require.main === module) {
  try {
    deploy();
  } catch (error) {
    console.error(`[codelexa] Deploy failed: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { ASK_CLI_VERSION, deploy, getAskCommand, getAskDeployArgs, validatePublicEndpoint };
