#!/usr/bin/env node
'use strict';

require('dotenv').config({ quiet: true });
const crypto = require('node:crypto');
const Alexa = require('ask-sdk-core');
const { createAlexaApp } = require('./app');
const { verifyAlexaRequest } = require('./signatureVerifier');
const {
  addContinuousChatDirective,
  createProgressiveAnswerChunker,
  createProgressiveCommentarySender,
  removeSpokenAnswerPrefix,
} = require('./dailyChatHandler');
const { CloudRelayChatService, delay } = require('./relayChatService');
const { createFastCloudChatService } = require('./fastCloudChat');
const { createSqliteRelayStore } = require('./sqliteRelayStore');
const { deriveAuthToken } = require('./relayCrypto');
const { normalizeStringSet, safeErrorMessage } = require('./security');
const { normalizeVoiceCommand, unwrapNaturalCodexRequest } = require('./voiceInput');
const pkg = require('../package.json');

const PORT = parsePort(process.env.PORT || process.env.CODELEXA_PORT || 3000);
const HOST = String(process.env.CODELEXA_HOST || '').trim() || '0.0.0.0';
const ALEXA_SKILL_ID = String(process.env.ALEXA_SKILL_ID || '').trim();
const ALLOWED_ALEXA_USERS = normalizeStringSet(process.env.CODELEXA_ALLOWED_ALEXA_USERS);
const RELAY_SECRET = String(process.env.CODELEXA_RELAY_SECRET || '').trim();
const RELAY_AUTH_TOKEN = RELAY_SECRET.length >= 32 ? deriveAuthToken(RELAY_SECRET) : '';
const WAKE_DEVICE_NAME = String(process.env.CODELEXA_WAKE_DEVICE_NAME || '').trim() || 'my computer';
const RESPONSE_TIMEOUT_MS = parsePositiveInteger(
  process.env.CODELEXA_RESPONSE_TIMEOUT_MS || 6200,
  'CODELEXA_RESPONSE_TIMEOUT_MS'
);
const MAX_MESSAGE_CHARS = 4000;
const MAX_SPEECH_CHARS = 700;
const PENDING_STATUS_WAIT_MS = 150;
const DIRECT_PENDING_STATUS_WAIT_MS = 800;
const APP_VERSION = pkg.version || '0.0.0';

let relayStore = null;
let relayChatService = null;
let fastCloudChatService = null;
const verifiedRequestEvidence = new Map();

function parsePort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  return port;
}

function parsePositiveInteger(value, name) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(name + ' must be a positive integer');
  }
  return parsed;
}

function validateCloudConfiguration() {
  const missing = [];
  if (!ALEXA_SKILL_ID) missing.push('ALEXA_SKILL_ID');
  if (ALLOWED_ALEXA_USERS.size === 0) missing.push('CODELEXA_ALLOWED_ALEXA_USERS');
  if (RELAY_SECRET.length < 32) missing.push('CODELEXA_RELAY_SECRET (minimum 32 characters)');
  if (missing.length) {
    throw new Error('Missing Codelexa Cloud configuration: ' + missing.join(', '));
  }
}

function sanitizeForSpeech(text) {
  let cleaned = String(text || '')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi, '[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, 'Bearer [redacted]')
    .replace(/\b(?:ghp_|github_pat_|gsk_|sk-|xox[baprs]-|AKIA|AIza)[A-Za-z0-9_./+=:-]{10,}/g, '[redacted]')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/__(.*?)__/g, '$1')
    .replace(/\x60+/g, '')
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
    cleaned = cleaned.slice(0, MAX_SPEECH_CHARS - 1) + 'â€¦';
  }
  return cleaned;
}

function isSpanishLocale(handlerInput) {
  const locale = handlerInput?.requestEnvelope?.request?.locale;
  return typeof locale === 'string' && locale.toLowerCase().startsWith('es-');
}

function getUserId(handlerInput) {
  const userId = handlerInput?.requestEnvelope?.context?.System?.user?.userId;
  if (!userId) throw new Error('Alexa user id is unavailable');
  return userId;
}
const PENDING_RECOVERY_PHRASES = new Set([
  'ya',
  'listo',
  'ya esta',
  'ya termino',
  'termino',
  'terminaste',
  'terminaste ya',
  'ya respondio',
  'ya respondio codex',
  'que dijo',
  'que dijo codex',
  'que respondio',
  'que respondio codex',
  'codex respondio',
  'respondio codex',
  'cual fue la respuesta',
  'decime la respuesta',
  'dime la respuesta',
  'lee la respuesta',
  'leeme la respuesta',
  'como va',
  'como vas',
  'estado',
]);
const SESSION_PENDING_JOB_KEY = 'codelexaPendingJobId';
const SESSION_FAST_HISTORY_KEY = 'codelexaFastHistory';
const SESSION_LAST_BACKEND_KEY = 'codelexaLastBackend';
const SESSION_RECOVERY_PHRASES = new Set([
  ...PENDING_RECOVERY_PHRASES,
  'dale',
  'ok',
  'okay',
  'segui',
]);

