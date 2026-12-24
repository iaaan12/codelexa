'use strict';

require('dotenv').config({ quiet: true });

const path = require('node:path');
const {
  getSkillId,
  runAskCli,
} = require('./start-alexa');
const {
  envPath,
  setEnvValue,
  setupDesktop,
} = require('./setup-desktop');

const ASK_CLI_VERSION = '2.30.7';

function extractAlexaUserId(simulation) {
  const invocations = simulation?.body?.result?.skillExecutionInfo?.invocations || [];
  for (const invocation of invocations) {
    const userId = invocation?.invocationRequest?.body?.context?.System?.user?.userId;
    if (typeof userId === 'string' && userId.trim()) return userId.trim();
  }
  return null;
}

async function discoverAlexaUserId({
  skillId,
  locale = String(process.env.ALEXA_LOCALE || '').trim() || 'es-MX',
  profile = String(process.env.ASK_PROFILE || '').trim() || 'default',
  askCliVersion = ASK_CLI_VERSION,
  runAsk = runAskCli,
  attempts = 15,
  pollMs = 1000,
} = {}) {
  if (!skillId) throw new Error('Alexa skill ID is required');
  const phrase = locale.toLowerCase().startsWith('es-') ? 'abre codex' : 'open codex';
  const started = JSON.parse(await runAsk([
    '--yes', `ask-cli@${askCliVersion}`,
    'smapi', 'simulate-skill',
    '--skill-id', skillId,
    '--stage', 'development',
    '--input-content', phrase,
    '--device-locale', locale,
    '--session-mode', 'FORCE_NEW_SESSION',
    '--profile', profile,
    '--full-response',
  ]));
  const simulationId = started?.body?.id;
  if (!simulationId) throw new Error('ASK simulation did not return an id');

  let last = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) await new Promise(resolve => setTimeout(resolve, pollMs));
    last = JSON.parse(await runAsk([
      '--yes', `ask-cli@${askCliVersion}`,
      'smapi', 'get-skill-simulation',
      '--skill-id', skillId,
      '--simulation-id', simulationId,
      '--stage', 'development',
      '--profile', profile,
      '--full-response',
    ]));
    if (last?.body?.status === 'IN_PROGRESS') continue;
    const userId = extractAlexaUserId(last);
    if (userId) return { userId, simulationId, simulation: last };
    const message = last?.body?.result?.error?.message || last?.body?.status || 'unknown status';
    throw new Error(`Unable to discover Alexa userId from simulation: ${message}`);
  }
  throw new Error('Timed out while discovering Alexa userId');
}

async function setupAlexa({
  env = process.env,
  forceDesktop = process.argv.includes('--force-desktop'),
} = {}) {
  const skillId = getSkillId();
  if (!skillId) throw new Error('No Alexa skill ID found. Deploy or link the skill first.');

  console.log(`[codelexa] Skill: ${skillId}`);
  console.log('[codelexa] Discovering the Alexa account userId through the ASK simulator...');
  const discovered = await discoverAlexaUserId({ skillId });
  setEnvValue(envPath, 'ALEXA_SKILL_ID', skillId);
  setEnvValue(envPath, 'CODELEXA_ALLOWED_ALEXA_USERS', discovered.userId);
  setEnvValue(envPath, 'CODELEXA_HOST', '127.0.0.1');
  setEnvValue(envPath, 'CODELEXA_PORT', '4090');
  setEnvValue(envPath, 'CODELEXA_DESKTOP_MODEL', 'gpt-5.6-luna');
  setEnvValue(envPath, 'CODELEXA_DESKTOP_EFFORT', 'high');
  setEnvValue(envPath, 'CODELEXA_DESKTOP_SERVICE_TIER', 'priority');
  setEnvValue(envPath, 'CODELEXA_RESPONSE_TIMEOUT_MS', '6200');
  console.log('[codelexa] Alexa user allowlist configured.');

  const nextEnv = {
    ...env,
    ALEXA_SKILL_ID: skillId,
    CODELEXA_ALLOWED_ALEXA_USERS: discovered.userId,
    CODELEXA_DESKTOP_MODEL: 'gpt-5.6-luna',
    CODELEXA_DESKTOP_EFFORT: 'high',
    CODELEXA_DESKTOP_SERVICE_TIER: 'priority',
    CODELEXA_RESPONSE_TIMEOUT_MS: '6200',
  };
  const desktop = await setupDesktop({
    env: nextEnv,
    force: forceDesktop,
    workingDirectory: String(env.CODELEXA_WORKING_DIRECTORY || '').trim()
      || path.join(require('node:os').homedir(), '.codex', 'codelexa-workspace'),
  });

  console.log('[codelexa] Setup complete.');
  console.log('[codelexa] Restart Codex Desktop once if a new chat was created, then run: npm run start:alexa');
  return {
    skillId,
    userConfigured: true,
    threadId: desktop.threadId,
    desktopReused: desktop.reused,
  };
}

if (require.main === module) {
  setupAlexa().catch(error => {
    console.error(`[codelexa] Alexa setup failed: ${error.message}`);
    console.error('[codelexa] If ASK authorization is missing, run: npx --yes ask-cli@2.30.7 configure');
    process.exitCode = 1;
  });
}

module.exports = {
  ASK_CLI_VERSION,
  discoverAlexaUserId,
  extractAlexaUserId,
  setupAlexa,
};
