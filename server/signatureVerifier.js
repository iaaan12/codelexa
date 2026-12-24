'use strict';

const https = require('node:https');
const {
  SkillRequestSignatureVerifier,
  TimestampVerifier,
} = require('ask-sdk-express-adapter');

class BoundedSkillRequestSignatureVerifier extends SkillRequestSignatureVerifier {
  constructor({
    requestTimeoutMs = 5000,
    maxResponseBytes = 256 * 1024,
    maxCacheEntries = 32,
    certCacheTtlMs = 5 * 60 * 1000,
    certRefreshLeadMs = 60 * 1000,
    certRefreshSweepMs = 30 * 1000,
  } = {}) {
    super();
    if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0) {
      throw new TypeError('requestTimeoutMs must be a positive number');
    }
    if (!Number.isInteger(maxResponseBytes) || maxResponseBytes <= 0) {
      throw new TypeError('maxResponseBytes must be a positive integer');
    }
    if (!Number.isInteger(maxCacheEntries) || maxCacheEntries <= 0) {
      throw new TypeError('maxCacheEntries must be a positive integer');
    }
    if (!Number.isFinite(certCacheTtlMs) || certCacheTtlMs <= 0) {
      throw new TypeError('certCacheTtlMs must be a positive number');
    }
    if (!Number.isFinite(certRefreshLeadMs) || certRefreshLeadMs <= 0 || certRefreshLeadMs >= certCacheTtlMs) {
      throw new TypeError('certRefreshLeadMs must be positive and less than certCacheTtlMs');
    }
    if (!Number.isFinite(certRefreshSweepMs) || certRefreshSweepMs <= 0) {
      throw new TypeError('certRefreshSweepMs must be a positive number');
    }

    this.requestTimeoutMs = requestTimeoutMs;
    this.maxResponseBytes = maxResponseBytes;
    this.maxCacheEntries = maxCacheEntries;
    this.certCacheTtlMs = certCacheTtlMs;
    this.certRefreshLeadMs = certRefreshLeadMs;
    this.certRefreshSweepMs = certRefreshSweepMs;
    this.certFetchedAt = new Map();
    this.refreshInFlight = new Map();
    this.refreshTimer = setInterval(() => this._refreshExpiringCerts(), this.certRefreshSweepMs);
    this.refreshTimer.unref?.();
  }

  async verify(requestEnvelope, headers) {
    const now = Date.now();
    for (const [url, fetchedAt] of this.certFetchedAt) {
      if (now - fetchedAt > this.certCacheTtlMs) {
        this.certFetchedAt.delete(url);
        this.certCache.delete(url);
      }
    }

    try {
      return await super.verify(requestEnvelope, headers);
    } finally {
      while (this.certCache.size > this.maxCacheEntries) {
        const oldestUrl = this.certCache.keys().next().value;
        this.certCache.delete(oldestUrl);
        this.certFetchedAt.delete(oldestUrl);
      }
    }
  }

  _refreshExpiringCerts(now = Date.now()) {
    for (const [url, fetchedAt] of this.certFetchedAt) {
      const age = now - fetchedAt;
      if (!this.certCache.has(url)
        || age < this.certCacheTtlMs - this.certRefreshLeadMs
        || age > this.certCacheTtlMs) {
        continue;
      }
      this._refreshCertChain(url, fetchedAt).catch(() => undefined);
    }
  }

  _refreshCertChain(signatureCertChainUrl, expectedFetchedAt) {
    const existing = this.refreshInFlight.get(signatureCertChainUrl);
    if (existing) return existing;

    const refresh = (async () => {
      this._validateCertificateUrl(signatureCertChainUrl);
      const pemCert = await this._getCertChainByUrl(signatureCertChainUrl);
      this._validateCertChain(pemCert);

      if (!this.certCache.has(signatureCertChainUrl)
        || this.certFetchedAt.get(signatureCertChainUrl) !== expectedFetchedAt
        || Date.now() - expectedFetchedAt > this.certCacheTtlMs) {
        return false;
      }

      this.certCache.set(signatureCertChainUrl, pemCert);
      this.certFetchedAt.set(signatureCertChainUrl, Date.now());
      return true;
    })().finally(() => {
      if (this.refreshInFlight.get(signatureCertChainUrl) === refresh) {
        this.refreshInFlight.delete(signatureCertChainUrl);
      }
    });

    this.refreshInFlight.set(signatureCertChainUrl, refresh);
    return refresh;
  }

  async _loadCertChain(signatureCertChainUrl) {
    const fetchedAt = this.certFetchedAt.get(signatureCertChainUrl);
    if (this.certCache.has(signatureCertChainUrl)
      && fetchedAt !== undefined
      && Date.now() - fetchedAt <= this.certCacheTtlMs) {
      return this.certCache.get(signatureCertChainUrl);
    }

    this.certCache.delete(signatureCertChainUrl);
    this.certFetchedAt.delete(signatureCertChainUrl);
    const pemCert = await super._loadCertChain(signatureCertChainUrl);
    this.certFetchedAt.set(signatureCertChainUrl, Date.now());
    return pemCert;
  }

  _getCertChainByUrl(signatureCertChainUrl) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let bytes = 0;
      let data = '';
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve(value);
      };
      const timeout = setTimeout(() => {
        const error = new Error('Timed out loading Alexa signing certificate');
        finish(error);
        request?.destroy(error);
      }, this.requestTimeoutMs);
      timeout.unref?.();

      let request;
      try {
        request = https.get(signatureCertChainUrl, response => {
          if (response.statusCode !== 200) {
            response.resume();
            finish(new Error(`Unable to load Alexa signing certificate: HTTP ${response.statusCode || 0}`));
            return;
          }

          response.setEncoding('utf8');
          response.on('data', chunk => {
            bytes += Buffer.byteLength(chunk, 'utf8');
            if (bytes > this.maxResponseBytes) {
              const error = new Error('Alexa signing certificate response is too large');
              finish(error);
              request.destroy(error);
              return;
            }
            data += chunk;
          });
          response.on('end', () => finish(null, data));
          response.on('error', error => finish(error));
        });
        request.on('error', error => finish(error));
      } catch (error) {
        finish(error);
      }
    });
  }
}

const defaultSignatureVerifier = new BoundedSkillRequestSignatureVerifier();
const defaultTimestampVerifier = new TimestampVerifier();

async function verifyAlexaRequest(req, {
  signatureVerifier = defaultSignatureVerifier,
  timestampVerifier = defaultTimestampVerifier,
} = {}) {
  const rawBody = Buffer.isBuffer(req?.rawBody)
    ? req.rawBody.toString('utf8')
    : req?.rawBody;

  if (typeof rawBody !== 'string' || rawBody.length === 0) {
    throw new Error('Alexa raw body is required for signature verification');
  }

  await signatureVerifier.verify(rawBody, req.headers || {});
  await timestampVerifier.verify(rawBody);
}

module.exports = { BoundedSkillRequestSignatureVerifier, verifyAlexaRequest };
