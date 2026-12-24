'use strict';

const crypto = require('node:crypto');
const os = require('node:os');
const { DesktopDirectChatService } = require('./desktopDirectChat');
const { DesktopBridgeClient, isDesktopBridgeUncertainError } = require('./desktopBridgeClient');
const { HybridDesktopChatService } = require('./hybridDesktopChat');
const { verifyAlexaRequest } = require('./signatureVerifier');
const { deriveAuthToken } = require('./relayCrypto');
const { unwrapNaturalCodexRequest } = require('./voiceInput');
const {
  assertAlexaRequestMetadata,
  normalizeStringSet,
  safeErrorMessage,
} = require('./security');

const DEFAULT_POLL_MS = 20_000;
const DEFAULT_HEARTBEAT_MS = 10_000;
const DEFAULT_STARTUP_HEARTBEAT_TIMEOUT_MS = 3_000;
const DEFAULT_STARTUP_HEARTBEAT_RETRY_MS = 500;
const MAX_STARTUP_HEARTBEAT_RETRY_MS = 3_000;

class RelayHttpClient {
  constructor({ baseUrl, secret, fetchImpl = globalThis.fetch } = {}) {
    if (!baseUrl || !String(baseUrl).trim()) throw new TypeError('baseUrl is required');
    if (!secret || !String(secret).trim()) throw new TypeError('secret is required');
    if (typeof fetchImpl !== 'function') throw new TypeError('fetch is unavailable');

    const parsedUrl = new URL(String(baseUrl).trim());
    if (parsedUrl.protocol !== 'https:') {
      throw new TypeError('Codelexa relay URL must use HTTPS');
    }

    this.baseUrl = parsedUrl.toString().replace(/\/+$/, '');
    this.authToken = deriveAuthToken(String(secret).trim());
    this.fetchImpl = fetchImpl;
  }

  async heartbeat(metadata = {}, timeoutMs = 10_000) {
    return this._request('/relay/heartbeat', { body: metadata, timeoutMs });
  }

  async nextJob(waitMs = DEFAULT_POLL_MS, agentInstanceId = '') {
    const response = await this._request('/relay/jobs/next', {
      body: {
        waitMs,
        agentInstanceId: String(agentInstanceId || ''),
      },
      timeoutMs: waitMs + 10_000,
      acceptNoContent: true,
    });
    return response || null;
  }

  async started(jobId, leaseToken, agentInstanceId = '') {
    return this._request('/relay/jobs/' + encodeURIComponent(jobId) + '/started', {
      body: {
        leaseToken: String(leaseToken || ''),
        agentInstanceId: String(agentInstanceId || ''),
      },
      timeoutMs: 10_000,
    });
  }

  async commentary(jobId, leaseToken, text) {
    return this._request('/relay/jobs/' + encodeURIComponent(jobId) + '/commentary', {
      body: {
        leaseToken: String(leaseToken || ''),
        text: String(text),
      },
      timeoutMs: 10_000,
    });
  }

  async answerDelta(jobId, leaseToken, text) {
    return this._request('/relay/jobs/' + encodeURIComponent(jobId) + '/answer-delta', {
      body: {
        leaseToken: String(leaseToken || ''),
        text: String(text),
      },
      timeoutMs: 10_000,
    });
  }
  async complete(jobId, leaseToken, result) {
    return this._request('/relay/jobs/' + encodeURIComponent(jobId) + '/result', {
      body: {
        leaseToken: String(leaseToken || ''),
        response: String(result?.response || ''),
        transport: String(result?.transport || ''),
      },
      timeoutMs: 15_000,
    });
  }

  async fail(jobId, leaseToken, error) {
    return this._request('/relay/jobs/' + encodeURIComponent(jobId) + '/fail', {
      body: {
        leaseToken: String(leaseToken || ''),
        message: safeErrorMessage(error),
        code: String(error?.code || ''),
      },
      timeoutMs: 15_000,
    });
  }

  async _request(pathname, {
    body,
    timeoutMs = 15_000,
    acceptNoContent = false,
  } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    try {
      const response = await this.fetchImpl(this.baseUrl + pathname, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + this.authToken,
          'content-type': 'application/json',
          'user-agent': 'Codelexa-Local-Agent/1.0',
        },
        body: JSON.stringify(body || {}),
        signal: controller.signal,
      });

