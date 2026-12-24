'use strict';

const crypto = require('node:crypto');
const { openJson, sealJson } = require('./relayCrypto');

const DEFAULT_RESULT_TTL_SECONDS = 24 * 60 * 60;
const DEFAULT_ACTIVE_TTL_SECONDS = 180;
const DEFAULT_HEARTBEAT_TTL_SECONDS = 35;
const DEFAULT_LEASE_MS = 30_000;

function userKey(userId) {
  return crypto.createHash('sha256').update(String(userId)).digest('hex');
}

function requestKey(requestId) {
  return crypto.createHash('sha256').update(String(requestId)).digest('hex');
}

class RedisRelayStore {
  constructor(client, {
    secret,
    prefix = 'codelexa:relay',
    resultTtlSeconds = DEFAULT_RESULT_TTL_SECONDS,
    activeTtlSeconds = DEFAULT_ACTIVE_TTL_SECONDS,
    heartbeatTtlSeconds = DEFAULT_HEARTBEAT_TTL_SECONDS,
    leaseMs = DEFAULT_LEASE_MS,
  } = {}) {
    if (!secret || String(secret).length < 32) {
      throw new TypeError('secret is required for Redis relay encryption');
    }
    this.client = client;
    this.secret = String(secret);
    this.prefix = prefix;
    this.resultTtlSeconds = resultTtlSeconds;
    this.activeTtlSeconds = activeTtlSeconds;
    this.heartbeatTtlSeconds = heartbeatTtlSeconds;
    this.leaseMs = leaseMs;
  }

  _jobKey(jobId) { return this.prefix + ':job:' + jobId; }
  _commentaryKey(jobId) { return this.prefix + ':job:' + jobId + ':commentary'; }
  _lastJobKey(userId) { return this.prefix + ':user:' + userKey(userId) + ':last'; }
  _requestKey(requestId) { return this.prefix + ':request:' + requestKey(requestId); }
  _queueKey() { return this.prefix + ':queue'; }
  _processingKey() { return this.prefix + ':processing'; }
  _heartbeatKey() { return this.prefix + ':agent:heartbeat'; }

  async setAgentOnline(metadata = {}) {
    const value = JSON.stringify({ at: new Date().toISOString(), ...metadata });
    await this.client.set(this._heartbeatKey(), value, { EX: this.heartbeatTtlSeconds });
  }

  async isAgentOnline() {
    return Boolean(await this.client.get(this._heartbeatKey()));
  }

  async createJob({ userId, message, evidence = {} }) {
    if (!evidence.requestId) throw new TypeError('requestId is required');
    const existingJobId = await this.client.get(this._requestKey(evidence.requestId));
    if (existingJobId) {
      const existing = await this.getJob(existingJobId);
      if (existing) return { jobId: existingJobId, createdAt: existing.createdAt, duplicate: true };
    }

    const jobId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const payload = sealJson({
      message: String(message),
      evidence: {
        requestId: String(evidence.requestId || ''),
        rawBody: String(evidence.rawBody || ''),
        signature: String(evidence.signature || ''),
        signatureCertChainUrl: String(evidence.signatureCertChainUrl || ''),
      },
    }, this.secret);

    const didSet = await this.client.set(
      this._requestKey(evidence.requestId),
      jobId,
      { EX: this.resultTtlSeconds, NX: true }
    );
    if (!didSet) {
      const winnerJobId = await this.client.get(this._requestKey(evidence.requestId));
      const existing = winnerJobId ? await this.getJob(winnerJobId) : null;
      if (existing) return { jobId: winnerJobId, createdAt: existing.createdAt, duplicate: true };
      throw new Error('Unable to resolve duplicate relay request');
    }

    const multi = this.client.multi();
    multi.hSet(this._jobKey(jobId), {
      id: jobId,
      userIdHash: userKey(userId),
      status: 'queued',
      createdAt,
      updatedAt: createdAt,
      leaseUntil: '',
      payload,
      outcome: '',
    });
    multi.expire(this._jobKey(jobId), this.activeTtlSeconds);
    multi.del(this._commentaryKey(jobId));
    multi.rPush(this._queueKey(), jobId);
    multi.set(this._lastJobKey(userId), jobId, { EX: this.resultTtlSeconds });
    await multi.exec();
    return { jobId, createdAt, duplicate: false };
  }

