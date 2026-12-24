'use strict';

const net = require('node:net');
const {
  BRIDGE_PROTOCOL_VERSION,
  MAX_BRIDGE_FRAME_BYTES,
  computePayloadHash,
  getDefaultDesktopBridgePipePath,
  loadOrCreateDesktopBridgeSecret,
  signClientRequest,
  verifyServerEvent,
  writeJsonLine,
} = require('./desktopBridgeProtocol');

const DEFAULT_CONNECT_TIMEOUT_MS = 750;
const DEFAULT_RESPONSE_TIMEOUT_MS = 125_000;

class DesktopBridgeClient {
  constructor({
    environment = process.env,
    pipePath = getDefaultDesktopBridgePipePath(environment),
    secret = loadOrCreateDesktopBridgeSecret(environment),
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    responseTimeoutMs = DEFAULT_RESPONSE_TIMEOUT_MS,
    connect = path => net.createConnection(path),
  } = {}) {
    this.pipePath = pipePath;
    this.secret = secret;
    this.connectTimeoutMs = connectTimeoutMs;
    this.responseTimeoutMs = responseTimeoutMs;
    this.connect = connect;
  }

  send({ requestId, userId, message, onCommentary, onAnswerDelta } = {}) {
    requestId = String(requestId || '').trim();
    userId = String(userId || '').trim();
    message = String(message || '').trim();
    if (!requestId) return Promise.reject(new TypeError('requestId is required for desktop bridge'));
    if (!userId) return Promise.reject(new TypeError('userId is required for desktop bridge'));
    if (!message) return Promise.reject(new TypeError('message is required for desktop bridge'));

    const payloadHash = computePayloadHash(userId, message);
    const request = {
      version: BRIDGE_PROTOCOL_VERSION,
      type: 'execute',
      requestId,
      userId,
      message,
      payloadHash,
      auth: signClientRequest(this.secret, requestId, payloadHash),
    };

    return new Promise((resolve, reject) => {
      let socket;
      let buffer = '';
      let accepted = false;
      let dispatched = false;
      let settled = false;
      let connectTimer;
      let responseTimer;

      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        clearTimeout(responseTimer);
        socket?.destroy();
        if (error) reject(error);
        else resolve(result);
      };

      const transportError = (messageText, originalError) => {
        const error = new Error(messageText);
        error.code = (accepted || dispatched)
          ? 'CODELEXA_DESKTOP_BRIDGE_UNCERTAIN'
          : 'CODELEXA_DESKTOP_BRIDGE_UNAVAILABLE';
        error.accepted = accepted;
        error.dispatched = dispatched;
        if (originalError?.code) error.causeCode = originalError.code;
        return error;
      };

      const failClosedError = (code, messageText) => {
        if (accepted) return transportError(messageText);
        const error = new Error(messageText);
        error.code = code;
        error.accepted = false;
        error.dispatched = dispatched;
        return error;
      };

      try {
        socket = this.connect(this.pipePath);
      } catch (error) {
        finish(transportError('Desktop bridge is unavailable', error));
        return;
      }

      socket.setEncoding?.('utf8');
      connectTimer = setTimeout(() => {
        finish(transportError('Desktop bridge connection timed out'));
      }, this.connectTimeoutMs);
      connectTimer.unref?.();

      socket.once('connect', () => {
        clearTimeout(connectTimer);
        writeJsonLine(socket, request);
        dispatched = true;
        responseTimer = setTimeout(() => {
          finish(transportError('Desktop bridge response timed out'));
        }, this.responseTimeoutMs);
        responseTimer.unref?.();
      });

      socket.on('data', chunk => {
        buffer += chunk;
        if (Buffer.byteLength(buffer, 'utf8') > MAX_BRIDGE_FRAME_BYTES) {
          finish(failClosedError('CODELEXA_DESKTOP_BRIDGE_PROTOCOL', 'Desktop bridge returned an oversized frame'));
          return;
        }
        while (!settled) {
          const newline = buffer.indexOf('\n');
          if (newline < 0) break;
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          let frame;
          try {
            frame = JSON.parse(line);
          } catch {
            finish(failClosedError('CODELEXA_DESKTOP_BRIDGE_PROTOCOL', 'Desktop bridge returned invalid JSON'));
            return;
          }
          if (String(frame.requestId || '') !== requestId || !verifyServerEvent(this.secret, frame)) {
            finish(failClosedError('CODELEXA_DESKTOP_BRIDGE_AUTH', 'Desktop bridge response authentication failed'));
            return;
          }

          if (frame.type === 'accepted') {
            if (frame.payloadHash !== payloadHash) {
              finish(failClosedError('CODELEXA_DESKTOP_BRIDGE_PROTOCOL', 'Desktop bridge accepted a different payload'));
              return;
            }
            accepted = true;
            continue;
          }
          if (frame.type === 'commentary') {
            if (!accepted) {
              finish(failClosedError('CODELEXA_DESKTOP_BRIDGE_PROTOCOL', 'Desktop bridge sent commentary before acceptance'));
              return;
            }
            try { onCommentary?.(String(frame.text || '')); } catch {}
            continue;
          }
          if (frame.type === 'answer_delta') {
            if (!accepted) {
              finish(failClosedError('CODELEXA_DESKTOP_BRIDGE_PROTOCOL', 'Desktop bridge sent an answer delta before acceptance'));
              return;
            }
            try { onAnswerDelta?.(String(frame.text || '')); } catch {}
            continue;
          }

          if (frame.type === 'final') {
            if (!accepted) {
              finish(failClosedError('CODELEXA_DESKTOP_BRIDGE_PROTOCOL', 'Desktop bridge returned a result before acceptance'));
              return;
            }
            finish(null, {
              response: String(frame.response || ''),
              transport: 'desktop-bridge',
            });
            return;
          }
          if (frame.type === 'uncertain') {
            accepted = true;
            const error = transportError(String(frame.message || 'Desktop bridge turn is uncertain'));
            error.code = 'CODELEXA_DESKTOP_BRIDGE_UNCERTAIN';
            error.remoteCode = String(frame.code || '');
            finish(error);
            return;
          }
          if (frame.type === 'error') {
            const error = new Error(String(frame.message || 'Desktop bridge turn failed'));
            error.code = String(frame.code || 'CODELEXA_DESKTOP_BRIDGE_REMOTE');
            error.accepted = accepted;
            finish(error);
            return;
          }
          finish(failClosedError('CODELEXA_DESKTOP_BRIDGE_PROTOCOL', 'Desktop bridge returned an unknown frame'));
        }
      });

      socket.once('error', error => finish(transportError('Desktop bridge connection failed', error)));
      socket.once('close', () => {
        if (!settled) finish(transportError('Desktop bridge connection closed unexpectedly'));
      });
    });
  }
}

function isDesktopBridgeUncertainError(error) {
  return error?.code === 'CODELEXA_DESKTOP_BRIDGE_UNCERTAIN';
}

function isDesktopBridgeUnavailableError(error) {
  return error?.code === 'CODELEXA_DESKTOP_BRIDGE_UNAVAILABLE';
}

module.exports = {
  DesktopBridgeClient,
  isDesktopBridgeUncertainError,
  isDesktopBridgeUnavailableError,
};
