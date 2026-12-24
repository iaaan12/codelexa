'use strict';

require('dotenv').config({ quiet: true });

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { spawn } = require('node:child_process');

const projectRoot = path.resolve(__dirname, '..');
const DEFAULT_ASK_CLI_VERSION = '2.30.7';
const DEFAULT_TUNNEL_ATTEMPTS = 5;

function extractTunnelUrl(text) {
  const match = String(text || '').match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/i);
  return match ? match[0] : null;
}

function updateManifestEndpoint(filePath, endpoint) {
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  const target = parsed?.manifest?.apis?.custom?.endpoint;
  if (!target) throw new Error('skill-package/skill.json is missing manifest.apis.custom.endpoint');
  const normalized = new URL(endpoint);
  if (normalized.protocol !== 'https:' || normalized.port) {
    throw new Error('Alexa endpoint must use HTTPS on port 443');
  }
  if (!normalized.pathname.endsWith('/alexa')) {
    throw new Error('Alexa endpoint must end in /alexa');
  }
  target.uri = normalized.toString().replace(/\/$/, '');
  target.sslCertificateType = 'Wildcard';
  fs.writeFileSync(filePath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  return target.uri;
}

function resolveCloudflaredCommand(environment = process.env) {
  const override = String(environment.CODELEXA_CLOUDFLARED || '').trim();
  if (override) {
    if (!fs.existsSync(override)) throw new Error(`CODELEXA_CLOUDFLARED does not exist: ${override}`);
    return override;
  }

  if (process.platform === 'win32') {
    const candidates = [
      path.join(environment['ProgramFiles(x86)'] || '', 'cloudflared', 'cloudflared.exe'),
      path.join(environment.ProgramFiles || '', 'cloudflared', 'cloudflared.exe'),
      path.join(environment.LOCALAPPDATA || '', 'cloudflared', 'cloudflared.exe'),
    ].filter(candidate => candidate && fs.existsSync(candidate));
    if (candidates[0]) return candidates[0];
    return 'cloudflared.exe';
  }
  return 'cloudflared';
}

function getAskCommand() {
  return process.platform === 'win32' ? 'npx.cmd' : 'npx';
}

function quoteCmdArg(value) {
  const text = String(value);
  if (!/[\s&|<>^()]/.test(text)) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

function getAskInvocation(args, environment = process.env) {
  if (process.platform !== 'win32') {
    return { command: getAskCommand(), args };
  }
  const commandLine = [getAskCommand(), ...args].map(quoteCmdArg).join(' ');
  return {
    command: environment.ComSpec || environment.COMSPEC || 'cmd.exe',
    args: ['/d', '/s', '/c', commandLine],
  };
}

function getSkillId() {
  const fromEnv = String(process.env.ALEXA_SKILL_ID || '').trim();
  if (fromEnv) return fromEnv;
  const configPath = path.join(projectRoot, '.ask', 'config');
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
    return String(parsed?.deploy_settings?.default?.skill_id || '').trim();
  } catch {
    return '';
  }
}

function isCodelexaHealthResponse(res, onReady, onRetry) {
  let body = '';
  res.setEncoding('utf8');
  res.on('data', chunk => {
    if (body.length < 4096) body += chunk;
  });
  res.on('end', () => {
    if (res.statusCode !== 200) {
      onRetry();
      return;
    }
    try {
      const parsed = JSON.parse(body);
      if (parsed?.service === 'codelexa' && parsed?.status === 'ok') {
        onReady();
        return;
      }
    } catch {}
    onRetry();
  });
}

function waitForLocalHealth({ port, timeoutMs = 10_000 }) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishReady = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const retry = () => {
      if (settled) return;
      if (Date.now() >= deadline) {
        settled = true;
        reject(new Error('Codelexa did not become ready on port ' + port));
        return;
      }
      setTimeout(probe, 200).unref?.();
    };
    const probe = () => {
      if (settled) return;
      const req = http.get('http://127.0.0.1:' + port + '/alexa/health', res => {
        isCodelexaHealthResponse(res, finishReady, retry);
      });
      req.setTimeout(1000, () => req.destroy());
      req.once('error', retry);
    };
    probe();
  });
}

