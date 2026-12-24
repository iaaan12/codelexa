'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openJson, sealJson } = require('./relayCrypto');

const DEFAULT_RESULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_ACTIVE_TTL_MS = 180 * 1000;
const DEFAULT_HEARTBEAT_TTL_MS = 35 * 1000;
const DEFAULT_LEASE_MS = 30 * 1000;
const DEFAULT_STARTED_UNCERTAIN_MS = 3 * 60 * 1000;

function hash(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

class SqliteRelayStore {
  constructor({
    filePath,
    secret,
    resultTtlMs = DEFAULT_RESULT_TTL_MS,
    activeTtlMs = DEFAULT_ACTIVE_TTL_MS,
    heartbeatTtlMs = DEFAULT_HEARTBEAT_TTL_MS,
    leaseMs = DEFAULT_LEASE_MS,
    startedUncertainMs = DEFAULT_STARTED_UNCERTAIN_MS,
    now = () => Date.now(),
  } = {}) {
    if (!filePath || !String(filePath).trim()) {
      throw new TypeError('filePath is required');
    }
    if (!secret || String(secret).length < 32) {
      throw new TypeError('secret is required for relay encryption');
    }

    this.filePath = path.resolve(String(filePath));
    this.secret = String(secret);
    this.resultTtlMs = resultTtlMs;
    this.activeTtlMs = activeTtlMs;
    this.heartbeatTtlMs = heartbeatTtlMs;
    this.leaseMs = leaseMs;
    this.startedUncertainMs = startedUncertainMs;
    this.now = now;

    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.db = new DatabaseSync(this.filePath);
    this.db.exec([
      'PRAGMA journal_mode = WAL;',
      'PRAGMA synchronous = FULL;',
      'PRAGMA foreign_keys = ON;',
      'CREATE TABLE IF NOT EXISTS jobs (',
      '  id TEXT PRIMARY KEY,',
      '  request_key TEXT NOT NULL UNIQUE,',
      '  user_hash TEXT NOT NULL,',
      '  status TEXT NOT NULL,',
      '  created_at INTEGER NOT NULL,',
      '  updated_at INTEGER NOT NULL,',
      '  lease_until INTEGER,',
      "  lease_token TEXT NOT NULL DEFAULT '',",
      "  lease_owner TEXT NOT NULL DEFAULT '',",
      '  started_at INTEGER,',
      '  expires_at INTEGER NOT NULL,',
      "  payload TEXT NOT NULL DEFAULT '',",
      "  outcome TEXT NOT NULL DEFAULT ''",
      ');',
      'CREATE INDEX IF NOT EXISTS jobs_status_created_idx ON jobs(status, created_at);',
      'CREATE TABLE IF NOT EXISTS user_last (',
      '  user_hash TEXT PRIMARY KEY,',
      '  job_id TEXT NOT NULL,',
      '  expires_at INTEGER NOT NULL',
      ');',
      'CREATE TABLE IF NOT EXISTS user_pending (',
      '  user_hash TEXT NOT NULL,',
      '  job_id TEXT NOT NULL,',
      '  created_at INTEGER NOT NULL,',
      '  expires_at INTEGER NOT NULL,',
      '  PRIMARY KEY(user_hash, job_id)',
      ');',
      'CREATE INDEX IF NOT EXISTS user_pending_user_created_idx ON user_pending(user_hash, created_at);',
      'CREATE TABLE IF NOT EXISTS commentary (',
      '  seq INTEGER PRIMARY KEY AUTOINCREMENT,',
      '  job_id TEXT NOT NULL,',
      '  payload TEXT NOT NULL,',
      '  created_at INTEGER NOT NULL',
      ');',
      'CREATE INDEX IF NOT EXISTS commentary_job_seq_idx ON commentary(job_id, seq);',
      'CREATE TABLE IF NOT EXISTS metadata (',
      '  key TEXT PRIMARY KEY,',
      '  value TEXT NOT NULL,',
      '  expires_at INTEGER NOT NULL',
      ');',
    ].join('\n'));
    this._ensureJobColumns();
  }

  _ensureJobColumns() {
    const columns = new Set(
      this.db.prepare('PRAGMA table_info(jobs)').all().map(row => String(row.name))
    );
    const additions = [
      ['lease_token', "TEXT NOT NULL DEFAULT ''"],
      ['lease_owner', "TEXT NOT NULL DEFAULT ''"],
      ['started_at', 'INTEGER'],
    ];
    for (const [name, definition] of additions) {
      if (!columns.has(name)) {
        this.db.exec('ALTER TABLE jobs ADD COLUMN ' + name + ' ' + definition);
      }
    }
  }

  _transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  _cleanupExpired(now = this.now()) {
    const uncertainOutcome = sealJson({
      error: 'Codex execution started, but completion could not be confirmed',
      errorCode: 'CODELEXA_JOB_UNCERTAIN',
    }, this.secret);
    this.db.prepare([
      'UPDATE jobs',
      "SET status = 'uncertain',",
      '    outcome = ?,',
      "    payload = '',",
      '    updated_at = ?,',
      '    lease_until = NULL,',
      '    expires_at = ?',
      "WHERE status = 'started'",
      '  AND started_at IS NOT NULL',
      '  AND started_at <= ?',
    ].join('\n')).run(
      uncertainOutcome,
      now,
      now + this.resultTtlMs,
      now - this.startedUncertainMs
    );

    this.db.prepare(
      'DELETE FROM commentary WHERE job_id IN (SELECT id FROM jobs WHERE expires_at <= ?)'
    ).run(now);
    this.db.prepare('DELETE FROM jobs WHERE expires_at <= ?').run(now);
    this.db.prepare('DELETE FROM user_last WHERE expires_at <= ?').run(now);
    this.db.prepare('DELETE FROM user_pending WHERE expires_at <= ?').run(now);
    this.db.prepare('DELETE FROM metadata WHERE expires_at <= ?').run(now);
  }

  async setAgentOnline(metadata = {}) {
    const now = this.now();
    const value = JSON.stringify({ at: new Date(now).toISOString(), ...metadata });
    this.db.prepare([
      'INSERT INTO metadata(key, value, expires_at)',
      "VALUES('agent-heartbeat', ?, ?)",
      'ON CONFLICT(key) DO UPDATE SET',
      '  value = excluded.value,',
      '  expires_at = excluded.expires_at',
    ].join('\n')).run(value, now + this.heartbeatTtlMs);
  }

  async isAgentOnline() {
    const now = this.now();
    this._cleanupExpired(now);
    const row = this.db.prepare(
      "SELECT expires_at FROM metadata WHERE key = 'agent-heartbeat'"
    ).get();
    return Boolean(row && Number(row.expires_at) > now);
  }

  async createJob({ userId, message, evidence = {} }) {
    if (!evidence.requestId) throw new TypeError('requestId is required');
    const now = this.now();
    const requestKey = hash(evidence.requestId);
    const userHash = hash(userId);
    const payload = sealJson({
      message: String(message),
      evidence: {
        requestId: String(evidence.requestId || ''),
        rawBody: String(evidence.rawBody || ''),
        signature: String(evidence.signature || ''),
        signatureCertChainUrl: String(evidence.signatureCertChainUrl || ''),
      },
    }, this.secret);

    return this._transaction(() => {
      this._cleanupExpired(now);
      const existing = this.db.prepare(
        'SELECT id, created_at FROM jobs WHERE request_key = ?'
      ).get(requestKey);
      if (existing) {
        return {
          jobId: String(existing.id),
          createdAt: new Date(Number(existing.created_at)).toISOString(),
          duplicate: true,
        };
      }

      const jobId = crypto.randomUUID();
      this.db.prepare([
        'INSERT INTO jobs(',
        '  id, request_key, user_hash, status,',
        '  created_at, updated_at, lease_until, expires_at,',
        '  payload, outcome',
        ") VALUES(?, ?, ?, 'queued', ?, ?, NULL, ?, ?, '')",
      ].join('\n')).run(
        jobId,
        requestKey,
        userHash,
        now,
        now,
        now + this.activeTtlMs,
        payload
      );
      this.db.prepare([
        'INSERT INTO user_pending(user_hash, job_id, created_at, expires_at)',
        'VALUES(?, ?, ?, ?)',
        'ON CONFLICT(user_hash, job_id) DO NOTHING',
      ].join('\n')).run(userHash, jobId, now, now + this.resultTtlMs);

      return {
        jobId,
        createdAt: new Date(now).toISOString(),
        duplicate: false,
      };
    });
  }

  async recoverExpiredLeases(now = this.now()) {
    this.db.prepare([
      'UPDATE jobs',
      "SET status = 'queued',",
      '    lease_until = NULL,',
      "    lease_token = '',",
      "    lease_owner = '',",
      '    updated_at = ?',
      "WHERE status = 'leased'",
      '  AND lease_until IS NOT NULL',
      '  AND lease_until <= ?',
      '  AND expires_at > ?',
    ].join('\n')).run(now, now, now);
    this._cleanupExpired(now);
  }

  async claimJob({ ownerId = '' } = {}) {
    const now = this.now();
    return this._transaction(() => {
      this.db.prepare([
        'UPDATE jobs',
        "SET status = 'queued',",
        '    lease_until = NULL,',
        "    lease_token = '',",
        "    lease_owner = '',",
        '    updated_at = ?',
        "WHERE status = 'leased'",
        '  AND lease_until IS NOT NULL',
        '  AND lease_until <= ?',
        '  AND expires_at > ?',
      ].join('\n')).run(now, now, now);
      this._cleanupExpired(now);

      const row = this.db.prepare([
        'SELECT id',
        'FROM jobs',
        "WHERE status = 'queued'",
        '  AND expires_at > ?',
        'ORDER BY created_at ASC',
        'LIMIT 1',
      ].join('\n')).get(now);
      if (!row) return null;

      const leaseUntil = now + this.leaseMs;
      const leaseToken = crypto.randomUUID();
      const changed = this.db.prepare([
        'UPDATE jobs',
        "SET status = 'leased',",
        '    lease_until = ?,',
        '    lease_token = ?,',
        '    lease_owner = ?,',
        '    updated_at = ?',
        'WHERE id = ?',
        "  AND status = 'queued'",
      ].join('\n')).run(
        leaseUntil,
        leaseToken,
        String(ownerId || ''),
        now,
        row.id
      );
      if (Number(changed.changes) !== 1) return null;
      return this._getJobSync(String(row.id));
    });
  }

  async markStarted(jobId, leaseToken, { ownerId = '' } = {}) {
    const now = this.now();
    const row = this.db.prepare([
      'SELECT status, lease_token, lease_owner, lease_until',
      'FROM jobs',
      'WHERE id = ?',
      '  AND expires_at > ?',
    ].join('\n')).get(String(jobId), now);
    if (!row) return false;

    const tokenMatches = Boolean(leaseToken)
      && String(row.lease_token || '') === String(leaseToken);
    const ownerMatches = !row.lease_owner
      || !ownerId
      || String(row.lease_owner) === String(ownerId);

    if (row.status === 'started') {
      return tokenMatches && ownerMatches;
    }
    if (row.status !== 'leased' || !tokenMatches || !ownerMatches) return false;
    if (!row.lease_until || Number(row.lease_until) <= now) return false;

    const changed = this.db.prepare([
      'UPDATE jobs',
      "SET status = 'started',",
      '    started_at = ?,',
      '    lease_until = NULL,',
      '    updated_at = ?,',
      '    expires_at = ?',
      'WHERE id = ?',
      "  AND status = 'leased'",
      '  AND lease_token = ?',
    ].join('\n')).run(
      now,
      now,
      now + this.resultTtlMs,
      String(jobId),
      String(leaseToken)
    );
    return Number(changed.changes) === 1;
  }

  _getJobSync(jobId) {
    const row = this.db.prepare([
      'SELECT',
      '  id, user_hash, status, created_at, updated_at,',
      '  lease_until, lease_token, lease_owner, started_at,',
      '  expires_at, payload, outcome',
      'FROM jobs',
      'WHERE id = ?',
    ].join('\n')).get(String(jobId));
    if (!row) return null;

    let decoded = {};
    if (row.payload) decoded = openJson(row.payload, this.secret);

    let outcome = {};
    if (row.outcome) outcome = openJson(row.outcome, this.secret);

    return {
      id: String(row.id),
      userIdHash: String(row.user_hash || ''),
      message: String(decoded.message || ''),
      evidence: decoded.evidence || {},
      requestId: String(decoded.evidence?.requestId || ''),
      rawBody: String(decoded.evidence?.rawBody || ''),
      signature: String(decoded.evidence?.signature || ''),
      signatureCertChainUrl: String(decoded.evidence?.signatureCertChainUrl || ''),
      status: String(row.status || 'queued'),
      createdAt: new Date(Number(row.created_at)).toISOString(),
      updatedAt: new Date(Number(row.updated_at)).toISOString(),
      leaseUntil: row.lease_until == null ? null : Number(row.lease_until),
      leaseToken: String(row.lease_token || ''),
      leaseOwner: String(row.lease_owner || ''),
      startedAt: row.started_at == null
        ? null
        : new Date(Number(row.started_at)).toISOString(),
      response: String(outcome.response || ''),
      error: String(outcome.error || ''),
      errorCode: String(outcome.errorCode || ''),
      transport: String(outcome.transport || ''),
    };
  }

  async getJob(jobId) {
    const now = this.now();
    this._cleanupExpired(now);
    return this._getJobSync(jobId);
  }

  async appendProgressiveEvent(jobId, { kind = 'commentary', text } = {}, { leaseToken } = {}) {
    const now = this.now();
    const job = this.db.prepare([
      'SELECT status, lease_token',
      'FROM jobs',
      'WHERE id = ?',
      '  AND expires_at > ?',
    ].join('\n')).get(String(jobId), now);
    if (!job
      || job.status !== 'started'
      || !leaseToken
      || String(job.lease_token || '') !== String(leaseToken)) {
      return false;
    }

    const normalizedKind = kind === 'answer_delta' ? 'answer_delta' : 'commentary';
    const sealed = sealJson({ kind: normalizedKind, text: String(text || '') }, this.secret);
    this.db.prepare([
      'INSERT INTO commentary(job_id, payload, created_at)',
      'VALUES(?, ?, ?)',
    ].join('\n')).run(String(jobId), sealed, now);
    return true;
  }

  async appendCommentary(jobId, text, options = {}) {
    return this.appendProgressiveEvent(jobId, { kind: 'commentary', text }, options);
  }

  async getProgressiveEvents(jobId, fromIndex = 0) {
    const offset = Math.max(0, Number(fromIndex) || 0);
    const rows = this.db.prepare([
      'SELECT payload',
      'FROM commentary',
      'WHERE job_id = ?',
      'ORDER BY seq ASC',
      'LIMIT -1 OFFSET ?',
    ].join('\n')).all(String(jobId), offset);
    return rows.map(row => {
      const decoded = openJson(row.payload, this.secret) || {};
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
  async completeJob(jobId, {
    response,
    transport = '',
    leaseToken,
  } = {}) {
    const now = this.now();
    const row = this.db.prepare([
      'SELECT status, lease_token',
      'FROM jobs',
      'WHERE id = ?',
    ].join('\n')).get(String(jobId));
    if (!row || !leaseToken
      || String(row.lease_token || '') !== String(leaseToken)) {
      return false;
    }
    if (row.status === 'completed') return true;
    if (row.status !== 'started') return false;

    const outcome = sealJson({
      response: String(response || ''),
      transport: String(transport || ''),
    }, this.secret);
    const changed = this.db.prepare([
      'UPDATE jobs',
      "SET status = 'completed',",
      '    outcome = ?,',
      "    payload = '',",
      '    updated_at = ?,',
      '    lease_until = NULL,',
      '    expires_at = ?',
      'WHERE id = ?',
      "  AND status = 'started'",
      '  AND lease_token = ?',
    ].join('\n')).run(
      outcome,
      now,
      now + this.resultTtlMs,
      String(jobId),
      String(leaseToken)
    );
    return Number(changed.changes) === 1;
  }

  async failJob(jobId, error, { leaseToken } = {}) {
    const now = this.now();
    const row = this.db.prepare([
      'SELECT status, lease_token, lease_until',
      'FROM jobs',
      'WHERE id = ?',
    ].join('\n')).get(String(jobId));
    if (!row || !leaseToken
      || String(row.lease_token || '') !== String(leaseToken)) {
      return false;
    }
    if (row.status === 'failed') return true;
    if (row.status === 'completed' || row.status === 'uncertain') return false;
    if (row.status !== 'leased' && row.status !== 'started') return false;
    if (row.status === 'leased'
      && (!row.lease_until || Number(row.lease_until) <= now)) {
      return false;
    }

    const outcome = sealJson({
      error: String(error?.message || error || 'Unknown error').slice(0, 4000),
      errorCode: String(error?.code || ''),
    }, this.secret);
    const changed = this.db.prepare([
      'UPDATE jobs',
      "SET status = 'failed',",
      '    outcome = ?,',
      "    payload = '',",
      '    updated_at = ?,',
      '    lease_until = NULL,',
      '    expires_at = ?',
      'WHERE id = ?',
      '  AND status = ?',
      '  AND lease_token = ?',
    ].join('\n')).run(
      outcome,
      now,
      now + this.resultTtlMs,
      String(jobId),
      String(row.status),
      String(leaseToken)
    );
    return Number(changed.changes) === 1;
  }

  async getLastJob(userId) {
    const now = this.now();
    this._cleanupExpired(now);
    const userHash = hash(userId);
    const rows = this.db.prepare([
      'SELECT job_id',
      'FROM user_pending',
      'WHERE user_hash = ?',
      '  AND expires_at > ?',
      'ORDER BY created_at DESC',
      'LIMIT 8',
    ].join('\n')).all(userHash, now);

    for (const row of rows) {
      const job = this._getJobSync(String(row.job_id));
      if (job) return job;
      this.db.prepare([
        'DELETE FROM user_pending',
        'WHERE user_hash = ?',
        '  AND job_id = ?',
      ].join('\n')).run(userHash, String(row.job_id));
    }
    return null;
  }

  async clearLastJob(userId, expectedJobId) {
    const userHash = hash(userId);
    if (expectedJobId) {
      const pendingRow = this.db.prepare([
        'SELECT created_at',
        'FROM user_pending',
        'WHERE user_hash = ?',
        '  AND job_id = ?',
      ].join('\n')).get(userHash, String(expectedJobId));

      this.db.prepare([
        'DELETE FROM user_pending',
        'WHERE user_hash = ?',
        '  AND job_id = ?',
      ].join('\n')).run(userHash, String(expectedJobId));

      if (pendingRow) {
        this.db.prepare([
          'DELETE FROM user_pending',
          'WHERE user_hash = ?',
          '  AND created_at <= ?',
          '  AND job_id IN (',
          '    SELECT id FROM jobs',
          '    WHERE user_hash = ?',
          "      AND status IN ('completed', 'failed', 'uncertain')",
          '  )',
        ].join('\n')).run(userHash, Number(pendingRow.created_at), userHash);
      }
      return;
    }

    const row = this.db.prepare([
      'SELECT job_id',
      'FROM user_pending',
      'WHERE user_hash = ?',
      'ORDER BY created_at DESC',
      'LIMIT 1',
    ].join('\n')).get(userHash);
    if (row) {
      this.db.prepare([
        'DELETE FROM user_pending',
        'WHERE user_hash = ?',
        '  AND job_id = ?',
      ].join('\n')).run(userHash, String(row.job_id));
    }
  }
  async close() {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {}
    this.db.close();
  }
}

function createSqliteRelayStore({
  filePath = process.env.CODELEXA_RELAY_DB_PATH || '/data/codelexa-relay.sqlite',
  secret = process.env.CODELEXA_RELAY_SECRET,
  ...options
} = {}) {
  return new SqliteRelayStore({
    filePath,
    secret,
    ...options,
  });
}

module.exports = {
  DEFAULT_ACTIVE_TTL_MS,
  DEFAULT_HEARTBEAT_TTL_MS,
  DEFAULT_LEASE_MS,
  DEFAULT_RESULT_TTL_MS,
  SqliteRelayStore,
  createSqliteRelayStore,
  hash,
};