  async recoverExpiredLeases(now = Date.now()) {
    const ids = await this.client.lRange(this._processingKey(), 0, -1);
    for (const jobId of ids) {
      const raw = await this.client.hGetAll(this._jobKey(jobId));
      if (!raw || Object.keys(raw).length === 0) {
        await this.client.lRem(this._processingKey(), 1, jobId);
        continue;
      }

      const leaseUntil = Number(raw.leaseUntil || 0);
      if (raw.status === 'leased' && (!leaseUntil || leaseUntil <= now)) {
        const removed = await this.client.lRem(this._processingKey(), 1, jobId);
        if (removed > 0) {
          await this.client.hSet(this._jobKey(jobId), {
            status: 'queued',
            updatedAt: new Date(now).toISOString(),
            leaseUntil: '',
          });
          await this.client.rPush(this._queueKey(), jobId);
        }
      } else if (raw.status === 'queued') {
        const removed = await this.client.lRem(this._processingKey(), 1, jobId);
        if (removed > 0) await this.client.rPush(this._queueKey(), jobId);
      } else if (raw.status !== 'leased') {
        await this.client.lRem(this._processingKey(), 1, jobId);
      }
    }
  }

  async claimJob() {
    await this.recoverExpiredLeases();
    while (true) {
      const jobId = await this.client.lMove(
        this._queueKey(),
        this._processingKey(),
        'LEFT',
        'RIGHT'
      );
      if (!jobId) return null;
      const raw = await this.client.hGetAll(this._jobKey(jobId));
      if (!raw || Object.keys(raw).length === 0 || raw.status !== 'queued') {
        await this.client.lRem(this._processingKey(), 1, jobId);
        continue;
      }

      const now = Date.now();
      await this.client.hSet(this._jobKey(jobId), {
        status: 'leased',
        leaseUntil: String(now + this.leaseMs),
        updatedAt: new Date(now).toISOString(),
      });
      const job = await this.getJob(jobId);
      return job ? { ...job, status: 'leased' } : null;
    }
  }

  async markStarted(jobId) {
    const raw = await this.client.hGetAll(this._jobKey(jobId));
    if (!raw || Object.keys(raw).length === 0) return false;
    if (raw.status === 'started') return true;
    if (raw.status !== 'leased') return false;

    const now = new Date().toISOString();
    await this.client.hSet(this._jobKey(jobId), {
      status: 'started',
      updatedAt: now,
      leaseUntil: '',
    });
    await this.client.lRem(this._processingKey(), 1, jobId);
    await this.client.expire(this._jobKey(jobId), this.activeTtlSeconds);
    return true;
  }

  async getJob(jobId) {
    const value = await this.client.hGetAll(this._jobKey(jobId));
    if (!value || Object.keys(value).length === 0) return null;

    let decoded = {};
    if (value.payload) {
      decoded = openJson(value.payload, this.secret);
    }
    let outcome = {};
    if (value.outcome) {
      outcome = openJson(value.outcome, this.secret);
    }

    return {
      id: value.id || jobId,
      userIdHash: value.userIdHash || '',
      message: decoded.message || '',
      evidence: decoded.evidence || {},
      requestId: decoded.evidence?.requestId || '',
      rawBody: decoded.evidence?.rawBody || '',
      signature: decoded.evidence?.signature || '',
      signatureCertChainUrl: decoded.evidence?.signatureCertChainUrl || '',
      status: value.status || 'queued',
      createdAt: value.createdAt || null,
      updatedAt: value.updatedAt || null,
      leaseUntil: value.leaseUntil ? Number(value.leaseUntil) : null,
      response: outcome.response || '',
      error: outcome.error || '',
      errorCode: outcome.errorCode || '',
      transport: outcome.transport || '',
    };
  }

  async appendProgressiveEvent(jobId, { kind = 'commentary', text } = {}) {
    const key = this._commentaryKey(jobId);
    const normalizedKind = kind === 'answer_delta' ? 'answer_delta' : 'commentary';
    const sealed = sealJson({ kind: normalizedKind, text: String(text || '') }, this.secret);
    const multi = this.client.multi();
    multi.rPush(key, sealed);
    multi.expire(key, this.activeTtlSeconds);
    await multi.exec();
  }

  async appendCommentary(jobId, text) {
    return this.appendProgressiveEvent(jobId, { kind: 'commentary', text });
  }

