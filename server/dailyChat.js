'use strict';

const fs = require('node:fs');
const path = require('node:path');

class AsyncTurnLimiter {
  constructor({ maxConcurrent = 2, maxQueue = 8 } = {}) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent <= 0) {
      throw new TypeError('maxConcurrent must be a positive integer');
    }
    if (!Number.isInteger(maxQueue) || maxQueue < 0) {
      throw new TypeError('maxQueue must be a non-negative integer');
    }

    this.maxConcurrent = maxConcurrent;
    this.maxQueue = maxQueue;
    this.active = 0;
    this.queue = [];
  }

  run(operation, signal) {
    if (typeof operation !== 'function') {
      return Promise.reject(new TypeError('operation must be a function'));
    }
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }

    return new Promise((resolve, reject) => {
      const entry = { operation, signal, resolve, reject, abortHandler: null };
      entry.abortHandler = () => {
        const index = this.queue.indexOf(entry);
        if (index === -1) {
          return;
        }
        this.queue.splice(index, 1);
        reject(createAbortError());
      };

      if (this.active < this.maxConcurrent) {
        this._start(entry);
        return;
      }

      if (this.queue.length >= this.maxQueue) {
        reject(createBusyError());
        return;
      }

      signal?.addEventListener('abort', entry.abortHandler, { once: true });
      this.queue.push(entry);
    });
  }

  _start(entry) {
    this.active += 1;
    entry.signal?.removeEventListener('abort', entry.abortHandler);
    Promise.resolve()
      .then(() => entry.operation())
      .then(entry.resolve, entry.reject)
      .finally(() => {
        this.active -= 1;
        this._pump();
      });
  }

  _pump() {
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      this._start(this.queue.shift());
    }
  }
}

class DailyChatService {
  constructor({
    codex,
    store,
    threadOptions,
    turnLimiter,
    maxConcurrentTurns = 2,
    maxQueuedTurns = 8,
  }) {
    if (!codex || typeof codex.startThread !== 'function' || typeof codex.resumeThread !== 'function') {
      throw new TypeError('codex must expose startThread() and resumeThread()');
    }
    if (!store || typeof store.get !== 'function' || typeof store.set !== 'function') {
      throw new TypeError('store must expose get() and set()');
    }

    this.codex = codex;
    this.store = store;
    this.threadOptions = threadOptions;
    this.turnLocks = new Map();
    this.turnLimiter = turnLimiter || new AsyncTurnLimiter({
      maxConcurrent: maxConcurrentTurns,
      maxQueue: maxQueuedTurns,
    });
  }

  send({ userId, message, signal }) {
    if (!userId || !String(userId).trim()) {
      return Promise.reject(new TypeError('userId is required'));
    }
    if (!message || !String(message).trim()) {
      return Promise.reject(new TypeError('message is required'));
    }

    const normalizedUserId = String(userId).trim();
    const normalizedMessage = String(message).trim();
    const previousTurn = this.turnLocks.get(normalizedUserId) || Promise.resolve();
    const currentTurn = previousTurn
      .catch(() => undefined)
      .then(() => this._sendTurn(normalizedUserId, normalizedMessage, signal));

    this.turnLocks.set(normalizedUserId, currentTurn);

    return currentTurn.finally(() => {
      if (this.turnLocks.get(normalizedUserId) === currentTurn) {
        this.turnLocks.delete(normalizedUserId);
      }
    });
  }

  async _sendTurn(userId, message, signal) {
    return this.turnLimiter.run(
      () => this._sendTurnUnlocked(userId, message, signal),
      signal
    );
  }

  async _sendTurnUnlocked(userId, message, signal) {
    throwIfAborted(signal);
    const session = await this.store.get(userId);
    throwIfAborted(signal);
    let thread;
    try {
      thread = session?.threadId
        ? this.codex.resumeThread(session.threadId, this.threadOptions)
        : this.codex.startThread(this.threadOptions);
    } catch (error) {
      if (session?.threadId && isMissingThreadError(error)) {
        await clearMissingSession(this.store, userId);
      }
      throw error;
    }

    if (!thread || typeof thread.run !== 'function') {
      throw new Error('Codex thread does not expose run()');
    }

    let result;
    try {
      result = signal
        ? await thread.run(message, { signal })
        : await thread.run(message);
    } catch (error) {
      if (session?.threadId && isMissingThreadError(error)) {
        await clearMissingSession(this.store, userId);
      }
      throw error;
    }
    throwIfAborted(signal);
    const threadId = thread.id || result?.threadId;
    const response = result?.finalResponse;

    if (!threadId) {
      throw new Error('Codex did not return a thread id');
    }
    if (typeof response !== 'string' || !response.trim()) {
      throw new Error('Codex did not return a final response');
    }

    throwIfAborted(signal);
    await this.store.set(userId, {
      threadId,
      updatedAt: new Date().toISOString(),
    });

    return {
      threadId,
      response: response.trim(),
    };
  }
}

async function clearMissingSession(store, userId) {
  try {
    await store.delete?.(userId);
  } catch (cleanupError) {
    // Preserve the original Codex error; cleanup is best effort.
  }
}