function waitForPublicHealth(url, { timeoutMs = 20_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishReady = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const retry = () => {
      if (settled) return;
      if (Date.now() >= deadline) {
        settled = true;
        reject(new Error('Public tunnel did not become reachable: ' + url));
        return;
      }
      setTimeout(probe, 500).unref?.();
    };
    const probe = () => {
      if (settled) return;
      const req = https.get(url, res => {
        isCodelexaHealthResponse(res, finishReady, retry);
      });
      req.setTimeout(2000, () => req.destroy());
      req.once('error', retry);
    };
    probe();
  });
}
function waitForTunnelUrl(child, { timeoutMs = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buffer = '';
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      child.stderr?.off('data', onData);
      child.off('error', onError);
      child.off('exit', onExit);
      if (error) reject(error);
      else resolve(value);
    };
    const onData = chunk => {
      buffer = `${buffer}${chunk}`.slice(-32_768);
      const url = extractTunnelUrl(buffer);
      if (url) finish(null, url);
    };
    const onError = error => finish(error);
    const onExit = code => finish(new Error(`cloudflared exited before publishing a URL (code ${code ?? 'unknown'})`));
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('error', onError);
    child.once('exit', onExit);
    const timer = setTimeout(() => finish(new Error('Timed out waiting for Cloudflare Tunnel URL')), timeoutMs);
    timer.unref?.();
  });
}

function updateAmazonManifest({
  skillId,
  manifestPath,
  profile = String(process.env.ASK_PROFILE || '').trim() || 'default',
  askCliVersion = DEFAULT_ASK_CLI_VERSION,
  ifMatch = null,
  spawnProcess = spawn,
}) {
  const relativeManifestPath = path.relative(projectRoot, manifestPath);
  const manifestArg = relativeManifestPath && !relativeManifestPath.startsWith('..') && !path.isAbsolute(relativeManifestPath)
    ? `file:${relativeManifestPath.split(path.sep).join('/')}`
    : `file:${manifestPath}`;
  const askArgs = [
    '--yes', `ask-cli@${askCliVersion}`,
    'smapi', 'update-skill-manifest',
    '--skill-id', skillId,
    '--stage', 'development',
    '--manifest', manifestArg,
    '--profile', profile,
    '--full-response',
  ];
  if (ifMatch) askArgs.push('--if-match', ifMatch);
  return runAskCli(askArgs, { spawnProcess }).then(stdout => stdout.trim());
}

function runAskCli(args, { spawnProcess = spawn } = {}) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const invocation = getAskInvocation(args);
    const child = spawnProcess(invocation.command, invocation.args, {
      cwd: projectRoot,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', chunk => { stdout += chunk; });
    child.stderr?.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('exit', code => {
      if (code !== 0) {
        reject(new Error(`ASK CLI failed${stderr || stdout ? `: ${(stderr || stdout).trim()}` : ''}`));
        return;
      }
      resolve(stdout);
    });
  });
}

async function getManifestStatus({
  skillId,
  profile = String(process.env.ASK_PROFILE || '').trim() || 'default',
  askCliVersion = DEFAULT_ASK_CLI_VERSION,
  spawnProcess = spawn,
}) {
  const stdout = await runAskCli([
    '--yes', `ask-cli@${askCliVersion}`,
    'smapi', 'get-skill-status',
    '--skill-id', skillId,
    '--resource', 'manifest',
    '--profile', profile,
    '--full-response',
  ], { spawnProcess });
  const parsed = JSON.parse(stdout);
  const manifest = parsed?.body?.manifest;
  return {
    status: manifest?.lastUpdateRequest?.status || null,
    eTag: manifest?.eTag || null,
  };
}

