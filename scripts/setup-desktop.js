'use strict';

require('dotenv').config({ quiet: true });
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createDesktopThread,
  resolveDesktopCodexCommand,
} = require('../server/desktopDirectChat');

const projectRoot = path.resolve(__dirname, '..');
const envPath = path.join(projectRoot, '.env');

function setEnvValue(filePath, key, value) {
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '') : '';
  const line = `${key}=${value}`;
  const pattern = new RegExp(`^${escapeRegExp(key)}=.*$`, 'm');
  const next = pattern.test(existing)
    ? existing.replace(pattern, line)
    : `${existing.replace(/\s*$/, '')}${existing.trim() ? '\n' : ''}${line}\n`;
  fs.writeFileSync(filePath, next, 'utf8');
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function setupDesktop({
  env = process.env,
  force = process.argv.includes('--force'),
  workingDirectory = String(process.env.CODELEXA_WORKING_DIRECTORY || '').trim()
    || path.join(os.homedir(), '.codex', 'codelexa-workspace'),
} = {}) {
  const existingThreadId = String(env.CODELEXA_DESKTOP_THREAD_ID || '').trim();
  if (existingThreadId && !force) {
    console.log(`[codelexa] Desktop chat already configured: ${existingThreadId}`);
    console.log('[codelexa] Use --force only if you intentionally want a new dedicated chat.');
    return { threadId: existingThreadId, reused: true };
  }

  const commandSpec = resolveDesktopCodexCommand({ environment: env });
  fs.mkdirSync(workingDirectory, { recursive: true });
  console.log(`[codelexa] Codex runtime: ${commandSpec.source} (${commandSpec.command})`);
  console.log(`[codelexa] Creating a dedicated read-only chat in: ${workingDirectory}`);
  const created = await createDesktopThread({
    environment: env,
    commandSpec,
    workingDirectory,
  });
  setEnvValue(envPath, 'CODELEXA_DESKTOP_THREAD_ID', created.threadId);
  setEnvValue(envPath, 'CODELEXA_DESKTOP_MODEL', 'gpt-5.6-luna');
  setEnvValue(envPath, 'CODELEXA_DESKTOP_EFFORT', 'high');
  setEnvValue(envPath, 'CODELEXA_DESKTOP_SERVICE_TIER', 'priority');

  console.log(`[codelexa] Desktop chat created: ${created.threadId}`);
  console.log(`[codelexa] Bootstrap response: ${JSON.stringify(created.response)}`);
  console.log('[codelexa] Restart Codex Desktop once so the new chat is indexed in its sidebar.');
  console.log('[codelexa] For fastest Alexa replies, do not open that dedicated chat while Codelexa is running.');
  return { ...created, reused: false };
}

if (require.main === module) {
  setupDesktop().catch(error => {
    console.error(`[codelexa] Desktop setup failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { envPath, setEnvValue, setupDesktop };
