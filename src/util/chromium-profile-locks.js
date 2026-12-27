'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SINGLETON_NAMES = ['SingletonLock', 'SingletonSocket', 'SingletonCookie'];

function defaultIsPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && error.code === 'ESRCH') return false;
    // EPERM means the process exists but cannot be signalled by this user.
    return true;
  }
}

/**
 * Removes only Chromium's three well-known singleton artifacts when the
 * SingletonLock proves that its owner is stale. It never deletes the profile,
 * browser storage, cookies, IndexedDB, or WhatsApp LocalAuth data.
 *
 * A lock from another hostname is stale for this single-replica service:
 * Chromium itself reports that it belongs to a different machine. For a lock
 * on this host, the PID must be confirmed dead before anything is removed.
 */
function clearStaleChromiumProfileLocks(profileDir, options = {}) {
  const fsImpl = options.fs || fs;
  const pathImpl = options.path || path;
  const hostname = String(options.hostname || require('node:os').hostname());
  const isPidAlive = options.isPidAlive || defaultIsPidAlive;
  const lockPath = pathImpl.join(profileDir, 'SingletonLock');

  let lockStat;
  try {
    lockStat = fsImpl.lstatSync(lockPath);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { status: 'no-lock', removed: [] };
    throw error;
  }

  // Chromium uses a symlink as the ownership record on Linux. Unknown formats
  // are intentionally left untouched rather than guessed at.
  if (!lockStat.isSymbolicLink()) {
    return { status: 'unknown-lock-format', removed: [], detail: 'SingletonLock is not a symbolic link.' };
  }

  let target;
  try {
    target = fsImpl.readlinkSync(lockPath);
  } catch (error) {
    return { status: 'unreadable-lock', removed: [], detail: error.message };
  }

  const match = String(target).match(/^(.*)-(\d+)$/);
  if (!match || !match[1] || !Number.isSafeInteger(Number(match[2])) || Number(match[2]) <= 0) {
    return { status: 'unknown-lock-owner', removed: [], detail: 'Chromium lock target could not be parsed.' };
  }

  const ownerHost = match[1];
  const ownerPid = Number(match[2]);
  let stale = false;
  let reason = '';

  if (ownerHost !== hostname) {
    stale = true;
    reason = 'different-host';
  } else if (!isPidAlive(ownerPid)) {
    stale = true;
    reason = 'dead-process';
  }

  if (!stale) {
    return {
      status: 'active-lock',
      removed: [],
      ownerHost,
      ownerPid,
      detail: 'The lock belongs to a process that may still be running; no files were changed.'
    };
  }

  const removed = [];
  for (const name of SINGLETON_NAMES) {
    const artifact = pathImpl.join(profileDir, name);
    let stat;
    try {
      stat = fsImpl.lstatSync(artifact);
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      throw error;
    }

    // Only unlink file-like singleton artifacts. Never recursively remove
    // directories or follow symlinks into any other location.
    if (!stat.isFile() && !stat.isSymbolicLink() && !stat.isSocket()) continue;
    fsImpl.unlinkSync(artifact);
    removed.push(name);
  }

  if (!removed.includes('SingletonLock')) {
    return {
      status: 'lock-changed-during-cleanup',
      removed: removed.filter(name => name !== 'SingletonSocket' && name !== 'SingletonCookie'),
      ownerHost,
      ownerPid,
      reason
    };
  }

  return { status: 'stale-lock-cleared', removed, ownerHost, ownerPid, reason };
}

/**
 * Intentionally resets one LocalAuth profile for an explicit fresh-link
 * operation. The caller must first stop and await the WhatsApp browser.
 * The parent auth directory and all other client profiles remain untouched.
 */
function resetLocalAuthProfile(authDir, clientId = 'mjk-assistant', options = {}) {
  if (!/^[-_\\w]+$/i.test(String(clientId))) {
    throw new TypeError('Invalid WhatsApp LocalAuth client ID.');
  }

  const pathImpl = options.path || path;
  const fsImpl = options.fs || fs;
  const root = pathImpl.resolve(authDir);
  const profileDir = pathImpl.resolve(root, 'session-' + clientId);
  if (pathImpl.dirname(profileDir) !== root) {
    throw new Error('WhatsApp LocalAuth profile path escaped its auth directory.');
  }

  let stat;
  try {
    stat = fsImpl.lstatSync(profileDir);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { status: 'already-clean', removed: false };
    throw error;
  }

  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('WhatsApp LocalAuth profile is not a regular directory; refusing to remove it.');
  }

  const lock = clearStaleChromiumProfileLocks(profileDir, options);
  if (lock.status === 'active-lock') {
    const error = new Error('WhatsApp Chrome still owns this LocalAuth profile (' + lock.ownerHost + ':' + lock.ownerPid + '). The session was preserved.');
    error.code = 'WHATSAPP_PROFILE_IN_USE';
    throw error;
  }
  if (!['no-lock', 'stale-lock-cleared'].includes(lock.status)) {
    const error = new Error('Chromium profile lock could not be safely verified (' + lock.status + '). The WhatsApp session was preserved.');
    error.code = 'WHATSAPP_PROFILE_LOCK_UNVERIFIED';
    throw error;
  }

  fsImpl.rmSync(profileDir, { recursive: true, force: true });
  return { status: 'reset', removed: true, lockRecovery: lock.status };
}

module.exports = { clearStaleChromiumProfileLocks, resetLocalAuthProfile };
