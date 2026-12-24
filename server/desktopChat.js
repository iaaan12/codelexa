'use strict';

const { spawn } = require('node:child_process');
const readline = require('node:readline');
const { buildOAuthEnvironment } = require('./codexClient');

const DEFAULT_POLL_INTERVAL_MS = 120;
const DEFAULT_HARD_TIMEOUT_MS = 120_000;
const MAX_PROCESS_OUTPUT_BYTES = 64 * 1024;

function resolveCodexCliEntrypoint() {
  return require.resolve('@openai/codex/bin/codex.js');
}

class AppServerReadClient {
  constructor({
    cliEntrypoint = resolveCodexCliEntrypoint(),
    environment = process.env,
    spawnProcess = spawn,
    experimentalApi = false,
  } = {}) {
    this.cliEntrypoint = cliEntrypoint;
    this.environment = buildOAuthEnvironment(environment);
    this.spawnProcess = spawnProcess;
    this.experimentalApi = Boolean(experimentalApi);
    this.process = null;
    this.lineReader = null;
    this.pending = new Map();
    this.nextRequestId = 1;
    this.readyPromise = null;
    this.stderr = '';
  }

  async readThread(threadId) {
    const result = await this.request('thread/read', {
      threadId,
      includeTurns: true,
    });
    return result?.thread || result;
  }

  async request(method, params) {
    await this._ensureReady();
    const id = this.nextRequestId++;

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this._write({ method, id, params });
    });
  }

  close() {
    const child = this.process;
    this.lineReader?.close();
    this.lineReader = null;
    this.process = null;
    this.readyPromise = null;
    this._rejectPending(new Error('Codex app-server reader was closed'));
    child?.kill();
  }

  _ensureReady() {
    if (this.readyPromise) return this.readyPromise;

    this.readyPromise = new Promise((resolve, reject) => {
      let child;
      try {
        child = this.spawnProcess(process.execPath, [this.cliEntrypoint, 'app-server', '--stdio'], {
          env: this.environment,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (error) {
        this.readyPromise = null;
        reject(error);
        return;
      }

      this.process = child;
      this.stderr = '';
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', chunk => {
        this.stderr = appendBounded(this.stderr, chunk, MAX_PROCESS_OUTPUT_BYTES);
      });

      this.lineReader = readline.createInterface({ input: child.stdout });
      this.lineReader.on('line', line => this._handleLine(line, resolve, reject));
      child.once('error', error => this._handleExit(error));
      child.once('exit', code => {
        if (this.process === child) {
          const detail = this.stderr.trim();
          this._handleExit(new Error(`Codex app-server reader exited with code ${code ?? 'unknown'}${detail ? `: ${detail}` : ''}`));
        }
      });

      this._write({
        method: 'initialize',
        id: 0,
        params: {
          clientInfo: {
            name: 'codelexa',
            title: 'Codelexa Desktop Reader',
            version: '1.0.0',
          },
          ...(this.experimentalApi ? { capabilities: { experimentalApi: true } } : {}),
        },
      });
    });

    return this.readyPromise;
  }

  _handleLine(line, resolveReady, rejectReady) {
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      return;
    }

    if (message.id === 0) {
      if (message.error) {
        this.readyPromise = null;
        rejectReady(protocolError(message.error));
        return;
      }
      this._write({ method: 'initialized', params: {} });
      resolveReady();
      return;
    }

    if (message.id === undefined || message.id === null) return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if (message.error) pending.reject(protocolError(message.error));
    else pending.resolve(message.result);
  }

  _write(message) {
    if (!this.process?.stdin?.writable) {
      throw new Error('Codex app-server reader stdin is unavailable');
    }
    this.process.stdin.write(`${JSON.stringify(message)}\n`);
  }

  _handleExit(error) {
    this.lineReader?.close();
    this.lineReader = null;
    this.process = null;
    this.readyPromise = null;
    this._rejectPending(error);
  }

  _rejectPending(error) {
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
  }
}

class DesktopChatService {
  constructor({
    threadId,
    environment = process.env,
    cliEntrypoint = resolveCodexCliEntrypoint(),
    appServerClient,
    spawnProcess = spawn,
    queueMessage,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    continueAfterAbort = false,
    hardTimeoutMs = DEFAULT_HARD_TIMEOUT_MS,
  } = {}) {
    if (!threadId || !String(threadId).trim()) {
      throw new TypeError('threadId is required for Codex Desktop chat');
    }
    if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
      throw new TypeError('pollIntervalMs must be a positive number');
    }
    if (!Number.isFinite(hardTimeoutMs) || hardTimeoutMs <= 0) {
      throw new TypeError('hardTimeoutMs must be a positive number');
    }

