#!/usr/bin/env node
require('dotenv').config({ quiet: true });
const Alexa = require('ask-sdk-core');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { verifyAlexaRequest } = require('./signatureVerifier');
const { createAlexaApp } = require('./app');
const { DailyChatService, JsonChatSessionStore } = require('./dailyChat');
const { createCodexClient } = require('./codexClient');
const { DesktopDirectChatService } = require('./desktopDirectChat');
const { SingleInstanceLock } = require('./instanceLock');
const {
  InMemoryPendingResponseStore,
  createDailyChatDialogIntent,
  createDailyChatIntentHandler,
  createFallbackIntentHandler,
  createReadLastResponseIntentHandler,
} = require('./dailyChatHandler');
const { normalizeStringSet, safeErrorMessage } = require('./security');
const pkg = require('../package.json');

const CODEX_HOME = String(process.env.CODEX_HOME || '').trim() || path.join(os.homedir(), '.codex');
const CHAT_SESSIONS_PATH = String(process.env.CODELEXA_CHAT_SESSIONS || '').trim()
  || path.join(CODEX_HOME, 'codelexa-chat-sessions.json');
const PORT = parsePort(process.env.CODELEXA_PORT || 4090);
const HOST = String(process.env.CODELEXA_HOST || '').trim() || '127.0.0.1';
const INSTANCE_LOCK_PATH = String(process.env.CODELEXA_INSTANCE_LOCK || '').trim()
  || path.join(CODEX_HOME, 'codelexa-worker.lock');
const ALEXA_SKILL_ID = String(process.env.ALEXA_SKILL_ID || '').trim() || loadAskSkillId();
const ALLOWED_ALEXA_USERS = normalizeStringSet(process.env.CODELEXA_ALLOWED_ALEXA_USERS);
const WORKING_DIRECTORY = String(process.env.CODELEXA_WORKING_DIRECTORY || '').trim();
const DESKTOP_THREAD_ID = String(process.env.CODELEXA_DESKTOP_THREAD_ID || '').trim();
const DESKTOP_MODEL = String(process.env.CODELEXA_DESKTOP_MODEL || '').trim() || 'gpt-5.6-luna';
const DESKTOP_EFFORT = String(process.env.CODELEXA_DESKTOP_EFFORT || '').trim() || 'high';
const DESKTOP_SERVICE_TIER = String(process.env.CODELEXA_DESKTOP_SERVICE_TIER || '').trim() || 'priority';
const APP_VERSION = pkg.version || '0.0.0';
const MAX_SPEECH_CHARS = 700;
const MAX_MESSAGE_CHARS = 4000;
const DESKTOP_RESPONSE_TIMEOUT_MS = parsePositiveInteger(
  process.env.CODELEXA_RESPONSE_TIMEOUT_MS || 6200,
  'CODELEXA_RESPONSE_TIMEOUT_MS'
);

function parsePort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('CODELEXA_PORT must be an integer between 1 and 65535');
  }
  return port;
}

function parsePositiveInteger(value, name) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function loadAskSkillId() {
  const configPath = path.join(__dirname, '..', '.ask', 'config');
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return parsed?.deploy_settings?.default?.skill_id || '';
  } catch (error) {
    return '';
  }
}

function sanitizeForSpeech(text) {
  if (!text) {
    return '';
  }

  let cleaned = redactSensitiveValues(String(text))
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/__(.*?)__/g, '$1')
    .replace(/`+/g, '')
    .replace(/\[(.*?)\]\((.*?)\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' link ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/&(?!(?:amp|lt|gt|quot|apos);)/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length > MAX_SPEECH_CHARS) {
    cleaned = `${cleaned.slice(0, MAX_SPEECH_CHARS - 1)}…`;
  }

  return cleaned;
}

function redactSensitiveValues(text) {
  return text
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi, '[redacted]')
    .replace(/(["']?)(\b(?:OPENAI_API_KEY|CODEX_API_KEY|CODEX_ACCESS_TOKEN|CODEX_REFRESH_TOKEN|GITHUB_TOKEN|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|ALEXA_CLIENT_SECRET|ASK_REFRESH_TOKEN|NODE_REPL_AUTH_TOKEN|API[_-]?KEY|PRIVATE[_-]?KEY|ACCESS[_-]?KEY(?:[_-]?ID)?|[A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API[_-]?KEY|PRIVATE[_-]?KEY|ACCESS[_-]?KEY(?:[_-]?ID)?))\b)\1\s*[:=]\s*(?:"[^"]*"|'[^']*'|`[^`]*`|[^,\r\n]+)/gi, '$1$2$1=[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, 'Bearer [redacted]')
    .replace(/\b(?:ghp_|github_pat_|sk-|xox[baprs]-|AKIA)[A-Za-z0-9_./+=:-]{10,}/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{8,})?\b/g, '[redacted]');
}

