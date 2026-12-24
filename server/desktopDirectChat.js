'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { buildOAuthEnvironment } = require('./codexClient');
const { DesktopChatService, extractFinalAgentText, resolveCodexCliEntrypoint } = require('./desktopChat');

const DEFAULT_MODEL = 'gpt-5.6-luna';
const DEFAULT_EFFORT = 'high';
const DEFAULT_SERVICE_TIER = 'priority';
const HARD_TURN_TIMEOUT_MS = 120_000;
const DEFAULT_APP_SERVER_IDLE_MS = 10_000;
const MAX_PROCESS_OUTPUT_BYTES = 64 * 1024;

class DesktopDirectChatService {
  constructor({
    threadId,
    environment = process.env,
    commandSpec,
    directTurn,
    queueFallback,
    spawnProcess = spawn,
    appServerIdleMs = DEFAULT_APP_SERVER_IDLE_MS,
    model = DEFAULT_MODEL,
    effort = DEFAULT_EFFORT,
    serviceTier = DEFAULT_SERVICE_TIER,
    developerInstructions = '',
  } = {}) {
    if (!threadId || !String(threadId).trim()) {
      throw new TypeError('threadId is required for Codex Desktop chat');
    }

    this.threadId = String(threadId).trim();
    this.environment = buildOAuthEnvironment(environment);
    this.commandSpec = commandSpec || resolveDesktopCodexCommand({ environment });
    this.directSession = directTurn ? null : new DesktopAppServerSession({
      threadId: this.threadId,
      environment: this.environment,
      commandSpec: this.commandSpec,
      spawnProcess,
      idleKillMs: appServerIdleMs,
      model,
      effort,
      serviceTier,
      developerInstructions,
    });
    this.directTurn = directTurn || (input => this.directSession.sendTurn(input));
    this.directSession?.prewarm();
    this.model = model;
    this.effort = effort;
    this.serviceTier = serviceTier;
    this.developerInstructions = String(developerInstructions || '').trim();
    this.queueFallback = queueFallback || new DesktopChatService({
      threadId: this.threadId,
      environment,
      continueAfterAbort: true,
      queueMessage: input => queueWithCodexCommand({
        ...input,
        commandSpec: this.commandSpec,
        environment: this.environment,
      }),
    });
    this.turnLock = Promise.resolve();
  }

  send({ userId, message, signal, onCommentary, onAnswerDelta }) {
    if (!userId || !String(userId).trim()) {
      return Promise.reject(new TypeError('userId is required'));
    }
    if (!message || !String(message).trim()) {
      return Promise.reject(new TypeError('message is required'));
    }

    const normalizedMessage = String(message).trim();
    const turn = this.turnLock
      .catch(() => undefined)
      .then(() => this._sendUnlocked(normalizedMessage, userId, signal, onCommentary, onAnswerDelta));
    this.turnLock = turn;
    return turn;
  }

  async _sendUnlocked(message, userId, signal, onCommentary, onAnswerDelta) {
    try {
      const response = await this.directTurn({
        threadId: this.threadId,
        message,
        signal,
        commandSpec: this.commandSpec,
        environment: this.environment,
        model: this.model,
        effort: this.effort,
        serviceTier: this.serviceTier,
        developerInstructions: this.developerInstructions,
        onCommentary,
        onAnswerDelta,
      });
      return { threadId: this.threadId, response, transport: 'direct' };
    } catch (error) {
      if (!isActiveWriterError(error)) throw error;
      const result = await this.queueFallback.send({ userId, message, signal });
      return { ...result, transport: 'queue-fallback' };
    }
  }

  close() {
    this.directSession?.close();
    this.queueFallback.close?.();
  }
}