function isPendingRecoveryPhrase(value) {
  return PENDING_RECOVERY_PHRASES.has(normalizeVoiceCommand(value));
}

function isSessionRecoveryPhrase(value) {
  return SESSION_RECOVERY_PHRASES.has(normalizeVoiceCommand(value));
}

function getSessionAttributes(handlerInput) {
  try {
    const attributes = handlerInput?.attributesManager?.getSessionAttributes?.();
    if (attributes && typeof attributes === 'object') return attributes;
  } catch {}
  const attributes = handlerInput?.requestEnvelope?.session?.attributes;
  return attributes && typeof attributes === 'object' ? attributes : {};
}

function writeSessionAttributes(handlerInput, attributes) {
  try {
    handlerInput?.attributesManager?.setSessionAttributes?.(attributes);
  } catch {}
  if (handlerInput?.requestEnvelope?.session) {
    handlerInput.requestEnvelope.session.attributes = attributes;
  }
}

function getFastHistory(handlerInput) {
  const history = getSessionAttributes(handlerInput)[SESSION_FAST_HISTORY_KEY];
  if (!Array.isArray(history)) return [];
  return history
    .filter(item => item && (item.role === 'user' || item.role === 'assistant'))
    .map(item => ({
      role: item.role,
      text: String(item.text || '').trim().slice(0, 600),
    }))
    .filter(item => item.text)
    .slice(-6);
}

function appendFastHistory(handlerInput, userText, assistantText) {
  const attributes = { ...getSessionAttributes(handlerInput) };
  const history = getFastHistory(handlerInput);
  history.push(
    { role: 'user', text: String(userText || '').trim().slice(0, 600) },
    { role: 'assistant', text: String(assistantText || '').trim().slice(0, 600) }
  );
  attributes[SESSION_FAST_HISTORY_KEY] = history.filter(item => item.text).slice(-6);
  writeSessionAttributes(handlerInput, attributes);
}

function getSessionPendingJobId(handlerInput) {
  return String(getSessionAttributes(handlerInput)[SESSION_PENDING_JOB_KEY] || '').trim();
}

function getSessionLastBackend(handlerInput) {
  const value = String(getSessionAttributes(handlerInput)[SESSION_LAST_BACKEND_KEY] || '').trim();
  return value === 'fast' || value === 'codex' ? value : '';
}

function setSessionLastBackend(handlerInput, backend) {
  const attributes = { ...getSessionAttributes(handlerInput) };
  const value = backend === 'fast' || backend === 'codex' ? backend : '';
  if (value) attributes[SESSION_LAST_BACKEND_KEY] = value;
  else delete attributes[SESSION_LAST_BACKEND_KEY];
  writeSessionAttributes(handlerInput, attributes);
}

function isContextualFollowUp(value) {
  const normalized = normalizeVoiceCommand(value);
  if (!normalized || normalized.length > 80) return false;
  return /^(?:segui(?: con eso)?|continua(?: con eso)?|dale|ok|okay|bueno|entonces|por que|porque|explica(?:lo)? mejor|que mas|y despues|y ahora|hace eso|haz eso)$/.test(normalized);
}

function shouldForceCodexRoute(value, intentName = '') {
  const normalized = normalizeVoiceCommand(value);
  if (String(intentName || '') === 'RememberIntent') return true;
  if (!normalized) return false;
  if (/\bcodex\b/.test(normalized)) return true;
  if (/^(?:busca|buscame|averigua|investiga)\b/.test(normalized)) return true;
  const action = /\b(?:abri|abre|cerra|cierra|hace|haz|ejecuta|corre|escribi|escribe|modifica|cambia|edita|borra|elimina|crea|descarga|instala|desinstala|mostrame|muestra|revisa|verifica|mira|observa)\b/;
  const target = /\b(?:pc|computadora|chrome|navegador|browser|pantalla|escritorio|desktop|archivo|archivos|carpeta|terminal|powershell|cmd|codigo|proyecto|app|aplicacion|spotify|programa|ventana)\b/;
  return action.test(normalized) && target.test(normalized);
}

async function resolveDirectPendingJob(handlerInput, userId, store = relayStore) {
  const pinnedId = getSessionPendingJobId(handlerInput);
  if (pinnedId) {
    const job = await store.getJob(pinnedId);
    if (!job || (job.userIdHash && job.userIdHash !== hashRelayUserId(userId))) {
      clearSessionPendingJobId(handlerInput, pinnedId);
      return { job: null, hadPin: true };
    }
    return { job, hadPin: true };
  }

  const job = await store.getLastJob(userId);
  if (!job || (job.userIdHash && job.userIdHash !== hashRelayUserId(userId))) {
    return { job: null, hadPin: false };
  }
  setSessionPendingJobId(handlerInput, job.id);
  return { job, hadPin: false };
}

