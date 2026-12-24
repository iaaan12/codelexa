const test = require('node:test');
const assert = require('node:assert/strict');

const { buildDialogInput, getAskCommand, runDialog } = require('../scripts/run-dialog');

test('builds a daily-chat dialog instead of the removed legacy task flow', () => {
  assert.equal(
    buildDialogInput('chat about my project'),
    'launch codex\nchat about my project\n.quit\n'
  );
});

test('uses the Windows ASK CLI executable when running on Windows', () => {
  assert.equal(getAskCommand('win32'), 'npx.cmd');
});

test('uses a shell for the Windows ASK command shim', () => {
  let call;
  const status = runDialog({
    env: { ALEXA_SKILL_ID: 'amzn1.ask.skill.test', ALEXA_LOCALE: 'en-US' },
    platform: 'win32',
    args: ['chat about tests'],
    spawnSyncImpl: (...args) => {
      call = args;
      return { status: 0 };
    },
  });

  assert.equal(status, 0);
  assert.equal(call[0], 'npx.cmd');
  assert.deepEqual(call[1].slice(0, 3), ['--yes', 'ask-cli@2.30.7', 'dialog']);
  assert.equal(call[2].shell, true);
});