class DesktopAppServerSession {
  constructor({
    threadId,
    environment = process.env,
    commandSpec,
    spawnProcess = spawn,
    idleKillMs = DEFAULT_APP_SERVER_IDLE_MS,
    hardTimeoutMs = HARD_TURN_TIMEOUT_MS,
    model = DEFAULT_MODEL,
    effort = DEFAULT_EFFORT,
    serviceTier = DEFAULT_SERVICE_TIER,
    developerInstructions = '',
  } = {}) {
    if (!threadId || !String(threadId).trim()) {
      throw new TypeError('threadId is required');
    }
    if (!Number.isFinite(idleKillMs) || idleKillMs <= 0) {
      throw new TypeError('idleKillMs must be a positive number');
    }

    this.threadId = String(threadId).trim();
    this.environment = buildOAuthEnvironment(environment);
    this.commandSpec = commandSpec || resolveDesktopCodexCommand({ environment });
    this.spawnProcess = spawnProcess;
    this.idleKillMs = idleKillMs;
    this.hardTimeoutMs = hardTimeoutMs;
    this.model = model;
    this.effort = effort;
    this.serviceTier = serviceTier;
    this.developerInstructions = String(developerInstructions || '').trim();

    this.child = null;
    this.reader = null;
    this.stderr = '';
    this.initialized = false;
    this.writerAcquired = false;
    this.closed = false;
    this.requestSeq = 0;
    this.pendingRequests = new Map();
    this.initializePromise = null;
    this.activeTurn = null;
    this.idleTimer = null;
  }

  prewarm() {
    if (this.closed) return;
    this._ensureInitialized().catch(() => undefined);
  }

  async sendTurn({ message, signal, onCommentary, onAnswerDelta } = {}) {
    if (!message || !String(message).trim()) {
      throw new TypeError('message is required');
    }
    if (signal?.aborted) {
      throw createAbortError();
    }

    this._clearIdleTimer();
    let dispatched = false;
    try {
      await this._ensureInitialized();
      if (signal?.aborted) throw createAbortError();

      await this._ensureWriter();
      if (signal?.aborted) {
        this._disposeProcess();
        throw createAbortError();
      }

      const response = await new Promise((resolve, reject) => {
        const activeTurn = {
          turnId: null,
          dispatched: false,
          recoveringFinalResponse: false,
          phases: new Map(),
          onCommentary,
          onAnswerDelta,
          resolve,
          reject,
          signal,
          abortHandler: null,
          hardTimer: null,
        };
        this.activeTurn = activeTurn;

        activeTurn.abortHandler = () => {
          if (activeTurn.dispatched) return;
          this._finishActiveTurn(createAbortError(), undefined, { dispose: true });
        };
        signal?.addEventListener('abort', activeTurn.abortHandler, { once: true });

        activeTurn.hardTimer = setTimeout(() => {
          const error = new Error('Codex Desktop direct turn exceeded the hard timeout');
          error.code = activeTurn.dispatched
            ? 'CODEX_DESKTOP_TURN_UNCERTAIN'
            : 'CODEX_DESKTOP_HARD_TIMEOUT';
          if (activeTurn.dispatched) error.dispatched = true;
          this._finishActiveTurn(error, undefined, { dispose: true });
        }, this.hardTimeoutMs);
        activeTurn.hardTimer.unref?.();

        this._request('turn/start', {
          threadId: this.threadId,
          input: [{ type: 'text', text: String(message).trim() }],
          approvalPolicy: 'never',
          ...(this.model ? { model: this.model } : {}),
          ...(this.effort ? { effort: this.effort } : {}),
          summary: 'none',
          ...(this.serviceTier ? { serviceTier: this.serviceTier } : {}),
        }, {
          onWritten: () => {
            activeTurn.dispatched = true;
            dispatched = true;
          },
        }).then(result => {
          if (this.activeTurn !== activeTurn) return;
          activeTurn.turnId = result?.turn?.id || null;
        }).catch(error => {
          if (this.activeTurn !== activeTurn) return;
          this._finishActiveTurn(error, undefined, { dispose: true });
        });
      });

      this._scheduleIdleKill();
      return response;
    } catch (error) {
      if (!dispatched && error?.code !== 'CODEX_DESKTOP_ACTIVE_WRITER' && error?.name === 'AbortError') {
        this._disposeProcess();
      } else if (!dispatched && error?.code === 'CODEX_DESKTOP_ACTIVE_WRITER') {
        this._scheduleIdleKill();
      }
      throw error;
    }
  }

  close() {
    this.closed = true;
    this._clearIdleTimer();
    this._disposeProcess();
  }

