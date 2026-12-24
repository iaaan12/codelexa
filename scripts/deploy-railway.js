#!/usr/bin/env node
'use strict';

require('dotenv').config({ quiet: true });
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { deploy: deployAlexa } = require('./deploy');

const projectRoot = path.resolve(__dirname, '..');
const envPath = path.join(projectRoot, '.env');
const SERVICE_NAME = 'codelexa-cloud';
const RELAY_DB_PATH = '/data/codelexa-relay.sqlite';
const WAKE_DEVICE_NAME = String(process.env.CODELEXA_WAKE_DEVICE_NAME || '').trim() || 'my computer';

function railwaySpec() {
  if (process.platform === 'win32') {
    const entrypoint = path.join(
      process.env.APPDATA || '',
      'npm',
      'node_modules',
      '@railway',
      'cli',
      'bin',
      'railway.js'
    );
    return { command: process.execPath, argsPrefix: [entrypoint] };
  }
  return { command: 'railway', argsPrefix: [] };
}

function runRailway(args, { allowFailure = false, stdin, quiet = false } = {}) {
  const spec = railwaySpec();
  const result = spawnSync(spec.command, [...spec.argsPrefix, ...args], {
    cwd: projectRoot,
    env: process.env,
    encoding: 'utf8',
    input: stdin,
    stdio: stdin !== undefined
      ? ['pipe', 'pipe', 'pipe']
      : ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  if (result.error) throw result.error;
  if (result.status !== 0 && !allowFailure) {
    const detail = String(result.stderr || result.stdout || '').trim();
    const error = new Error(
      'Railway command failed' + (detail ? ': ' + detail.slice(0, 800) : '')
    );
    error.code = /unauthorized|login/i.test(detail)
      ? 'RAILWAY_AUTH_REQUIRED'
      : 'RAILWAY_COMMAND_FAILED';
    throw error;
  }

  if (!quiet && result.stdout && process.env.CODELEXA_DEPLOY_VERBOSE === '1') {
    process.stdout.write(result.stdout);
  }

  return {
    status: result.status,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
  };
}

function parseJson(text) {
  try {
    return JSON.parse(String(text || '').trim());
  } catch {
    return null;
  }
}

function requireLocalConfiguration() {
  const required = [
    'ALEXA_SKILL_ID',
    'CODELEXA_ALLOWED_ALEXA_USERS',
    'CODELEXA_RELAY_SECRET',
    'CODELEXA_DESKTOP_THREAD_ID',
  ];
  const missing = required.filter(
    name => !String(process.env[name] || '').trim()
  );

  if (String(process.env.CODELEXA_RELAY_SECRET || '').trim().length < 32) {
    if (!missing.includes('CODELEXA_RELAY_SECRET')) {
      missing.push('CODELEXA_RELAY_SECRET');
    }
  }

  if (missing.length) {
    throw new Error(
      'Missing local configuration: ' + missing.join(', ')
    );
  }
}

function requireRailwayLogin() {
  const result = runRailway(
    ['whoami'],
    { allowFailure: true, quiet: true }
  );
  if (result.status !== 0) {
    const error = new Error('Railway authentication is required');
    error.code = 'RAILWAY_AUTH_REQUIRED';
    throw error;
  }
}

function requireLinkedProject() {
  const result = runRailway(
    ['status', '--json'],
    { allowFailure: true, quiet: true }
  );
  const parsed = parseJson(result.stdout);
  if (result.status !== 0 || !parsed?.id) {
    const error = new Error(
      'This directory must be linked to an existing Railway project'
    );
    error.code = 'RAILWAY_PROJECT_NOT_LINKED';
    throw error;
  }
  return parsed;
}

function requireService() {
  const result = runRailway(
    ['service', 'status', '-s', SERVICE_NAME, '--json'],
    { allowFailure: true, quiet: true }
  );
  const parsed = parseJson(result.stdout);
  if (result.status !== 0 || parsed?.name !== SERVICE_NAME) {
    const error = new Error(
      'Railway service "' + SERVICE_NAME + '" is missing'
    );
    error.code = 'RAILWAY_SERVICE_MISSING';
    throw error;
  }
  return parsed;
}

function requireServerlessAndVolume() {
  const result = runRailway(
    ['environment', 'config', '--json'],
    { quiet: true }
  );
  const config = parseJson(result.stdout);
  const service = requireService();
  const serviceConfig = config?.services?.[service.id];

  if (!serviceConfig?.deploy?.sleepApplication) {
    const error = new Error(
      'Railway Serverless must be enabled for codelexa-cloud'
    );
    error.code = 'RAILWAY_SERVERLESS_REQUIRED';
    throw error;
  }

  const mounts = Object.values(serviceConfig?.volumeMounts || {});
  if (!mounts.some(mount => mount?.mountPath === '/data')) {
    const error = new Error(
      'codelexa-cloud must have a persistent volume mounted at /data'
    );
    error.code = 'RAILWAY_VOLUME_REQUIRED';
    throw error;
  }

  return serviceConfig;
}

function setVariable(name, value, { secret = false } = {}) {
  if (secret) {
    runRailway(
      [
        'variable',
        'set',
        '-s',
        SERVICE_NAME,
        '--stdin',
        '--skip-deploys',
        name,
      ],
      { stdin: String(value), quiet: true }
    );
    return;
  }

  runRailway(
    [
      'variable',
      'set',
      '-s',
      SERVICE_NAME,
      '--skip-deploys',
      name + '=' + String(value),
    ],
    { quiet: true }
  );
}

function configureVariables() {
  setVariable('ALEXA_SKILL_ID', process.env.ALEXA_SKILL_ID);
  setVariable(
    'CODELEXA_ALLOWED_ALEXA_USERS',
    process.env.CODELEXA_ALLOWED_ALEXA_USERS,
    { secret: true }
  );
  setVariable(
    'CODELEXA_RELAY_SECRET',
    process.env.CODELEXA_RELAY_SECRET,
    { secret: true }
  );
  setVariable('CODELEXA_WAKE_DEVICE_NAME', WAKE_DEVICE_NAME);
  setVariable(
    'CODELEXA_RESPONSE_TIMEOUT_MS',
    process.env.CODELEXA_RESPONSE_TIMEOUT_MS || '6200'
  );
  setVariable('CODELEXA_HOST', '0.0.0.0');
  setVariable('CODELEXA_RELAY_DB_PATH', RELAY_DB_PATH);
}

function deployCloud() {
  runRailway(
    ['up', '-s', SERVICE_NAME, '-d'],
    { quiet: false }
  );
}

function extractDomain(value) {
  const parsed = parseJson(value);
  const candidates = [
    parsed?.domain,
    parsed?.url,
    parsed?.domains?.[0],
    parsed?.service?.domain,
  ].filter(Boolean);

  let host = String(candidates[0] || '').trim();
  if (!host) {
    const match = String(value || '').match(
      /(?:https?:\/\/)?([a-z0-9-]+\.up\.railway\.app)/i
    );
    host = match?.[1] || '';
  }

  host = host
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');

  if (!host) {
    throw new Error('Railway public domain could not be resolved');
  }

  return 'https://' + host;
}

function ensureDomain() {
  const result = runRailway(
    ['domain', '-s', SERVICE_NAME, '--json'],
    { quiet: true }
  );
  return extractDomain(result.stdout || result.stderr);
}

async function waitForHealth(
  baseUrl,
  { timeoutMs = 300_000, intervalMs = 2500 } = {}
) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;

  while (Date.now() < deadline) {
    try {
      const response = await fetch(baseUrl + '/health', {
        headers: {
          'user-agent': 'Codelexa-Railway-Deploy/1.0',
        },
        signal: AbortSignal.timeout(8000),
      });

      if (response.status === 200) {
        const body = await response.json();
        if (
          body?.service === 'codelexa-cloud'
          && body?.status === 'ok'
        ) {
          return body;
        }
      }
    } catch (error) {
      lastError = error;
    }

    await new Promise(
      resolve => setTimeout(resolve, intervalMs)
    );
  }

  const error = new Error(
    'Railway deployment did not become healthy in time'
    + (lastError?.message ? ': ' + lastError.message : '')
  );
  error.code = 'RAILWAY_HEALTH_TIMEOUT';
  throw error;
}

function setEnvValue(filePath, key, value) {
  const current = fs.existsSync(filePath)
    ? fs.readFileSync(filePath, 'utf8')
    : '';
  const lines = current.split(/\r?\n/);
  let found = false;

  const updated = lines.map(line => {
    if (line.startsWith(key + '=')) {
      found = true;
      return key + '=' + value;
    }
    return line;
  });

  if (!found) {
    updated.push(key + '=' + value);
  }

  fs.writeFileSync(
    filePath,
    updated.join('\n').replace(/\n*$/, '\n'),
    'utf8'
  );
}

function deployAlexaEndpoint(baseUrl) {
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;

  deployAlexa({
    env: {
      ...process.env,
      CODELEXA_PUBLIC_ENDPOINT: baseUrl + '/alexa',
    },
  });

  const askExitCode = process.exitCode;
  process.exitCode = previousExitCode;

  if (askExitCode) {
    const error = new Error(
      'ASK deployment failed while switching Alexa to Railway'
    );
    error.code = 'ASK_DEPLOY_FAILED';
    throw error;
  }
}

async function main() {
  requireLocalConfiguration();
  requireRailwayLogin();

  const project = requireLinkedProject();
  const service = requireService();
  requireServerlessAndVolume();

  console.log(
    '[codelexa-deploy] Using linked Railway project and service.'
  );
  console.log(
    '[codelexa-deploy] Serverless and persistent /data volume verified.'
  );

  configureVariables();
  console.log(
    '[codelexa-deploy] Private Railway variables configured.'
  );

  deployCloud();
  const baseUrl = ensureDomain();

  console.log(
    '[codelexa-deploy] Waiting for healthy Railway deployment...'
  );
  await waitForHealth(baseUrl);

  setEnvValue(envPath, 'CODELEXA_CLOUD_URL', baseUrl);
  deployAlexaEndpoint(baseUrl);

  console.log(
    '[codelexa-deploy] Railway cloud is healthy.'
  );
  console.log(
    '[codelexa-deploy] Alexa now points to the permanent Railway endpoint.'
  );
  console.log(
    '[codelexa-deploy] Local agent URL saved to .env.'
  );

  return {
    projectId: project.id,
    serviceId: service.id,
    baseUrl,
  };
}

if (require.main === module) {
  main().catch(error => {
    if (error.code === 'RAILWAY_AUTH_REQUIRED') {
      console.error(
        '[codelexa-deploy] Railway login required.'
      );
    } else {
      console.error(
        '[codelexa-deploy] Failed:',
        error.message
      );
    }
    process.exitCode = 1;
  });
}

module.exports = {
  RELAY_DB_PATH,
  SERVICE_NAME,
  configureVariables,
  ensureDomain,
  extractDomain,
  requireLinkedProject,
  requireLocalConfiguration,
  requireServerlessAndVolume,
  setEnvValue,
  waitForHealth,
};