function isSpanishLocale(handlerInput) {
  const locale = handlerInput?.requestEnvelope?.request?.locale;
  return typeof locale === 'string' && locale.toLowerCase().startsWith('es-');
}

const chatSessionStore = new JsonChatSessionStore(CHAT_SESSIONS_PATH);
const dailyChatThreadOptions = {
  sandboxMode: 'danger-full-access',
  approvalPolicy: 'never',
  networkAccessEnabled: true,
  webSearchMode: 'disabled',
  ...(WORKING_DIRECTORY ? { workingDirectory: WORKING_DIRECTORY } : {}),
};
let dailyChatServicePromise = null;
let lastCodexTurn = { status: 'unverified', at: null };
const pendingResponseStore = new InMemoryPendingResponseStore();

function getDailyChatService() {
  if (!dailyChatServicePromise) {
    dailyChatServicePromise = (DESKTOP_THREAD_ID
      ? Promise.resolve(new DesktopDirectChatService({
          threadId: DESKTOP_THREAD_ID,
          model: DESKTOP_MODEL,
          effort: DESKTOP_EFFORT,
          serviceTier: DESKTOP_SERVICE_TIER,
        }))
      : createCodexClient().then(codex => new DailyChatService({
          codex,
          store: chatSessionStore,
          threadOptions: dailyChatThreadOptions,
        })))
      .catch(error => {
        dailyChatServicePromise = null;
        throw error;
      });
  }

  return dailyChatServicePromise;
}

const DailyChatIntentHandler = createDailyChatIntentHandler({
  chatService: {
    send(input) {
      return getDailyChatService()
        .then(service => service.send(input))
        .then(result => {
          lastCodexTurn = {
            status: 'ok',
            at: new Date().toISOString(),
            transport: result.transport || (DESKTOP_THREAD_ID ? 'desktop-direct' : 'sdk-thread'),
          };
          return result;
        })
        .catch(error => {
          lastCodexTurn = {
            status: 'error',
            at: new Date().toISOString(),
            code: error.code || null,
          };
          throw error;
        });
    },
  },
  speechSanitizer: sanitizeForSpeech,
  maxMessageChars: MAX_MESSAGE_CHARS,
  responseTimeoutMs: DESKTOP_THREAD_ID ? DESKTOP_RESPONSE_TIMEOUT_MS : 6500,
  timeoutMayComplete: Boolean(DESKTOP_THREAD_ID),
  pendingResponseStore: DESKTOP_THREAD_ID ? pendingResponseStore : null,
  continuousDialog: true,
  intentPrefixes: {
    RememberIntent: 'recuerda',
    WhatQuestionIntent: 'que',
    WhichQuestionIntent: 'cual',
    HowQuestionIntent: 'como',
    WhyQuestionIntent: 'por que',
    WhereQuestionIntent: 'donde',
    WhenQuestionIntent: 'cuando',
    WhoQuestionIntent: 'quien',
  },
  onProgressiveError: error => {
    console.warn('[codelexa] Progressive commentary skipped:', safeErrorMessage(error));
  },
  onProgressiveSent: () => {
    console.log('[codelexa] Progressive commentary sent.');
  },
  onError: error => {
    console.error('[codelexa] Daily chat failed:', safeErrorMessage(error));
  },
});
const ReadLastResponseIntentHandler = createReadLastResponseIntentHandler({
  pendingResponseStore,
  speechSanitizer: sanitizeForSpeech,
  continuousDialog: true,
});
const FallbackIntentHandler = createFallbackIntentHandler({ continuousDialog: true });

