const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

test('reports the OAuth daily-chat path as primary health even when legacy automation is absent', () => {
  const tempDir = os.tmpdir();
  const serverPath = path.resolve(__dirname, '..', 'server', 'index.js');
  const output = execFileSync(
    process.execPath,
    ['-e', `process.stdout.write(JSON.stringify(require(${JSON.stringify(serverPath)}).buildHealthReport()))`],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        CODELEXA_RUNNER_PATH: path.join(tempDir, 'missing-codelexa-runner.py'),
        CODELEXA_STATUS_LOG: path.join(tempDir, 'missing-codelexa-status.json'),
        CODELEXA_HEALTH_SNAPSHOT: path.join(tempDir, 'missing-codelexa-health.json'),
        CODELEXA_CHAT_SESSIONS: path.join(tempDir, 'codelexa-chat-sessions.json'),
        ALEXA_SKILL_ID: 'amzn1.ask.skill.test',
        CODELEXA_ALLOWED_ALEXA_USERS: '',
        CODELEXA_DESKTOP_THREAD_ID: '',
        ALEXA_CLIENT_ID: '',
        ALEXA_CLIENT_SECRET: '',
      },
    }
  );
  const report = JSON.parse(output.trim().split('\n').at(-1));

  assert.equal(report.status, 'degraded');
  assert.deepEqual(report.issues, ['allowed_users_missing']);
  assert.equal(report.daily_chat.status, 'misconfigured');
});

test('public health output does not expose local paths or task history', () => {
  const serverPath = path.resolve(__dirname, '..', 'server', 'index.js');
  const output = execFileSync(
    process.execPath,
    ['-e', `process.stdout.write(JSON.stringify(require(${JSON.stringify(serverPath)}).buildPublicHealthReport()))`],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        CODELEXA_RUNNER_PATH: path.join(os.tmpdir(), 'missing-codelexa-runner-public.py'),
        CODELEXA_STATUS_LOG: path.join(os.tmpdir(), 'missing-codelexa-status-public.json'),
        CODELEXA_HEALTH_SNAPSHOT: path.join(os.tmpdir(), 'missing-codelexa-health-public.json'),
        CODELEXA_CHAT_SESSIONS: path.join(os.tmpdir(), 'codelexa-chat-sessions-public.json'),
        ALEXA_SKILL_ID: '',
        CODELEXA_ALLOWED_ALEXA_USERS: '',
        CODELEXA_DESKTOP_THREAD_ID: '',
      },
    }
  );
  const report = JSON.parse(output.trim().split('\n').at(-1));

  assert.deepEqual(Object.keys(report).sort(), [
    'daily_chat',
    'service',
    'status',
    'timestamp',
    'version',
  ]);
  assert.equal(report.daily_chat.status, 'misconfigured');
  assert.equal('session_store' in report.daily_chat, false);
  assert.equal('runner' in report, false);
  assert.equal('recent_tasks' in report, false);
  assert.equal('deep_probe' in report, false);
});

test('reports configured before a real Codex turn is verified', () => {
  const serverPath = path.resolve(__dirname, '..', 'server', 'index.js');
  const output = execFileSync(
    process.execPath,
    ['-e', `process.stdout.write(JSON.stringify(require(${JSON.stringify(serverPath)}).buildHealthReport()))`],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        ALEXA_SKILL_ID: 'amzn1.ask.skill.test',
        CODELEXA_ALLOWED_ALEXA_USERS: 'amzn1.ask.person.test',
        CODEX_HOME: path.join(os.tmpdir(), 'codelexa-health-no-auth'),
        CODELEXA_CHAT_SESSIONS: path.join(os.tmpdir(), 'codelexa-chat-sessions-configured.json'),
      },
    }
  );
  const report = JSON.parse(output.trim().split('\n').at(-1));

  assert.equal(report.status, 'degraded');
  assert.equal(report.daily_chat.status, 'configured');
  assert.equal(report.daily_chat.auth_status, 'unverified');
  assert.equal(report.daily_chat.runtime_status, 'unverified');
});