function setSessionPendingJobId(handlerInput, jobId) {
  const attributes = { ...getSessionAttributes(handlerInput) };
  const normalizedJobId = String(jobId || '').trim();
  if (normalizedJobId) attributes[SESSION_PENDING_JOB_KEY] = normalizedJobId;
  else delete attributes[SESSION_PENDING_JOB_KEY];
  writeSessionAttributes(handlerInput, attributes);
}

function clearSessionPendingJobId(handlerInput, expectedJobId = '') {
  const attributes = { ...getSessionAttributes(handlerInput) };
  const current = String(attributes[SESSION_PENDING_JOB_KEY] || '').trim();
  const expected = String(expectedJobId || '').trim();
  if (!current || (expected && current !== expected)) return;
  delete attributes[SESSION_PENDING_JOB_KEY];
  writeSessionAttributes(handlerInput, attributes);
}

function hashRelayUserId(userId) {
  return crypto.createHash('sha256').update(String(userId)).digest('hex');
}

async function getSessionPendingJob(handlerInput, userId) {
  const attributes = getSessionAttributes(handlerInput);
  const jobId = String(attributes[SESSION_PENDING_JOB_KEY] || '').trim();
  if (!jobId) return null;
  const job = await relayStore.getJob(jobId);
  if (!job || (job.userIdHash && job.userIdHash !== hashRelayUserId(userId))) {
    clearSessionPendingJobId(handlerInput, jobId);
    return null;
  }
  return job;
}

async function waitForJobSettlement(store, userId, initialJob, {
  waitMs = 0,
  pollMs = 75,
} = {}) {
  let job = initialJob;
  const activeStatuses = new Set(['queued', 'leased', 'started', 'processing']);
  const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
  while (job && activeStatuses.has(job.status) && Date.now() < deadline) {
    await delay(Math.min(Math.max(25, Number(pollMs) || 200), Math.max(1, deadline - Date.now())));
    const refreshed = typeof store.getJob === 'function'
      ? await store.getJob(job.id)
      : await store.getLastJob(userId);
    if (!refreshed || refreshed.id !== job.id) return null;
    if (refreshed.userIdHash && refreshed.userIdHash !== hashRelayUserId(userId)) return null;
    job = refreshed;
  }
  return job;
}

async function respondWithPendingJob(handlerInput, {
  allowMissing = true,
  waitForCompletionMs = PENDING_STATUS_WAIT_MS,
  initialJob = null,
  lookupLastJob = true,
  includeCommentary = true,
} = {}) {
  const spanish = isSpanishLocale(handlerInput);
  const userId = getUserId(handlerInput);
  let job = initialJob;
  if (!job && lookupLastJob) job = await relayStore.getLastJob(userId);
  if (job && ['queued', 'leased', 'started', 'processing'].includes(job.status) && waitForCompletionMs > 0) {
    job = await waitForJobSettlement(relayStore, userId, job, { waitMs: waitForCompletionMs });
  }

  if (!job) {
    clearSessionPendingJobId(handlerInput);
    return addContinuousChatDirective(handlerInput.responseBuilder
      .speak(allowMissing
        ? (spanish ? 'No tengo nada pendiente. Decime lo que quieras.' : 'There is nothing pending. Tell me anything.')
        : (spanish ? 'Ese trabajo ya no estÃ¡ pendiente. Decime lo que quieras.' : 'That task is no longer pending. Tell me anything.')))
      .getResponse();
  }

  setSessionLastBackend(handlerInput, 'codex');

  if (job.status === 'queued') {
    const online = await relayStore.isAgentOnline();
    const speech = online
      ? (spanish
          ? 'La tarea estÃ¡ en cola y Codex todavÃ­a no la empezÃ³.'
          : 'The task is queued and Codex has not started it yet.')
      : (spanish
          ? 'La tarea estÃ¡ esperando que tu PC se conecte. Para encenderla decÃ­: Alexa, enciende ' + WAKE_DEVICE_NAME + '.'
          : 'The task is waiting for your PC. Say: Alexa, turn on ' + WAKE_DEVICE_NAME + '.');
    return addContinuousChatDirective(handlerInput.responseBuilder.speak(speech)).getResponse();
  }

  if (job.status === 'leased' || job.status === 'started' || job.status === 'processing') {
    let latestCommentary = '';
    if (includeCommentary) {
      try {
        const events = typeof relayStore.getProgressiveEvents === 'function'
          ? await relayStore.getProgressiveEvents(job.id, 0)
          : (await relayStore.getCommentary(job.id, 0)).map(text => ({ kind: 'commentary', text }));
        const event = [...events].reverse().find(item => item?.kind === 'commentary' && String(item?.text || '').trim());
        latestCommentary = sanitizeForSpeech(event?.text || '');
      } catch {}
    }
    const speech = latestCommentary
      ? latestCommentary
      : (spanish
          ? 'Todavia estoy trabajando en eso. Decime ya esta para revisar.'
          : 'I am still working on it. Ask if it is done to check again.');
    return addContinuousChatDirective(handlerInput.responseBuilder.speak(speech)).getResponse();
  }

  await relayStore.clearLastJob(userId, job.id);
  clearSessionPendingJobId(handlerInput, job.id);
  if (job.status === 'uncertain') {
    return addContinuousChatDirective(handlerInput.responseBuilder
      .speak(spanish
        ? 'Codex empezÃ³ esa tarea, pero perdÃ­ la confirmaciÃ³n final. No la voy a repetir automÃ¡ticamente para evitar duplicar cambios. RevisÃ¡ el hilo de Codex Desktop.'
        : 'Codex started that task, but I lost the final confirmation. I will not repeat it automatically to avoid duplicate changes. Check the Codex Desktop thread.'))
      .getResponse();
  }
  if (job.status === 'failed') {
    return addContinuousChatDirective(handlerInput.responseBuilder
      .speak(spanish
        ? 'Codex no pudo terminar esa tarea. IntentÃ¡ de nuevo.'
        : 'Codex could not finish that task. Please try again.'))
      .getResponse();
  }

  const speech = sanitizeForSpeech(job.response);
  return addContinuousChatDirective(handlerInput.responseBuilder
    .speak(speech || (spanish
      ? 'Codex terminÃ³, pero no devolviÃ³ texto para leer.'
      : 'Codex finished, but there was no text to read.')))
    .getResponse();
}