    this.threadId = String(threadId).trim();
    this.environment = buildOAuthEnvironment(environment);
    this.cliEntrypoint = cliEntrypoint;
    this.spawnProcess = spawnProcess;
    this.queueMessage = queueMessage;
    this.pollIntervalMs = pollIntervalMs;
    this.continueAfterAbort = Boolean(continueAfterAbort);
    this.hardTimeoutMs = hardTimeoutMs;
    this.appServerClient = appServerClient || new AppServerReadClient({
      cliEntrypoint,
      environment,
      spawnProcess,
    });
    this.turnLock = Promise.resolve();
  }

  send({ userId, message, signal }) {
    if (!userId || !String(userId).trim()) {
      return Promise.reject(new TypeError('userId is required'));
    }
    if (!message || !String(message).trim()) {
      return Promise.reject(new TypeError('message is required'));
    }

    const normalizedMessage = String(message).trim();
    const turn = this.turnLock
      .catch(() => undefined)
      .then(() => this._sendUnlocked(normalizedMessage, signal));
    this.turnLock = turn;
    return turn;
  }

  async _sendUnlocked(message, signal) {
    const startedAt = Date.now();
    throwIfAborted(signal);
    const before = await this.appServerClient.readThread(this.threadId);
    const existingTurnIds = new Set((before?.turns || []).map(turn => turn?.id).filter(Boolean));

    throwIfAborted(signal);
    await this._queueMessage(message, signal);

    while (true) {
      if (Date.now() - startedAt > this.hardTimeoutMs) {
        const error = new Error('Codex Desktop queued turn exceeded the hard timeout');
        error.code = 'CODEX_DESKTOP_HARD_TIMEOUT';
        throw error;
      }
      if (signal?.aborted && !this.continueAfterAbort) throw createDesktopPendingError();
      const thread = await this.appServerClient.readThread(this.threadId);
      const matchingTurn = findCompletedResponse(thread, existingTurnIds, message);
      if (matchingTurn?.error) throw matchingTurn.error;
      if (matchingTurn?.response) {
        return { threadId: this.threadId, response: matchingTurn.response };
      }
      await waitForPoll(this.pollIntervalMs, this.continueAfterAbort ? undefined : signal);
    }
  }

  _queueMessage(message, signal) {
    if (this.queueMessage) {
      return this.queueMessage({ threadId: this.threadId, message, signal });
    }

    return new Promise((resolve, reject) => {
      let child;
      let stdout = '';
      let stderr = '';
      let settled = false;

      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve(result);
      };
      const onAbort = () => {
        child?.kill();
        finish(createAbortError());
      };

      if (signal?.aborted) {
        finish(createAbortError());
        return;
      }

      try {
        child = this.spawnProcess(process.execPath, [
          this.cliEntrypoint,
          'queue',
          '--thread', this.threadId,
          '--message', message,
          '--sandbox', 'danger-full-access',
          '--config', 'approval_policy="never"',
        ], {
          env: this.environment,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (error) {
        finish(error);
        return;
      }

      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', chunk => {
        stdout = appendBounded(stdout, chunk, MAX_PROCESS_OUTPUT_BYTES);
      });
      child.stderr?.on('data', chunk => {
        stderr = appendBounded(stderr, chunk, MAX_PROCESS_OUTPUT_BYTES);
      });
      child.once('error', error => finish(error));
      child.once('exit', code => {
        if (code !== 0) {
          const detail = (stderr || stdout).trim();
          const error = new Error(`Unable to queue message in Codex Desktop${detail ? `: ${detail}` : ''}`);
          error.code = /not logged in|login required|not authenticated|unauthorized/i.test(detail)
            ? 'CODEX_AUTH'
            : 'CODEX_DESKTOP_UNAVAILABLE';
          finish(error);
          return;
        }

        const match = stdout.match(/Queued message\s+([^\s]+)\s+for thread/i);
        finish(null, { queuedSubmissionId: match?.[1] || null });
      });
    });
  }

  close() {
    this.appServerClient.close?.();
  }
}

function findCompletedResponse(thread, existingTurnIds, message) {
  for (const turn of thread?.turns || []) {
    if (turn?.id && existingTurnIds.has(turn.id)) continue;
    const userText = extractUserText(turn);
    if (userText.trim() !== message.trim()) continue;

    if (turn.status === 'failed' || turn.error) {
      const error = new Error(turn.error?.message || 'Codex Desktop turn failed');
      error.code = 'CODEX_DESKTOP_TURN_FAILED';
      return { error };
    }
    if (turn.status !== 'completed') continue;

    const response = extractFinalAgentText(turn);
    if (response) return { response };
  }
  return null;
}

function extractUserText(turn) {
  const item = (turn?.items || []).find(candidate => candidate?.type === 'userMessage');
  return (item?.content || [])
    .filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n')
    .trim();
}

function extractFinalAgentText(turn) {
  const messages = (turn?.items || [])
    .filter(item => item?.type === 'agentMessage' && typeof item.text === 'string');
  const nonEmptyFinal = [...messages].reverse()
    .find(item => item.phase === 'final_answer' && item.text.trim());
  const nonEmptyLatest = [...messages].reverse()
    .find(item => item.text.trim());
  return (nonEmptyFinal || nonEmptyLatest)?.text?.trim() || '';
}

function waitForPoll(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createDesktopPendingError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(createDesktopPendingError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw createAbortError();
}

function createAbortError() {
  const error = new Error('Codex Desktop chat was cancelled before it was queued');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function createDesktopPendingError() {
  const error = new Error('Codex Desktop accepted the message but the answer is still pending');
  error.code = 'CODEX_DESKTOP_PENDING';
  return error;
}

function appendBounded(current, chunk, maxBytes) {
  const next = `${current}${chunk}`;
  if (Buffer.byteLength(next, 'utf8') <= maxBytes) return next;
  return next.slice(-maxBytes);
}

function protocolError(value) {
  const error = new Error(value?.message || 'Codex app-server protocol error');
  error.code = value?.code || 'CODEX_APP_SERVER';
  return error;
}

module.exports = {
  AppServerReadClient,
  DesktopChatService,
  extractFinalAgentText,
  extractUserText,
  findCompletedResponse,
  resolveCodexCliEntrypoint,
};