  async _ensureInitialized() {
    if (this.closed) {
      const error = new Error('Codex Desktop app-server session is closed');
      error.code = 'CODEX_DESKTOP_UNAVAILABLE';
      throw error;
    }
    if (this.child && this.initialized) return;
    if (this.initializePromise) return this.initializePromise;

    const spec = this.commandSpec;
    const args = [...spec.argsPrefix, 'app-server', '--stdio'];

    try {
      this.child = this.spawnProcess(spec.command, args, {
        env: this.environment,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      this.child = null;
      throw mapDesktopError(error);
    }

    this.stderr = '';
    this.initialized = false;
    this.writerAcquired = false;
    this.pendingRequests.clear();

    const child = this.child;
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', chunk => {
      if (child === this.child) {
        this.stderr = appendBounded(this.stderr, chunk, MAX_PROCESS_OUTPUT_BYTES);
      }
    });
    this.reader = readline.createInterface({ input: child.stdout });
    this.reader.on('line', line => {
      if (child === this.child) this._handleLine(line);
    });
    child.once('error', error => this._handleProcessFailure(mapDesktopError(error), child));
    child.once('exit', code => {
      if (child !== this.child) return;
      const detail = this.stderr.trim();
      const error = new Error(
        'Codex Desktop app-server exited before the turn completed (code '
          + (code ?? 'unknown') + ')' + (detail ? ': ' + detail : '')
      );
      error.code = this.initialized ? 'CODEX_DESKTOP_UNAVAILABLE' : 'CODEX_AUTH';
      this._handleProcessFailure(mapDesktopError(error), child);
    });

    this.initializePromise = this._request('initialize', {
      clientInfo: {
        name: 'codelexa',
        title: 'Codelexa Alexa Bridge',
        version: '1.0.0',
      },
    }).then(() => {
      this.initialized = true;
      writeJson(this.child, { method: 'initialized', params: {} });
    }).finally(() => {
      this.initializePromise = null;
    });

    return this.initializePromise;
  }

  async _ensureWriter() {
    if (this.writerAcquired) return;
    try {
      await this._request('thread/resume', {
        threadId: this.threadId,
        excludeTurns: true,
        sandbox: 'danger-full-access',
        approvalPolicy: 'never',
        ...(this.model ? { model: this.model } : {}),
        ...(this.serviceTier ? { serviceTier: this.serviceTier } : {}),
        ...(this.developerInstructions ? { developerInstructions: this.developerInstructions } : {}),
      });
      this.writerAcquired = true;
    } catch (error) {
      throw mapDesktopError(error);
    }
  }

  _request(method, params, { onWritten } = {}) {
    if (!this.child) {
      const error = new Error('Codex Desktop app-server is unavailable');
      error.code = 'CODEX_DESKTOP_UNAVAILABLE';
      return Promise.reject(error);
    }

    const id = ++this.requestSeq;
    return new Promise((resolve, reject) => {
      this.pendingRequests.set(id, { resolve, reject });
      try {
        writeJson(this.child, { method, id, params });
        onWritten?.();
      } catch (error) {
        this.pendingRequests.delete(id);
        reject(mapDesktopError(error));
      }
    });
  }

