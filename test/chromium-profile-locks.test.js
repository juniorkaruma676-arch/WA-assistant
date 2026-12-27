'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { clearStaleChromiumProfileLocks, resetLocalAuthProfile } = require('../src/util/chromium-profile-locks');

function makeProfile() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mjk-chrome-profile-'));
  fs.mkdirSync(path.join(root, 'Default'));
  fs.writeFileSync(path.join(root, 'Default', 'Preferences'), '{"keep":true}');
  return root;
}

test('clears only stale singleton artifacts owned by a different host', () => {
  const profile = makeProfile();
  try {
    fs.symlinkSync('old-railway-container-415', path.join(profile, 'SingletonLock'));
    fs.symlinkSync('/tmp/chrome-old.sock', path.join(profile, 'SingletonSocket'));
    fs.writeFileSync(path.join(profile, 'SingletonCookie'), 'cookie');
    const result = clearStaleChromiumProfileLocks(profile, { hostname: 'new-railway-container' });

    assert.equal(result.status, 'stale-lock-cleared');
    assert.equal(result.reason, 'different-host');
    assert.deepEqual(result.removed.sort(), ['SingletonCookie', 'SingletonLock', 'SingletonSocket']);
    assert.equal(fs.readFileSync(path.join(profile, 'Default', 'Preferences'), 'utf8'), '{"keep":true}');
    assert.equal(fs.existsSync(path.join(profile, 'Default')), true);
    assert.equal(fs.existsSync(path.join(profile, 'SingletonLock')), false);
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test('preserves a same-host lock while its PID is alive', () => {
  const profile = makeProfile();
  try {
    fs.symlinkSync('current-host-415', path.join(profile, 'SingletonLock'));
    fs.symlinkSync('/tmp/chrome.sock', path.join(profile, 'SingletonSocket'));
    fs.writeFileSync(path.join(profile, 'SingletonCookie'), 'cookie');
    const result = clearStaleChromiumProfileLocks(profile, {
      hostname: 'current-host',
      isPidAlive: pid => pid === 415
    });

    assert.equal(result.status, 'active-lock');
    assert.equal(fs.lstatSync(path.join(profile, 'SingletonLock')).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(path.join(profile, 'SingletonSocket')).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(path.join(profile, 'SingletonCookie'), 'utf8'), 'cookie');
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test('clears a same-host lock only when its PID is confirmed dead', () => {
  const profile = makeProfile();
  try {
    fs.symlinkSync('current-host-415', path.join(profile, 'SingletonLock'));
    const result = clearStaleChromiumProfileLocks(profile, {
      hostname: 'current-host',
      isPidAlive: () => false
    });
    assert.equal(result.status, 'stale-lock-cleared');
    assert.equal(result.reason, 'dead-process');
    assert.equal(fs.existsSync(path.join(profile, 'SingletonLock')), false);
    assert.equal(fs.existsSync(path.join(profile, 'Default', 'Preferences')), true);
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test('does not guess when the lock format or owner is unknown', () => {
  const profile = makeProfile();
  try {
    fs.writeFileSync(path.join(profile, 'SingletonLock'), 'unknown-format');
    const result = clearStaleChromiumProfileLocks(profile, { hostname: 'current-host' });
    assert.equal(result.status, 'unknown-lock-format');
    assert.equal(fs.readFileSync(path.join(profile, 'SingletonLock'), 'utf8'), 'unknown-format');
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test('returns cleanly when there is no singleton lock', () => {
  const profile = makeProfile();
  try {
    const result = clearStaleChromiumProfileLocks(profile, { hostname: 'current-host' });
    assert.equal(result.status, 'no-lock');
    assert.deepEqual(result.removed, []);
    assert.equal(fs.existsSync(path.join(profile, 'Default', 'Preferences')), true);
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
});


test('explicit LocalAuth reset removes only the selected WhatsApp session', () => {
  const authRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mjk-auth-reset-'));
  try {
    const target = path.join(authRoot, 'session-mjk-assistant');
    const other = path.join(authRoot, 'session-other-client');
    fs.mkdirSync(path.join(target, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(target, 'Default', 'Preferences'), '{"old":true}');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'keep.txt'), 'other profile');
    fs.writeFileSync(path.join(authRoot, 'settings.json'), '{"keep":true}');

    const result = resetLocalAuthProfile(authRoot, 'mjk-assistant', { hostname: 'current-host' });

    assert.equal(result.status, 'reset');
    assert.equal(result.removed, true);
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.readFileSync(path.join(other, 'keep.txt'), 'utf8'), 'other profile');
    assert.equal(fs.readFileSync(path.join(authRoot, 'settings.json'), 'utf8'), '{"keep":true}');
  } finally {
    fs.rmSync(authRoot, { recursive: true, force: true });
  }
});

test('explicit LocalAuth reset refuses to remove a profile with a live Chromium owner', () => {
  const authRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mjk-auth-active-'));
  try {
    const target = path.join(authRoot, 'session-mjk-assistant');
    fs.mkdirSync(path.join(target, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(target, 'Default', 'Preferences'), '{"keep":true}');
    fs.symlinkSync('current-host-415', path.join(target, 'SingletonLock'));

    assert.throws(
      () => resetLocalAuthProfile(authRoot, 'mjk-assistant', {
        hostname: 'current-host',
        isPidAlive: pid => pid === 415
      }),
      error => error && error.code === 'WHATSAPP_PROFILE_IN_USE'
    );
    assert.equal(fs.existsSync(path.join(target, 'Default', 'Preferences')), true);
    assert.equal(fs.lstatSync(path.join(target, 'SingletonLock')).isSymbolicLink(), true);
  } finally {
    fs.rmSync(authRoot, { recursive: true, force: true });
  }
});

test('explicit LocalAuth reset refuses an unrecognised Chromium lock format', () => {
  const authRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mjk-auth-unknown-'));
  try {
    const target = path.join(authRoot, 'session-mjk-assistant');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'SingletonLock'), 'unknown-format');

    assert.throws(
      () => resetLocalAuthProfile(authRoot, 'mjk-assistant', { hostname: 'current-host' }),
      error => error && error.code === 'WHATSAPP_PROFILE_LOCK_UNVERIFIED'
    );
    assert.equal(fs.existsSync(target), true);
    assert.equal(fs.readFileSync(path.join(target, 'SingletonLock'), 'utf8'), 'unknown-format');
  } finally {
    fs.rmSync(authRoot, { recursive: true, force: true });
  }
});

test('explicit LocalAuth reset is idempotent when no previous profile exists', () => {
  const authRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mjk-auth-empty-'));
  try {
    const result = resetLocalAuthProfile(authRoot, 'mjk-assistant', { hostname: 'current-host' });
    assert.equal(result.status, 'already-clean');
    assert.equal(result.removed, false);
    assert.deepEqual(fs.readdirSync(authRoot), []);
  } finally {
    fs.rmSync(authRoot, { recursive: true, force: true });
  }
});