function cacheVerifiedRequest({ metadata, rawBody, headers }) {
  const requestId = metadata?.requestId;
  if (!requestId) return;
  const evidence = {
    requestId,
    rawBody: String(rawBody || ''),
    signature: String(headers?.['signature-256'] || headers?.signature || ''),
    signatureCertChainUrl: String(headers?.signaturecertchainurl || ''),
  };
  verifiedRequestEvidence.set(requestId, evidence);
  const timer = setTimeout(() => verifiedRequestEvidence.delete(requestId), 30_000);
  timer.unref?.();
}

const INTENT_PREFIXES = {
  RememberIntent: 'recuerda',
  WhatQuestionIntent: 'que',
  WhichQuestionIntent: 'cual',
  HowQuestionIntent: 'como',
  WhyQuestionIntent: 'por que',
  WhereQuestionIntent: 'donde',
  WhenQuestionIntent: 'cuando',
  WhoQuestionIntent: 'quien',
};

const LaunchRequestHandler = {
  canHandle(handlerInput) {
    return Alexa.getRequestType(handlerInput.requestEnvelope) === 'LaunchRequest';
  },
  async handle(handlerInput) {
    const spanish = isSpanishLocale(handlerInput);
    const speech = spanish ? 'Estoy listo. Decime lo que quieras.' : 'I am ready. Tell me anything.';
    return addContinuousChatDirective(handlerInput.responseBuilder.speak(speech)).getResponse();
  },
};