  _handleLine(line) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }

    if (event.id !== undefined && this.pendingRequests.has(event.id)) {
      const pending = this.pendingRequests.get(event.id);
      this.pendingRequests.delete(event.id);
      if (event.error) pending.reject(protocolError(event.error));
      else pending.resolve(event.result);
      return;
    }

    const activeTurn = this.activeTurn;
    if (!activeTurn) return;

    captureAgentMessagePhase(event, {
      threadId: this.threadId,
      turnId: activeTurn.turnId,
      phases: activeTurn.phases,
    });

    const answerDelta = extractFinalAnswerDelta(event, {
      threadId: this.threadId,
      turnId: activeTurn.turnId,
      phases: activeTurn.phases,
    });
    if (answerDelta) {
      try {
        Promise.resolve(activeTurn.onAnswerDelta?.(answerDelta)).catch(() => undefined);
      } catch {}
      return;
    }

    const commentary = extractCompletedCommentary(event, {
      threadId: this.threadId,
      turnId: activeTurn.turnId,
    });
    if (commentary) {
      try {
        Promise.resolve(activeTurn.onCommentary?.(commentary)).catch(() => undefined);
      } catch {}
      return;
    }

    if (event.method !== 'turn/completed') return;
    if (event.params?.threadId !== this.threadId) return;
    const turn = event.params?.turn;
    if (activeTurn.turnId && turn?.id !== activeTurn.turnId) return;

    if (turn?.status === 'failed' || turn?.error) {
      const error = new Error(turn?.error?.message || 'Codex Desktop turn failed');
      error.code = 'CODEX_DESKTOP_TURN_FAILED';
      this._finishActiveTurn(error, undefined, { dispose: true });
      return;
    }

    const response = extractFinalAgentText(turn);
    if (response) {
      this._finishActiveTurn(null, response);
      return;
    }
    if (activeTurn.recoveringFinalResponse) return;

    activeTurn.recoveringFinalResponse = true;
    this._request('thread/read', {
      threadId: this.threadId,
      includeTurns: true,
    }).then(result => {
      if (this.activeTurn !== activeTurn) return;
      const thread = result?.thread || result;
      const recovered = extractFinalAgentText(findRecoveredTurn(thread, activeTurn.turnId));
      if (recovered) {
        this._finishActiveTurn(null, recovered);
        return;
      }
      const error = new Error('Codex Desktop completed without a final response');
      error.code = 'CODEX_EMPTY_RESPONSE';
      this._finishActiveTurn(error, undefined, { dispose: true });
    }).catch(error => {
      if (this.activeTurn === activeTurn) {
        this._finishActiveTurn(error, undefined, { dispose: true });
      }
    });
  }

  _finishActiveTurn(error, value, { dispose = false } = {}) {
    const activeTurn = this.activeTurn;
    if (!activeTurn) return;
    this.activeTurn = null;
    clearTimeout(activeTurn.hardTimer);
    activeTurn.signal?.removeEventListener('abort', activeTurn.abortHandler);
    if (dispose) this._disposeProcess();
    if (error) activeTurn.reject(error);
    else activeTurn.resolve(value);
  }

  _handleProcessFailure(error, sourceChild) {
    if (sourceChild && sourceChild !== this.child) return;
    const activeTurn = this.activeTurn;
    if (activeTurn?.dispatched) {
      error.code = 'CODEX_DESKTOP_TURN_UNCERTAIN';
      error.dispatched = true;
    }

    for (const pending of this.pendingRequests.values()) {
      pending.reject(error);
    }
    this.pendingRequests.clear();

    if (activeTurn) {
      this._finishActiveTurn(error, undefined, { dispose: false });
    }
    this._resetProcessState();
  }

  _disposeProcess() {
    const child = this.child;
    const pendingError = new Error('Codex Desktop app-server session was disposed');
    pendingError.code = 'CODEX_DESKTOP_UNAVAILABLE';
    for (const pending of this.pendingRequests.values()) pending.reject(pendingError);
    this.pendingRequests.clear();
    this._resetProcessState();
    if (child && !child.killed) child.kill();
  }

  _resetProcessState() {
    this._clearIdleTimer();
    this.reader?.close();
    this.reader = null;
    this.child = null;
    this.initialized = false;
    this.writerAcquired = false;
    this.initializePromise = null;
    this.stderr = '';
  }

  _scheduleIdleKill() {
    this._clearIdleTimer();
    if (this.closed || !this.child || this.activeTurn) return;
    this.idleTimer = setTimeout(() => {
      const shouldRewarm = !this.closed;
      this._disposeProcess();
      if (shouldRewarm) this.prewarm();
    }, this.idleKillMs);
    this.idleTimer.unref?.();
  }

  _clearIdleTimer() {
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}

