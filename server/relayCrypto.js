'use strict';

const crypto = require('node:crypto');

const VERSION = 'v1';

function deriveKey(secret) {
  const normalized = String(secret || '');
  if (normalized.length < 32) {
    throw new TypeError('relay encryption secret must be at least 32 characters');
  }
  return crypto.hkdfSync(
    'sha256',
    Buffer.from(normalized, 'utf8'),
    Buffer.from('codelexa-relay-salt-v1', 'utf8'),
    Buffer.from('codelexa-relay-payload-v1', 'utf8'),
    32
  );
}

function deriveAuthToken(secret) {
  const normalized = String(secret || '');
  if (normalized.length < 32) {
    throw new TypeError('relay secret must be at least 32 characters');
  }
  return crypto
    .createHmac('sha256', Buffer.from(normalized, 'utf8'))
    .update('codelexa-relay-auth-v1', 'utf8')
    .digest('base64url');
}
function sealJson(value, secret) {
  const key = deriveKey(secret);
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(VERSION, 'utf8'));
  const plaintext = Buffer.from(JSON.stringify(value), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    VERSION,
    nonce.toString('base64url'),
    tag.toString('base64url'),
    ciphertext.toString('base64url'),
  ].join('.');
}

function openJson(token, secret) {
  const parts = String(token || '').split('.');
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error('Unsupported or invalid relay payload');
  }
  const [, noncePart, tagPart, ciphertextPart] = parts;
  const key = deriveKey(secret);
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(noncePart, 'base64url')
  );
  decipher.setAAD(Buffer.from(VERSION, 'utf8'));
  decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(ciphertextPart, 'base64url')),
    decipher.final(),
  ]);
  return JSON.parse(plaintext.toString('utf8'));
}

module.exports = { deriveAuthToken, deriveKey, openJson, sealJson };

