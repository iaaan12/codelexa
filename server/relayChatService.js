'use strict';

class CloudRelayChatService {
  constructor({
    store,
    pollIntervalMs = 75,
    hardTimeoutMs = 120_000,
  } = {}) {
    if (!store) throw new TypeError('store is required');
    this.store = store;
    this.pollIntervalMs = pollIntervalMs;
    this.hardTimeoutMs = hardTimeoutMs;
  }

  async send({ userId, message, evidence, onCommentary, onAnswerDelta, onJobCreated }) {
    if (!userId || !String(userId).trim()) {
      throw new TypeError('userId is required');
    }
    if (!message || !String(message).trim()) {
      throw new TypeError('message is required');
    }

    if (!(await this.store.isAgentOnline())) {
      const error = new Error('Codelexa local agent is offline');
      error.code = 'CODELEXA_AGENT_OFFLINE';
      throw error;
    }
    if (!evidence?.rawBody || !evidence?.signature || !evidence?.signatureCertChainUrl) {
      const error = new Error('Verified Alexa request evidence is unavailable');
      error.code = 'CODELEXA_ALEXA_EVIDENCE_MISSING';
      throw error;
    }

    const { jobId } = await this.store.createJob({
      userId: String(userId),
      message: String(message).trim(),
      evidence,
    });
    try {
      await onJobCreated?.(jobId);
    } catch {
      // Session bookkeeping is best-effort and must not prevent execution.
    }

    const startedAt = Date.now();
    let progressiveCursor = 0;

    const drainProgressive = async () => {
      const events = typeof this.store.getProgressiveEvents === 'function'
        ? await this.store.getProgressiveEvents(jobId, progressiveCursor)
        : (await this.store.getCommentary(jobId, progressiveCursor)).map(text => ({ kind: 'commentary', text }));
      progressiveCursor += events.length;
      for (const event of events) {
        try {
          if (event.kind === 'answer_delta') await onAnswerDelta?.(String(event.text || ''));
          else await onCommentary?.(String(event.text || ''));
        } catch {
          // Progressive responses are best-effort only.
        }
      }
    };

    while (Date.now() - startedAt < this.hardTimeoutMs) {
      await drainProgressive();

      const job = await this.store.getJob(jobId);
      if (!job) {
        const error = new Error('Relay job disappeared before completion');
        error.code = 'CODELEXA_RELAY_JOB_MISSING';
        error.jobId = jobId;
        throw error;
      }

      if (job.status === 'completed') {
        await drainProgressive();
        return {
          jobId,
          response: job.response,
          transport: job.transport || 'railway-relay',
        };
      }

      if (job.status === 'failed') {
        const error = new Error('Local Codex agent failed');
        error.code = job.errorCode || 'CODELEXA_LOCAL_AGENT_FAILED';
        error.jobId = jobId;
        throw error;
      }

      await delay(this.pollIntervalMs);
    }
    const error = new Error('Codelexa relay exceeded the hard timeout');
    error.code = 'CODELEXA_RELAY_HARD_TIMEOUT';
    error.jobId = jobId;
    throw error;
  }
}

function delay(ms) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

module.exports = { CloudRelayChatService, delay };