function createDesktopThread({
  environment = process.env,
  commandSpec,
  workingDirectory = process.cwd(),
  name = 'Codelexa - Alexa Voice Chat',
  bootstrapMessage = 'Este hilo está dedicado al chat diario de Codelexa con Alexa. Respondé únicamente LISTO.',
  model = DEFAULT_MODEL,
  effort = DEFAULT_EFFORT,
  serviceTier = DEFAULT_SERVICE_TIER,
  developerInstructions = '',
  spawnProcess = spawn,
  hardTimeoutMs = HARD_TURN_TIMEOUT_MS,
} = {}) {
  const spec = commandSpec || resolveDesktopCodexCommand({ environment });
  const args = [...spec.argsPrefix, 'app-server', '--stdio'];

  return new Promise((resolve, reject) => {
    let child;
    let reader;
    let threadId = null;
    let turnId = null;
    let settled = false;
    let recoveringFinalResponse = false;
    let stderr = '';
    let hardTimer;

    const cleanup = ({ kill = true } = {}) => {
      clearTimeout(hardTimer);
      reader?.close();
      reader = null;
      if (kill && child && !child.killed) child.kill();
    };
    const finish = (error, value, options) => {
      if (settled) return;
      settled = true;
      cleanup(options);
      if (error) reject(error);
      else resolve(value);
    };

    try {
      child = spawnProcess(spec.command, args, {
        env: buildOAuthEnvironment(environment),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      finish(mapDesktopError(error));
      return;
    }

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', chunk => {
      stderr = appendBounded(stderr, chunk, MAX_PROCESS_OUTPUT_BYTES);
    });
    reader = readline.createInterface({ input: child.stdout });
    reader.on('line', line => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }

      if (event.id === 0) {
        if (event.error) return finish(protocolError(event.error));
        writeJson(child, { method: 'initialized', params: {} });
        writeJson(child, {
          method: 'thread/start',
          id: 1,
          params: {
            threadSource: 'user',
            historyMode: 'paginated',
            cwd: path.resolve(workingDirectory),
            sandbox: 'danger-full-access',
            approvalPolicy: 'never',
            model,
            serviceTier,
            ...(developerInstructions ? { developerInstructions: String(developerInstructions) } : {}),
          },
        });
        return;
      }

      if (event.id === 1) {
        if (event.error) return finish(protocolError(event.error));
        threadId = event.result?.thread?.id || null;
        if (!threadId) {
          const error = new Error('Codex did not return a thread id');
          error.code = 'CODEX_DESKTOP_THREAD_CREATE_FAILED';
          finish(error);
          return;
        }
        writeJson(child, {
          method: 'thread/name/set',
          id: 2,
          params: { threadId, name },
        });
        return;
      }

      if (event.id === 2) {
        if (event.error) return finish(protocolError(event.error));
        writeJson(child, {
          method: 'turn/start',
          id: 3,
          params: {
            threadId,
            input: [{ type: 'text', text: bootstrapMessage }],
            approvalPolicy: 'never',
            model,
            effort,
            summary: 'none',
            serviceTier,
          },
        });
        return;
      }

      if (event.id === 3) {
        if (event.error) return finish(protocolError(event.error));
        turnId = event.result?.turn?.id || null;
        return;
      }

      if (event.method !== 'turn/completed') return;
      if (event.params?.threadId !== threadId) return;
      const turn = event.params?.turn;
      if (turnId && turn?.id !== turnId) return;
      if (turn?.status === 'failed' || turn?.error) {
        const error = new Error(turn?.error?.message || 'Codex bootstrap turn failed');
        error.code = 'CODEX_DESKTOP_TURN_FAILED';
        finish(error);
        return;
      }
      finish(null, {
        threadId,
        response: extractFinalAgentText(turn),
        commandSpec: spec,
      });
    });

    child.once('error', error => finish(mapDesktopError(error)));
    child.once('exit', code => {
      if (settled) return;
      const detail = stderr.trim();
      const error = new Error(
        `Codex Desktop app-server exited while creating the chat (code ${code ?? 'unknown'})${detail ? `: ${detail}` : ''}`
      );
      error.code = 'CODEX_DESKTOP_THREAD_CREATE_FAILED';
      finish(mapDesktopError(error), undefined, { kill: false });
    });
    hardTimer = setTimeout(() => {
      const error = new Error('Timed out while creating the Codex Desktop chat');
      error.code = 'CODEX_DESKTOP_HARD_TIMEOUT';
      finish(error);
    }, hardTimeoutMs);
    hardTimer.unref?.();

    writeJson(child, {
      method: 'initialize',
      id: 0,
      params: {
        clientInfo: {
          name: 'codelexa_setup',
          title: 'Codelexa Setup',
          version: '1.0.0',
        },
        capabilities: { experimentalApi: true },
      },
    });
  });
}

