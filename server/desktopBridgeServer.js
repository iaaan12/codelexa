'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const {
  BRIDGE_PROTOCOL_VERSION,
  MAX_BRIDGE_FRAME_BYTES,
  MAX_BRIDGE_MESSAGE_BYTES,
  computePayloadHash,
  contentHashForServerEvent,
  getDefaultDesktopBridgePipePath,
  getDesktopBridgeJournalPath,
  loadOrCreateDesktopBridgeSecret,
  signClientRequest,
  signServerEvent,
  timingSafeEqualText,
  writeJsonLine,
} = require('./desktopBridgeProtocol');

class DesktopBridgeJournal {
  constructor(filePath, { maxEntries = 256 } = {}) {
    this.filePath = path.resolve(filePath);
    this.maxEntries = maxEntries;
    this.entries = new Map();
    this._load();
  }

  accept(requestId, payloadHash) {
    const existing = this.entries.get(requestId);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        const error = new Error('Desktop bridge request id was reused with different content');
        error.code = 'CODELEXA_DESKTOP_BRIDGE_ID_CONFLICT';
        throw error;
      }
      return { duplicate: true, entry: existing };
    }
    const entry = { requestId, payloadHash, status: 'accepted', updatedAt: Date.now() };
    this.entries.set(requestId, entry);
    this._persist();
    return { duplicate: false, entry };
  }

  mark(requestId, status) {
    const entry = this.entries.get(requestId);
    if (!entry) return;
    entry.status = status;
    entry.updatedAt = Date.now();
    this._persist();
  }

  _load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (!Array.isArray(parsed)) return;
      for (const entry of parsed.slice(-this.maxEntries)) {
        if (!entry?.requestId || !entry?.payloadHash) continue;
        this.entries.set(String(entry.requestId), {
          requestId: String(entry.requestId),
          payloadHash: String(entry.payloadHash),
          status: String(entry.status || 'accepted'),
          updatedAt: Number(entry.updatedAt) || 0,
        });
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        // Corrupt journals fail closed for replays only after a new clean journal is written.
      }
    }
  }

  _persist() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const values = [...this.entries.values()]
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .slice(-this.maxEntries);
    this.entries = new Map(values.map(entry => [entry.requestId, entry]));
    const tempPath = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(values), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tempPath, this.filePath);
  }
}

class DesktopBridgeServer {
  constructor({
    chatService,
    environment = process.env,
    pipePath = getDefaultDesktopBridgePipePath(environment),
    secret = loadOrCreateDesktopBridgeSecret(environment),
    journal = new DesktopBridgeJournal(getDesktopBridgeJournalPath(environment)),
    logger = console,
    createServer = handler => net.createServer(handler),
    afterTurn = null,
  } = {}) {
    if (!chatService || typeof chatService.send !== 'function') {
      throw new TypeError('chatService.send is required');
    }
    this.chatService = chatService;
    this.pipePath = pipePath;
    this.secret = secret;
    this.journal = journal;
    this.logger = logger;
    this.createServer = createServer;
    this.afterTurn = typeof afterTurn === 'function' ? afterTurn : null;
    this.server = null;
    this.sockets = new Set();
    this.turnLock = Promise.resolve();
  }