const DailyChatIntentHandler = {
  canHandle(handlerInput) {
    if (Alexa.getRequestType(handlerInput.requestEnvelope) !== 'IntentRequest') return false;
    const intentName = Alexa.getIntentName(handlerInput.requestEnvelope);
    return intentName === 'DailyChatIntent'
      || Object.prototype.hasOwnProperty.call(INTENT_PREFIXES, intentName);
  },

  async handle(handlerInput) {
    const spanish = isSpanishLocale(handlerInput);
    const intentName = Alexa.getIntentName(handlerInput.requestEnvelope);
    const message = Alexa.getSlotValue(handlerInput.requestEnvelope, 'message');
    if (!message || !String(message).trim()) {
      return addContinuousChatDirective(handlerInput.responseBuilder
        .speak(spanish ? 'Decime lo que quieras.' : 'Tell me anything.'))
        .getResponse();
    }

    const rawMessage = String(message).trim();
    const prefix = String(INTENT_PREFIXES[intentName] || '').trim();
    const normalizedMessage = unwrapNaturalCodexRequest(prefix
      ? prefix + ' ' + rawMessage
      : rawMessage);
    if (normalizedMessage.length > MAX_MESSAGE_CHARS) {
      return addContinuousChatDirective(handlerInput.responseBuilder
        .speak(spanish
          ? 'El mensaje es demasiado largo. Resumilo y probÃ¡ de nuevo.'
          : 'That message is too long. Please shorten it and try again.'))
        .getResponse();
    }

    const userId = getUserId(handlerInput);
    const requestId = handlerInput?.requestEnvelope?.request?.requestId;

    if (isPendingRecoveryPhrase(normalizedMessage)) {
      const { job: recoveryJob } = await resolveDirectPendingJob(handlerInput, userId);
      verifiedRequestEvidence.delete(requestId);
      console.log('[codelexa-cloud] Alexa route: direct pending status.');
      return respondWithPendingJob(handlerInput, {
        allowMissing: true,
        initialJob: recoveryJob,
        lookupLastJob: false,
        waitForCompletionMs: DIRECT_PENDING_STATUS_WAIT_MS,
        includeCommentary: false,
      });
    }

    const sessionRecoveryJob = isSessionRecoveryPhrase(normalizedMessage)
      ? await getSessionPendingJob(handlerInput, userId)
      : null;
    if (sessionRecoveryJob) {
      verifiedRequestEvidence.delete(requestId);
      console.log('[codelexa-cloud] Alexa route: session pending recovery.');
      return respondWithPendingJob(handlerInput, {
        allowMissing: false,
        initialJob: sessionRecoveryJob,
      });
    }

    const forceCodex = shouldForceCodexRoute(rawMessage, intentName)
      || (getSessionLastBackend(handlerInput) === 'codex' && isContextualFollowUp(rawMessage));

    if (!forceCodex && fastCloudChatService?.isConfigured()) {
      try {
        const fastResult = await fastCloudChatService.answer({
          message: normalizedMessage,
          locale: handlerInput?.requestEnvelope?.request?.locale,
          history: getFastHistory(handlerInput),
        });

        if (fastResult?.route === 'pending') {
          const recoveryJob = await getSessionPendingJob(handlerInput, userId);
          verifiedRequestEvidence.delete(requestId);
          console.log('[codelexa-cloud] Alexa route: fast pending status.');
          return respondWithPendingJob(handlerInput, {
            allowMissing: true,
            initialJob: recoveryJob,
            lookupLastJob: false,
            waitForCompletionMs: DIRECT_PENDING_STATUS_WAIT_MS,
            includeCommentary: false,
          });
        }

        if (fastResult?.route === 'fast') {
          const speech = sanitizeForSpeech(fastResult.response);
          if (speech) {
            verifiedRequestEvidence.delete(requestId);
            appendFastHistory(handlerInput, normalizedMessage, fastResult.response);
            setSessionLastBackend(handlerInput, 'fast');
            console.log('[codelexa-cloud] Alexa route: fast cloud response via ' + fastResult.provider + '.');
            return addContinuousChatDirective(handlerInput.responseBuilder.speak(speech)).getResponse();
          }
        }

        if (fastResult?.route === 'unavailable') {
          verifiedRequestEvidence.delete(requestId);
          console.warn('[codelexa-cloud] Fast cloud providers unavailable.');
          const speech = spanish
            ? 'El modo rapido no esta disponible ahora. Intenta de nuevo en un momento.'
            : 'Fast mode is unavailable right now. Please try again in a moment.';
          return addContinuousChatDirective(handlerInput.responseBuilder.speak(speech)).getResponse();
        }

        if (fastResult?.route === 'codex' && fastResult.provider) {
          console.log('[codelexa-cloud] Alexa route: fast router delegated to Codex.');
        }
      } catch (error) {
        console.warn('[codelexa-cloud] Fast router unavailable; falling back to Codex:', safeErrorMessage(error));
      }
    }

    setSessionLastBackend(handlerInput, 'codex');
    console.log('[codelexa-cloud] Alexa route: Codex turn.');
    const progressive = createProgressiveCommentarySender(handlerInput, {
      speechSanitizer: sanitizeForSpeech,
      maxResponses: 5,
      maxSpeechChars: 500,
      expiresAt: Date.now() + Math.max(0, RESPONSE_TIMEOUT_MS - 350),
      onError: error => console.warn('[codelexa-cloud] Progressive speech skipped:', safeErrorMessage(error)),
      onSent: () => console.log('[codelexa-cloud] Progressive speech sent.'),
    });
    let commentaryProgressiveSent = 0;
    let latestCommentarySpeech = '';
    let lastSpokenCommentary = '';
    const answerChunker = createProgressiveAnswerChunker({
      send: text => progressive.send(text),
      minChunkChars: 18,
      maxChunkChars: 220,
    });

    let operation;
    try {
      const evidence = verifiedRequestEvidence.get(requestId);
      verifiedRequestEvidence.delete(requestId);
      operation = relayChatService.send({
        userId,
        message: normalizedMessage,
        evidence,
        onJobCreated: jobId => setSessionPendingJobId(handlerInput, jobId),
        onCommentary: async text => {
          const normalizedCommentary = sanitizeForSpeech(text);
          if (normalizedCommentary) latestCommentarySpeech = normalizedCommentary;
          if (commentaryProgressiveSent >= 2) return false;
          const sent = await progressive.send(text);
          if (sent) {
            commentaryProgressiveSent += 1;
            lastSpokenCommentary = normalizedCommentary;
          }
          return sent;
        },
        onAnswerDelta: delta => answerChunker.push(delta),
      });

      const result = await Promise.race([
        operation,
        timeoutAfter(RESPONSE_TIMEOUT_MS),
      ]);
      await answerChunker.settle();
      await relayStore.clearLastJob(userId, result.jobId);
      clearSessionPendingJobId(handlerInput, result.jobId);
      const remainingResponse = removeSpokenAnswerPrefix(
        result.response,
        answerChunker.getSpokenPrefix()
      );
      let speech = sanitizeForSpeech(remainingResponse);
      if (!speech && answerChunker.getSpokenPrefix()) {
        speech = spanish ? 'Â¿QuÃ© mÃ¡s?' : 'What else?';
      }
      if (!speech) throw new Error('Codex returned an empty response');
      return addContinuousChatDirective(handlerInput.responseBuilder.speak(speech)).getResponse();
    } catch (error) {
      if (error.code === 'CODELEXA_AGENT_OFFLINE') {
        const speech = spanish
          ? 'Tu PC estÃ¡ apagada o desconectada. Para usar Codex decÃ­: Alexa, enciende ' + WAKE_DEVICE_NAME + '. Cuando arranque, pedime la tarea de nuevo.'
          : 'Your PC is offline. Say: Alexa, turn on ' + WAKE_DEVICE_NAME + '. When it starts, ask me for the task again.';
        return addContinuousChatDirective(handlerInput.responseBuilder.speak(speech)).getResponse();
      }

      if (error.code === 'CODELEXA_CLOUD_RESPONSE_TIMEOUT') {
        const speech = latestCommentarySpeech && latestCommentarySpeech !== lastSpokenCommentary
          ? latestCommentarySpeech
          : (spanish
              ? 'Todavia estoy trabajando en eso. Decime ya esta para revisar.'
              : 'I am still working on it. Ask if it is done to check again.');
        return addContinuousChatDirective(handlerInput.responseBuilder.speak(speech)).getResponse();
      }

      console.error('[codelexa-cloud] Daily chat failed:', safeErrorMessage(error));
      const speech = spanish
        ? 'No pude completar esa tarea ahora. IntentÃ¡ de nuevo en un momento.'
        : 'I could not complete that task right now. Please try again in a moment.';
      return addContinuousChatDirective(handlerInput.responseBuilder.speak(speech)).getResponse();
    } finally {
      progressive.stop();
      operation?.catch(() => undefined);
    }
  },
};

