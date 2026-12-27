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
    await page.setRequestInterception(true);
    page.on('request', async request => {
      const requestPath = new URL(request.url()).pathname;
      try {
        // Keep external WhatsApp/Gemini services out of CI while testing the
        // real dashboard controls and their response handling.
        if (requestPath === '/api/whatsapp/connect' || requestPath === '/api/whatsapp/pair-code') {
          await request.respond({ status: 202, contentType: 'application/json', body: JSON.stringify({ ok: true, starting: true }) });
        } else if (requestPath === '/api/chats/send') {
          await request.respond({ status: 202, contentType: 'application/json', body: JSON.stringify({ ok: true, queued: true, operationId: 'ci-manual-send' }) });
        } else if (requestPath === '/api/gemini/test') {
          await request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, httpStatus: 200, modelUsed: 'gemini-3.8-flash', latencyMs: 18 }) });
        } else {
          await request.continue();
        }
      } catch (_) {
        if (!request.isInterceptResolutionHandled()) await request.continue().catch(() => {});
      }
    });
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

    // Inbox listing must be a fast local response, never a long Puppeteer call.
    const inboxResult = await page.evaluate(async () => {
      const started = performance.now();
      const response = await fetch('/api/chats', { credentials: 'same-origin' });
      const data = await response.json();
      return { status: response.status, elapsedMs: performance.now() - started, data };
    });
    assert.equal(inboxResult.status, 200, 'The inbox API should return HTTP 200.');
    assert.ok(inboxResult.elapsedMs < 1000, 'The inbox API must not wait on the WhatsApp browser.');
    assert.ok(Array.isArray(inboxResult.data.chats), 'The inbox API must return a chat array.');
    assert.equal(inboxResult.data.source, 'local-conversation-index');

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

    // Manual replies must acknowledge queueing immediately instead of waiting on WhatsApp Web.
    const seedChat = await page.evaluate(async () => {
      const response = await fetch('/api/chats/control', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: '447700900123@c.us', action: 'pause' })
      });
      return response.status;
    });
    assert.equal(seedChat, 200, 'A local chat must be available for the manual-send UI test.');
    await page.goto(baseUrl + '/chats', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.chat-row[data-chat-select="447700900123@c.us"]', { visible: true });
    await page.click('.chat-row[data-chat-select="447700900123@c.us"]');
    await page.waitForSelector('#operatorMessage:not(:disabled)', { visible: true });
    await page.type('#operatorMessage', 'CI manual send queue smoke test');
    await page.click('#sendOperator');
    await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('Message queued for WhatsApp delivery.'));
    assert.equal(await page.$eval('#operatorMessage', node => node.value), '', 'Queued manual message should clear the composer.');
    assert.equal(await page.$eval('#sendOperator', node => node.disabled), false, 'Manual send button should recover after acknowledgement.');

    // Teach Bot must render the owner-only marker, save a lesson and show success.
    await page.goto(baseUrl + '/teach', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#teachQuestion', { visible: true });
    assert.match(await page.$eval('#content', node => node.innerText), /OWNER ONLY/);
    await page.type('#teachQuestion', 'What is the MJK CI test?');
    await page.type('#teachAnswer', 'A private browser regression test.');
    await page.click('#saveLesson');
    await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('Knowledge saved.'));
    assert.ok(await page.$eval('#toast', node => getComputedStyle(node).color), 'Toast text color should be defined.');

    // Settings must receive server model configuration, use the custom chevron,
    // save an encrypted key locally, and surface the Gemini test response.
    await page.goto(baseUrl + '/settings', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#testGemini', { visible: true });
    const settingsText = await page.$eval('#content', node => node.innerText);
    assert.match(settingsText, /gemini-3\.8-flash/i);
    assert.match(settingsText, /GEMINI AI CONNECTION/i);
    const chevron = await page.$eval('#replySpeed', node => getComputedStyle(node).backgroundImage);
    assert.match(chevron, /data:image.*svg/i);
    const testKey = 'AIzaSyCI-ONLY-NOT-A-REAL-KEY-12345';
    await page.type('#geminiKey', testKey);
    await page.click('#saveGemini');
    await page.waitForFunction(() => document.querySelector('#geminiKey')?.value === '');
    const encryptedKeyFile = path.join(dataDir, 'gemini-api-key.enc');
    assert.ok(fs.existsSync(encryptedKeyFile), 'Gemini key was not written to the encrypted data file.');
    assert.ok(!fs.readFileSync(encryptedKeyFile, 'utf8').includes(testKey), 'Gemini key was written in plaintext.');
    await page.click('#testGemini');
    await page.waitForFunction(() => document.querySelector('#geminiTestResult')?.textContent.includes('SUCCESS'));

    // CONNECT and phone-number pairing controls must route requests and leave
    // the dashboard responsive. CI stubs only the external WhatsApp provider.
    await page.goto(baseUrl + '/dashboard', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#topConnect', { visible: true });
    await page.click('#topConnect');
    await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('Connection process started.'));
    await page.type('#pairPhone', '263771234567');
    await page.click('#pairConnect');
    await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('Pairing request started.'));

    // Exercise the actual local pause/resume endpoint through the visible control.
    const persistedStateFile = path.join(dataDir, 'state.json');
    const beforeBotToggle = JSON.parse(fs.readFileSync(persistedStateFile, 'utf8')).settings.botEnabled;
    const toggle = await page.$('#topBotToggle');
    const initialToggle = await page.evaluate(node => node.textContent.trim(), toggle);
    await page.click('#topBotToggle');
    await page.waitForFunction(previous => {
      const node = document.querySelector('#topBotToggle');
      return node && node.textContent.trim() !== previous && !node.textContent.includes('SAVING');
    }, { timeout: 10000 }, initialToggle);
    const pausedToggle = await page.$eval('#topBotToggle', node => node.textContent.trim());
    assert.equal(
      JSON.parse(fs.readFileSync(persistedStateFile, 'utf8')).settings.botEnabled,
      !beforeBotToggle,
      'The paused/resumed bot setting must be durably written before the UI reports success.'
    );
    await page.click('#topBotToggle');
    await page.waitForFunction(previous => {
      const node = document.querySelector('#topBotToggle');
      return node && node.textContent.trim() !== previous && !node.textContent.includes('SAVING');
    }, { timeout: 10000 }, pausedToggle);
    assert.equal(
      JSON.parse(fs.readFileSync(persistedStateFile, 'utf8')).settings.botEnabled,
      beforeBotToggle,
      'Reversing the bot setting must also be durably saved.'
    );

    // Clear Logs must ask for confirmation and leave the server-side audit record.
    await page.goto(baseUrl + '/logs', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#clearLogs', { visible: true });
    page.once('dialog', dialog => dialog.accept());
    await page.click('#clearLogs');
    await page.waitForFunction(async () => {
      const response = await fetch('/api/logs', { credentials: 'same-origin' });
      const data = await response.json();
      return Array.isArray(data.logs) && data.logs.length === 1 && data.logs[0].message === 'Logs cleared by administrator';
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
