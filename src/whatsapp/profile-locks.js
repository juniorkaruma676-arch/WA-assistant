'use strict';

const fs = require('node:fs');
const path = require('node:path');

const STALE_CHROMIUM_LOCKS = new Set([
  'SingletonLock',
  'SingletonCookie',
  'SingletonSocket'
]);

/**
 * Remove only Chromium's per-profile singleton markers before launching a
 * replacement browser. LocalAuth cookies, IndexedDB, preferences and keys
 * are intentionally never touched.
 */
function removeStaleChromiumProfileLocks(profileDir) {
  const directory = path.resolve(profileDir);
  let names;
  try {
    names = fs.readdirSync(directory);
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }

  const removed = [];
  for (const name of names) {
    if (!STALE_CHROMIUM_LOCKS.has(name)) continue;
    const target = path.join(directory, name);
    let stat;
    try {
      stat = fs.lstatSync(target);
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      throw error;
    }

    if (!(stat.isFile() || stat.isSymbolicLink() || stat.isSocket())) continue;
    fs.rmSync(target, { force: true });
    removed.push(name);
  }
  return removed.sort();
}

module.exports = { removeStaleChromiumProfileLocks };