const ReadLastResponseIntentHandler = {
  canHandle(handlerInput) {
    return Alexa.getRequestType(handlerInput.requestEnvelope) === 'IntentRequest'
      && Alexa.getIntentName(handlerInput.requestEnvelope) === 'ReadLastResponseIntent';
  },
  async handle(handlerInput) {
    return respondWithPendingJob(handlerInput, { allowMissing: true });
  },
};
const HelpIntentHandler = {
  canHandle(handlerInput) {
    return Alexa.getRequestType(handlerInput.requestEnvelope) === 'IntentRequest'
      && Alexa.getIntentName(handlerInput.requestEnvelope) === 'AMAZON.HelpIntent';
  },
  handle(handlerInput) {
    return addContinuousChatDirective(handlerInput.responseBuilder
      .speak(isSpanishLocale(handlerInput)
        ? 'Podes preguntarme cosas normalmente aunque tu PC este apagada. Para usar aplicaciones, archivos o el navegador, necesito que la PC este conectada.'
        : 'You can ask normal questions even while your PC is offline. To use apps, files, or the browser, the PC needs to be connected.'))
      .getResponse();
  },
};

const CancelAndStopIntentHandler = {
  canHandle(handlerInput) {
    return Alexa.getRequestType(handlerInput.requestEnvelope) === 'IntentRequest'
      && (Alexa.getIntentName(handlerInput.requestEnvelope) === 'AMAZON.CancelIntent'
        || Alexa.getIntentName(handlerInput.requestEnvelope) === 'AMAZON.StopIntent');
  },
  handle(handlerInput) {
    return handlerInput.responseBuilder
      .speak(isSpanishLocale(handlerInput) ? 'AdiÃ³s.' : 'Goodbye.')
      .withShouldEndSession(true)
      .getResponse();
  },
};

const SessionEndedRequestHandler = {
  canHandle(handlerInput) {
    return Alexa.getRequestType(handlerInput.requestEnvelope) === 'SessionEndedRequest';
  },
  handle(handlerInput) {
    return handlerInput.responseBuilder.getResponse();
  },
};

