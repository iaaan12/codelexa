'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { restoreHiddenWindowsCursor, CURSOR_RECOVERY_SCRIPT } = require('../server/windowsCursor');

test('cursor recovery is a no-op outside Windows', async () => {
  let calls = 0;
  const restored = await restoreHiddenWindowsCursor({
    platform: 'linux',
    execFileImpl() { calls += 1; },
  });
  assert.equal(restored, false);
  assert.equal(calls, 0);
});

test('cursor recovery checks visibility and only nudges through the Windows helper', async () => {
  let invocation;
  const restored = await restoreHiddenWindowsCursor({
    platform: 'win32',
    environment: { SystemRoot: 'C:\\Windows' },
    execFileImpl(executable, args, options, callback) {
      invocation = { executable, args, options };
      callback(null, 'RESTORED\r\n', '');
    },
  });
  assert.equal(restored, true);
  assert.match(invocation.executable, /powershell\.exe$/i);
  assert.equal(invocation.options.windowsHide, true);
  assert.match(invocation.args.join(' '), /GetCursorInfo/);
  assert.match(invocation.args.join(' '), /SendInput/);
  assert.match(CURSOR_RECOVERY_SCRIPT, /flags -band 1/);
});