function runDirectDesktopTurn({
  threadId,
  message,
  signal,
  commandSpec,
  environment = process.env,
  model = DEFAULT_MODEL,
  effort = DEFAULT_EFFORT,
  serviceTier = DEFAULT_SERVICE_TIER,
  developerInstructions = '',
  spawnProcess = spawn,
  hardTimeoutMs = HARD_TURN_TIMEOUT_MS,
  onCommentary,
  onAnswerDelta,
}) {
  if (!threadId || !String(threadId).trim()) {
    return Promise.reject(new TypeError('threadId is required'));
  }
  if (!message || !String(message).trim()) {
    return Promise.reject(new TypeError('message is required'));
  }

  const spec = commandSpec || resolveDesktopCodexCommand({ environment });
  const args = [...spec.argsPrefix, 'app-server', '--stdio'];
  const childEnvironment = buildOAuthEnvironment(environment);

  return new Promise((resolve, reject) => {
    let child;
    let reader;
    let initialized = false;
    let turnStarted = false;
    let turnDispatched = false;
    let turnId = null;
    let settled = false;
    let stderr = '';
    let hardTimer;
    const agentMessagePhases = new Map();

    const cleanup = ({ kill = true } = {}) => {
      clearTimeout(hardTimer);
      signal?.removeEventListener('abort', onAbort);
      reader?.close();
      reader = null;
      if (kill && child && !child.killed) child.kill();
    };

    const finish = (error, value, options) => {
      if (settled) return;
      settled = true;
      cleanup(options);
      if (error) reject(error);
      else resolve(value);
    };

    const onAbort = () => {
      // Once the turn has started, allow Codex to finish and persist it in the
      // Desktop-visible thread even if Alexa has already exhausted its window.
      // A hard timeout still guarantees cleanup.
      if (!turnDispatched) {
        finish(createAbortError());
      }
    };

    if (signal?.aborted) {
      finish(createAbortError());
      return;
    }

    try {
      child = spawnProcess(spec.command, args, {
        env: childEnvironment,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      finish(mapDesktopError(error));
      return;
    }

    signal?.addEventListener('abort', onAbort, { once: true });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', chunk => {
      stderr = appendBounded(stderr, chunk, MAX_PROCESS_OUTPUT_BYTES);
    });

    reader = readline.createInterface({ input: child.stdout });
    reader.on('line', line => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }

      if (event.id === 0) {
        if (event.error) {
          finish(protocolError(event.error));
          return;
        }
        initialized = true;
        writeJson(child, { method: 'initialized', params: {} });
        writeJson(child, {
          method: 'thread/resume',
          id: 1,
          params: {
            threadId,
            excludeTurns: true,
            sandbox: 'danger-full-access',
            approvalPolicy: 'never',
            ...(model ? { model } : {}),
            ...(serviceTier ? { serviceTier } : {}),
            ...(developerInstructions ? { developerInstructions: String(developerInstructions) } : {}),
          },
        });
        return;
      }

      if (event.id === 1) {
        if (event.error) {
          finish(protocolError(event.error));
          return;
        }
        if (signal?.aborted) {
          finish(createAbortError());
          return;
        }

        writeJson(child, {
          method: 'turn/start',
          id: 2,
          params: {
            threadId,
            input: [{ type: 'text', text: message }],
            approvalPolicy: 'never',
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
            summary: 'none',
            ...(serviceTier ? { serviceTier } : {}),
          },
        });
        turnDispatched = true;
        return;
      }

      if (event.id === 2) {
        if (event.error) {
          finish(protocolError(event.error));
          return;
        }
        turnId = event.result?.turn?.id || null;
        turnStarted = true;
        return;
      }

      captureAgentMessagePhase(event, { threadId, turnId, phases: agentMessagePhases });
      const answerDelta = extractFinalAnswerDelta(event, { threadId, turnId, phases: agentMessagePhases });
      if (answerDelta) {
        try {
          Promise.resolve(onAnswerDelta?.(answerDelta)).catch(() => undefined);
        } catch {
          // Progressive answer speech is best-effort and must never fail the Codex turn.
        }
        return;
      }


      const commentary = extractCompletedCommentary(event, { threadId, turnId });
      if (commentary) {
        try {
          Promise.resolve(onCommentary?.(commentary)).catch(() => undefined);
        } catch {
          // Progressive speech is best-effort and must never fail the Codex turn.
        }
        return;
      }

      if (event.id === 3 && recoveringFinalResponse) {
        if (event.error) {
          finish(protocolError(event.error));
          return;
        }
        const thread = event.result?.thread || event.result;
        const recoveredTurn = findRecoveredTurn(thread, turnId);
        const recovered = extractFinalAgentText(recoveredTurn);
        if (recovered) {
          finish(null, recovered);
          return;
        }
        const error = new Error('Codex Desktop completed without a final response');
        error.code = 'CODEX_EMPTY_RESPONSE';
        finish(error);
        return;
      }

      if (event.method !== 'turn/completed') return;
      if (event.params?.threadId !== threadId) return;
      const turn = event.params?.turn;
      if (turnId && turn?.id !== turnId) return;

      if (turn?.status === 'failed' || turn?.error) {
        const error = new Error(turn?.error?.message || 'Codex Desktop turn failed');
        error.code = 'CODEX_DESKTOP_TURN_FAILED';
        finish(error);
        return;
      }

      const response = extractFinalAgentText(turn);
      if (!response) {
        recoveringFinalResponse = true;
        writeJson(child, {
          method: 'thread/read',
          id: 3,
          params: { threadId, includeTurns: true },
        });
        return;
      }
      finish(null, response);
    });

    child.once('error', error => {
      const mapped = mapDesktopError(error);
      if (turnDispatched) {
        mapped.code = 'CODEX_DESKTOP_TURN_UNCERTAIN';
        mapped.dispatched = true;
      }
      finish(mapped);
    });
    child.once('exit', code => {
      if (settled) return;
      const detail = stderr.trim();
      const error = new Error(
        `Codex Desktop app-server exited before the turn completed (code ${code ?? 'unknown'})${detail ? `: ${detail}` : ''}`
      );
      error.code = initialized ? 'CODEX_DESKTOP_UNAVAILABLE' : 'CODEX_AUTH';
      const mapped = mapDesktopError(error);
      if (turnDispatched) {
        mapped.code = 'CODEX_DESKTOP_TURN_UNCERTAIN';
        mapped.dispatched = true;
      }
      finish(mapped, undefined, { kill: false });
    });

    hardTimer = setTimeout(() => {
      const error = new Error('Codex Desktop direct turn exceeded the hard timeout');
      error.code = turnDispatched ? 'CODEX_DESKTOP_TURN_UNCERTAIN' : 'CODEX_DESKTOP_HARD_TIMEOUT';
      if (turnDispatched) error.dispatched = true;
      finish(error);
    }, hardTimeoutMs);
    hardTimer.unref?.();

    writeJson(child, {
      method: 'initialize',
      id: 0,
      params: {
        clientInfo: {
          name: 'codelexa',
          title: 'Codelexa Alexa Bridge',
          version: '1.0.0',
        },
      },
    });
  });
}