const FallbackIntentHandler = {
  canHandle(handlerInput) {
    return Alexa.getRequestType(handlerInput.requestEnvelope) === 'IntentRequest'
      && Alexa.getIntentName(handlerInput.requestEnvelope) === 'AMAZON.FallbackIntent';
  },
  handle(handlerInput) {
    return addContinuousChatDirective(handlerInput.responseBuilder
      .speak(isSpanishLocale(handlerInput)
        ? 'No pude capturar esa frase. Decimela de nuevo.'
        : 'I could not capture that phrase. Say it again.'))
      .getResponse();
  },
};

const ErrorHandler = {
  canHandle() { return true; },
  handle(handlerInput, error) {
    console.error('[codelexa-cloud] Alexa handler error:', safeErrorMessage(error));
    return handlerInput.responseBuilder
      .speak(isSpanishLocale(handlerInput)
        ? 'Lo siento, tuve un problema. IntentÃ¡ de nuevo.'
        : 'Sorry, I had trouble doing that. Please try again.')
      .withShouldEndSession(false)
      .getResponse();
  },
};

const skillBuilder = Alexa.SkillBuilders.custom().withApiClient(new Alexa.DefaultApiClient());
if (ALEXA_SKILL_ID) skillBuilder.withSkillId(ALEXA_SKILL_ID);
const skill = skillBuilder
  .addRequestHandlers(
    LaunchRequestHandler,
    DailyChatIntentHandler,
    FallbackIntentHandler,
    HelpIntentHandler,
    CancelAndStopIntentHandler,
    SessionEndedRequestHandler
  )
  .addErrorHandlers(ErrorHandler)
  .create();

const app = createAlexaApp({
  skill,
  verifyRequest: verifyAlexaRequest,
  skillId: ALEXA_SKILL_ID,
  allowedUserIds: ALLOWED_ALEXA_USERS,
  onVerifiedRequest: cacheVerifiedRequest,
});

function relayAuthorized(req) {
  const header = String(req.headers?.authorization || '');
  const expected = 'Bearer ' + RELAY_AUTH_TOKEN;
  const actualBuffer = Buffer.from(header);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length
    && crypto.timingSafeEqual(actualBuffer, expectedBuffer);
}