  async getProgressiveEvents(jobId, fromIndex = 0) {
    const values = await this.client.lRange(this._commentaryKey(jobId), fromIndex, -1);
    return (Array.isArray(values) ? values : []).map(value => {
      const decoded = openJson(value, this.secret) || {};
      return {
        kind: decoded.kind === 'answer_delta' ? 'answer_delta' : 'commentary',
        text: String(decoded.text || ''),
      };
    });
  }

  async getCommentary(jobId, fromIndex = 0) {
    const events = await this.getProgressiveEvents(jobId, fromIndex);
    return events.filter(event => event.kind === 'commentary').map(event => event.text);
  }
  async completeJob(jobId, { response, transport = '' }) {
    const key = this._jobKey(jobId);
    const outcome = sealJson({
      response: String(response || ''),
      transport: String(transport || ''),
    }, this.secret);
    await this.client.hSet(key, {
      status: 'completed',
      outcome,
      payload: '',
      updatedAt: new Date().toISOString(),
      leaseUntil: '',
    });
    await this.client.lRem(this._processingKey(), 1, jobId);
    await this.client.expire(key, this.resultTtlSeconds);
    await this.client.expire(this._commentaryKey(jobId), this.resultTtlSeconds);
  }

  async failJob(jobId, error) {
    const key = this._jobKey(jobId);
    const outcome = sealJson({
      error: String(error?.message || error || 'Unknown error').slice(0, 4000),
      errorCode: String(error?.code || ''),
    }, this.secret);
    await this.client.hSet(key, {
      status: 'failed',
      outcome,
      payload: '',
      updatedAt: new Date().toISOString(),
      leaseUntil: '',
    });
    await this.client.lRem(this._processingKey(), 1, jobId);
    await this.client.expire(key, this.resultTtlSeconds);
    await this.client.expire(this._commentaryKey(jobId), this.resultTtlSeconds);
  }

  async getLastJob(userId) {
    const jobId = await this.client.get(this._lastJobKey(userId));
    return jobId ? this.getJob(jobId) : null;
  }

  async clearLastJob(userId, expectedJobId) {
    const key = this._lastJobKey(userId);
    if (!expectedJobId) {
      await this.client.del(key);
      return;
    }
    const current = await this.client.get(key);
    if (current === expectedJobId) await this.client.del(key);
  }

  async close() {
    if (this.client?.isOpen) await this.client.quit();
  }
}

class MemoryRelayStore {
  constructor({
    heartbeatTtlMs = DEFAULT_HEARTBEAT_TTL_SECONDS * 1000,
    leaseMs = DEFAULT_LEASE_MS,
  } = {}) {
    this.jobs = new Map();
    this.queue = [];
    this.processing = new Set();
    this.lastJobByUser = new Map();
    this.commentary = new Map();
    this.requestJobs = new Map();
    this.heartbeatTtlMs = heartbeatTtlMs;
    this.leaseMs = leaseMs;
    this.lastHeartbeatAt = 0;
  }

  async setAgentOnline() { this.lastHeartbeatAt = Date.now(); }
  async isAgentOnline() { return Date.now() - this.lastHeartbeatAt < this.heartbeatTtlMs; }

  async createJob({ userId, message, evidence = {} }) {
    if (!evidence.requestId) throw new TypeError('requestId is required');
    const existingId = this.requestJobs.get(String(evidence.requestId));
    const existing = existingId ? this.jobs.get(existingId) : null;
    if (existing) {
      return { jobId: existingId, createdAt: existing.createdAt, duplicate: true };
    }

    const jobId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    this.jobs.set(jobId, {
      id: jobId,
      userIdHash: userKey(userId),
      message: String(message),
      evidence: { ...evidence },
      requestId: String(evidence.requestId),
      rawBody: String(evidence.rawBody || ''),
      signature: String(evidence.signature || ''),
      signatureCertChainUrl: String(evidence.signatureCertChainUrl || ''),
      status: 'queued',
      createdAt,
      updatedAt: createdAt,
      leaseUntil: null,
      response: '',
      error: '',
      errorCode: '',
      transport: '',
    });
    this.requestJobs.set(String(evidence.requestId), jobId);
    this.queue.push(jobId);
    this.lastJobByUser.set(String(userId), jobId);
    return { jobId, createdAt, duplicate: false };
  }

