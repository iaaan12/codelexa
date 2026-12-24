'use strict';

const express = require('express');
const {
  BoundedAsyncGate,
  RequestReplayGuard,
  SlidingWindowRateLimiter,
  assertAlexaRequestMetadata,
  safeErrorMessage,
} = require('./security');

function createAlexaApp({
  skill,
  verifyRequest,
  skillId,
  allowedUserIds,
  replayGuard,
  rateLimiter,
  verificationGate,
  onVerifiedRequest,
  now = () => Date.now(),
}) {
  if (!skill || typeof skill.invoke !== 'function') {
    throw new TypeError('skill must expose invoke()');
  }
  if (typeof verifyRequest !== 'function') {
    throw new TypeError('verifyRequest must be a function');
  }

  const app = express();
  app.disable('x-powered-by');
  const requestReplayGuard = replayGuard || new RequestReplayGuard({ now });
  const requestRateLimiter = rateLimiter || new SlidingWindowRateLimiter({ now });
  const requestVerificationGate = verificationGate || new BoundedAsyncGate();

  app.use(express.json({
    type: 'application/json',
    limit: '64kb',
    verify: (req, res, buffer) => {
      req.rawBody = buffer.toString('utf8');
    },
  }));

  app.post('/alexa', async (req, res) => {
    try {
      await requestVerificationGate.run(() => verifyRequest(req));
    } catch (error) {
      if (error.code === 'ALEXA_VERIFICATION_BUSY') {
        return res.status(503).json({ error: 'Alexa verification temporarily unavailable' });
      }
      console.error('[codelexa] Rejected Alexa request:', safeErrorMessage(error));
      return res.status(400).json({ error: 'Invalid Alexa request' });
    }

    let metadata;
    try {
      metadata = assertAlexaRequestMetadata(req.body, {
        skillId,
        allowedUserIds,
        now,
      });
    } catch (error) {
      if (error.code === 'ALEXA_CONFIGURATION') {
        return res.status(503).json({ error: error.message });
      }
      return res.status(error.statusCode || 400).json({ error: error.message });
    }

    if (!requestRateLimiter.allow(metadata.userId)) {
      return res.status(429).json({ error: 'Too many Alexa requests' });
    }

    if (!requestReplayGuard.accept(metadata.requestId)) {
      return res.status(409).json({ error: 'Duplicate Alexa request' });
    }

    if (onVerifiedRequest) {
      try {
        await onVerifiedRequest({
          metadata,
          rawBody: req.rawBody,
          headers: req.headers || {},
        });
      } catch (error) {
        console.error('[codelexa] Verified-request hook failed:', safeErrorMessage(error));
        return res.status(503).json({ error: 'Request relay temporarily unavailable' });
      }
    }

    try {
      const responseEnvelope = await skill.invoke(req.body, req.headers);
      if (!responseEnvelope || typeof responseEnvelope !== 'object' || Array.isArray(responseEnvelope)) {
        throw new Error('Alexa skill returned an invalid response envelope');
      }
      return res.json(responseEnvelope);
    } catch (error) {
      console.error('[codelexa] Error handling verified Alexa request:', safeErrorMessage(error));
      return res.status(500).json({ error: 'Internal Server Error' });
    }
  });

  app.use((error, req, res, next) => {
    if (error?.type === 'entity.parse.failed'
      || error?.type === 'entity.too.large'
      || error?.type === 'entity.verify.failed'
      || error?.type === 'encoding.unsupported'
      || error?.status === 400
      || error?.status === 413
      || error?.status === 415) {
      return res.status(400).json({ error: 'Invalid Alexa request' });
    }
    console.error('[codelexa] Request middleware failed:', safeErrorMessage(error));
    return res.status(500).json({ error: 'Internal Server Error' });
  });

  return app;
}

module.exports = { createAlexaApp };