      if (acceptNoContent && response.status === 204) return null;
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        const error = new Error(
          'Relay request failed with HTTP ' + response.status
          + (text ? ': ' + text.slice(0, 300) : '')
        );
        error.code = 'CODELEXA_RELAY_HTTP';
        error.statusCode = response.status;
        throw error;
      }

      if (response.status === 204) return null;
      return response.json();
    } finally {
      clearTimeout(timer);
    }
  }
}
async function verifyRelayJob(job, {
  environment = process.env,
  verifyRequest = verifyAlexaRequest,
} = {}) {
  if (!job?.rawBody || !job?.signature || !job?.signatureCertChainUrl || !job?.requestId) {
    const error = new Error('Relay job is missing Alexa verification evidence');
    error.code = 'CODELEXA_RELAY_UNVERIFIED';
    throw error;
  }

  const request = {
    rawBody: job.rawBody,
    headers: {
      'signature-256': job.signature,
      signaturecertchainurl: job.signatureCertChainUrl,
    },
  };
  await verifyRequest(request);

  let envelope;
  try {
    envelope = JSON.parse(job.rawBody);
  } catch {
    const error = new Error('Relay Alexa body is invalid JSON');
    error.code = 'CODELEXA_RELAY_UNVERIFIED';
    throw error;
  }

  const metadata = assertAlexaRequestMetadata(envelope, {
    skillId: String(environment.ALEXA_SKILL_ID || '').trim(),
    allowedUserIds: normalizeStringSet(environment.CODELEXA_ALLOWED_ALEXA_USERS),
  });
  if (metadata.requestId !== job.requestId) {
    const error = new Error('Relay request id does not match the signed Alexa request');
    error.code = 'CODELEXA_RELAY_UNVERIFIED';
    throw error;
  }

  const verifiedMessage = unwrapNaturalCodexRequest(extractSignedDailyChatMessage(envelope));
  if (verifiedMessage !== String(job.message || '').trim()) {
    const error = new Error('Relay message does not match the signed Alexa request');
    error.code = 'CODELEXA_RELAY_UNVERIFIED';
    throw error;
  }

  return { userId: metadata.userId, message: verifiedMessage };
}

