'use strict';

const {
  isDesktopBridgeUnavailableError,
} = require('./desktopBridgeClient');

class HybridDesktopChatService {
  constructor({ bridgeClient, coreService, logger = console } = {}) {
    if (!bridgeClient || typeof bridgeClient.send !== 'function') {
      throw new TypeError('bridgeClient.send is required');
    }
    if (!coreService || typeof coreService.send !== 'function') {
      throw new TypeError('coreService.send is required');
    }
    this.bridgeClient = bridgeClient;
    this.coreService = coreService;
    this.logger = logger;
  }

  async send(input = {}) {
    try {
      return await this.bridgeClient.send(input);
    } catch (error) {
      if (!isDesktopBridgeUnavailableError(error)) throw error;
      this.logger.log('[codelexa-agent] Interactive desktop bridge unavailable; using Session 0 Core path.');
      return this.coreService.send(input);
    }
  }

  close() {
    this.bridgeClient.close?.();
    this.coreService.close?.();
  }
}

module.exports = { HybridDesktopChatService };
