#!/usr/bin/env node
'use strict';

require('dotenv').config({ quiet: true });
const os = require('node:os');
const path = require('node:path');
const { SingleInstanceLock } = require('../server/instanceLock');
const { runLocalAgent } = require('../server/relayClient');
const { safeErrorMessage } = require('../server/security');

const localAppData = String(process.env.LOCALAPPDATA || '').trim()
  || path.join(os.homedir(), 'AppData', 'Local');
const lockPath = String(process.env.CODELEXA_AGENT_LOCK || '').trim()
  || path.join(localAppData, 'Codelexa', 'relay-agent.lock');
const instanceLock = new SingleInstanceLock(lockPath);

try {
  instanceLock.acquire();
} catch (error) {
  console.error('[codelexa-agent] Startup failed:', safeErrorMessage(error));
  process.exitCode = 1;
  return;
}

let released = false;
function releaseLock() {
  if (released) return;
  released = true;
  instanceLock.release();
}

process.once('exit', releaseLock);

runLocalAgent()
  .catch(error => {
    console.error('[codelexa-agent] Fatal error:', safeErrorMessage(error));
    process.exitCode = 1;
  })
  .finally(releaseLock);