async function waitForManifestStable(options, { timeoutMs = 90_000, pollMs = 1500 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const current = await getManifestStatus(options);
    if (current.status === 'SUCCEEDED') return current;
    if (current.status === 'FAILED') {
      throw new Error('Alexa manifest processing failed');
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for Alexa manifest processing (status: ${current.status || 'unknown'})`);
    }
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
}

async function updateAmazonManifestWithRetry(options, { attempts = 3, delayMs = 1500 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await waitForManifestStable(options);
      const result = await updateAmazonManifest(options);
      await waitForManifestStable(options);
      return result;
    } catch (error) {
      lastError = error;
      if (attempt === attempts) break;
      await new Promise(resolve => setTimeout(resolve, delayMs * attempt));
    }
  }
  throw lastError;
}

async function main() {
  const port = Number(process.env.CODELEXA_PORT || 4090);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('CODELEXA_PORT is invalid');
  const skillId = getSkillId();
  if (!skillId) throw new Error('ALEXA_SKILL_ID is not configured');
  const manifestPath = path.join(projectRoot, 'skill-package', 'skill.json');
  const cloudflared = resolveCloudflaredCommand();

  const children = new Set();
  let stopping = false;
  const stopAll = () => {
    if (stopping) return;
    stopping = true;
    for (const child of children) {
      try { child.kill(); } catch {}
    }
  };
  process.once('SIGINT', stopAll);
  process.once('SIGTERM', stopAll);

  const worker = spawn(process.execPath, [path.join(projectRoot, 'server', 'index.js')], {
    cwd: projectRoot,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  children.add(worker);
  worker.stdout?.setEncoding('utf8');
  worker.stderr?.setEncoding('utf8');
  worker.stdout?.on('data', chunk => process.stdout.write(chunk));
  worker.stderr?.on('data', chunk => process.stderr.write(chunk));
  worker.once('exit', code => {
    children.delete(worker);
    if (!stopping) {
      console.error(`[codelexa] Worker exited unexpectedly with code ${code ?? 'unknown'}`);
      stopAll();
      process.exitCode = code || 1;
    }
  });

  const failAndStop = error => {
    stopAll();
    throw error;
  };

  await waitForLocalHealth({ port }).catch(failAndStop);

  let tunnel = null;
  let publicBase = null;
  let lastTunnelError = null;
  for (let attempt = 1; attempt <= DEFAULT_TUNNEL_ATTEMPTS; attempt += 1) {
    tunnel = spawn(cloudflared, [
      'tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate',
    ], {
      cwd: projectRoot,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    children.add(tunnel);

    try {
      publicBase = await waitForTunnelUrl(tunnel, { timeoutMs: 25_000 });
      console.log(`[codelexa] Tunnel candidate ${attempt}: ${publicBase}`);
      await waitForPublicHealth(`${publicBase}/alexa/health`, { timeoutMs: 45_000 });
      lastTunnelError = null;
      break;
    } catch (error) {
      lastTunnelError = error;
      children.delete(tunnel);
      try { tunnel.kill(); } catch {}
      tunnel = null;
      publicBase = null;
      if (attempt < DEFAULT_TUNNEL_ATTEMPTS) {
        console.warn(`[codelexa] Tunnel candidate ${attempt} was unusable; retrying...`);
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
  }

  if (!tunnel || !publicBase) {
    failAndStop(lastTunnelError || new Error('Unable to create a reachable Cloudflare Tunnel'));
  }

  tunnel.once('exit', code => {
    children.delete(tunnel);
    if (!stopping) {
      console.error(`[codelexa] Cloudflare Tunnel exited unexpectedly with code ${code ?? 'unknown'}`);
      stopAll();
      process.exitCode = code || 1;
    }
  });

  const endpoint = updateManifestEndpoint(manifestPath, `${publicBase}/alexa`);
  console.log(`[codelexa] Public Alexa endpoint: ${endpoint}`);
  console.log('[codelexa] Updating the development skill manifest...');
  await updateAmazonManifestWithRetry({ skillId, manifestPath }).catch(failAndStop);
  console.log('[codelexa] Alexa endpoint updated successfully.');
  console.log('[codelexa] Ready. Say: "Alexa, abre Codex".');
  console.log('[codelexa] Keep this window open while using Codelexa. Press Ctrl+C to stop.');

  await new Promise(resolve => {
    const finish = () => resolve();
    process.once('SIGINT', finish);
    process.once('SIGTERM', finish);
    worker.once('exit', finish);
    tunnel.once('exit', finish);
  });
  stopAll();
}

if (require.main === module) {
  main().catch(error => {
    console.error(`[codelexa] Startup failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  extractTunnelUrl,
  DEFAULT_TUNNEL_ATTEMPTS,
  getAskCommand,
  getAskInvocation,
  getSkillId,
  getManifestStatus,
  resolveCloudflaredCommand,
  runAskCli,
  updateAmazonManifest,
  updateAmazonManifestWithRetry,
  updateManifestEndpoint,
  waitForManifestStable,
  waitForLocalHealth,
  waitForPublicHealth,
  waitForTunnelUrl,
};

