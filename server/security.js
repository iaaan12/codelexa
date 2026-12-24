'use strict';

class RequestReplayGuard {
  constructor({ ttlMs = 5 * 60 * 1000, maxEntries = 5000, now = () => Date.now() } = {}) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new TypeError('ttlMs must be a positive number');
    }
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new TypeError('maxEntries must be a positive integer');
    }

    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.seen = new Map();
  }

  accept(requestId) {
    const normalized = normalizeString(requestId);
    if (!normalized) {
      return false;
    }

    const now = this.now();
    this._prune(now);
    if (this.seen.has(normalized)) {
      return false;
    }

    while (this.seen.size >= this.maxEntries) {
      const oldest = this.seen.keys().next().value;
      this.seen.delete(oldest);
    }

    this.seen.set(normalized, now + this.ttlMs);
    return true;
  }

  _prune(now) {
    for (const [requestId, expiresAt] of this.seen) {
      if (expiresAt <= now) {
        this.seen.delete(requestId);
      }
    }
  }
}

class SlidingWindowRateLimiter {
  constructor({ windowMs = 60 * 1000, maxRequests = 30, now = () => Date.now() } = {}) {
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
      throw new TypeError('windowMs must be a positive number');
    }
    if (!Number.isInteger(maxRequests) || maxRequests <= 0) {
      throw new TypeError('maxRequests must be a positive integer');
    }

    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
    this.now = now;
    this.requests = new Map();
  }

  allow(key) {
    const normalized = normalizeString(key);
    if (!normalized) {
      return false;
    }

    const now = this.now();
    const cutoff = now - this.windowMs;
    const timestamps = (this.requests.get(normalized) || []).filter(timestamp => timestamp > cutoff);
    if (timestamps.length >= this.maxRequests) {
      this.requests.set(normalized, timestamps);
      return false;
    }

    timestamps.push(now);
    this.requests.set(normalized, timestamps);
    return true;
  }
}

class BoundedAsyncGate {
  constructor({ maxConcurrent = 4 } = {}) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent <= 0) {
      throw new TypeError('maxConcurrent must be a positive integer');
    }

    this.maxConcurrent = maxConcurrent;
    this.active = 0;
  }

  run(operation) {
    if (typeof operation !== 'function') {
      return Promise.reject(new TypeError('operation must be a function'));
    }
    if (this.active >= this.maxConcurrent) {
      const error = new Error('Too many Alexa verifications are in progress');
      error.code = 'ALEXA_VERIFICATION_BUSY';
      return Promise.reject(error);
    }

    this.active += 1;
    return Promise.resolve()
      .then(operation)
      .finally(() => {
        this.active -= 1;
      });
  }
}

function assertAlexaRequestMetadata(body, {
  skillId,
  allowedUserIds,
  now = () => Date.now(),
  maxAgeMs = 150 * 1000,
  maxFutureSkewMs = 30 * 1000,
} = {}) {
  const expectedSkillId = normalizeString(skillId);
  const allowed = normalizeStringSet(allowedUserIds);
  if (!expectedSkillId || allowed.size === 0) {
    throw securityError('Alexa endpoint is not configured', 'ALEXA_CONFIGURATION', 503);
  }

  const applicationId = body?.context?.System?.application?.applicationId;
  const sessionApplicationId = body?.session?.application?.applicationId;
  if (applicationId !== expectedSkillId
    || (sessionApplicationId !== undefined && sessionApplicationId !== expectedSkillId)) {
    throw securityError('Invalid Alexa skill', 'ALEXA_SKILL', 400);
  }

  const userId = normalizeString(body?.context?.System?.user?.userId);
  if (!userId || !allowed.has(userId)) {
    throw securityError('Unauthorized Alexa user', 'ALEXA_USER', 403);
  }
  const sessionUserId = body?.session?.user?.userId;
  if (sessionUserId !== undefined && sessionUserId !== userId) {
    throw securityError('Unauthorized Alexa user', 'ALEXA_USER', 403);
  }

  const requestId = normalizeString(body?.request?.requestId);
  if (!requestId) {
    throw securityError('Invalid Alexa request metadata', 'ALEXA_REQUEST', 400);
  }

  const timestampMs = Date.parse(body?.request?.timestamp || '');
  const nowMs = typeof now === 'function' ? now() : now;
  if (!Number.isFinite(timestampMs)
    || !Number.isFinite(nowMs)
    || timestampMs < nowMs - maxAgeMs
    || timestampMs > nowMs + maxFutureSkewMs) {
    throw securityError('Invalid Alexa timestamp', 'ALEXA_TIMESTAMP', 400);
  }

  return { userId, requestId, timestampMs };
}

function normalizeString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function normalizeStringSet(value) {
  const values = value instanceof Set
    ? [...value]
    : Array.isArray(value)
      ? value
      : typeof value === 'string'
        ? value.split(',')
        : [];
  return new Set(values.map(normalizeString).filter(Boolean));
}

function securityError(message, code, statusCode) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

function safeErrorMessage(error) {
  return String(error?.message || error || 'Unknown error')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi, '[redacted]')
    .replace(/(["']?)(\b(?:API[_-]?KEY|PRIVATE[_-]?KEY|ACCESS[_-]?KEY(?:[_-]?ID)?|[A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API[_-]?KEY|PRIVATE[_-]?KEY|ACCESS[_-]?KEY(?:[_-]?ID)?))\b)\1\s*[:=]\s*(?:"[^"]*"|'[^']*'|`[^`]*`|[^,\r\n]+)/gi, '[credential redacted]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(?:ghp_|github_pat_|gsk_|sk-|xox[baprs]-|AKIA|AIza)[A-Za-z0-9_./+=:-]{10,}/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{8,})?\b/g, '[redacted]')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1000);
}

module.exports = {
  BoundedAsyncGate,
  RequestReplayGuard,
  SlidingWindowRateLimiter,
  assertAlexaRequestMetadata,
  normalizeStringSet,
  safeErrorMessage,
};
