'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createServer } = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const puppeteer = require('puppeteer');

async function reservePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function waitForServer(url, child, getOutput, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error('MJK server exited before becoming healthy.\n' + getOutput());
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2500) });
      if (response.ok) return;
      lastError = 'Health endpoint returned HTTP ' + response.status;
    } catch (error) {
      lastError = error.message;
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('MJK server did not become healthy: ' + lastError + '\n' + getOutput());
}

test('headless dashboard boot, all seven routes, actions and logout', { timeout: 180000 }, async () => {
  const port = await reservePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mjk-browser-test-'));
  const baseUrl = 'http://127.0.0.1:' + port;
  const password = 'MJK-CI-ONLY-' + require('node:crypto').randomBytes(12).toString('hex');
  const output = [];
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(port),
      DASHBOARD_PASSWORD: password,
      SESSION_SECRET: 'MJK-CI-SESSION-' + password,
      CONFIG_ENCRYPTION_KEY: 'MJK-CI-ENCRYPTION-' + password,
      GEMINI_API_KEY: 'ci-test-placeholder-not-a-real-key',
      DATA_DIR: dataDir,
      APP_TIMEZONE: 'Africa/Harare'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', chunk => output.push(chunk.toString()));
  child.stderr.on('data', chunk => output.push(chunk.toString()));
  const getOutput = () => output.join('').slice(-12000);
  let browser;

  try {
    await waitForServer(baseUrl + '/healthz', child, getOutput);
    browser = await puppeteer.launch({
      headless: true,
      executablePath: puppeteer.executablePath(),
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });

    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    const pageErrors = [];
    const consoleErrors = [];
    page.on('pageerror', error => pageErrors.push(error.stack || error.message));
    page.on('console', message => {
      if (message.type() === 'error') {
        const value = message.text();
        if (!/Failed to load resource|favicon\.ico/i.test(value)) consoleErrors.push(value);
      }
    });

    // Unauthenticated root must settle on the login screen, not an empty app shell.
    await page.goto(baseUrl + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() =>
      location.pathname === '/login' &&
      document.querySelector('#login') &&
      !document.querySelector('#login').classList.contains('hidden'),
      { timeout: 15000 }
    );

    // Authenticate with a test-only credential; no production secret is used.
    await page.type('#loginPassword', password);
    await Promise.all([
      page.waitForFunction(() => location.pathname === '/dashboard', { timeout: 15000 }),
      page.click('#loginButton')
    ]);

    // Give the asynchronous boot/render sequence a bounded period to finish.
    await page.waitForFunction(() => {
      const content = document.querySelector('#content');
      return content &&
        !content.innerText.includes('Opening your private control room') &&
        !content.innerText.includes('Loading system state') &&
        (content.children.length > 0);
    }, { timeout: 15000 }).catch(async error => {
      const visible = await page.$eval('#content', node => node.innerText).catch(() => '<missing #content>');
      throw new Error('Dashboard stayed on its loading placeholder. Visible content: ' + visible +
        '\nBrowser errors: ' + JSON.stringify({ pageErrors, consoleErrors }) +
        '\nServer output: ' + getOutput() + '\n' + error.message);
    });

    assert.ok(await page.$('#content .hero'), 'Dashboard hero was not rendered.');
    assert.equal((await page.$eval('#content', node => node.innerText)).includes('Opening your private control room'), false);

    // The seven navigation destinations must render real content and survive a hard refresh.
    const routes = [
      { key: 'dashboard', path: '/dashboard', selector: '#content .hero' },
      { key: 'chats', path: '/chats', selector: '#content .chat-layout' },
      { key: 'teach', path: '/teach', selector: '#teachQuestion' },
      { key: 'controls', path: '/controls', selector: '#controlSearch' },
      { key: 'settings', path: '/settings', selector: '#geminiKey' },
      { key: 'logs', path: '/logs', selector: '#logRows' },
      { key: 'stats', path: '/statistics', selector: '#content .stat-card' }
    ];

    for (const route of routes) {
      await page.click('.side-nav [data-page="' + route.key + '"]');
      await page.waitForFunction(expected => location.pathname === expected, { timeout: 10000 }, route.path);
      await page.waitForSelector(route.selector, { visible: true, timeout: 10000 });
      const content = await page.$eval('#content', node => node.innerText);
      assert.ok(content.trim(), route.path + ' rendered empty content.');
      assert.ok(!content.includes('Opening your private control room'), route.path + ' retained the boot placeholder.');
      assert.ok(!content.includes('Loading system state'), route.path + ' retained the system loading placeholder.');

      await page.goto(baseUrl + route.path, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(route.selector, { visible: true, timeout: 15000 });
      const afterRefresh = await page.$eval('#content', node => node.innerText);
      assert.ok(afterRefresh.trim(), route.path + ' failed after hard refresh.');
      assert.ok(!afterRefresh.includes('Opening your private control room'), route.path + ' stuck after hard refresh.');
    }

    // Teach page ownership marker and settings' Gemini controls must be visible.
    await page.goto(baseUrl + '/teach', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#teachQuestion', { visible: true });
    assert.match(await page.$eval('#content', node => node.innerText), /OWNER ONLY/);

    await page.goto(baseUrl + '/settings', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#testGemini', { visible: true });
    const settingsText = await page.$eval('#content', node => node.innerText);
    assert.match(settingsText, /gemini-3\.8-flash/i);
    assert.match(settingsText, /GEMINI AI CONNECTION/i);

    // Exercise the actual local pause/resume endpoint through the visible control.
    const toggle = await page.$('#topBotToggle');
    const initialToggle = await page.evaluate(node => node.textContent.trim(), toggle);
    await page.click('#topBotToggle');
    await page.waitForFunction(previous => {
      const node = document.querySelector('#topBotToggle');
      return node && node.textContent.trim() !== previous && !node.textContent.includes('SAVING');
    }, { timeout: 10000 }, initialToggle);
    const pausedToggle = await page.$eval('#topBotToggle', node => node.textContent.trim());
    await page.click('#topBotToggle');
    await page.waitForFunction(previous => {
      const node = document.querySelector('#topBotToggle');
      return node && node.textContent.trim() !== previous && !node.textContent.includes('SAVING');
    }, { timeout: 10000 }, pausedToggle);

    // Clear Logs must ask for confirmation and leave the server-side audit record.
    await page.goto(baseUrl + '/logs', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#clearLogs', { visible: true });
    page.once('dialog', dialog => dialog.accept());
    await page.click('#clearLogs');
    await page.waitForFunction(async () => {
      const response = await fetch('/api/logs', { credentials: 'same-origin' });
      const data = await response.json();
      return Array.isArray(data.logs) && data.logs.some(log => log.message === 'Logs cleared by administrator');
    }, { timeout: 10000 });

    // Lock dashboard must clear access and return to the login screen.
    await page.click('#logoutButton');
    await page.waitForFunction(() =>
      location.pathname === '/login' &&
      document.querySelector('#login') &&
      !document.querySelector('#login').classList.contains('hidden'),
      { timeout: 10000 }
    );

    assert.deepEqual(pageErrors, [], 'Uncaught browser exceptions were reported.');
    assert.deepEqual(consoleErrors, [], 'Browser console errors were reported.');
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 5000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
