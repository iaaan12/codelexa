'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BRIDGE_PROTOCOL_VERSION = 1;
const MAX_BRIDGE_FRAME_BYTES = 128 * 1024;
const MAX_BRIDGE_MESSAGE_BYTES = 64 * 1024;

function getLocalAppData(environment = process.env) {
  return String(environment.LOCALAPPDATA || '').trim()
    || path.join(os.homedir(), 'AppData', 'Local');
}

function getDefaultDesktopBridgePipePath(environment = process.env) {
  const identity = String(environment.USERPROFILE || environment.USERNAME || os.homedir()).toLowerCase();
  const suffix = crypto.createHash('sha256').update(identity).digest('hex').slice(0, 16);
  return `\\\\.\\pipe\\codelexa-desktop-bridge-${suffix}`;
}

function getDesktopBridgeKeyPath(environment = process.env) {
  return String(environment.CODELEXA_DESKTOP_BRIDGE_KEY_FILE || '').trim()
    || path.join(getLocalAppData(environment), 'Codelexa', 'desktop-bridge.key');
}

function getDesktopBridgeJournalPath(environment = process.env) {
  return String(environment.CODELEXA_DESKTOP_BRIDGE_JOURNAL || '').trim()
    || path.join(getLocalAppData(environment), 'Codelexa', 'desktop-bridge-journal.json');
}

function loadOrCreateDesktopBridgeSecret(environment = process.env) {
  const filePath = getDesktopBridgeKeyPath(environment);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  try {
    const existing = fs.readFileSync(filePath, 'utf8').trim();
    if (existing.length >= 32) return existing;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const secret = crypto.randomBytes(32).toString('base64url');
  try {
    const descriptor = fs.openSync(filePath, 'wx', 0o600);
    try {
      fs.writeFileSync(descriptor, `${secret}\n`, 'utf8');
    } finally {
      fs.closeSync(descriptor);
    }
    return secret;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const existing = fs.readFileSync(filePath, 'utf8').trim();
    if (existing.length < 32) throw new Error('Desktop bridge key file is invalid');
    return existing;
  }
}

function computePayloadHash(userId, message) {
  return crypto.createHash('sha256')
    .update(String(userId || ''))
    .update('\0')
    .update(String(message || ''))
    .digest('hex');
}

function signClientRequest(secret, requestId, payloadHash) {
  return hmac(secret, `client\n${BRIDGE_PROTOCOL_VERSION}\n${requestId}\n${payloadHash}`);
}

function signServerEvent(secret, requestId, type, contentHash = '') {
  return hmac(secret, `server\n${BRIDGE_PROTOCOL_VERSION}\n${requestId}\n${type}\n${contentHash}`);
}

function contentHashForServerEvent(frame) {
  switch (frame?.type) {
    case 'accepted':
      return String(frame.payloadHash || '');
    case 'commentary':
    case 'answer_delta':
      return hashText(frame.text);
    case 'final':
      return hashText(`${frame.response || ''}\0${frame.transport || ''}`);
    case 'error':
    case 'uncertain':
      return hashText(`${frame.code || ''}\0${frame.message || ''}`);
    default:
      return hashText(JSON.stringify(frame || {}));
  }
}

function verifyServerEvent(secret, frame) {
  const expected = signServerEvent(
    secret,
    String(frame?.requestId || ''),
    String(frame?.type || ''),
    contentHashForServerEvent(frame)
  );
  return timingSafeEqualText(expected, String(frame?.auth || ''));
}

function timingSafeEqualText(left, right) {
  const a = Buffer.from(String(left || ''), 'utf8');
  const b = Buffer.from(String(right || ''), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function hmac(secret, text) {
  return crypto.createHmac('sha256', String(secret)).update(String(text)).digest('base64url');
}

function hashText(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex');
}

function writeJsonLine(socket, frame) {
  if (!socket || socket.destroyed || !socket.writable) return false;
  return socket.write(`${JSON.stringify(frame)}\n`);
}

module.exports = {
  BRIDGE_PROTOCOL_VERSION,
  MAX_BRIDGE_FRAME_BYTES,
  MAX_BRIDGE_MESSAGE_BYTES,
  computePayloadHash,
  contentHashForServerEvent,
  getDefaultDesktopBridgePipePath,
  getDesktopBridgeJournalPath,
  getDesktopBridgeKeyPath,
  loadOrCreateDesktopBridgeSecret,
  signClientRequest,
  signServerEvent,
  timingSafeEqualText,
  verifyServerEvent,
  writeJsonLine,
};
