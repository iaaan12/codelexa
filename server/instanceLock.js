'use strict';

const fs = require('node:fs');
const path = require('node:path');

class SingleInstanceLock {
  constructor(filePath, { staleMs = 5 * 60 * 1000 } = {}) {
    if (!filePath || typeof filePath !== 'string') {
      throw new TypeError('filePath is required');
    }
    if (!Number.isFinite(staleMs) || staleMs <= 0) {
      throw new TypeError('staleMs must be a positive number');
    }

    this.filePath = path.resolve(filePath);
    this.staleMs = staleMs;
    this.owner = `${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2)}`;
    this.acquired = false;
  }

  acquire() {
    if (this.acquired) {
      return;
    }

    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    while (true) {
      try {
        const descriptor = fs.openSync(this.filePath, 'wx', 0o600);
        try {
          fs.writeFileSync(descriptor, `${this.owner}\n`, 'utf8');
        } finally {
          fs.closeSync(descriptor);
        }
        this.acquired = true;
        return;
      } catch (error) {
        if (error.code !== 'EEXIST') {
          throw error;
        }
        if (!this._isStale()) {
          throw new Error(`Another Codelexa worker is already running (${this.filePath})`);
        }
        try {
          fs.rmSync(this.filePath, { force: true });
        } catch (removeError) {
          if (removeError.code !== 'ENOENT') {
            throw removeError;
          }
        }
      }
    }
  }

  release() {
    if (!this.acquired) {
      return;
    }

    this.acquired = false;
    try {
      const currentOwner = fs.readFileSync(this.filePath, 'utf8').trim();
      if (currentOwner === this.owner) {
        fs.rmSync(this.filePath, { force: true });
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        // The process is already shutting down; leave a recoverable stale lock.
      }
    }
  }

  _isStale() {
    let stats;
    try {
      stats = fs.statSync(this.filePath);
    } catch (error) {
      return error.code === 'ENOENT';
    }

    const oldEnoughToReclaimUnknownOwner = Date.now() - stats.mtimeMs > this.staleMs;

    let pid;
    try {
      pid = Number.parseInt(fs.readFileSync(this.filePath, 'utf8').trim().split(':', 1)[0], 10);
    } catch (error) {
      return oldEnoughToReclaimUnknownOwner;
    }
    if (!Number.isInteger(pid) || pid <= 0) {
      return oldEnoughToReclaimUnknownOwner;
    }

    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if (error.code === 'ESRCH') {
        return true;
      }
      if (error.code === 'EPERM') {
        return false;
      }
      return oldEnoughToReclaimUnknownOwner;
    }
  }
}

module.exports = { SingleInstanceLock };
