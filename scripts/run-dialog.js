'use strict';

require('dotenv').config({ quiet: true });
const { spawnSync } = require('node:child_process');
const { ASK_CLI_VERSION, getAskCommand } = require('./deploy');

function buildDialogInput(utterance) {
  const text = String(utterance || 'chat about my project').trim();
  return `launch codex\n${text}\n.quit\n`;
}

function runDialog({
  env = process.env,
  platform = process.platform,
  args = process.argv.slice(2),
  cwd = process.cwd(),
  spawnSyncImpl = spawnSync,
} = {}) {
  const skillId = String(env.ALEXA_SKILL_ID || '').trim();
  if (!skillId) {
    throw new Error('ALEXA_SKILL_ID is required to run the Alexa dialog');
  }

  const locale = String(env.ALEXA_LOCALE || 'en-US').trim();
  const utterance = args.length ? args.join(' ') : 'chat about my project';
  const askArgs = [
    '--yes',
    `ask-cli@${ASK_CLI_VERSION}`,
    'dialog',
    '-l', locale,
    '-s', skillId,
    '--profile', String(env.ASK_PROFILE || 'default').trim() || 'default',
  ];
  const result = spawnSyncImpl(getAskCommand(platform), askArgs, {
    cwd,
    input: buildDialogInput(utterance),
    encoding: 'utf8',
    shell: platform === 'win32',
  });

  if (result.error?.code === 'ENOENT') {
    throw new Error('npm/npx is required to run the pinned ASK CLI');
  }
  if (result.error) {
    throw result.error;
  }
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  return Number.isInteger(result.status) ? result.status : 1;
}

if (require.main === module) {
  try {
    process.exitCode = runDialog();
  } catch (error) {
    console.error(`[codelexa] Alexa dialog failed: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { buildDialogInput, getAskCommand, runDialog };