  async start() {
    if (this.server) return;
    this.server = this.createServer(socket => this._handleConnection(socket));
    await new Promise((resolve, reject) => {
      const onError = error => {
        this.server?.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        this.server?.off('error', onError);
        resolve();
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(this.pipePath);
    });
  }

  async close() {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.chatService.close?.();
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    await new Promise(resolve => server.close(() => resolve()));
  }

  _handleConnection(socket) {
    this.sockets.add(socket);
    socket.setEncoding('utf8');
    let buffer = '';
    let handled = false;

    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.on('data', chunk => {
      if (handled) return;
      buffer += chunk;
      if (Buffer.byteLength(buffer, 'utf8') > MAX_BRIDGE_FRAME_BYTES) {
        socket.destroy();
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      handled = true;
      const line = buffer.slice(0, newline);
      this._handleRequestLine(socket, line).catch(error => {
        this.logger.error('[codelexa-desktop-bridge] Request failed:', error?.message || String(error));
        socket.destroy();
      });
    });
  }

  async _handleRequestLine(socket, line) {
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      this._sendError(socket, '', 'CODELEXA_DESKTOP_BRIDGE_PROTOCOL', 'Invalid bridge frame');
      return;
    }

    const requestId = String(frame.requestId || '').trim();
    const userId = String(frame.userId || '').trim();
    const message = String(frame.message || '').trim();
    const payloadHash = computePayloadHash(userId, message);
    const validAuth = timingSafeEqualText(
      signClientRequest(this.secret, requestId, payloadHash),
      String(frame.auth || '')
    );

    if (
      frame.version !== BRIDGE_PROTOCOL_VERSION
      || frame.type !== 'execute'
      || !requestId
      || !userId
      || !message
      || Buffer.byteLength(message, 'utf8') > MAX_BRIDGE_MESSAGE_BYTES
      || frame.payloadHash !== payloadHash
      || !validAuth
    ) {
      this._sendError(socket, requestId, 'CODELEXA_DESKTOP_BRIDGE_AUTH', 'Bridge request rejected');
      return;
    }

    let accepted;
    try {
      accepted = this.journal.accept(requestId, payloadHash);
    } catch (error) {
      this._sendError(socket, requestId, error.code || 'CODELEXA_DESKTOP_BRIDGE_PROTOCOL', error.message);
      return;
    }

    this._send(socket, {
      type: 'accepted',
      requestId,
      payloadHash,
    });

    if (accepted.duplicate) {
      this._send(socket, {
        type: 'uncertain',
        requestId,
        code: 'CODELEXA_DESKTOP_BRIDGE_REPLAY_BLOCKED',
        message: 'This desktop turn was already accepted and will not be replayed.',
      });
      return;
    }

    const execute = async () => {
      this.journal.mark(requestId, 'running');
      try {
        const result = await this.chatService.send({
          userId,
          message,
          onCommentary: text => {
            const clean = String(text || '').trim();
            if (!clean) return;
            this._send(socket, { type: 'commentary', requestId, text: clean });
          },
          onAnswerDelta: text => {
            const delta = String(text || '');
            if (!delta) return;
            this._send(socket, { type: 'answer_delta', requestId, text: delta });
          },
        });
        this.journal.mark(requestId, 'completed');
        this._send(socket, {
          type: 'final',
          requestId,
          response: String(result?.response || ''),
          transport: 'desktop-bridge',
        });
      } catch (error) {
        const dispatchedUncertain = error?.dispatched === true
          || error?.code === 'CODEX_DESKTOP_TURN_UNCERTAIN';
        if (dispatchedUncertain) {
          this.journal.mark(requestId, 'uncertain');
          this._send(socket, {
            type: 'uncertain',
            requestId,
            code: 'CODEX_DESKTOP_TURN_UNCERTAIN',
            message: 'Desktop turn may have been dispatched; replay is blocked.',
          });
        } else {
          this.journal.mark(requestId, 'failed');
          this._sendError(
            socket,
            requestId,
            String(error?.code || 'CODELEXA_DESKTOP_BRIDGE_TURN_FAILED'),
            String(error?.message || 'Desktop turn failed')
          );
        }
      } finally {
        if (this.afterTurn) {
          try {
            await this.afterTurn({ requestId, userId });
          } catch (error) {
            this.logger.warn?.('[codelexa-desktop-bridge] Post-turn cleanup skipped:', error?.message || String(error));
          }
        }
      }
    };

    const queued = this.turnLock.then(execute, execute);
    this.turnLock = queued.catch(() => undefined);
    await queued;
  }

  _sendError(socket, requestId, code, message) {
    this._send(socket, { type: 'error', requestId, code, message });
  }

  _send(socket, frame) {
    const signed = {
      version: BRIDGE_PROTOCOL_VERSION,
      ...frame,
    };
    signed.auth = signServerEvent(
      this.secret,
      String(signed.requestId || ''),
      String(signed.type || ''),
      contentHashForServerEvent(signed)
    );
    writeJsonLine(socket, signed);
  }
}

module.exports = { DesktopBridgeJournal, DesktopBridgeServer };
