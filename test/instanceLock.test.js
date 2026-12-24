const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SingleInstanceLock } = require('../server/instanceLock');

test('allows one worker and rejects a second live worker', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codelexa-lock-'));
  const lockPath = path.join(tempDir, 'worker.lock');
  const first = new SingleInstanceLock(lockPath);
  const second = new SingleInstanceLock(lockPath);

  try {
    first.acquire();
    assert.throws(() => second.acquire(), /already running/);
    first.release();
    second.acquire();
    assert.equal(fs.existsSync(lockPath), true);
  } finally {
    second.release();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('reclaims a recent lock immediately when its owner pid is dead', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codelexa-lock-dead-'));
  const lockPath = path.join(tempDir, 'worker.lock');
  const deadPid = 2147483647;
  fs.writeFileSync(lockPath, `${deadPid}:${Date.now()}:dead\n`, 'utf8');
  const lock = new SingleInstanceLock(lockPath);

  try {
    lock.acquire();
    const owner = fs.readFileSync(lockPath, 'utf8').trim();
    assert.match(owner, new RegExp(`^${process.pid}:`));
  } finally {
    lock.release();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