function throwIfAborted(signal) {
  if (!signal?.aborted) {
    return;
  }

  throw createAbortError();
}

function createAbortError() {
  const error = new Error('Codex daily chat turn was cancelled');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function createBusyError() {
  const error = new Error('Codex is handling too many requests');
  error.code = 'CODEX_BUSY';
  return error;
}

function isMissingThreadError(error) {
  const message = String(error?.message || error || '');
  return /thread\b.*(?:not found|does not exist|unknown)|(?:not found|does not exist|unknown).*\bthread\b/i.test(message);
}

class JsonChatSessionStore {
  constructor(filePath, { lockTimeoutMs = 10 * 1000, lockStaleMs = 30 * 1000 } = {}) {
    if (!filePath || typeof filePath !== 'string') {
      throw new TypeError('filePath is required');
    }
    if (!Number.isFinite(lockTimeoutMs) || lockTimeoutMs <= 0) {
      throw new TypeError('lockTimeoutMs must be a positive number');
    }
    if (!Number.isFinite(lockStaleMs) || lockStaleMs <= 0) {
      throw new TypeError('lockStaleMs must be a positive number');
    }

    this.filePath = path.resolve(filePath);
    this.lockPath = `${this.filePath}.lock`;
    this.lockTimeoutMs = lockTimeoutMs;
    this.lockStaleMs = lockStaleMs;
  }

  get(userId) {
    if (!userId || typeof userId !== 'string') {
      return null;
    }

    const releaseLock = this._acquireLock();
    try {
      const document = this._readDocument();
      return document.sessions[userId] || null;
    } finally {
      releaseLock();
    }
  }

  set(userId, session) {
    if (!userId || typeof userId !== 'string') {
      throw new TypeError('userId is required');
    }
    if (!session || typeof session !== 'object' || !session.threadId) {
      throw new TypeError('session.threadId is required');
    }

    const releaseLock = this._acquireLock();
    try {
      const document = this._readDocument();
      document.sessions[userId] = {
        threadId: String(session.threadId),
        updatedAt: session.updatedAt || new Date().toISOString(),
      };
      this._writeDocument(document);
    } finally {
      releaseLock();
    }
  }

  delete(userId) {
    if (!userId || typeof userId !== 'string') {
      return;
    }

    const releaseLock = this._acquireLock();
    try {
      const document = this._readDocument();
      if (Object.prototype.hasOwnProperty.call(document.sessions, userId)) {
        delete document.sessions[userId];
        this._writeDocument(document);
      }
    } finally {
      releaseLock();
    }
  }

  _acquireLock() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const deadline = Date.now() + this.lockTimeoutMs;
    const waitBuffer = new Int32Array(new SharedArrayBuffer(4));

    while (true) {
      try {
        const descriptor = fs.openSync(this.lockPath, 'wx', 0o600);
        try {
          fs.writeFileSync(descriptor, `${process.pid}\n`, 'utf8');
        } finally {
          fs.closeSync(descriptor);
        }
        return () => fs.rmSync(this.lockPath, { force: true });
      } catch (error) {
        if (error.code !== 'EEXIST') {
          throw error;
        }

        try {
          const stats = fs.statSync(this.lockPath);
          if (Date.now() - stats.mtimeMs > this.lockStaleMs) {
            fs.rmSync(this.lockPath, { force: true });
            continue;
          }
        } catch (statError) {
          if (statError.code !== 'ENOENT') {
            throw statError;
          }
          continue;
        }

        if (Date.now() >= deadline) {
          throw new Error('Timed out waiting for the chat session store lock');
        }
        Atomics.wait(waitBuffer, 0, 0, 10);
      }
    }
  }

  _writeDocument(document) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const temporaryPath = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;

    try {
      fs.writeFileSync(
        temporaryPath,
        JSON.stringify({ version: 1, sessions: document.sessions }, null, 2),
        { encoding: 'utf8', mode: 0o600 }
      );

      try {
        fs.renameSync(temporaryPath, this.filePath);
      } catch (error) {
        if (!['EEXIST', 'EPERM'].includes(error.code)) {
          throw error;
        }
        fs.rmSync(this.filePath, { force: true });
        fs.renameSync(temporaryPath, this.filePath);
      }
    } finally {
      fs.rmSync(temporaryPath, { force: true });
    }
  }

  _readDocument() {
    let raw;
    try {
      raw = fs.readFileSync(this.filePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        return { version: 1, sessions: Object.create(null) };
      }
      throw error;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`Invalid chat session store: ${error.message}`);
    }

    const sessions = Object.create(null);
    if (parsed && parsed.sessions && typeof parsed.sessions === 'object') {
      for (const [userId, session] of Object.entries(parsed.sessions)) {
        if (session && typeof session === 'object' && session.threadId) {
          sessions[userId] = {
            threadId: String(session.threadId),
            updatedAt: session.updatedAt || null,
          };
        }
      }
    }

    return { version: 1, sessions };
  }
}

module.exports = {
  AsyncTurnLimiter,
  DailyChatService,
  JsonChatSessionStore,
};