function queueWithCodexCommand({
  threadId,
  message,
  signal,
  commandSpec,
  environment = process.env,
  spawnProcess = spawn,
}) {
  const spec = commandSpec || resolveDesktopCodexCommand({ environment });
  const args = [
    ...spec.argsPrefix,
    'queue',
    '--thread', String(threadId),
    '--message', String(message),
    '--sandbox', 'danger-full-access',
    '--config', 'approval_policy="never"',
  ];

  return new Promise((resolve, reject) => {
    let child;
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(value);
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
      child = spawnProcess(spec.command, args, {
        env: buildOAuthEnvironment(environment),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      finish(mapDesktopError(error));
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
    child.once('error', error => finish(mapDesktopError(error)));
    child.once('exit', code => {
      if (code !== 0) {
        const detail = (stderr || stdout).trim();
        const error = new Error(`Unable to queue message in Codex Desktop${detail ? `: ${detail}` : ''}`);
        error.code = 'CODEX_DESKTOP_UNAVAILABLE';
        finish(mapDesktopError(error));
        return;
      }

      const match = stdout.match(/Queued message\s+([^\s]+)\s+for thread/i);
      finish(null, { queuedSubmissionId: match?.[1] || null });
    });
  });
}

function resolveDesktopCodexCommand({ environment = process.env } = {}) {
  const override = String(environment.CODELEXA_CODEX_EXECUTABLE || '').trim();
  if (override) {
    if (!fs.existsSync(override)) {
      throw new Error(`CODELEXA_CODEX_EXECUTABLE does not exist: ${override}`);
    }
    return { command: override, argsPrefix: [], source: 'override' };
  }

  if (process.platform === 'win32') {
    const localAppData = String(environment.LOCALAPPDATA || '').trim();
    if (localAppData) {
      const root = path.join(localAppData, 'OpenAI', 'Codex', 'bin');
      try {
        const candidates = fs.readdirSync(root, { withFileTypes: true })
          .filter(entry => entry.isDirectory())
          .map(entry => path.join(root, entry.name, 'codex.exe'))
          .filter(candidate => fs.existsSync(candidate))
          .map(candidate => ({ candidate, mtimeMs: fs.statSync(candidate).mtimeMs }))
          .sort((a, b) => b.mtimeMs - a.mtimeMs);
        if (candidates[0]) {
          return { command: candidates[0].candidate, argsPrefix: [], source: 'desktop' };
        }
      } catch {
        // Fall through to the npm-pinned CLI.
      }
    }
  }

  return {
    command: process.execPath,
    argsPrefix: [resolveCodexCliEntrypoint()],
    source: 'npm',
  };
}

function captureAgentMessagePhase(event, { threadId, turnId, phases } = {}) {
  if (!(phases instanceof Map) || event?.method !== 'item/started') return '';
  if (threadId && event?.params?.threadId !== threadId) return '';
  if (turnId && event?.params?.turnId !== turnId) return '';
  const item = event?.params?.item;
  if (item?.type !== 'agentMessage' || !item?.id) return '';
  const phase = String(item.phase || '');
  if (!phase) return '';
  phases.set(String(item.id), phase);
  return phase;
}

function extractFinalAnswerDelta(event, { threadId, turnId, phases } = {}) {
  if (event?.method !== 'item/agentMessage/delta') return '';
  if (threadId && event?.params?.threadId !== threadId) return '';
  if (turnId && event?.params?.turnId !== turnId) return '';
  const itemId = String(event?.params?.itemId || '');
  if (!itemId || !(phases instanceof Map) || phases.get(itemId) !== 'final_answer') return '';
  return typeof event?.params?.delta === 'string' ? event.params.delta : '';
}
function extractCompletedCommentary(event, { threadId, turnId } = {}) {
  if (event?.method !== 'item/completed') return '';
  if (threadId && event?.params?.threadId && event.params.threadId !== threadId) return '';
  if (turnId && event?.params?.turnId && event.params.turnId !== turnId) return '';
  const item = event?.params?.item;
  if (item?.type !== 'agentMessage' || item?.phase !== 'commentary') return '';
  return typeof item.text === 'string' ? item.text.trim() : '';
}

function isActiveWriterError(error) {
  return /already has an active writer|active writer/i.test(String(error?.message || error || ''));
}

function writeJson(child, value) {
  if (!child?.stdin?.writable) {
    throw new Error('Codex Desktop app-server stdin is unavailable');
  }
  child.stdin.write(`${JSON.stringify(value)}\n`);
}

function findRecoveredTurn(thread, turnId) {
  if (!turnId) return null;
  return (thread?.turns || []).find(candidate => candidate?.id === turnId) || null;
}
function createAbortError() {
  const error = new Error('Codex Desktop turn was cancelled before it started');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function protocolError(value) {
  const error = new Error(value?.message || 'Codex app-server protocol error');
  error.code = value?.code || 'CODEX_APP_SERVER';
  return mapDesktopError(error);
}

function mapDesktopError(error) {
  const message = String(error?.message || error || '');
  if (/\b401\b|unauthorized|login required|not logged in|not authenticated|sign in again/i.test(message)) {
    error.code = 'CODEX_AUTH';
  } else if (/no rollout found|thread.+not found/i.test(message)) {
    error.code = 'CODEX_DESKTOP_THREAD_MISSING';
  } else if (isActiveWriterError(error)) {
    error.code = 'CODEX_DESKTOP_ACTIVE_WRITER';
  }
  return error;
}

function appendBounded(current, chunk, maxBytes) {
  const next = `${current}${chunk}`;
  if (Buffer.byteLength(next, 'utf8') <= maxBytes) return next;
  return next.slice(-maxBytes);
}

module.exports = {
  DEFAULT_APP_SERVER_IDLE_MS,
  DEFAULT_EFFORT,
  DEFAULT_MODEL,
  DEFAULT_SERVICE_TIER,
  DesktopAppServerSession,
  DesktopDirectChatService,
  createDesktopThread,
  captureAgentMessagePhase,
  extractCompletedCommentary,
  extractFinalAnswerDelta,
  findRecoveredTurn,
  isActiveWriterError,
  queueWithCodexCommand,
  resolveDesktopCodexCommand,
  runDirectDesktopTurn,
};


