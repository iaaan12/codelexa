#!/usr/bin/env node
'use strict';

require('dotenv').config({ quiet: true });
const os = require('node:os');
const path = require('node:path');
const { SingleInstanceLock } = require('../server/instanceLock');
const { DesktopDirectChatService, resolveDesktopCodexCommand } = require('../server/desktopDirectChat');
const { DesktopBridgeServer } = require('../server/desktopBridgeServer');
const { safeErrorMessage } = require('../server/security');
const { restoreHiddenWindowsCursor } = require('../server/windowsCursor');

const localAppData = String(process.env.LOCALAPPDATA || '').trim()
  || path.join(os.homedir(), 'AppData', 'Local');
const lockPath = String(process.env.CODELEXA_DESKTOP_BRIDGE_LOCK || '').trim()
  || path.join(localAppData, 'Codelexa', 'desktop-bridge.lock');
const instanceLock = new SingleInstanceLock(lockPath);

const CODELEXA_DESKTOP_DEVELOPER_INSTRUCTIONS = [
  'Codelexa runs through the interactive Desktop Bridge in Windows Session 1.',
  'For browser navigation, URLs, websites, YouTube, or interacting with web pages, use the official Browser/Chrome browser-control plugin before Computer Use.',
  'If Chrome is requested or already relevant, prefer the Chrome browser-control skill. Do not use Computer Use as the primary browser automation surface when Browser/Chrome is available.',
  'Use Computer Use for native desktop applications and general Windows UI outside the browser.',
  'Never bypass or weaken Computer Use browser URL-safety checks. If Browser/Chrome is unavailable, report that specific limitation instead of retrying browser automation through Computer Use.',
].join(' ');

function createInteractiveChatService(environment = process.env) {
  const threadId = String(environment.CODELEXA_DESKTOP_THREAD_ID || '').trim();
  if (!threadId) throw new Error('CODELEXA_DESKTOP_THREAD_ID is required for the desktop bridge');
  const base = resolveDesktopCodexCommand({ environment });
  const commandSpec = {
    ...base,
    argsPrefix: [
      ...(base.argsPrefix || []),
      '-c',
      'mcp_servers.node_repl.env.SKY_CUA_NATIVE_PIPE="0"',
    ],
  };
  return new DesktopDirectChatService({
    threadId,
    environment,
    commandSpec,
    model: String(environment.CODELEXA_DESKTOP_MODEL || '').trim() || 'gpt-5.6-luna',
    effort: String(environment.CODELEXA_DESKTOP_EFFORT || '').trim() || 'high',
    serviceTier: String(environment.CODELEXA_DESKTOP_SERVICE_TIER || '').trim() || 'priority',
    developerInstructions: CODELEXA_DESKTOP_DEVELOPER_INSTRUCTIONS,
  });
}

try {
  instanceLock.acquire();
} catch (error) {
  console.error('[codelexa-desktop-bridge] Startup failed:', safeErrorMessage(error));
  process.exitCode = 1;
  return;
}

let bridge;
let released = false;
function releaseLock() {
  if (released) return;
  released = true;
  instanceLock.release();
}

async function shutdown() {
  await bridge?.close().catch(() => undefined);
  releaseLock();
}

process.once('SIGINT', () => shutdown().finally(() => process.exit(0)));
process.once('SIGTERM', () => shutdown().finally(() => process.exit(0)));
process.once('exit', releaseLock);

(async () => {
  bridge = new DesktopBridgeServer({
    chatService: createInteractiveChatService(process.env),
    afterTurn: () => restoreHiddenWindowsCursor({ environment: process.env }),
  });
  await bridge.start();
  console.log('[codelexa-desktop-bridge] Interactive desktop bridge is ready.');
})().catch(error => {
  console.error('[codelexa-desktop-bridge] Fatal error:', safeErrorMessage(error));
  process.exitCode = 1;
  releaseLock();
});
