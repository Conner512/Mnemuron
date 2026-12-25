import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acquireAuthorizationLease } from '../src/process-lease.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mnemuron-lease-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'synthetic.sqlite3');
  const marker = file + '.process-lock', guard = file + '.process-guard';
  const acquire = () => acquireAuthorizationLease(file);
  const code = `
    import { acquireAuthorizationLease } from ${JSON.stringify(new URL('../src/process-lease.mjs', import.meta.url).href)};
    try {
      const release = acquireAuthorizationLease(process.argv[1]);
      if (process.argv[2] === 'hold') {
        console.log('locked');
        setInterval(() => {}, 1000);
      } else { release(); console.log('available'); }
    } catch (error) { console.log(error.code); process.exitCode = 1; }`;
  const args = ['--input-type=module', '-e', code, file];
  const probe = () => spawnSync(process.execPath, args, { timeout: 5000, encoding:'utf8' }).stdout.trim();
  return { file, guard, marker, acquire, args, probe };
}

test('one live lease across server, CLI and same-process contenders, with idempotent release', t => {
  const f = fixture(t);
  const first = f.acquire();
  try {
    assert.equal(fs.statSync(f.guard).mode & 0o777, 0o600);
    assert.equal(fs.statSync(f.marker).mode & 0o777, 0o600);
    assert.throws(f.acquire, { code:'AUTH_LEASE_BUSY' });
    assert.equal(f.probe(), 'AUTH_LEASE_BUSY');
    assert.equal(fs.existsSync(f.file), false);
  } finally { first(); }
  const second = f.acquire();
  try {
    first();
    assert.equal(f.probe(), 'AUTH_LEASE_BUSY');
  } finally { second(); }
  assert.equal(f.probe(), 'available');
  assert.equal(fs.existsSync(f.marker), false);
  assert.equal(fs.statSync(f.guard).size, 0);
});

test('shutdown after marker cleanup still releases the guard and preserves exclusive ownership until close', t => {
  const f = fixture(t);
  const release = f.acquire();
  fs.unlinkSync(f.marker);
  try {
    assert.throws(f.acquire, { code:'AUTH_LEASE_BUSY', message:/Only one/ });
    assert.equal(f.probe(), 'AUTH_LEASE_BUSY');
  } finally { release(); }
  assert.equal(f.probe(), 'available');
});

test('a killed holder releases its kernel lock even if PID inspection is denied', async t => {
  const f = fixture(t);
  const child = spawn(process.execPath, [...f.args, 'hold'], { stdio:['ignore', 'pipe', 'pipe'] });
  try {
    const [data] = await once(child.stdout, 'data', { signal:AbortSignal.timeout(5000) });
    assert.equal(data.toString().trim(), 'locked');
    assert.throws(f.acquire, { code:'AUTH_LEASE_BUSY' });
  } finally {
    if (child.exitCode === null && !child.signalCode) {
      const exit = once(child, 'exit');
      child.kill('SIGKILL');
      await exit;
    }
  }
  assert.ok(fs.existsSync(f.marker));
  const probe = t.mock.method(process, 'kill', () => { throw Object.assign(new Error(), { code:'EPERM' }); });
  f.acquire()();
  assert.equal(probe.mock.callCount(), 0);
  assert.equal(fs.existsSync(f.marker), false);
});

test('legacy PID reuse by a different UID after a Linux reboot, and uncertain ownership', t => {
  const f = fixture(t);
  fs.writeFileSync(f.marker, '321', { mode:0o600 });
  t.mock.property(process, 'platform', 'linux');
  const originalRead = fs.readFileSync, originalStat = fs.statSync;
  const uid = originalStat(f.marker).uid;
  let boot, owner;
  t.mock.method(process, 'kill', (pid, signal) => {
    assert.deepEqual([pid,signal],[321,0]);
    throw Object.assign(new Error(), { code:'EPERM' });
  });
  t.mock.method(fs, 'readFileSync', (file, ...rest) =>
    file === '/proc/stat' ? boot : originalRead(file, ...rest));
  t.mock.method(fs, 'statSync', (file, ...rest) =>
    file === '/proc/321' ? { uid:owner } : originalStat(file, ...rest));
  const later = 'btime ' + (Math.ceil(Date.now()/1000) + 3600);
  for ([boot,owner] of [['unknown',uid+1],['btime 1',uid+1],[later,uid]]) {
    assert.throws(f.acquire, { code:'AUTH_LEASE_BUSY' });
    assert.equal(fs.readFileSync(f.marker, 'utf8'), '321');
  }
  owner = uid + 1;
  f.acquire()();
  assert.equal(fs.existsSync(f.marker), false);
});

test('legacy owners are respected while live and dead numeric markers can be upgraded', t => {
  const f = fixture(t);
  fs.writeFileSync(f.marker, String(process.pid), { mode:0o600 });
  assert.throws(f.acquire, { code:'AUTH_LEASE_BUSY' });
  t.mock.method(process, 'kill', () => { throw Object.assign(new Error(), { code:'ESRCH' }); });
  f.acquire()();
  assert.equal(fs.existsSync(f.marker), false);
});

test('invalid, public, linked or replaced files are never reclaimed as stale locks', t => {
  const f = fixture(t);
  fs.writeFileSync(f.file, 'synthetic', { mode:0o600 });
  for (const file of [f.guard, f.marker]) {
    fs.symlinkSync(f.file, file);
    assert.throws(f.acquire, { code:'AUTH_LEASE_INVALID' });
    fs.unlinkSync(file);
    fs.linkSync(f.file, file);
    assert.throws(f.acquire, { code:'AUTH_LEASE_INVALID' });
    fs.unlinkSync(file);
    fs.writeFileSync(file, 'invalid', { mode:0o600 });
    assert.throws(f.acquire, { code:'AUTH_LEASE_INVALID' });
    fs.truncateSync(file);
    fs.chmodSync(file, 0o644);
    assert.throws(f.acquire, { code:'AUTH_LEASE_INVALID' });
    fs.unlinkSync(file);
  }
  const release = f.acquire();
  fs.renameSync(f.marker, f.marker + '.old');
  fs.writeFileSync(f.marker, String(process.pid), { mode:0o600 });
  assert.throws(release, { code:'AUTH_LEASE_CHANGED' });
  assert.equal(fs.readFileSync(f.marker,'utf8'), String(process.pid));
  assert.equal(fs.readFileSync(f.file,'utf8'), 'synthetic');
});