function buildHealthReport() {
  const now = new Date();
  const issues = [];
  if (!ALEXA_SKILL_ID) issues.push('skill_id_missing');
  if (ALLOWED_ALEXA_USERS.size === 0) issues.push('allowed_users_missing');
  if (WORKING_DIRECTORY) {
    try {
      if (!fs.statSync(WORKING_DIRECTORY).isDirectory()) {
        issues.push('working_directory_invalid');
      }
    } catch (error) {
      issues.push('working_directory_invalid');
    }
  }
  const authPath = path.join(CODEX_HOME, 'auth.json');
  let authStatus = 'unverified';
  try {
    authStatus = fs.statSync(authPath).isFile() ? 'present' : 'unverified';
  } catch (error) {
    // Codex can keep OAuth credentials in the OS keyring, so a missing
    // auth.json is not proof that the user is logged out.
    authStatus = 'unverified';
  }
  const configured = issues.length === 0;
  const operational = configured && lastCodexTurn.status === 'ok';

  return {
    service: 'codelexa',
    status: operational ? 'ok' : 'degraded',
    issues,
    version: APP_VERSION,
    timestamp: now.toISOString(),
    uptime_seconds: Math.round(process.uptime()),
    port: Number(PORT),
    host: HOST,
    daily_chat: {
      status: !configured ? 'misconfigured' : operational ? 'ready' : 'configured',
      auth: 'local-oauth',
      auth_status: authStatus,
      runtime_status: lastCodexTurn.status,
      transport: DESKTOP_THREAD_ID ? 'desktop-direct-with-queue-fallback' : 'sdk-thread',
      last_transport: lastCodexTurn.transport || null,
      last_turn_at: lastCodexTurn.at,
      session_store: CHAT_SESSIONS_PATH,
      working_directory: WORKING_DIRECTORY || null,
    },
  };
}

function buildPublicHealthReport() {
  const report = buildHealthReport();
  return {
    service: report.service,
    status: report.status,
    version: report.version,
    timestamp: report.timestamp,
    daily_chat: {
      status: report.daily_chat.status,
      runtime_status: report.daily_chat.runtime_status,
    },
  };
}

const LaunchRequestHandler = {
  canHandle(handlerInput) {
    return Alexa.getRequestType(handlerInput.requestEnvelope) === 'LaunchRequest';
  },
  handle(handlerInput) {
    const spanish = isSpanishLocale(handlerInput);
    return handlerInput.responseBuilder
      .speak(spanish
        ? 'Codex est\u00e1 listo. Decime lo que quieras.'
        : 'Codex is ready. Tell me anything.')
      .addElicitSlotDirective('message', createDailyChatDialogIntent())
      .withShouldEndSession(false)
      .getResponse();
  }
};

const HelpIntentHandler = {
  canHandle(handlerInput) {
    return Alexa.getRequestType(handlerInput.requestEnvelope) === 'IntentRequest'
      && Alexa.getIntentName(handlerInput.requestEnvelope) === 'AMAZON.HelpIntent';
  },
  handle(handlerInput) {
    const spanish = isSpanishLocale(handlerInput);
    const speakOutput = spanish
      ? 'Podés pedirle a Codex que hable de tu proyecto o explique un problema de código.'
      : 'You can ask Codex to discuss your project or explain a coding problem.';
    return handlerInput.responseBuilder
      .speak(speakOutput)
      .reprompt(spanish
        ? '¿Sobre qué querés hablar con Codex?'
        : 'What would you like to discuss with Codex?')
      .getResponse();
  }
};

