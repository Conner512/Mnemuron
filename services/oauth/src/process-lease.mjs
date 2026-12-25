import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { privateDirectory, writePrivate } from '../../../shared/oauth-common.mjs';

const marker = 'mnemuron-authorization-lease-v2';
const refused = code => Object.assign(new Error(code === 'AUTH_LEASE_BUSY'
  ? 'Only one authorization process may own this database at a time'
  : 'Authorization process lease refused'), { code });

function privateStat(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0
      || (process.getuid && stat.uid !== process.getuid()))) {
    throw refused('AUTH_LEASE_INVALID');
  }
  return stat;
}

// One-time transition from the numeric PID format. A denied signal alone never
// proves the owner has exited. Only recover that case on Linux with evidence of
// a prior boot AND a different process owner. Unknown ownership stays blocked.
function previousOwnerExited(pid, stat) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error.code === 'ESRCH') return true;
    if (error.code !== 'EPERM' || process.platform !== 'linux') return false;
    try {
      const boot = /^btime (\d+)$/m.exec(fs.readFileSync('/proc/stat', 'utf8'));
      return !!boot && Math.max(stat.mtimeMs, stat.ctimeMs) < Number(boot[1]) * 1000
        && fs.statSync(`/proc/${pid}`).uid !== stat.uid;
    } catch { return false; }
  }
}

function acquireGuard(file) {
  // Keep this empty inode in place. Unlinking a locked file would allow a second
  // process to lock a replacement inode. The transaction never touches user data.
  try { fs.closeSync(fs.openSync(file, 'wx', 0o600)); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (privateStat(file)?.size !== 0) throw refused('AUTH_LEASE_INVALID');
  const guard = new DatabaseSync(file, { timeout: 0 });
  try {
    guard.exec('BEGIN EXCLUSIVE');
    return guard;
  } catch (error) {
    guard.close();
    if ([5, 6].includes(error.errcode & 255)) throw refused('AUTH_LEASE_BUSY');
    throw error;
  }
}

function removeMarker(file, expected, { allowMissing = false } = {}) {
  const current = privateStat(file);
  if (!current && allowMissing) return;
  if (current?.dev !== expected.dev || current?.ino !== expected.ino) throw refused('AUTH_LEASE_CHANGED');
  fs.unlinkSync(file);
}

// The server and migration CLI share a guard. The worker and console operator
// use the same protocol on their own config path. The kernel releases the lock
// on close, crash or reboot, independently of PID reuse or process visibility.
export function acquireAuthorizationLease(file) {
  privateDirectory(path.dirname(file), { create: true });
  const guard = acquireGuard(`${file}.process-guard`);
  const lease = `${file}.process-lock`;
  try {
    const previous = privateStat(lease);
    if (previous) {
      if (previous.size > 128) throw refused('AUTH_LEASE_INVALID');
      const value = fs.readFileSync(lease, 'utf8').trim();
      if (value !== marker) {
        if (!/^[1-9]\d{0,9}$/.test(value) || Number(value) > 0x7fffffff) throw refused('AUTH_LEASE_INVALID');
        if (!previousOwnerExited(Number(value), previous)) throw refused('AUTH_LEASE_BUSY');
      }
      removeMarker(lease, previous);
    }
    // Older binaries refuse a non-numeric marker. Publish it atomically only
    // after taking the guard, and remove it before releasing the guard.
    writePrivate(lease, marker);
    const owned = privateStat(lease);
    if (!owned) throw refused('AUTH_LEASE_CHANGED');
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try { removeMarker(lease, owned, { allowMissing: true }); } finally { guard.close(); }
    };
  } catch (error) {
    guard.close();
    throw error;
  }
}