function requireRelayAuth(req, res, next) {
  if (!relayAuthorized(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  return next();
}

app.get('/health', async (req, res) => {
  try {
    res.json({
      service: 'codelexa-cloud',
      status: relayStore ? 'ok' : 'starting',
      version: APP_VERSION,
      timestamp: new Date().toISOString(),
    });
  } catch {
    res.status(503).json({ service: 'codelexa-cloud', status: 'degraded' });
  }
});

app.get('/alexa/health', async (req, res) => {
  try {
    res.json({
      service: 'codelexa-cloud',
      status: relayStore ? 'ok' : 'starting',
      version: APP_VERSION,
      timestamp: new Date().toISOString(),
    });
  } catch {
    res.status(503).json({ service: 'codelexa-cloud', status: 'degraded' });
  }
});

app.post('/relay/heartbeat', requireRelayAuth, async (req, res) => {
  await relayStore.setAgentOnline({
    agentId: String(req.body?.agentId || '').slice(0, 128),
    agentInstanceId: String(req.body?.agentInstanceId || '').slice(0, 128),
    version: String(req.body?.version || '').slice(0, 32),
  });
  res.json({ ok: true });
});

app.post('/relay/jobs/next', requireRelayAuth, async (req, res) => {
  const requested = Number(req.body?.waitMs || 20_000);
  const waitMs = Math.max(0, Math.min(Number.isFinite(requested) ? requested : 20_000, 25_000));
  const agentInstanceId = String(req.body?.agentInstanceId || '').trim().slice(0, 128);
  if (!agentInstanceId) return res.status(400).json({ error: 'agentInstanceId is required' });
  const deadline = Date.now() + waitMs;

  do {
    const job = await relayStore.claimJob({ ownerId: agentInstanceId });
    if (job) return res.json(job);
    if (Date.now() >= deadline) break;
    await delay(75);
  } while (true);

  return res.status(204).end();
});

app.post('/relay/jobs/:jobId/started', requireRelayAuth, async (req, res) => {
  const job = await relayStore.getJob(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const leaseToken = String(req.body?.leaseToken || '').trim();
  const agentInstanceId = String(req.body?.agentInstanceId || '').trim().slice(0, 128);
  if (!leaseToken) return res.status(400).json({ error: 'leaseToken is required' });
  const accepted = await relayStore.markStarted(req.params.jobId, leaseToken, { ownerId: agentInstanceId });
  if (!accepted) return res.status(409).json({ error: 'Stale or invalid job lease' });
  return res.json({ ok: true });
});

app.post('/relay/jobs/:jobId/commentary', requireRelayAuth, async (req, res) => {
  const leaseToken = String(req.body?.leaseToken || '').trim();
  const text = String(req.body?.text || '').slice(0, 4000);
  const kind = req.body?.kind === 'answer_delta' ? 'answer_delta' : 'commentary';
  if (!leaseToken) return res.status(400).json({ error: 'leaseToken is required' });
  if (!text.trim()) return res.status(400).json({ error: 'Progressive text is required' });
  const job = await relayStore.getJob(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const accepted = typeof relayStore.appendProgressiveEvent === 'function'
    ? await relayStore.appendProgressiveEvent(req.params.jobId, { kind, text }, { leaseToken })
    : await relayStore.appendCommentary(req.params.jobId, text, { leaseToken });
  if (!accepted) return res.status(409).json({ error: 'Stale or terminal job lease' });
  return res.json({ ok: true });
});

app.post('/relay/jobs/:jobId/answer-delta', requireRelayAuth, async (req, res) => {
  const leaseToken = String(req.body?.leaseToken || '').trim();
  const text = String(req.body?.text || '').slice(0, 4000);
  if (!leaseToken) return res.status(400).json({ error: 'leaseToken is required' });
  if (!text) return res.status(400).json({ error: 'Answer delta text is required' });
  const job = await relayStore.getJob(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (typeof relayStore.appendProgressiveEvent !== 'function') {
    return res.status(501).json({ error: 'Answer streaming is unsupported' });
  }
  const accepted = await relayStore.appendProgressiveEvent(
    req.params.jobId,
    { kind: 'answer_delta', text },
    { leaseToken }
  );
  if (!accepted) return res.status(409).json({ error: 'Stale or terminal job lease' });
  return res.json({ ok: true });
});
app.post('/relay/jobs/:jobId/result', requireRelayAuth, async (req, res) => {
  const job = await relayStore.getJob(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const leaseToken = String(req.body?.leaseToken || '').trim();
  const response = String(req.body?.response || '').slice(0, 60_000);
  if (!leaseToken) return res.status(400).json({ error: 'leaseToken is required' });
  if (!response.trim()) return res.status(400).json({ error: 'Response is required' });
  const accepted = await relayStore.completeJob(req.params.jobId, {
    response,
    transport: String(req.body?.transport || '').slice(0, 64),
    leaseToken,
  });
  if (!accepted) return res.status(409).json({ error: 'Stale or terminal job lease' });
  return res.json({ ok: true });
});

app.post('/relay/jobs/:jobId/fail', requireRelayAuth, async (req, res) => {
  const job = await relayStore.getJob(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const leaseToken = String(req.body?.leaseToken || '').trim();
  if (!leaseToken) return res.status(400).json({ error: 'leaseToken is required' });
  const error = new Error(String(req.body?.message || 'Local Codex agent failed').slice(0, 4000));
  error.code = String(req.body?.code || '').slice(0, 128);
  const accepted = await relayStore.failJob(req.params.jobId, error, { leaseToken });
  if (!accepted) return res.status(409).json({ error: 'Stale or terminal job lease' });
  return res.json({ ok: true });
});

function timeoutAfter(ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new Error('Alexa cloud response window expired');
      error.code = 'CODELEXA_CLOUD_RESPONSE_TIMEOUT';
      reject(error);
    }, ms);
    timer.unref?.();
  });
}

async function startCloudServer({ store, chatService, fastChatService, listen = true } = {}) {
  validateCloudConfiguration();
  relayStore = store || createSqliteRelayStore({ secret: RELAY_SECRET });
  relayChatService = chatService || new CloudRelayChatService({ store: relayStore });
  fastCloudChatService = fastChatService || createFastCloudChatService();

  if (!listen) return { app, relayStore, relayChatService, fastCloudChatService, server: null };

  const server = app.listen(PORT, HOST, () => {
    console.log('[codelexa-cloud] Listening on ' + HOST + ':' + PORT);
  });

  const shutdown = async signal => {
    console.log('[codelexa-cloud] Shutting down after ' + signal + '.');
    server.close(async () => {
      await relayStore.close().catch(() => undefined);
    });
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  return { app, relayStore, relayChatService, fastCloudChatService, server };
}

if (require.main === module) {
  startCloudServer().catch(error => {
    console.error('[codelexa-cloud] Startup failed:', safeErrorMessage(error));
    process.exitCode = 1;
  });
}

module.exports = {
  ALEXA_SKILL_ID,
  ALLOWED_ALEXA_USERS,
  WAKE_DEVICE_NAME,
  app,
  isPendingRecoveryPhrase,
  isSessionRecoveryPhrase,
  isContextualFollowUp,
  shouldForceCodexRoute,
  resolveDirectPendingJob,
  normalizeVoiceCommand,
  unwrapNaturalCodexRequest,
  sanitizeForSpeech,
  startCloudServer,
  validateCloudConfiguration,
  waitForJobSettlement,
};