  async recoverExpiredLeases(now = Date.now()) {
    for (const jobId of [...this.processing]) {
      const job = this.jobs.get(jobId);
      if (!job) {
        this.processing.delete(jobId);
        continue;
      }
      if (job.status === 'leased' && (!job.leaseUntil || job.leaseUntil <= now)) {
        this.processing.delete(jobId);
        job.status = 'queued';
        job.leaseUntil = null;
        job.updatedAt = new Date(now).toISOString();
        this.queue.push(jobId);
      } else if (job.status !== 'leased') {
        this.processing.delete(jobId);
      }
    }
  }

  async claimJob() {
    await this.recoverExpiredLeases();
    while (this.queue.length) {
      const jobId = this.queue.shift();
      const job = this.jobs.get(jobId);
      if (!job || job.status !== 'queued') continue;
      job.status = 'leased';
      job.leaseUntil = Date.now() + this.leaseMs;
      job.updatedAt = new Date().toISOString();
      this.processing.add(jobId);
      return { ...job, evidence: { ...job.evidence } };
    }
    return null;
  }

  async markStarted(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return false;
    if (job.status === 'started') return true;
    if (job.status !== 'leased') return false;
    job.status = 'started';
    job.leaseUntil = null;
    job.updatedAt = new Date().toISOString();
    this.processing.delete(jobId);
    return true;
  }

  async getJob(jobId) {
    const job = this.jobs.get(jobId);
    return job ? { ...job, evidence: { ...(job.evidence || {}) } } : null;
  }

  async appendProgressiveEvent(jobId, { kind = 'commentary', text } = {}) {
    const list = this.commentary.get(jobId) || [];
    list.push({
      kind: kind === 'answer_delta' ? 'answer_delta' : 'commentary',
      text: String(text || ''),
    });
    this.commentary.set(jobId, list);
  }

  async appendCommentary(jobId, text) {
    return this.appendProgressiveEvent(jobId, { kind: 'commentary', text });
  }

  async getProgressiveEvents(jobId, fromIndex = 0) {
    return (this.commentary.get(jobId) || []).slice(fromIndex).map(event => (
      typeof event === 'string'
        ? { kind: 'commentary', text: event }
        : { kind: event.kind === 'answer_delta' ? 'answer_delta' : 'commentary', text: String(event.text || '') }
    ));
  }

  async getCommentary(jobId, fromIndex = 0) {
    const events = await this.getProgressiveEvents(jobId, fromIndex);
    return events.filter(event => event.kind === 'commentary').map(event => event.text);
  }
  async completeJob(jobId, { response, transport = '' }) {
    const job = this.jobs.get(jobId);
    if (!job) return;
    Object.assign(job, {
      status: 'completed',
      response: String(response || ''),
      transport: String(transport || ''),
      updatedAt: new Date().toISOString(),
      error: '',
      errorCode: '',
      rawBody: '',
      signature: '',
      signatureCertChainUrl: '',
      evidence: {},
      leaseUntil: null,
    });
    this.processing.delete(jobId);
  }

  async failJob(jobId, error) {
    const job = this.jobs.get(jobId);
    if (!job) return;
    Object.assign(job, {
      status: 'failed',
      error: String(error?.message || error || 'Unknown error'),
      errorCode: String(error?.code || ''),
      updatedAt: new Date().toISOString(),
      rawBody: '',
      signature: '',
      signatureCertChainUrl: '',
      evidence: {},
      leaseUntil: null,
    });
    this.processing.delete(jobId);
  }

  async getLastJob(userId) {
    const jobId = this.lastJobByUser.get(String(userId));
    return jobId ? this.getJob(jobId) : null;
  }

  async clearLastJob(userId, expectedJobId) {
    const key = String(userId);
    if (!expectedJobId || this.lastJobByUser.get(key) === expectedJobId) {
      this.lastJobByUser.delete(key);
    }
  }

  async close() {}
}

async function createRedisRelayStore(redisUrl, options = {}) {
  if (!redisUrl || !String(redisUrl).trim()) {
    throw new Error('REDIS_URL is required for Codelexa Cloud');
  }
  const { createClient } = require('redis');
  const client = createClient({ url: String(redisUrl).trim() });
  client.on('error', error => {
    console.error('[codelexa-cloud] Redis error:', error?.message || error);
  });
  await client.connect();
  return new RedisRelayStore(client, options);
}

module.exports = {
  DEFAULT_ACTIVE_TTL_SECONDS,
  DEFAULT_LEASE_MS,
  MemoryRelayStore,
  RedisRelayStore,
  createRedisRelayStore,
  requestKey,
  userKey,
};

