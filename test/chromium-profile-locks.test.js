'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { removeStaleChromiumProfileLocks } = require('../src/whatsapp/profile-locks');

function temporaryProfile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mjk-wa-profile-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('removes only Chromium singleton lock markers and preserves WhatsApp auth data', t => {
  const profile = temporaryProfile(t);
  fs.writeFileSync(path.join(profile, 'Preferences'), '{"keep":true}');
  fs.mkdirSync(path.join(profile, 'Local Storage'));
  fs.writeFileSync(path.join(profile, 'Local Storage', 'leveldb'), 'keep');
  fs.writeFileSync(path.join(profile, 'SingletonCookie'), 'stale');
  fs.writeFileSync(path.join(profile, 'SingletonSocket'), 'stale');
  fs.symlinkSync(path.join(profile, 'missing-socket-target'), path.join(profile, 'SingletonLock'));

  assert.deepEqual(removeStaleChromiumProfileLocks(profile), [
    'SingletonCookie',
    'SingletonLock',
    'SingletonSocket'
  ]);
  assert.equal(fs.readFileSync(path.join(profile, 'Preferences'), 'utf8'), '{"keep":true}');
  assert.equal(fs.readFileSync(path.join(profile, 'Local Storage', 'leveldb'), 'utf8'), 'keep');
  assert.deepEqual(fs.readdirSync(profile).sort(), ['Local Storage', 'Preferences']);
});

test('is safe and idempotent when the profile directory is missing', () => {
  const missing = path.join(os.tmpdir(), 'mjk-missing-profile-' + process.pid);
  assert.deepEqual(removeStaleChromiumProfileLocks(missing), []);
  assert.deepEqual(removeStaleChromiumProfileLocks(missing), []);
});

test('does not recursively remove a directory with a lock-like name', t => {
  const profile = temporaryProfile(t);
  const protectedDir = path.join(profile, 'SingletonLock');
  fs.mkdirSync(protectedDir);
  fs.writeFileSync(path.join(protectedDir, 'important'), 'keep');
  assert.deepEqual(removeStaleChromiumProfileLocks(profile), []);
  assert.equal(fs.readFileSync(path.join(protectedDir, 'important'), 'utf8'), 'keep');
});