const CancelAndStopIntentHandler = {
  canHandle(handlerInput) {
    return Alexa.getRequestType(handlerInput.requestEnvelope) === 'IntentRequest'
      && (Alexa.getIntentName(handlerInput.requestEnvelope) === 'AMAZON.CancelIntent'
        || Alexa.getIntentName(handlerInput.requestEnvelope) === 'AMAZON.StopIntent');
  },
  handle(handlerInput) {
    const spanish = isSpanishLocale(handlerInput);
    return handlerInput.responseBuilder
      .speak(spanish ? 'Adiós.' : 'Goodbye.')
      .withShouldEndSession(true)
      .getResponse();
  }
};

const SessionEndedRequestHandler = {
  canHandle(handlerInput) {
    return Alexa.getRequestType(handlerInput.requestEnvelope) === 'SessionEndedRequest';
  },
  handle(handlerInput) {
    return handlerInput.responseBuilder.getResponse();
  }
};

const IntentReflectorHandler = {
  canHandle(handlerInput) {
    return Alexa.getRequestType(handlerInput.requestEnvelope) === 'IntentRequest';
  },
  handle(handlerInput) {
    const intentName = Alexa.getIntentName(handlerInput.requestEnvelope);
    const speakOutput = `You just triggered ${intentName}.`;

    return handlerInput.responseBuilder
      .speak(speakOutput)
      .getResponse();
  }
};

const ErrorHandler = {
  canHandle() {
    return true;
  },
  handle(handlerInput, error) {
    console.error(`[codelexa] Error handled: ${safeErrorMessage(error)}`);
    const spanish = isSpanishLocale(handlerInput);
    const speakOutput = spanish
      ? 'Lo siento, tuve un problema. Intentá de nuevo.'
      : 'Sorry, I had trouble doing that. Please try again.';

    return handlerInput.responseBuilder
      .speak(speakOutput)
      .reprompt(spanish ? 'Intentá de nuevo.' : 'Please try again.')
      .getResponse();
  }
};

const skillBuilder = Alexa.SkillBuilders.custom()
  .withApiClient(new Alexa.DefaultApiClient());
if (ALEXA_SKILL_ID) {
  skillBuilder.withSkillId(ALEXA_SKILL_ID);
}
skillBuilder
  .addRequestHandlers(
    LaunchRequestHandler,
    DailyChatIntentHandler,
    ReadLastResponseIntentHandler,
    FallbackIntentHandler,
    HelpIntentHandler,
    CancelAndStopIntentHandler,
    SessionEndedRequestHandler,
    IntentReflectorHandler
  )
  .addErrorHandlers(ErrorHandler);

const skill = skillBuilder.create();
const app = createAlexaApp({
  skill,
  verifyRequest: verifyAlexaRequest,
  skillId: ALEXA_SKILL_ID,
  allowedUserIds: ALLOWED_ALEXA_USERS,
});

app.get('/alexa/health', (req, res) => {
  try {
    res.json(buildPublicHealthReport());
  } catch (err) {
    console.error('[codelexa] Failed to build health report', err);
    res.status(500).json({ status: 'error' });
  }
});

function startServer() {
  const instanceLock = new SingleInstanceLock(INSTANCE_LOCK_PATH);
  try {
    instanceLock.acquire();
  } catch (error) {
    console.error(`[codelexa] Worker startup failed: ${safeErrorMessage(error)}`);
    process.exitCode = 1;
    return null;
  }

  let shuttingDown = false;
  const server = app.listen(PORT, HOST, () => {
    console.log(`[codelexa] Alexa endpoint listening on ${HOST}:${PORT}`);
  });
  server.once('error', error => {
    instanceLock.release();
    console.error(`[codelexa] Alexa endpoint failed: ${safeErrorMessage(error)}`);
    process.exitCode = 1;
  });

  const shutdown = signal => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close(error => {
      instanceLock.release();
      if (error) {
        console.error(`[codelexa] Shutdown after ${signal} failed: ${safeErrorMessage(error)}`);
        process.exitCode = 1;
      }
    });
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('exit', () => instanceLock.release());
  return server;
}

if (require.main === module) {
  startServer();
}

module.exports = {
  ALEXA_SKILL_ID,
  app,
  skill,
  buildHealthReport,
  buildPublicHealthReport,
  getDailyChatService,
  sanitizeForSpeech,
  startServer,
};