function extractSignedDailyChatMessage(envelope) {
  if (envelope?.request?.type !== 'IntentRequest') {
    const error = new Error('Relay request is not an Alexa intent');
    error.code = 'CODELEXA_RELAY_UNVERIFIED';
    throw error;
  }
  const intentName = String(envelope.request?.intent?.name || '');
  const prefixes = {
    RememberIntent: 'recuerda',
    WhatQuestionIntent: 'que',
    WhichQuestionIntent: 'cual',
    HowQuestionIntent: 'como',
    WhyQuestionIntent: 'por que',
    WhereQuestionIntent: 'donde',
    WhenQuestionIntent: 'cuando',
    WhoQuestionIntent: 'quien',
  };
  if (intentName !== 'DailyChatIntent' && !Object.prototype.hasOwnProperty.call(prefixes, intentName)) {
    const error = new Error('Relay intent is not allowed to execute Codex');
    error.code = 'CODELEXA_RELAY_UNVERIFIED';
    throw error;
  }
  const raw = String(envelope.request?.intent?.slots?.message?.value || '').trim();
  if (!raw) {
    const error = new Error('Signed Alexa request has no message');
    error.code = 'CODELEXA_RELAY_UNVERIFIED';
    throw error;
  }
  const prefix = String(prefixes[intentName] || '').trim();
  return prefix ? prefix + ' ' + raw : raw;
}
async function runLocalAgent({
  environment = process.env,
  relayClient,
  chatService,
  logger = console,
} = {}) {
  const cloudUrl = String(environment.CODELEXA_CLOUD_URL || '').trim();
  const secret = String(environment.CODELEXA_RELAY_SECRET || '').trim();
  const threadId = String(environment.CODELEXA_DESKTOP_THREAD_ID || '').trim();

  if (!relayClient) {
    relayClient = new RelayHttpClient({ baseUrl: cloudUrl, secret });
  }
  if (!chatService) {
    if (!threadId) {
      throw new Error('CODELEXA_DESKTOP_THREAD_ID is required for the local relay agent');
    }
    const coreService = new DesktopDirectChatService({
      threadId,
      environment,
      model: String(environment.CODELEXA_DESKTOP_MODEL || '').trim() || 'gpt-5.6-luna',
      effort: String(environment.CODELEXA_DESKTOP_EFFORT || '').trim() || 'high',
      serviceTier: String(environment.CODELEXA_DESKTOP_SERVICE_TIER || '').trim() || 'priority',
    });
    chatService = new HybridDesktopChatService({
      bridgeClient: new DesktopBridgeClient({ environment }),
      coreService,
      logger,
    });
  }

  const agentInstanceId = crypto.randomUUID();
  const metadata = {
    agentId: os.hostname(),
    agentInstanceId,
    version: require('../package.json').version || '0.0.0',
  };
  let stopping = false;
  let heartbeatTimer;

  const heartbeat = async () => {
    try {
      await relayClient.heartbeat(metadata);
      return true;
    } catch (error) {
      logger.warn('[codelexa-agent] Heartbeat failed:', safeErrorMessage(error));
      return false;
    }
  };

  const stop = () => {
    stopping = true;
    clearInterval(heartbeatTimer);
    chatService.close?.();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  const connected = await waitForInitialHeartbeat({
    relayClient,
    metadata,
    logger,
    isStopping: () => stopping,
  });
  if (!connected || stopping) return;
  heartbeatTimer = setInterval(heartbeat, DEFAULT_HEARTBEAT_MS);
  heartbeatTimer.unref?.();
  logger.log('[codelexa-agent] Connected to Codelexa Cloud relay.');

  let retryMs = 1000;
  while (!stopping) {
    try {
      const job = await relayClient.nextJob(DEFAULT_POLL_MS, agentInstanceId);
      retryMs = 1000;
      if (!job) continue;

      logger.log(`[codelexa-agent] Processing relay job ${job.id}.`);
      let answerDeltaTimer = null;
      try {
        if (!job.leaseToken) {
          const error = new Error('Relay job is missing a lease token');
          error.code = 'CODELEXA_RELAY_UNFENCED';
          throw error;
        }
        const verified = await verifyRelayJob(job, { environment });
        await relayClient.started(job.id, job.leaseToken, agentInstanceId);
        const pendingProgressive = new Set();
        let answerDeltaBuffer = '';
        const relayProgressive = (kind, text) => {
          const request = kind === 'answer_delta'
            ? relayClient.answerDelta(job.id, job.leaseToken, text)
            : relayClient.commentary(job.id, job.leaseToken, text);
          const pending = request.catch(error => {
            logger.warn('[codelexa-agent] Progressive relay failed:', safeErrorMessage(error));
          }).finally(() => pendingProgressive.delete(pending));
          pendingProgressive.add(pending);
        };
        const flushAnswerDelta = () => {
          if (answerDeltaTimer) {
            clearTimeout(answerDeltaTimer);
            answerDeltaTimer = null;
          }
          if (!answerDeltaBuffer) return;
          const text = answerDeltaBuffer;
          answerDeltaBuffer = '';
          relayProgressive('answer_delta', text);
        };
        const queueAnswerDelta = text => {
          const chunk = String(text || '');
          if (!chunk) return;
          answerDeltaBuffer += chunk;
          if (answerDeltaBuffer.length >= 120) {
            flushAnswerDelta();
            return;
          }
          if (!answerDeltaTimer) {
            answerDeltaTimer = setTimeout(flushAnswerDelta, 50);
            answerDeltaTimer.unref?.();
          }
        };
        const result = await chatService.send({
          requestId: job.id,
          userId: verified.userId,
          message: verified.message,
          onCommentary: text => relayProgressive('commentary', text),
          onAnswerDelta: queueAnswerDelta,
        });
        flushAnswerDelta();
        if (pendingProgressive.size) {
          await Promise.allSettled([...pendingProgressive]);
        }
        await relayClient.complete(job.id, job.leaseToken, result);
        logger.log(`[codelexa-agent] Completed relay job ${job.id}.`);
      } catch (error) {
        if (answerDeltaTimer) clearTimeout(answerDeltaTimer);
        if (isDesktopBridgeUncertainError(error)) {
          logger.error(`[codelexa-agent] Relay job ${job.id} became uncertain after desktop acceptance; refusing replay.`);
          continue;
        }
        await relayClient.fail(job.id, job.leaseToken, error).catch(() => undefined);
        logger.error(`[codelexa-agent] Relay job ${job.id} failed:`, safeErrorMessage(error));
      }
    } catch (error) {
      logger.warn('[codelexa-agent] Relay unavailable:', safeErrorMessage(error));
      await delay(retryMs);
      retryMs = Math.min(retryMs * 2, 15_000);
    }
  }
}

async function waitForInitialHeartbeat({
  relayClient,
  metadata,
  logger = console,
  isStopping = () => false,
  delayFn = delay,
  retryMs = DEFAULT_STARTUP_HEARTBEAT_RETRY_MS,
  maxRetryMs = MAX_STARTUP_HEARTBEAT_RETRY_MS,
  timeoutMs = DEFAULT_STARTUP_HEARTBEAT_TIMEOUT_MS,
} = {}) {
  let currentRetryMs = retryMs;
  while (!isStopping()) {
    try {
      await relayClient.heartbeat(metadata, timeoutMs);
      return true;
    } catch (error) {
      logger.warn('[codelexa-agent] Heartbeat failed:', safeErrorMessage(error));
      if (isStopping()) return false;
      await delayFn(currentRetryMs);
      currentRetryMs = Math.min(currentRetryMs * 2, maxRetryMs);
    }
  }
  return false;
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

module.exports = {
  RelayHttpClient,
  extractSignedDailyChatMessage,
  runLocalAgent,
  verifyRelayJob,
  waitForInitialHeartbeat,
};






