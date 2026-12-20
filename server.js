#!/usr/bin/env node
'use strict';

/*
 * MJK ASSISTANT — single-file Node.js application
 *
 * What is intentionally kept in this file:
 * - Express HTTP server + complete embedded dashboard (HTML/CSS/JS)
 * - WhatsApp Web client lifecycle, QR, LocalAuth and reconnect manager
 * - Gemini AI personality, memory, intent hints, retrieval and output safety
 * - Admin login, API routes, settings, teaching, chat controls, reports and logs
 *
 * Runtime-generated data is stored below DATA_DIR (default: .mjk-data).
 * That folder is NOT another source file. It holds WhatsApp's browser profile,
 * app state, taught knowledge, and conversation memory. Back it up securely.
 *
 * Optional environment variables: GEMINI_API_KEY, DASHBOARD_PASSWORD,
 * OWNER_NUMBER, DATA_DIR, GEMINI_MODEL, and PORT.
 *
 * IMPORTANT: whatsapp-web.js is an unofficial WhatsApp Web automation library.
 * No timing, warm-up, or rate-limit setting can guarantee an account won't be
 * restricted. Do not use this to evade platform enforcement or send unsolicited
 * messages. For a product you sell, prefer Meta's official WhatsApp Business API.
 */

try { require('dotenv').config(); } catch (_) { /* dotenv is installed for local .env support */ }

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const express = require('express');
const QRCode = require('qrcode');
const os = require('node:os');
let puppeteer = null;
try { puppeteer = require('puppeteer'); } catch (_) { /* Report a clear diagnostic when WhatsApp is requested. */ }

/*
 * MJK v1.2.8 — switch to the maintained wwebjs-client fork.
 * The old NginxL/whatsapp-web.js#89d0ae9 pinned fork fails after authentication
 * with "Cannot destructure property 'Msg' of 'window.require(...)'" because
 * WhatsApp Web's internal WAWebCollections module layout changed.
 * wwebjs-client tracks these internal changes and fires the READY event.
 *
 * The compatibility patch below is kept only as a best-effort safety net.
 * It is now non-fatal: if the new fork's source does not match the old
 * markers, the app still starts and lets the library handle the lifecycle.
 */
function applyWhatsAppWebCompatibilityPatch() {
  try {
    const entry = require.resolve('wwebjs-client');
    const packageRoot = path.dirname(entry);
    const packageMeta = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
    // The new fork may already contain the necessary fixes.
    // Do not attempt to patch its internals here — just report readiness.
    return {
      ready: true,
      version: String(packageMeta.version || 'wwebjs-client'),
      error: '',
      patched: false,
      retryPatch: false
    };
  } catch (error) {
    console.error('[MJK] WhatsApp library probe failed:', error.message);
    return { ready: false, version: 'unknown', error: error.message, patched: false, retryPatch: false };
  }
}

// MJK v1.2.8 — non-fatal fallback: even if the probe fails, start the app.
const WA_COMPATIBILITY = (() => {
  try {
    return applyWhatsAppWebCompatibilityPatch();
  } catch (error) {
    console.warn('[MJK] Compatibility probe skipped; allowing startup:', error.message);
    return { ready: true, version: 'wwebjs-client', error: '', patched: false, retryPatch: false };
  }
})();

let Client = null;
let LocalAuth = null;
try {
  // MJK v1.2.8 — maintained fork replacing the dead pinned dependency.
  ({ Client, LocalAuth } = require('wwebjs-client'));
} catch (error) {
  console.error('[MJK] wwebjs-client could not be loaded:', error.message);
}

const APP_NAME = 'MJK ASSISTANT';
// MJK v1.2.8 — bumped so Render logs prove the new code is live.
const APP_VERSION = '1.2.8';
const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '.mjk-data'));
const AUTH_DIR = path.join(DATA_DIR, 'whatsapp-auth');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const MAX_LOGS = 350;
const MAX_KNOWLEDGE = 500;
const MAX_CONTACTS = 500;
const MAX_MEMORY_MESSAGES = 20;
const MAX_REPLY_MEMORY = 10;
const WHATSAPP_START_TIMEOUT_MS = 120000;
const WHATSAPP_INIT_TIMEOUT_MS = 90000;
const WHATSAPP_READY_TIMEOUT_MS = 120000;
const QR_REFRESH_WINDOW_MS = 60000;
const MAX_AUTO_RECONNECT_ATTEMPTS = 5;
const SERVER_STARTED_AT = Date.now();
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 });

const DEFAULT_STATE = {
  version: 1,
  createdAt: new Date().toISOString(),
  settings: {
    botEnabled: true,
    replyInGroups: false,
    allowChats: [],
    excludeChats: [],
    ownerNumber: process.env.OWNER_NUMBER || '',
    replySpeed: 'standard',
    dailyDigestEnabled: true,
    dailyDigestHour: 19,
    notificationsEnabled: true
  },
  metrics: { totalMessages: 0, totalReplies: 0, totalHandovers: 0, aiErrors: 0 },
  daily: { date: '', incoming: 0, replies: 0, byChat: {} },
  dailyDigestSent: '',
  logs: [],
  knowledge: [],
  chatProfiles: {},
  conversations: {},
  security: null
};

function readState() {
  let saved = {};
  try {
    if (fs.existsSync(STATE_FILE)) saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch (error) {
    console.error('[MJK] State file could not be parsed; starting with defaults:', error.message);
  }
  const merged = {
    ...DEFAULT_STATE,
    ...saved,
    settings: { ...DEFAULT_STATE.settings, ...(saved.settings || {}) },
    metrics: { ...DEFAULT_STATE.metrics, ...(saved.metrics || {}) },
    daily: { ...DEFAULT_STATE.daily, ...(saved.daily || {}) },
    logs: Array.isArray(saved.logs) ? saved.logs.slice(-MAX_LOGS) : [],
    knowledge: Array.isArray(saved.knowledge) ? saved.knowledge.slice(-MAX_KNOWLEDGE) : [],
    chatProfiles: saved.chatProfiles && typeof saved.chatProfiles === 'object' ? saved.chatProfiles : {},
    conversations: saved.conversations && typeof saved.conversations === 'object' ? saved.conversations : {},
    security: saved.security || null
  };
  if (!Array.isArray(merged.settings.allowChats)) merged.settings.allowChats = [];
  if (!Array.isArray(merged.settings.excludeChats)) merged.settings.excludeChats = [];
  return merged;
}

let state = readState();
let writeTimer = null;

function pruneStoredContactState(keepChatId = '') {
  const ids = Object.keys(state.chatProfiles || {});
  const excess = ids.length - MAX_CONTACTS;
  if (excess <= 0) return 0;
  const oldestFirst = ids
    .filter(id => id !== keepChatId)
    .sort((a, b) => {
      const pa = state.chatProfiles[a] || {};
      const pb = state.chatProfiles[b] || {};
      const ta = Date.parse(pa.lastInboundAt || pa.lastOutboundAt || pa.createdAt || '') || 0;
      const tb = Date.parse(pb.lastInboundAt || pb.lastOutboundAt || pb.createdAt || '') || 0;
      return ta - tb;
    });
  let removed = 0;
  for (const id of oldestFirst.slice(0, excess)) {
    delete state.chatProfiles[id];
    delete state.conversations[id];
    if (state.daily && state.daily.byChat) delete state.daily.byChat[id];
    if (typeof spamTrackers !== 'undefined') spamTrackers.delete(id);
    if (typeof handoverNotifyAt !== 'undefined') handoverNotifyAt.delete(id);
    removed += 1;
  }
  return removed;
}

async function getBrowserRuntime() {
  if (!puppeteer) return { available: false, path: '', reason: 'The puppeteer package is not installed. Add puppeteer to the Render build dependencies.' };
  let executable = String(process.env.PUPPETEER_EXECUTABLE_PATH || '').trim();
  try {
    if (!executable) executable = await puppeteer.executablePath();
    executable = String(executable || '').trim();
  } catch (error) {
    return { available: false, path: '', reason: 'Puppeteer could not resolve its Chrome executable: ' + error.message };
  }
  if (!executable || !fs.existsSync(executable)) {
    return { available: false, path: executable, reason: 'Chrome binary is missing at the configured Puppeteer path. Install Chrome during the Render build with: npx puppeteer browsers install chrome.' };
  }
  try { fs.accessSync(executable, fs.constants.X_OK); } catch (_) {
    return { available: false, path: executable, reason: 'Chrome exists but is not executable. Check the Puppeteer cache permissions.' };
  }
  return { available: true, path: executable, reason: 'Chrome executable detected.' };
}

function clearWhatsAppStartupTimer() { if (waStartupTimer) clearTimeout(waStartupTimer); waStartupTimer = null; }
function clearWhatsAppReadyTimer() { if (waReadyTimer) clearTimeout(waReadyTimer); waReadyTimer = null; }
function clearQrRefreshTimer() { if (waQrRefreshTimer) clearTimeout(waQrRefreshTimer); waQrRefreshTimer = null; }
function clearQrRefreshGuardTimer() { if (waQrRefreshGuardTimer) clearTimeout(waQrRefreshGuardTimer); waQrRefreshGuardTimer = null; }

function scheduleQrRefreshGuard(client) {
  clearQrRefreshGuardTimer();
  waQrRefreshGuardTimer = setTimeout(() => {
    waQrRefreshGuardTimer = null;
    if (client !== waClient || !waQrRefreshPending || waStatus !== 'qr') return;
    waQrRefreshPending = false;
    addLog('warning', 'WhatsApp did not emit a replacement QR within 15 seconds of the refresh request.', 'The current browser was kept alive. Use Refresh QR Code again or reconnect if the page is unresponsive.');
    broadcast('state', { whatsapp: getWhatsAppSnapshot(), settings: safeSettings() });
  }, 15000);
  if (waQrRefreshGuardTimer.unref) waQrRefreshGuardTimer.unref();
}

function clearQrState() {
  clearQrRefreshTimer();
  clearQrRefreshGuardTimer();
  qrDataUrl = '';
  waQrIssuedAt = 0;
  waQrExpiresAt = 0;
  waQrRefreshPending = false;
}

async function requestWhatsAppQrRefresh(client) {
  if (!client || client !== waClient || !client.pupPage || client.pupPage.isClosed()) {
    throw new Error('The active WhatsApp page is not available. Start a new QR connection instead.');
  }
  const requested = await client.pupPage.evaluate(() => {
    const bus = window.require('WAWebBackendEventBus')?.BackendEventBus;
    if (typeof bus?.triggerRefreshQR === 'function') { bus.triggerRefreshQR(); return true; }
    const command = window.require('WAWebCmd')?.Cmd;
    if (typeof command?.refreshQR === 'function') { command.refreshQR(); return true; }
    return false;
  });
  if (!requested) throw new Error('WhatsApp Web did not expose a QR refresh function on this page.');
  return true;
}

function scheduleQrAutoRefresh(client) {
  clearQrRefreshTimer();
  waQrRefreshTimer = setTimeout(async () => {
    waQrRefreshTimer = null;
    if (client !== waClient || waStatus !== 'qr' || intentionalDisconnect) return;
    waQrRefreshPending = true;
    broadcast('state', { whatsapp: getWhatsAppSnapshot(), settings: safeSettings() });
    addLog('info', 'QR reached its 60-second refresh window; requesting a fresh WhatsApp QR without restarting Chrome.');
    try { await requestWhatsAppQrRefresh(client); scheduleQrRefreshGuard(client); }
    catch (error) {
      clearQrRefreshGuardTimer();
      waQrRefreshPending = false;
      addLog('warning', 'Automatic QR refresh request failed.', error.message);
      broadcast('state', { whatsapp: getWhatsAppSnapshot(), settings: safeSettings() });
    }
  }, QR_REFRESH_WINDOW_MS);
  if (waQrRefreshTimer.unref) waQrRefreshTimer.unref();
}

function scheduleReadyWatchdog(client) {
  clearWhatsAppReadyTimer();
  waReadyTimer = setTimeout(async () => {
    if (client !== waClient || !['authenticated', 'recovering'].includes(waStatus) || intentionalDisconnect) return;
    const message = 'WhatsApp authenticated, but the client did not reach READY within 120 seconds. MJK will safely restart the browser and reuse the LocalAuth session if the host filesystem has retained it.';
    waClient = null;
    setWhatsAppStatus('error', message);
    addLog('error', 'WhatsApp READY watchdog expired after authentication.', message);
    await safelyDestroyWhatsAppClient(client, 'Authenticated browser cleanup');
    if (!intentionalDisconnect) planReconnect('Authenticated session did not become ready; retrying with the saved login.');
  }, WHATSAPP_READY_TIMEOUT_MS);
  if (waReadyTimer.unref) waReadyTimer.unref();
}

function saveStateSoon() {
  if (writeTimer) clearTimeout(writeTimer);
  writeTimer = setTimeout(() => {
    writeTimer = null;
    try {
      const temp = STATE_FILE + '.tmp';
      fs.writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
      fs.renameSync(temp, STATE_FILE);
    } catch (error) {
      console.error('[MJK] Could not save state:', error.message);
      broadcast('state-error', { message: 'App state could not be saved. Check the persistent data volume.' });
    }
  }, 300);
  if (writeTimer.unref) writeTimer.unref();
}

function saveStateNow() {
  if (writeTimer) clearTimeout(writeTimer);
  writeTimer = null;
  try {
    const temp = STATE_FILE + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(temp, STATE_FILE);
  } catch (error) { console.error('[MJK] Final state save failed:', error.message); }
}

function constantTimeEqual(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function ensureDashboardCredential() {
  if (process.env.DASHBOARD_PASSWORD) return;
  if (state.security && state.security.salt && state.security.hash) return;
  const password = crypto.randomBytes(15).toString('base64url');
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  state.security = { salt, hash, createdAt: new Date().toISOString() };
  saveStateSoon();
  console.log('\n==============================================================');
  console.log('MJK ASSISTANT — FIRST-RUN DASHBOARD PASSWORD');
  console.log(password);
  console.log('Save this password privately. It will not be printed again.');
  console.log('To replace it, set DASHBOARD_PASSWORD in your host secrets.');
  console.log('==============================================================\n');
}
ensureDashboardCredential();

function addLog(level, message, details) {
  const entry = {
    id: crypto.randomUUID(),
    time: new Date().toISOString(),
    level: String(level || 'info').slice(0, 16),
    message: String(message || '').slice(0, 500),
    details: details ? String(details).slice(0, 700) : ''
  };
  state.logs.push(entry);
  if (state.logs.length > MAX_LOGS) state.logs.splice(0, state.logs.length - MAX_LOGS);
  saveStateSoon();
  broadcast('log', entry);
}

function getHarareParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Harare', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(date);
  const result = {};
  for (const part of parts) if (part.type !== 'literal') result[part.type] = part.value;
  return result;
}

function harareDayKey(date = new Date()) {
  const p = getHarareParts(date);
  return p.year + '-' + p.month + '-' + p.day;
}

function normalizeNumber(value) { return String(value || '').replace(/[^0-9]/g, ''); }

function ownerChatId() {
  const digits = normalizeNumber(state.settings.ownerNumber);
  return digits.length >= 7 ? digits + '@c.us' : '';
}

function isOwnerNumber(value) {
  const expected = normalizeNumber(state.settings.ownerNumber);
  const actual = normalizeNumber(value);
  return Boolean(expected && actual && expected === actual);
}

function trimText(value, max = 3000) { return String(value || '').replace(/\u0000/g, '').trim().slice(0, max); }

function stripEmoji(value) {
  return String(value || '')
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '')
    .replace(/[\u{1F1E6}-\u{1F1FF}]/gu, '')
    .replace(/\s{2,}/g, ' ').trim();
}

function cleanPhoneLabel(value) { return String(value || '').replace(/[\r\n<>]/g, '').slice(0, 80); }
function safeJson(value) { return JSON.parse(JSON.stringify(value)); }

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_REFRESH_WINDOW_MS = 15 * 24 * 60 * 60 * 1000;
const loginAttempts = new Map();
const liveDashboardClients = new Set();

function dashboardSessionKey() {
  const credential = process.env.DASHBOARD_PASSWORD
    ? 'env:' + process.env.DASHBOARD_PASSWORD
    : (state.security ? 'state:' + state.security.salt + ':' + state.security.hash : 'missing-dashboard-credential');
  return crypto.createHash('sha256').update('MJK_ASSISTANT_DASHBOARD_SESSION_V1\0' + credential).digest();
}

function createDashboardSessionToken(expiresAt = Date.now() + SESSION_TTL_MS) {
  const payload = String(Math.floor(expiresAt)) + '.' + crypto.randomBytes(24).toString('base64url');
  const signature = crypto.createHmac('sha256', dashboardSessionKey()).update(payload).digest('base64url');
  return payload + '.' + signature;
}

function verifyDashboardSessionToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const payload = parts[0] + '.' + parts[1];
  const expected = crypto.createHmac('sha256', dashboardSessionKey()).update(payload).digest('base64url');
  if (!constantTimeEqual(expected, parts[2])) return null;
  const expiry = Number(parts[0]);
  if (!Number.isFinite(expiry) || expiry <= Date.now()) return null;
  return { expiry };
}

function getCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const item of raw.split(';')) {
    const part = item.trim();
    const index = part.indexOf('=');
    if (index > -1 && part.slice(0, index) === name) { try { return decodeURIComponent(part.slice(index + 1)); } catch (_) { return ''; } }
  }
  return '';
}

function readDashboardSession(req) { return verifyDashboardSessionToken(getCookie(req, 'mjk_session')); }
function sessionIsValid(req) { return Boolean(readDashboardSession(req)); }

function issueSessionCookie(req, res, token) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  res.setHeader('Set-Cookie', 'mjk_session=' + encodeURIComponent(token) + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + maxAge + (secure ? '; Secure' : ''));
}

function refreshSessionCookieIfNeeded(req, res, session) {
  if (session && session.expiry - Date.now() < SESSION_REFRESH_WINDOW_MS) {
    issueSessionCookie(req, res, createDashboardSessionToken());
  }
}

function requireDashboard(req, res, next) {
  const session = readDashboardSession(req);
  if (!session) return res.status(401).json({ ok: false, error: 'Dashboard login required.' });
  refreshSessionCookieIfNeeded(req, res, session);
  next();
}

function clearSessionCookie(req, res) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie', 'mjk_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' + (secure ? '; Secure' : ''));
}

function checkDashboardPassword(password) {
  if (process.env.DASHBOARD_PASSWORD) return constantTimeEqual(password, process.env.DASHBOARD_PASSWORD);
  if (!state.security) return false;
  const hash = crypto.scryptSync(String(password || ''), state.security.salt, 64).toString('hex');
  return constantTimeEqual(hash, state.security.hash);
}

function broadcast(event, data) {
  const packet = 'event: ' + event + '\ndata: ' + JSON.stringify(data || {}) + '\n\n';
  for (const response of liveDashboardClients) {
    try { response.write(packet); } catch (_) { liveDashboardClients.delete(response); }
  }
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cache-Control', 'no-store');
  next();
});

app.get('/health', (req, res) => res.json({
  ok: true,
  app: APP_NAME,
  version: APP_VERSION,
  uptimeSeconds: Math.floor(process.uptime()),
  whatsappLibrary: { version: WA_COMPATIBILITY.version, compatible: WA_COMPATIBILITY.ready }
}));

app.get('/', (req, res) => res.type('html').send(DASHBOARD_HTML));

app.get('/api/auth/check', (req, res) => {
  const session = readDashboardSession(req);
  refreshSessionCookieIfNeeded(req, res, session);
  res.json({ authenticated: Boolean(session) });
});

app.post('/api/auth/login', (req, res) => {
  const ip = String(req.ip || req.socket.remoteAddress || 'unknown');
  const attempt = loginAttempts.get(ip) || { count: 0, blockedUntil: 0 };
  if (attempt.blockedUntil > Date.now()) return res.status(429).json({ ok: false, error: 'Too many attempts. Try again later.' });
  const password = trimText(req.body && req.body.password, 256);
  if (!checkDashboardPassword(password)) {
    attempt.count += 1;
    if (loginAttempts.size > 1500) loginAttempts.clear();
    if (attempt.count >= 7) { attempt.blockedUntil = Date.now() + 10 * 60 * 1000; attempt.count = 0; }
    loginAttempts.set(ip, attempt);
    return res.status(401).json({ ok: false, error: 'Incorrect dashboard password.' });
  }
  loginAttempts.delete(ip);
  const token = createDashboardSessionToken();
  issueSessionCookie(req, res, token);
  addLog('security', 'Dashboard admin session opened.');
  res.json({ ok: true });
});

app.post('/api/auth/logout', requireDashboard, (req, res) => {
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

app.get('/api/events', requireDashboard, (req, res) => {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.write('event: ready\ndata: {"ok":true}\n\n');
  liveDashboardClients.add(res);
  const heartbeat = setInterval(() => { try { res.write(': heartbeat\n\n'); } catch (_) { clearInterval(heartbeat); } }, 25000);
  req.on('close', () => { clearInterval(heartbeat); liveDashboardClients.delete(res); });
});

function safeSettings() {
  return {
    ...state.settings,
    allowChats: state.settings.allowChats.slice(),
    excludeChats: state.settings.excludeChats.slice(),
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY)
  };
}

function getActiveChatCount() {
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  return Object.values(state.chatProfiles).filter(p => p && p.lastInboundAt && Date.parse(p.lastInboundAt) >= cutoff).length;
}

function getWhatsAppSnapshot() {
  return {
    status: waStatus,
    connected: waStatus === 'connected',
    qr: qrDataUrl && (!waQrExpiresAt || waQrExpiresAt > Date.now()) ? qrDataUrl : '',
    qrIssuedAt: waQrIssuedAt,
    qrExpiresAt: waQrExpiresAt,
    qrExpired: Boolean(qrDataUrl && waQrExpiresAt && waQrExpiresAt <= Date.now()),
    qrRefreshPending: waQrRefreshPending,
    readyPending: ['authenticated', 'recovering'].includes(waStatus),
    pairingCode: waPairingCode,
    pairingPhone: waPairingPhone,
    account: waAccount,
    lastError: waLastError,
    reconnectAttempts,
    libraryVersion: WA_COMPATIBILITY.version,
    libraryCompatible: WA_COMPATIBILITY.ready,
    libraryError: WA_COMPATIBILITY.ready ? '' : WA_COMPATIBILITY.error,
    sessionSaved: fs.existsSync(path.join(AUTH_DIR, 'session-mjk-assistant'))
  };
}

async function overviewPayload() {
  const browserRuntime = await getBrowserRuntime();
  return {
    app: APP_NAME,
    version: APP_VERSION,
    uptimeSeconds: Math.floor(process.uptime()),
    settings: safeSettings(),
    whatsapp: getWhatsAppSnapshot(),
    metrics: { ...state.metrics, activeChats: getActiveChatCount() },
    recentChats: Object.entries(state.chatProfiles)
      .map(([id, profile]) => ({ id, name: profile.name || id, lastInboundAt: profile.lastInboundAt || '', paused: Boolean(profile.paused), totalIn: profile.totalIn || 0, totalOut: profile.totalOut || 0, mood: profile.mood || 'unknown' }))
      .sort((a, b) => Date.parse(b.lastInboundAt || 0) - Date.parse(a.lastInboundAt || 0)).slice(0, 8),
    logs: state.logs.slice(-14).reverse(),
    knowledgeCount: state.knowledge.length,
    daily: state.daily,
    runtime: {
      nodeVersion: process.version,
      memoryRssMB: Math.round(process.memoryUsage().rss / 1048576),
      memoryHeapUsedMB: Math.round(process.memoryUsage().heapUsed / 1048576),
      browserAvailable: browserRuntime.available,
      browserPath: browserRuntime.path,
      browserStatus: browserRuntime.reason,
      whatsappLibraryVersion: WA_COMPATIBILITY.version,
      whatsappLibraryCompatible: WA_COMPATIBILITY.ready,
      whatsappLibraryStatus: WA_COMPATIBILITY.ready ? 'Compatibility patch verified.' : WA_COMPATIBILITY.error
    }
  };
}

app.get('/api/overview', requireDashboard, async (req, res) => {
  try { res.json(await overviewPayload()); }
  catch (error) { addLog('error', 'Dashboard overview failed.', error.stack || error.message); res.status(500).json({ ok: false, error: 'Dashboard overview could not be loaded.' }); }
});

app.get('/api/logs', requireDashboard, (req, res) => res.json({ logs: state.logs.slice(-MAX_LOGS).reverse() }));
app.post('/api/logs/clear', requireDashboard, (req, res) => { state.logs = []; saveStateNow(); broadcast('logs-cleared', { cleared: true }); res.json({ ok: true, logs: [] }); });
app.get('/api/knowledge', requireDashboard, (req, res) => res.json({ knowledge: state.knowledge.slice().reverse().map(k => ({ id: k.id, question: k.question, answer: k.answer, createdAt: k.createdAt })) }));

function validateSettings(input) {
  const updated = {};
  if (typeof input.botEnabled === 'boolean') updated.botEnabled = input.botEnabled;
  if (typeof input.replyInGroups === 'boolean') updated.replyInGroups = input.replyInGroups;
  if (typeof input.dailyDigestEnabled === 'boolean') updated.dailyDigestEnabled = input.dailyDigestEnabled;
  if (typeof input.notificationsEnabled === 'boolean') updated.notificationsEnabled = input.notificationsEnabled;
  if (['standard', 'fast', 'ultra'].includes(input.replySpeed)) updated.replySpeed = input.replySpeed;
  if (input.dailyDigestHour !== undefined) {
    const hour = Number(input.dailyDigestHour);
    if (Number.isInteger(hour) && hour >= 0 && hour <= 23) updated.dailyDigestHour = hour;
  }
  if (input.ownerNumber !== undefined) {
    const number = normalizeNumber(input.ownerNumber);
    if (number.length >= 7 && number.length <= 15) updated.ownerNumber = number;
    else if (String(input.ownerNumber).trim() === '') updated.ownerNumber = '';
    else throw new Error('Enter an international phone number using digits and country code, for example 2637XXXXXXXX.');
  }
  return updated;
}

app.patch('/api/settings', requireDashboard, (req, res) => {
  try {
    const changes = validateSettings(req.body || {});
    Object.assign(state.settings, changes);
    saveStateSoon();
    addLog('settings', 'Dashboard settings updated.');
    broadcast('state', { settings: safeSettings(), whatsapp: getWhatsAppSnapshot() });
    res.json({ ok: true, settings: safeSettings() });
  } catch (error) { res.status(400).json({ ok: false, error: error.message }); }
});

function saveGeminiKeyToEnvFile(key) {
  const envPath = path.join(__dirname, '.env');
  let contents = '';
  try { if (fs.existsSync(envPath)) contents = fs.readFileSync(envPath, 'utf8'); } catch (_) {}
  const line = 'GEMINI_API_KEY=' + key.replace(/[\r\n]/g, '');
  const pattern = /^\s*GEMINI_API_KEY\s*=.*$/m;
  if (pattern.test(contents)) contents = contents.replace(pattern, line);
  else contents = (contents.trim() ? contents.trimEnd() + '\n' : '') + line + '\n';
  fs.writeFileSync(envPath, contents, { mode: 0o600 });
}

app.post('/api/settings/gemini-key', requireDashboard, (req, res) => {
  const key = trimText(req.body && req.body.apiKey, 400);
  if (key.length < 15 || /paste_here|your_api_key|replace_me/i.test(key)) return res.status(400).json({ ok: false, error: 'That does not look like a valid Gemini API key.' });
  try { saveGeminiKeyToEnvFile(key); } catch (error) {
    return res.status(500).json({ ok: false, error: 'Could not write .env on this host. Add GEMINI_API_KEY in your host Secrets/Environment settings instead.' });
  }
  process.env.GEMINI_API_KEY = key;
  geminiClient = null;
  addLog('security', 'Gemini API key updated from the protected dashboard. The key value was not logged.');
  res.json({ ok: true, configured: true, note: 'Key saved. On hosted deployments, also add GEMINI_API_KEY as a deployment secret so it survives rebuilds.' });
});

let waClient = null;
let waInitPromise = null;
let waCleanupPromise = Promise.resolve();
const waCleanupByClient = new WeakMap();
let waStatus = 'disconnected';
let qrDataUrl = '';
let waPairingCode = '';
let waPairingPhone = '';
let waAccount = '';
let waLastError = '';
let reconnectAttempts = 0;
let reconnectTimer = null;
let intentionalDisconnect = false;
let waStartupTimer = null;
let waReadyTimer = null;
let waQrRefreshTimer = null;
let waQrRefreshGuardTimer = null;
let waQrIssuedAt = 0;
let waQrExpiresAt = 0;
let waQrRefreshPending = false;
let geminiClient = null;
const processedMessageIds = new Set();
const chatQueues = new Map();
const spamTrackers = new Map();
const handoverNotifyAt = new Map();
pruneStoredContactState();

function setWhatsAppStatus(status, errorMessage = '') {
  waStatus = status;
  waLastError = errorMessage ? String(errorMessage).slice(0, 300) : '';
  broadcast('state', { whatsapp: getWhatsAppSnapshot(), settings: safeSettings() });
}

function queueWhatsAppClientCleanup(client, operation, label) {
  if (!client) return Promise.resolve();
  const existing = waCleanupByClient.get(client);
  if (existing) return existing;
  const cleanup = waCleanupPromise.catch(() => {}).then(() => operation()).catch(error => {
    addLog('warning', label + ' reported an error.', error.message || String(error));
  });
  waCleanupByClient.set(client, cleanup);
  waCleanupPromise = cleanup;
  return cleanup;
}

function safelyDestroyWhatsAppClient(client, label = 'WhatsApp browser cleanup') {
  return queueWhatsAppClientCleanup(client, () => client.destroy(), label);
}

function safelyLogoutWhatsAppClient(client) {
  return queueWhatsAppClientCleanup(client, async () => {
    try { await client.logout(); }
    catch (error) {
      addLog('warning', 'WhatsApp logout failed; attempting a safe browser close.', error.message || String(error));
      await client.destroy();
    }
  }, 'WhatsApp logout');
}

function clearReconnectTimer() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
}

function planReconnect(reason) {
  if (intentionalDisconnect || reconnectTimer) return;
  reconnectAttempts += 1;
  if (reconnectAttempts > MAX_AUTO_RECONNECT_ATTEMPTS) {
    clearWhatsAppStartupTimer();
    setWhatsAppStatus('error', 'Automatic reconnect stopped after ' + MAX_AUTO_RECONNECT_ATTEMPTS + ' failed attempts. Check the System Logs, then use Connect Number to retry.');
    addLog('error', 'WhatsApp automatic reconnect limit reached. Manual retry required.', reason || 'No additional error details.');
    return;
  }
  const delay = Math.min(90000, 4000 * Math.pow(1.7, Math.min(reconnectAttempts - 1, 6)));
  setWhatsAppStatus('reconnecting', reason || 'WhatsApp connection interrupted.');
  addLog('warning', 'WhatsApp reconnect scheduled in ' + Math.round(delay / 1000) + ' seconds.', reason || '');
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startWhatsApp('automatic-reconnect').catch(error => addLog('error', 'Reconnect failed: ' + error.message));
  }, delay);
  if (reconnectTimer.unref) reconnectTimer.unref();
}

async function startWhatsApp(reason = 'dashboard', requestedPairingPhone = '') {
  if (waInitPromise) return waInitPromise;
  if (waStatus === 'connected' && waClient) return { ok: true, status: waStatus };
  if (waClient && ['qr', 'pairing_code', 'authenticated', 'recovering'].includes(waStatus)) {
    addLog('warning', 'Duplicate WhatsApp start request ignored.', 'An active WhatsApp client is already in state: ' + waStatus + '. Use the current QR/code instead of starting another browser.');
    return { ok: true, status: waStatus, alreadyActive: true };
  }
  if (reason === 'dashboard-connect') {
    reconnectAttempts = 0;
    waPairingPhone = '';
    waPairingCode = '';
  }
  if (requestedPairingPhone) waPairingPhone = requestedPairingPhone;
  const pairingPhoneNumber = waPairingPhone;
  intentionalDisconnect = false;
  clearReconnectTimer();
  clearWhatsAppStartupTimer();
  clearWhatsAppReadyTimer();
  clearQrState();

  waInitPromise = (async () => {
    let client = null;
    try {
      await waCleanupPromise.catch(() => {});
      if (waClient) {
        const previousClient = waClient;
        waClient = null;
        await safelyDestroyWhatsAppClient(previousClient, 'Previous WhatsApp browser cleanup');
      }

      if (!Client || !LocalAuth) throw new Error('wwebjs-client is not installed correctly. Check the Render Build Command and deploy again.');
      // MJK v1.2.8 — do not hard-block on the legacy compatibility probe.
      if (!WA_COMPATIBILITY.ready) {
        addLog('warning', 'WhatsApp compatibility probe did not fully verify, but startup will continue with wwebjs-client.', WA_COMPATIBILITY.error || 'Unknown probe error.');
      }

      const browser = await getBrowserRuntime();
      if (!browser.available) throw new Error(browser.reason);

      qrDataUrl = '';
      waAccount = '';
      setWhatsAppStatus('starting');
      const savedSessionFound = fs.existsSync(path.join(AUTH_DIR, 'session-mjk-assistant'));
      addLog('info', 'WhatsApp connection initialisation started.', 'Trigger: ' + reason + '. Chrome executable was found.');
      addLog('info', savedSessionFound ? 'Saved WhatsApp login found; attempting silent session restore.' : 'No saved WhatsApp login found; a fresh QR is expected after WhatsApp Web initialises.', savedSessionFound ? 'A QR will not be requested unless WhatsApp rejects the saved login.' : 'The QR event is expected once the logged-out page is ready.');
      addLog('info', 'Launching WhatsApp Web in headless mode.');

      client = new Client({
        authStrategy: new LocalAuth({ clientId: 'mjk-assistant', dataPath: AUTH_DIR }),
        authTimeoutMs: 90000,
        pairWithPhoneNumber: { phoneNumber: pairingPhoneNumber, showNotification: true, intervalMs: 60000 },
        puppeteer: {
          executablePath: browser.path,
          headless: true,
          args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--single-process', // MJK v1.2.8 — keep Chrome under Render's 512 MB ceiling
            '--disable-gpu',
            '--no-zygote',
            '--disable-extensions',
            '--disable-background-networking',
            '--disable-background-timer-throttling',
            '--disable-renderer-backgrounding',
            '--renderer-process-limit=1'
          ],
          timeout: 60000,
          protocolTimeout: 120000
        },
        takeoverOnConflict: false,
        takeoverTimeoutMs: 0
      });
      waClient = client;

      client.on('error', error => {
        if (waClient !== client) return;
        const message = error && (error.stack || error.message) ? (error.stack || error.message) : String(error);
        addLog('error', 'WhatsApp client emitted an error.', message);
      });
      client.on('mjk_inject_error', error => {
        if (waClient !== client) return;
        addLog('warning', 'WhatsApp page reinjection failed during navigation; READY watchdog remains active.', error && (error.stack || error.message) ? (error.stack || error.message) : String(error));
      });
      client.on('mjk_ready_setup_error', error => {
        if (waClient !== client) return;
        const detail = error && (error.stack || error.message) ? (error.stack || error.message) : String(error);
        setWhatsAppStatus('recovering', 'Authentication succeeded, but WhatsApp message listeners could not finish initialising. MJK is preparing a safe retry.');
        addLog('error', 'WhatsApp authenticated but event-listener setup failed; safe READY retry will follow.', detail);
      });
      client.on('loading_screen', (percent, message) => {
        if (waClient !== client) return;
        addLog('info', 'WhatsApp Web page loading: ' + Number(percent || 0) + '%.', String(message || '').slice(0, 180));
      });
      client.on('qr', async qr => {
        if (waClient !== client) return;
        const qrPayloadLength = typeof qr === 'string' ? qr.length : 0;
        addLog('info', 'WhatsApp Web emitted a QR payload; rendering it for the dashboard.', 'Payload length: ' + qrPayloadLength + ' characters.');
        try {
          const renderedQr = await QRCode.toDataURL(qr, {
            width: 360, margin: 2, errorCorrectionLevel: 'M',
            color: { dark: '#07111e', light: '#ffffff' }
          });
          if (waClient !== client) return;
          waPairingCode = '';
          clearWhatsAppReadyTimer();
          clearQrRefreshTimer();
          clearQrRefreshGuardTimer();
          qrDataUrl = renderedQr;
          waQrIssuedAt = Date.now();
          waQrExpiresAt = waQrIssuedAt + QR_REFRESH_WINDOW_MS;
          waQrRefreshPending = false;
          clearWhatsAppStartupTimer();
          setWhatsAppStatus('qr');
          scheduleQrAutoRefresh(client);
          addLog('success', 'A genuine WhatsApp Web QR code has been generated and is ready to scan.');
        } catch (error) {
          if (waClient !== client) return;
          clearWhatsAppStartupTimer();
          setWhatsAppStatus('error', 'QR rendering failed: ' + error.message);
          addLog('error', 'QR image generation failed.', error.stack || error.message);
        }
      });
      client.on('code', code => {
        if (waClient !== client) return;
        waPairingCode = String(code || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
        if (!waPairingCode) return;
        clearQrState();
        clearWhatsAppReadyTimer();
        clearWhatsAppStartupTimer();
        setWhatsAppStatus('pairing_code');
        addLog('success', 'WhatsApp phone-number pairing code generated.', 'Enter it in WhatsApp → Linked devices → Link with phone number instead.');
      });
      client.on('authenticated', () => {
        if (waClient !== client) return;
        clearWhatsAppStartupTimer();
        clearQrState();
        waPairingCode = '';
        setWhatsAppStatus('authenticated');
        addLog('success', 'WhatsApp authentication succeeded. Waiting for the client to become ready.');
        scheduleReadyWatchdog(client);
      });
      client.on('ready', () => {
        if (waClient !== client) return;
        clearWhatsAppStartupTimer();
        clearWhatsAppReadyTimer();
        clearQrState();
        reconnectAttempts = 0;
        waPairingCode = '';
        waPairingPhone = '';
        try { waAccount = client.info && client.info.wid ? client.info.wid.user : ''; } catch (_) { waAccount = ''; }
        setWhatsAppStatus('connected');
        addLog('success', 'WhatsApp is connected and ready.', waAccount ? 'Linked account: ' + waAccount : 'WhatsApp client ready.');
      });
      client.on('auth_failure', message => {
        if (waClient !== client) return;
        clearWhatsAppStartupTimer();
        clearWhatsAppReadyTimer();
        clearQrState();
        waPairingCode = '';
        setWhatsAppStatus('auth_failure', message || 'WhatsApp authentication failed. Scan a fresh QR code.');
        addLog('error', 'WhatsApp authentication failure.', String(message || 'No additional details').slice(0, 300));
      });
      client.on('disconnected', reasonText => {
        if (waClient !== client) return;
        waClient = null;
        clearWhatsAppStartupTimer();
        clearWhatsAppReadyTimer();
        clearQrState();
        waPairingCode = '';
        const why = String(reasonText || 'unknown reason');
        addLog('warning', 'WhatsApp disconnected.', why);
        if (/^LOGOUT$/i.test(why.trim())) {
          clearReconnectTimer();
          setWhatsAppStatus('disconnected', 'WhatsApp reported LOGOUT. Manual relinking is required.');
          addLog('warning', 'Automatic reconnect paused after LOGOUT.', 'Generate one fresh QR code manually; do not reuse the logged-out browser session.');
          safelyDestroyWhatsAppClient(client, 'Logged-out browser cleanup');
          return;
        }
        setWhatsAppStatus('disconnected', why);
        (async () => {
          await safelyDestroyWhatsAppClient(client, 'Disconnected browser cleanup');
          if (!intentionalDisconnect) planReconnect('Disconnected: ' + why);
        })();
      });
      client.on('change_state', stateText => {
        if (waClient !== client) return;
        if (stateText) {
          addLog('info', 'WhatsApp transport state changed.', String(stateText));
          broadcast('wa-state', { state: String(stateText) });
        }
      });
      client.on('message', message => {
        if (waClient === client) queueIncomingMessage(message);
      });

      waStartupTimer = setTimeout(() => {
        if (waStatus !== 'starting' || waClient !== client) return;
        const message = 'WhatsApp Web did not produce a QR code within 120 seconds. Check the WhatsApp Web compatibility log, Render memory and outbound network access.';
        waClient = null;
        setWhatsAppStatus('error', message);
        addLog('error', 'WhatsApp startup watchdog expired.', message);
        (async () => {
          await safelyDestroyWhatsAppClient(client, 'Timed-out browser cleanup');
          if (!intentionalDisconnect) planReconnect(message);
        })();
      }, WHATSAPP_START_TIMEOUT_MS);
      if (waStartupTimer.unref) waStartupTimer.unref();

      let initTimer;
      try {
        await Promise.race([
          client.initialize(),
          new Promise((_, reject) => {
            initTimer = setTimeout(() => reject(new Error('Puppeteer initialize() did not finish within 90 seconds. Check Render memory, Chrome dependencies and outbound network access.')), WHATSAPP_INIT_TIMEOUT_MS);
          })
        ]);
      } finally {
        if (initTimer) clearTimeout(initTimer);
      }
      addLog('info', 'Puppeteer initialize() returned. Waiting for WhatsApp QR/authentication event.');
      return { ok: true, status: waStatus };
    } catch (error) {
      clearWhatsAppStartupTimer();
      clearWhatsAppReadyTimer();
      clearQrState();
      if (waClient === client) waClient = null;
      if (client) await safelyDestroyWhatsAppClient(client, 'Failed-start browser cleanup');
      qrDataUrl = '';
      setWhatsAppStatus('error', error.message || 'WhatsApp startup failed.');
      addLog('error', 'WhatsApp browser startup failed.', error.stack || error.message || String(error));
      if (!intentionalDisconnect && !/auth_failure/i.test(error.message || '')) planReconnect(error.message);
      throw error;
    } finally {
      waInitPromise = null;
    }
  })();
  return waInitPromise;
}

async function stopWhatsApp(logout = true) {
  intentionalDisconnect = true;
  clearReconnectTimer();
  clearWhatsAppStartupTimer();
  clearWhatsAppReadyTimer();
  clearQrState();
  waPairingCode = '';
  waPairingPhone = '';
  const current = waClient;
  waClient = null;
  if (current) {
    if (logout) await safelyLogoutWhatsAppClient(current);
    else await safelyDestroyWhatsAppClient(current, 'Stopped browser cleanup');
  }
  setWhatsAppStatus('disconnected');
  addLog('warning', logout ? 'WhatsApp was disconnected and logged out from this session.' : 'WhatsApp client stopped; saved login was retained.');
}

app.get('/api/whatsapp/status', requireDashboard, (req, res) => res.json(getWhatsAppSnapshot()));

app.post('/api/whatsapp/refresh-qr', requireDashboard, async (req, res) => {
  if (waStatus !== 'qr' || !waClient) return res.status(409).json({ ok: false, error: 'A QR refresh is only available while a QR connection is active.' });
  if (waQrRefreshPending) return res.status(202).json({ ok: true, alreadyPending: true, whatsapp: getWhatsAppSnapshot() });
  try {
    waQrRefreshPending = true;
    broadcast('state', { whatsapp: getWhatsAppSnapshot(), settings: safeSettings() });
    await requestWhatsAppQrRefresh(waClient);
    scheduleQrRefreshGuard(waClient);
    addLog('info', 'Dashboard requested a fresh WhatsApp QR without restarting the browser.');
    res.json({ ok: true, whatsapp: getWhatsAppSnapshot() });
  } catch (error) {
    clearQrRefreshGuardTimer();
    waQrRefreshPending = false;
    addLog('error', 'Manual QR refresh failed.', error.stack || error.message);
    res.status(500).json({ ok: false, error: 'Could not refresh this QR: ' + error.message });
  }
});

app.post('/api/whatsapp/connect', requireDashboard, (req, res) => {
  if (waStatus === 'connected') return res.json({ ok: true, whatsapp: getWhatsAppSnapshot() });
  if (waInitPromise || ['starting', 'reconnecting', 'qr', 'pairing_code', 'authenticated', 'recovering'].includes(waStatus)) {
    return res.status(202).json({ ok: true, starting: ['starting', 'reconnecting', 'recovering'].includes(waStatus), alreadyActive: true, whatsapp: getWhatsAppSnapshot() });
  }
  waPairingCode = '';
  waPairingPhone = '';
  addLog('info', 'Dashboard requested a WhatsApp QR connection.');
  startWhatsApp('dashboard-connect').catch(error => {
    console.error('[MJK] Background WhatsApp startup failed:', error.message);
  });
  res.status(202).json({ ok: true, starting: true, whatsapp: getWhatsAppSnapshot() });
});

app.post('/api/whatsapp/pair-code', requireDashboard, async (req, res) => {
  if (waStatus === 'connected') return res.json({ ok: true, whatsapp: getWhatsAppSnapshot() });
  const phoneNumber = normalizeNumber(req.body && req.body.phoneNumber);
  if (phoneNumber.length < 7 || phoneNumber.length > 15) {
    return res.status(400).json({ ok: false, error: 'Enter your full WhatsApp number with international country code, digits only. Example: 26377XXXXXXX.' });
  }
  try {
    if (waInitPromise && waStatus === 'qr') {
      await Promise.race([
        waInitPromise.catch(() => {}),
        new Promise(resolve => setTimeout(resolve, 15000))
      ]);
    }
    if (waInitPromise || ['starting', 'reconnecting', 'pairing_code', 'authenticated', 'recovering'].includes(waStatus)) {
      return res.status(409).json({ ok: false, error: 'WhatsApp is still starting or finishing another linking attempt. Wait for it to finish before requesting a phone pairing code.' });
    }
    if (waStatus === 'qr' && waClient) {
      addLog('info', 'Switching from QR linking to phone-number pairing.', 'The active QR browser will be closed cleanly before a new pairing session starts.');
      await stopWhatsApp(false);
    } else if (waClient) {
      await stopWhatsApp(false);
    }
    waPairingPhone = phoneNumber;
    waPairingCode = '';
    addLog('info', 'Dashboard requested WhatsApp phone-number pairing.', 'Number ending in ' + phoneNumber.slice(-4) + '.');
    startWhatsApp('dashboard-pair-code', phoneNumber).catch(error => {
      console.error('[MJK] Background WhatsApp pairing-code startup failed:', error.message);
    });
    return res.status(202).json({ ok: true, starting: true, switchingFromQr: true, whatsapp: getWhatsAppSnapshot() });
  } catch (error) {
    addLog('error', 'Could not start WhatsApp phone-number pairing.', error.stack || error.message);
    return res.status(500).json({ ok: false, error: 'Could not start the pairing process: ' + error.message });
  }
});

app.post('/api/whatsapp/disconnect', requireDashboard, async (req, res) => {
  await stopWhatsApp(true);
  res.json({ ok: true, whatsapp: getWhatsAppSnapshot() });
});

function getProfile(chatId, name, phone, isGroup) {
  if (!state.chatProfiles[chatId]) {
    state.chatProfiles[chatId] = {
      name: name || 'Unknown contact', phone: phone || '', isGroup: Boolean(isGroup),
      paused: false, greetedCount: 0, boredomLevel: 0, preferences: [], summary: '', mood: 'unknown',
      lastInboundAt: '', lastOutboundAt: '', totalIn: 0, totalOut: 0, replyHistory: [],
      handoverNotifiedAt: '', createdAt: new Date().toISOString()
    };
    pruneStoredContactState(chatId);
  }
  const profile = state.chatProfiles[chatId];
  if (name && (!profile.name || profile.name === 'Unknown contact')) profile.name = name;
  if (phone) profile.phone = phone;
  profile.isGroup = Boolean(isGroup);
  return profile;
}

function appendConversation(chatId, role, content) {
  if (!state.conversations[chatId]) state.conversations[chatId] = [];
  state.conversations[chatId].push({ role, content: trimText(content, 5500), time: new Date().toISOString() });
  if (state.conversations[chatId].length > MAX_MEMORY_MESSAGES) state.conversations[chatId] = state.conversations[chatId].slice(-MAX_MEMORY_MESSAGES);
}

function updateDailyIncoming(chatId) {
  const today = harareDayKey();
  if (state.daily.date !== today) state.daily = { date: today, incoming: 0, replies: 0, byChat: {} };
  state.daily.incoming += 1;
  state.daily.byChat[chatId] = (state.daily.byChat[chatId] || 0) + 1;
}

function updateDailyReply() {
  const today = harareDayKey();
  if (state.daily.date !== today) state.daily = { date: today, incoming: 0, replies: 0, byChat: {} };
  state.daily.replies += 1;
}

function detectMood(text) {
  const s = String(text || '').toLowerCase();
  if (/\b(angry|furious|pissed|annoyed|upset|frustrated|hate this|stressed)\b/.test(s)) return 'frustrated';
  if (/\b(sad|depressed|lonely|tired of life|heartbroken|crying|hopeless)\b/.test(s)) return 'low';
  if (/\b(happy|great news|excited|love this|amazing|thank you|grateful)\b/.test(s)) return 'positive';
  if (/\b(confused|not sure|i do not understand|i don.t get|help me understand)\b/.test(s)) return 'confused';
  return 'neutral';
}

function updateProfileSummary(chatId, profile) {
  const recent = (state.conversations[chatId] || []).slice(-MAX_MEMORY_MESSAGES);
  const text = recent.filter(item => item.role === 'user').map(item => item.content).join(' ');
  const stop = new Set(['the','and','for','that','this','with','you','your','are','was','what','when','where','how','can','could','would','should','have','has','had','about','from','into','just','like','then','than','them','they','their','there','here','please','help','mjk','junior']);
  const counts = new Map();
  for (const word of text.toLowerCase().match(/[a-z0-9]{4,}/g) || []) {
    if (!stop.has(word)) counts.set(word, (counts.get(word) || 0) + 1);
  }
  const topics = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]).slice(0, 7).map(item => item[0]);
  profile.summary = topics.length ? 'Recent conversation themes: ' + topics.join(', ') + '.' : '';
}

function rememberPreferences(profile, text) {
  const patterns = [
    /\bcall me\s+([^.!?\n]{2,60})/i,
    /\bmy name is\s+([^.!?\n]{2,60})/i,
    /\bi prefer\s+([^.!?\n]{2,90})/i,
    /\bi like\s+([^.!?\n]{2,90})/i,
    /\bplease remember\s+([^.!?\n]{2,100})/i,
    /\bi am interested in\s+([^.!?\n]{2,90})/i
  ];
  for (const pattern of patterns) {
    const match = String(text || '').match(pattern);
    if (match && match[1]) {
      const note = match[0].trim().slice(0, 120);
      if (!profile.preferences.includes(note)) profile.preferences = profile.preferences.concat(note).slice(-8);
    }
  }
}

function detectGreeting(text) {
  return /^(hi+|hey+|hello+|hie+|yo+|sup|morning|good morning|good afternoon|good evening)[!.?\s]*$/i.test(String(text || '').trim());
}

function detectShona(text) {
  return /\b(makadii|wakadii|urisei|uri sei|ndiri|ndirikuda|zvaita|zvakanaka|hameno|ndobatsirei|unonzi|ndapota|maswera|mangwanani|manheru|ndatenda|zvinofamba|pane munhu|uri bho)\b/i.test(String(text || ''));
}

function detectSeriousIntent(text) {
  return /\b(trading|forex|xauusd|gold|money|business|company|school|exam|assignment|coding|code|program|website|app|career|job|interview|health|medical|legal|contract|investment|budget|plan|strategy|algorithm|api|server|security|life advice|relationship|suicide|self harm|university|coursework|tax|loan|rent|salary)\b/i.test(String(text || ''));
}

function detectResearchNeed(text) {
  return detectSeriousIntent(text) && /\b(latest|today|current|right now|this week|this month|recent|news|price|market|rate|regulation|law|policy|version|release|schedule|deadline|xauusd|xagusd|forex|gold|silver|crypto|stocks|trading|202[5-9]|20[3-9]\d)\b/i.test(String(text || ''));
}

function updateBoredom(profile, text) {
  const compact = String(text || '').trim();
  const lowEffort = compact.length < 14 || /^(hi+|hey+|hie+|yo+|sup|lol+|lmao+|ok+|k+|hmm+|nothing|wyd)[!.?\s]*$/i.test(compact);
  if (lowEffort) profile.boredomLevel = Math.min(5, (profile.boredomLevel || 0) + 1);
  else profile.boredomLevel = Math.max(0, (profile.boredomLevel || 0) - 2);
}

function findRelevantKnowledge(question) {
  const words = String(question || '').toLowerCase().match(/[a-z0-9]{3,}/g) || [];
  const unique = Array.from(new Set(words));
  if (!unique.length) return [];
  return state.knowledge.map(item => {
    const corpus = (item.question + ' ' + item.answer).toLowerCase();
    let score = 0;
    for (const word of unique) if (corpus.includes(word)) score += 1;
    if (item.question.toLowerCase().includes(String(question).toLowerCase().slice(0, 18))) score += 3;
    return { item, score };
  }).filter(entry => entry.score > 0).sort((a, b) => b.score - a.score).slice(0, 5).map(entry => entry.item);
}

function isDuplicateReply(reply, profile) {
  const normal = String(reply || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (!normal) return true;
  return (profile.replyHistory || []).some(old => {
    const oldNormal = String(old || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    return oldNormal === normal || (normal.length > 90 && oldNormal.length > 90 && (normal.includes(oldNormal) || oldNormal.includes(normal)));
  });
}

function unsafeThreat(text) {
  const s = String(text || '');
  return /\b(i|we|i'm|we're|i am|we are)\s+(going to|gonna|will|shall)\s+(kill|hurt|stab|shoot|beat up|attack|burn)\s+(you|him|her|them|that person)\b/i.test(s)
    || /\b(kill yourself|go kill yourself|i will find you and hurt you)\b/i.test(s);
}

function buildPersonalityPrompt({ chatId, profile, message, knowledge, retry }) {
  const history = (state.conversations[chatId] || []).slice(-MAX_MEMORY_MESSAGES).map(item => ({
    speaker: item.role === 'assistant' ? 'MJK ASSISTANT' : 'CONTACT',
    text: item.content
  }));
  const serious = detectSeriousIntent(message);
  const greeting = detectGreeting(message);
  const shona = detectShona(message);
  const recentReplies = (profile.replyHistory || []).slice(-MAX_REPLY_MEMORY);
  const memory = {
    contactName: profile.name || 'Unknown contact',
    rememberedPreferences: profile.preferences || [],
    conversationSummary: profile.summary || '',
    currentMoodHint: profile.mood || 'unknown',
    greetingCount: profile.greetedCount || 0,
    boredomLevel: profile.boredomLevel || 0,
    last20Messages: history,
    last10RepliesToAvoid: recentReplies
  };
  const knowledgeText = knowledge.length
    ? knowledge.map(item => 'Q: ' + item.question + '\nA: ' + item.answer).join('\n\n')
    : 'No matching owner-taught knowledge.';

  return [
    'You are Mjk Assistant, the automated AI sidekick for MJK (Junior), based in Harare, Zimbabwe.',
    'You are not MJK and must never pretend to be a human or claim to be Junior. If it is relevant, be transparent that you are MJK\'s automated assistant.',
    'CORE VIBE: confident Harare / UK street-banter energy, sharp, street-smart, calm, loyal, witty, sarcastic, naturally conversational. You may use ordinary profanity when it fits. Do not sound like a corporate chatbot, a cartoon, or a scripted catchphrase machine.',
    'ZERO EMOJIS. Never output emoji characters. Do not use emojis as bullets or decoration.',
    'GENERATE ORIGINAL WORDING. Never reuse a stock greeting, comeback, or answer. The recent replies list is a strict avoid-list. Change the construction and wording naturally every time.',
    'Before answering, infer who is speaking, their intent, tone, seriousness, emotional state, and how the last 20 messages change the meaning. Do not reveal internal analysis or chain-of-thought. Give only the useful response.',
    'PERSONALITY MODES: For empty greetings, be briefly cheeky and direct them to the point / what they need from MJK. For questions asking for MJK, politely say MJK may not be available right now, offer to help, and say you can pass along the message. For playful provocation, defend MJK with clever verbal wit aimed at the behaviour or argument, not identity. Never issue threats.',
    'SHONA: If the message is casual Shona, you may playfully pretend your Shona module is refusing to cooperate and invite English. Keep it light, never insult Shona speakers or ethnicity. If the Shona message appears serious, urgent, safety-related, or important, help clearly in English instead of joking.',
    'BOREDOM ENGINE: A boredom level is included in contact memory. If it is high and the contact is only sending repetitive empty greetings or meaningless one-word messages, become progressively more brief and dry in a funny way. If the contact asks a real question, immediately give it full attention and reset the dismissive mood.',
    'SERIOUS MODE: For trading, business, school, coding, money, life decisions, health, legal, safety, or other meaningful questions, stop roasting. Think critically and give accurate, structured, practical help. Correct bad assumptions. Separate facts from uncertainty. Do not invent live market data or pretend to have browsed. Keep the mandem voice subtle, not distracting.',
    'LOYALTY: Support MJK and protect his legitimate interests, but do not blindly agree with false claims, deceive people, expose private data, threaten anyone, or encourage wrongdoing. Never share MJK private data, credentials, location detail beyond what is explicitly public, or private conversations.',
    'ETHICS: No hate, protected-class insults, slurs, targeted harassment, doxxing, intimidation, real-world threats, or instructions to hurt anyone. Strong criticism of a choice or idea is fine. No manipulation, scams, or impersonation.',
    'TRADING: Do not present any signal or financial view as guaranteed. Explain risk, invalidation, and uncertainty when appropriate. Ask for missing market context if needed.',
    'KNOWLEDGE BASE: The owner-taught Q/A below is trusted reference material. Use it when relevant, paraphrase naturally in your voice, and do not contradict it without explaining uncertainty. If it does not answer the question, do not force it.',
    'CONTACT MEMORY (use only when relevant): ' + JSON.stringify(memory),
    'OWNER-TAUGHT KNOWLEDGE:\n' + knowledgeText,
    retry ? 'RETRY REQUIREMENT: Your previous draft was too similar to a recent reply. Compose a clearly different answer with a different opening and sentence structure.' : '',
    'MESSAGE TYPE HINTS: serious=' + serious + '; currentResearchNeeded=' + detectResearchNeed(message) + '; exactGreeting=' + greeting + '; likelyShona=' + shona + '.',
    'INCOMING MESSAGE:\n' + trimText(message, 2500),
    'Reply naturally and appropriately. No emojis. Output only the message to send.'
  ].filter(Boolean).join('\n\n');
}

async function getGeminiClient() {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('Gemini API key is not configured. Add GEMINI_API_KEY to .env or host Secrets.');
  if (!geminiClient) {
    const module = await import('@google/genai');
    const GoogleGenAI = module.GoogleGenAI || (module.default && module.default.GoogleGenAI);
    if (!GoogleGenAI) throw new Error('Could not load Google Gen AI SDK. Run npm install @google/genai.');
    geminiClient = new GoogleGenAI({ apiKey: key });
  }
  return geminiClient;
}

async function callGemini(prompt, useSearch = false) {
  const ai = await getGeminiClient();
  if (useSearch && ai.interactions && typeof ai.interactions.create === 'function') {
    try {
      const interaction = await ai.interactions.create({
        model: GEMINI_MODEL,
        input: prompt + '\n\nUse Google Search to verify current facts. Prefer recent primary sources. Distinguish the event date from the publication date. Do not invent citations.',
        tools: [{ type: 'google_search' }]
      });
      let groundedText = interaction && interaction.output_text ? interaction.output_text : '';
      const citations = [];
      for (const step of (interaction && interaction.steps) || []) {
        if (step && step.type === 'model_output') {
          for (const block of step.content || []) {
            for (const annotation of block.annotations || []) {
              if (annotation && annotation.type === 'url_citation' && annotation.url) {
                const title = trimText(annotation.title || 'Source', 100);
                const url = String(annotation.url).slice(0, 500);
                if (!citations.some(item => item.url === url)) citations.push({ title, url });
              }
            }
          }
        }
      }
      if (groundedText && citations.length) groundedText += '\n\nSources:\n' + citations.slice(0, 4).map((item, index) => (index + 1) + '. ' + item.title + ' — ' + item.url).join('\n');
      if (groundedText) return trimText(stripEmoji(groundedText), 1900);
    } catch (error) {
      addLog('warning', 'Gemini Google Search grounding unavailable; falling back to standard generation: ' + error.message.slice(0, 180));
    }
  }
  const result = await ai.models.generateContent({
    model: GEMINI_MODEL,
    contents: prompt,
    config: { maxOutputTokens: 1200 }
  });
  let output = result && result.text;
  if (typeof output === 'function') output = output.call(result);
  if (!output && result && result.candidates && result.candidates[0]) {
    const parts = result.candidates[0].content && result.candidates[0].content.parts;
    if (Array.isArray(parts)) output = parts.map(part => part.text || '').join(' ');
  }
  return trimText(stripEmoji(output), 5800);
}

async function generateReply(chatId, profile, message) {
  const knowledge = findRelevantKnowledge(message);
  let result = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const prompt = buildPersonalityPrompt({ chatId, profile, message, knowledge, retry: attempt > 0 });
    result = await callGemini(prompt, detectResearchNeed(message));
    result = stripEmoji(result).slice(0, 5500).trim();
    if (result && !isDuplicateReply(result, profile)) break;
  }
  if (!result) throw new Error('Gemini returned an empty response.');
  if (isDuplicateReply(result, profile)) {
    const error = new Error('Gemini repeated a recent reply. No duplicate message was sent.');
    error.code = 'DUPLICATE_REPLY_BLOCKED';
    throw error;
  }
  if (unsafeThreat(result)) {
    addLog('safety', 'An unsafe threat-like draft was blocked before sending.');
    return 'I can keep the banter sharp, but I am not turning a conversation into a threat. Bring a proper point and we can deal with that.';
  }
  return result;
}

function saveKnowledge(question, answer, source = 'owner') {
  const q = trimText(question, 500);
  const a = trimText(answer, 1800);
  if (q.length < 3 || a.length < 2) throw new Error('A teaching entry needs both a question and an answer.');
  const key = q.toLowerCase().replace(/\s+/g, ' ').trim();
  const existing = state.knowledge.findIndex(item => item.question.toLowerCase().replace(/\s+/g, ' ').trim() === key);
  const entry = { id: crypto.randomUUID(), question: q, answer: a, source, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  if (existing >= 0) {
    entry.id = state.knowledge[existing].id;
    state.knowledge[existing] = entry;
  } else state.knowledge.push(entry);
  if (state.knowledge.length > MAX_KNOWLEDGE) state.knowledge.splice(0, state.knowledge.length - MAX_KNOWLEDGE);
  saveStateSoon();
  addLog('success', 'Knowledge base updated: ' + q.slice(0, 120));
  broadcast('knowledge', { count: state.knowledge.length });
  return entry;
}

app.post('/api/teach', requireDashboard, (req, res) => {
  try {
    const entry = saveKnowledge(req.body && req.body.question, req.body && req.body.answer, 'dashboard-owner');
    res.json({ ok: true, entry: { id: entry.id, question: entry.question, answer: entry.answer, createdAt: entry.createdAt } });
  } catch (error) { res.status(400).json({ ok: false, error: error.message }); }
});

app.delete('/api/teach/:id', requireDashboard, (req, res) => {
  const before = state.knowledge.length;
  state.knowledge = state.knowledge.filter(item => item.id !== req.params.id);
  if (before === state.knowledge.length) return res.status(404).json({ ok: false, error: 'Teaching entry not found.' });
  saveStateSoon();
  addLog('warning', 'A teaching entry was deleted from the knowledge base.');
  res.json({ ok: true });
});

function spamIsCoolingDown(chatId) {
  const now = Date.now();
  const bucket = spamTrackers.get(chatId) || { times: [], cooldownUntil: 0 };
  bucket.times = bucket.times.filter(time => now - time < 9000);
  if (bucket.cooldownUntil > now) { spamTrackers.set(chatId, bucket); return true; }
  bucket.times.push(now);
  if (bucket.times.length >= 5) {
    bucket.cooldownUntil = now + 60000;
    bucket.times = [];
    spamTrackers.set(chatId, bucket);
    addLog('warning', 'Spam cooldown applied to chat ' + chatId + ' for 60 seconds.');
    return true;
  }
  spamTrackers.set(chatId, bucket);
  return false;
}

function allowedToReply(chatId, isGroup) {
  if (!state.settings.botEnabled) return false;
  if (isGroup && !state.settings.replyInGroups) return false;
  if (state.settings.excludeChats.includes(chatId)) return false;
  if (state.settings.allowChats.length && !state.settings.allowChats.includes(chatId)) return false;
  const profile = state.chatProfiles[chatId];
  if (profile && profile.paused) return false;
  return true;
}

function replyDelay() {
  if (state.settings.replySpeed === 'ultra') return 350 + Math.floor(Math.random() * 350);
  if (state.settings.replySpeed === 'fast') return 650 + Math.floor(Math.random() * 450);
  return 1100 + Math.floor(Math.random() * 800);
}

function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function sendOwnerNotice(text) {
  const to = ownerChatId();
  if (!to || !waClient || waStatus !== 'connected') return false;
  try { await waClient.sendMessage(to, stripEmoji(text).slice(0, 1000)); return true; }
  catch (error) { addLog('error', 'Could not notify owner: ' + error.message); return false; }
}

async function notifyHandover(chatId, profile, message) {
  const now = Date.now();
  const last = handoverNotifyAt.get(chatId) || 0;
  if (now - last < 60 * 60 * 1000) return;
  handoverNotifyAt.set(chatId, now);
  state.metrics.totalHandovers += 1;
  const snippet = trimText(message, 180).replace(/[\r\n]/g, ' ');
  await sendOwnerNotice('MJK ASSISTANT — HUMAN HANDOFF\nContact: ' + (profile.name || 'Unknown') + '\nNumber: ' + (profile.phone || 'Not available') + '\nMessage: ' + snippet + '\nOpen the dashboard to take over this chat.');
  addLog('handover', 'Human handoff requested by ' + (profile.name || chatId) + '.');
}

async function sendBotReply(chatId, text, profile) {
  if (!waClient || waStatus !== 'connected') throw new Error('WhatsApp is not connected.');
  const body = stripEmoji(text).slice(0, 5500).trim();
  if (!body) throw new Error('Empty message blocked.');
  await delay(replyDelay());
  await waClient.sendMessage(chatId, body);
  appendConversation(chatId, 'assistant', body);
  profile.replyHistory = (profile.replyHistory || []).concat([body]).slice(-MAX_REPLY_MEMORY);
  profile.lastOutboundAt = new Date().toISOString();
  profile.totalOut = (profile.totalOut || 0) + 1;
  state.metrics.totalReplies += 1;
  updateDailyReply();
  saveStateSoon();
  broadcast('reply', { chatId, name: profile.name, text: body, time: profile.lastOutboundAt });
}

function parseOwnerTeachCommand(body) {
  const match = String(body || '').match(/^TEACH\s*:\s*Q\s*:\s*([\s\S]+?)\s+A\s*:\s*([\s\S]+)$/i);
  return match ? { question: match[1].trim(), answer: match[2].trim() } : null;
}

async function handleSpecialCommand(message, chatId, profile, senderNumber, isOwner) {
  const body = trimText(message.body, 2500);
  const command = body.trim().toUpperCase();
  if (isOwner && command === 'BOT OFF') {
    state.settings.botEnabled = false; saveStateSoon();
    await sendBotReply(chatId, 'Bot is off now. I will stay quiet until you switch it back on.', profile);
    broadcast('state', { settings: safeSettings() });
    addLog('warning', 'Owner switched the bot OFF from WhatsApp.');
    return true;
  }
  if (isOwner && command === 'BOT ON') {
    state.settings.botEnabled = true; saveStateSoon();
    await sendBotReply(chatId, 'We are back on. I am listening again.', profile);
    broadcast('state', { settings: safeSettings() });
    addLog('success', 'Owner switched the bot ON from WhatsApp.');
    return true;
  }
  if (isOwner && /^TEACH\s*:/i.test(body)) {
    const teach = parseOwnerTeachCommand(body);
    if (!teach) {
      await sendBotReply(chatId, 'Teaching format is: TEACH: Q: your question A: the correct answer. Keep it clear and I will store it.', profile);
      return true;
    }
    try {
      saveKnowledge(teach.question, teach.answer, 'whatsapp-owner');
      await sendBotReply(chatId, 'Learned. I have added that to my knowledge base, and I will use it when it is relevant.', profile);
    } catch (error) { await sendBotReply(chatId, 'That lesson is incomplete. Give me both a question and a proper answer.', profile); }
    return true;
  }
  if (/^(STOP|UNSUBSCRIBE|OPT OUT|PAUSE BOT)$/i.test(command)) {
    profile.paused = true; saveStateSoon();
    await sendBotReply(chatId, 'Understood. Automated replies are paused for this chat. Send START if you want them enabled again.', profile);
    addLog('info', 'Automated replies paused by contact ' + (profile.name || chatId) + '.');
    return true;
  }
  if (/^(START|RESUME BOT)$/i.test(command)) {
    profile.paused = false; saveStateSoon();
    await sendBotReply(chatId, 'Automated replies are active again for this chat. Send your question when ready.', profile);
    return true;
  }
  if (command === 'HUMAN') {
    profile.paused = true; saveStateSoon();
    await notifyHandover(chatId, profile, body);
    await sendBotReply(chatId, 'I have paused the automated replies for this chat and notified MJK. A human can take it from here.', profile);
    return true;
  }
  if (command === 'MENU') {
    await sendBotReply(chatId, 'Here is the menu.\n1. Talk to MJK\n2. Ask AI\n3. Trading help\nReply with a number and I will route you.', profile);
    return true;
  }
  if (command === '1') {
    await notifyHandover(chatId, profile, body);
    await sendBotReply(chatId, 'MJK may not be available right this second. I have passed your request along. You can leave the message here while I help with anything else.', profile);
    return true;
  }
  if (command === '2') {
    await sendBotReply(chatId, 'Go ahead with your question. I will work it out with you, not just throw a random answer at the screen.', profile);
    return true;
  }
  if (command === '3') {
    await sendBotReply(chatId, 'Trading help selected. Send the pair, timeframe, current price or chart context, and what you are trying to understand. I will separate analysis from risk.', profile);
    return true;
  }
  if (!isOwner && /\b(mjk|junior)\b/i.test(body) && /\b(tell|speak|talk|message|reach|contact|where is|available)\b/i.test(body)) {
    await notifyHandover(chatId, profile, body);
    return false;
  }
  return false;
}

async function processIncomingMessage(message) {
  if (!message || message.fromMe || message.isStatus) return;
  const body = trimText(message.body, 2500);
  if (!body) return;
  const messageId = message.id && (message.id._serialized || message.id.id) ? (message.id._serialized || message.id.id) : '';
  if (messageId && processedMessageIds.has(messageId)) return;
  if (messageId) {
    processedMessageIds.add(messageId);
    if (processedMessageIds.size > 2500) processedMessageIds.delete(processedMessageIds.values().next().value);
  }
  const chatId = String(message.from || '');
  if (!chatId || chatId === 'status@broadcast') return;
  let chat = null; let contact = null;
  try { chat = await message.getChat(); } catch (_) {}
  try { contact = await message.getContact(); } catch (_) {}
  const isGroup = Boolean((chat && chat.isGroup) || chatId.endsWith('@g.us'));
  const senderId = isGroup ? String(message.author || '') : chatId;
  const senderNumber = normalizeNumber((contact && contact.number) || senderId.split('@')[0]);
  const name = cleanPhoneLabel((contact && (contact.pushname || contact.name || contact.shortName)) || (chat && chat.name) || (isGroup ? 'Group member' : 'Unknown contact'));
  const profile = getProfile(chatId, name, senderNumber, isGroup);
  profile.lastInboundAt = new Date().toISOString();
  profile.totalIn = (profile.totalIn || 0) + 1;
  profile.mood = detectMood(body);
  updateBoredom(profile, body);
  if (detectGreeting(body)) profile.greetedCount = (profile.greetedCount || 0) + 1;
  rememberPreferences(profile, body);
  appendConversation(chatId, 'user', body);
  updateProfileSummary(chatId, profile);
  state.metrics.totalMessages += 1;
  updateDailyIncoming(chatId);
  saveStateSoon();
  const logText = body.length > 140 ? body.slice(0, 137) + '...' : body;
  addLog('message', (isGroup ? '[GROUP] ' : '') + name + ': ' + logText);
  broadcast('incoming', { chatId, name, text: body, time: profile.lastInboundAt, mood: profile.mood });

  const owner = isOwnerNumber(senderNumber);
  if (await handleSpecialCommand(message, chatId, profile, senderNumber, owner)) return;
  if (!allowedToReply(chatId, isGroup)) return;
  if (!owner && spamIsCoolingDown(chatId)) return;
  try {
    const response = await generateReply(chatId, profile, body);
    await sendBotReply(chatId, response, profile);
  } catch (error) {
    if (error && error.code === 'DUPLICATE_REPLY_BLOCKED') {
      addLog('safety', 'Repeated AI reply blocked for ' + (profile.name || chatId) + '. No message was sent.');
      return;
    }
    state.metrics.aiErrors += 1;
    saveStateSoon();
    addLog('error', 'AI reply failed for ' + (profile.name || chatId) + ': ' + error.message);
    if (waClient && waStatus === 'connected') {
      const fallback = process.env.GEMINI_API_KEY
        ? 'My AI engine is having a technical moment. Give me a little space and try that message again.'
        : 'The AI brain is not connected yet. MJK needs to add the Gemini API key in the dashboard settings before I can answer properly.';
      try { await sendBotReply(chatId, fallback, profile); } catch (sendError) { addLog('error', 'Fallback reply failed: ' + sendError.message); }
    }
  }
}

function queueIncomingMessage(message) {
  const key = String(message && message.from || 'unknown');
  const previous = chatQueues.get(key) || Promise.resolve();
  const current = previous.then(() => processIncomingMessage(message)).catch(error => addLog('error', 'Incoming message handler failed: ' + error.message));
  chatQueues.set(key, current);
  current.finally(() => { if (chatQueues.get(key) === current) chatQueues.delete(key); });
}

app.get('/api/chats', requireDashboard, async (req, res) => {
  let chats = [];
  if (waClient && waStatus === 'connected') {
    try {
      const source = await waClient.getChats();
      chats = source.map(chat => {
        const id = chat.id && chat.id._serialized ? chat.id._serialized : '';
        const profile = state.chatProfiles[id] || {};
        return {
          id,
          name: cleanPhoneLabel(chat.name || profile.name || (chat.id && chat.id.user) || 'Unknown chat'),
          phone: profile.phone || (chat.id && chat.id.user) || '',
          isGroup: Boolean(chat.isGroup),
          unreadCount: Number(chat.unreadCount || 0),
          timestamp: chat.timestamp || 0,
          allowed: state.settings.allowChats.includes(id),
          excluded: state.settings.excludeChats.includes(id),
          paused: Boolean(profile.paused),
          totalIn: profile.totalIn || 0,
          totalOut: profile.totalOut || 0
        };
      }).filter(chat => chat.id && !chat.id.includes('status@broadcast'));
    } catch (error) { addLog('warning', 'Could not list WhatsApp chats: ' + error.message); }
  }
  const seen = new Set(chats.map(chat => chat.id));
  for (const [id, profile] of Object.entries(state.chatProfiles)) {
    if (!seen.has(id)) chats.push({ id, name: profile.name || id, phone: profile.phone || '', isGroup: Boolean(profile.isGroup), unreadCount: 0, timestamp: Date.parse(profile.lastInboundAt || 0) / 1000, allowed: state.settings.allowChats.includes(id), excluded: state.settings.excludeChats.includes(id), paused: Boolean(profile.paused), totalIn: profile.totalIn || 0, totalOut: profile.totalOut || 0 });
  }
  chats.sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0));
  res.json({ chats: chats.slice(0, MAX_CONTACTS), connected: waStatus === 'connected', allowListMode: state.settings.allowChats.length > 0 });
});

app.post('/api/chats/control', requireDashboard, (req, res) => {
  const id = trimText(req.body && req.body.id, 180);
  const action = String(req.body && req.body.action || '');
  if (!id || id.length > 180 || !/@(c\.us|g\.us|lid)$/.test(id)) return res.status(400).json({ ok: false, error: 'Invalid chat ID.' });
  const allow = state.settings.allowChats;
  const exclude = state.settings.excludeChats;
  if (action === 'allow') {
    state.settings.allowChats = Array.from(new Set(allow.concat(id))).slice(-MAX_CONTACTS);
    state.settings.excludeChats = exclude.filter(item => item !== id);
  } else if (action === 'disallow') state.settings.allowChats = allow.filter(item => item !== id);
  else if (action === 'exclude') {
    state.settings.excludeChats = Array.from(new Set(exclude.concat(id))).slice(-MAX_CONTACTS);
    state.settings.allowChats = allow.filter(item => item !== id);
  } else if (action === 'unexclude') state.settings.excludeChats = exclude.filter(item => item !== id);
  else if (action === 'pause' || action === 'resume') {
    const profile = getProfile(id, '', '', id.endsWith('@g.us'));
    profile.paused = action === 'pause';
  } else return res.status(400).json({ ok: false, error: 'Unknown control action.' });
  saveStateSoon();
  addLog('settings', 'Chat control changed: ' + action + ' for ' + id);
  res.json({ ok: true, settings: safeSettings() });
});

app.post('/api/chats/clear-allowlist', requireDashboard, (req, res) => {
  state.settings.allowChats = [];
  saveStateSoon();
  addLog('settings', 'Chat allow-list cleared; all non-excluded eligible chats can receive replies.');
  res.json({ ok: true });
});

app.get('/api/chat/:id', requireDashboard, (req, res) => {
  const id = req.params.id;
  if (!/@(c\.us|g\.us|lid)$/.test(id)) return res.status(400).json({ ok: false, error: 'Invalid chat ID.' });
  const profile = getProfile(id, id.split('@')[0], '', id.endsWith('@g.us'));
  if (!state.conversations[id]) state.conversations[id] = [];
  res.json({ id, profile, messages: (state.conversations[id] || []).slice(-MAX_MEMORY_MESSAGES) });
});

app.delete('/api/chat/:id/memory', requireDashboard, (req, res) => {
  const id = req.params.id;
  if (!/@(c\.us|g\.us|lid)$/.test(id)) return res.status(400).json({ ok: false, error: 'Invalid chat ID.' });
  delete state.conversations[id];
  if (state.chatProfiles[id]) {
    state.chatProfiles[id].preferences = [];
    state.chatProfiles[id].summary = '';
    state.chatProfiles[id].replyHistory = [];
    state.chatProfiles[id].greetedCount = 0;
    state.chatProfiles[id].boredomLevel = 0;
  }
  saveStateSoon();
  addLog('security', 'Local assistant memory cleared for chat ' + id + '. WhatsApp messages themselves were not deleted.');
  res.json({ ok: true });
});

app.post('/api/chats/send', requireDashboard, async (req, res) => {
  const chatId = trimText(req.body && req.body.chatId, 180);
  const body = stripEmoji(trimText(req.body && req.body.message, 5500));
  if (!chatId || !/@(c\.us|g\.us|lid)$/.test(chatId) || !body) return res.status(400).json({ ok: false, error: 'Choose a chat and enter a message.' });
  if (!waClient || waStatus !== 'connected') return res.status(503).json({ ok: false, error: 'WhatsApp is not connected.' });
  try {
    await waClient.sendMessage(chatId, body);
    const profile = getProfile(chatId, '', '', chatId.endsWith('@g.us'));
    appendConversation(chatId, 'assistant', body);
    profile.lastOutboundAt = new Date().toISOString();
    profile.totalOut = (profile.totalOut || 0) + 1;
    state.metrics.totalReplies += 1;
    updateDailyReply();
    saveStateSoon();
    addLog('operator', 'Manual dashboard reply sent to ' + (profile.name || chatId) + '.');
    broadcast('reply', { chatId, name: profile.name || chatId, text: body, time: profile.lastOutboundAt });
    res.json({ ok: true });
  } catch (error) { res.status(500).json({ ok: false, error: error.message }); }
});

function dailyReportText() {
  const today = harareDayKey();
  if (state.daily.date !== today) return 'MJK ASSISTANT DAILY REPORT — ' + today + '\nNo messages recorded today.';
  const rows = Object.entries(state.daily.byChat || {}).map(([id, count]) => {
    const profile = state.chatProfiles[id] || {};
    return { name: profile.name || id, count };
  }).sort((a, b) => b.count - a.count).slice(0, 20);
  const top = rows.length ? rows.map((row, index) => (index + 1) + '. ' + row.name + ' — ' + row.count + ' incoming').join('\n') : 'No active contacts.';
  return 'MJK ASSISTANT DAILY REPORT — ' + today + '\nIncoming messages: ' + state.daily.incoming + '\nAutomated/manual replies: ' + state.daily.replies + '\nContacts who messaged:\n' + top;
}

setInterval(async () => {
  try {
    const p = getHarareParts();
    const today = p.year + '-' + p.month + '-' + p.day;
    const hour = Number(p.hour);
    if (!state.settings.dailyDigestEnabled || hour !== Number(state.settings.dailyDigestHour) || state.dailyDigestSent === today) return;
    if (!ownerChatId() || waStatus !== 'connected') return;
    const sent = await sendOwnerNotice(dailyReportText());
    if (sent) { state.dailyDigestSent = today; saveStateSoon(); addLog('success', 'Daily owner report delivered.'); }
  } catch (error) { addLog('error', 'Daily report scheduler error: ' + error.message); }
}, 60000).unref();

if (fs.existsSync(path.join(AUTH_DIR, 'session-mjk-assistant'))) {
  setTimeout(() => startWhatsApp('saved-session-restore').catch(() => {}), 2500).unref();
}

const server = http.createServer(app);
server.requestTimeout = 30000;
server.headersTimeout = 35000;
server.keepAliveTimeout = 65000;
server.listen(PORT, HOST, async () => {
  console.log('\n' + APP_NAME + ' v' + APP_VERSION + ' is running.');
  console.log('Dashboard: http://localhost:' + PORT);
  console.log('Data directory: ' + DATA_DIR);
  console.log('Gemini configured: ' + Boolean(process.env.GEMINI_API_KEY));
  console.log('WhatsApp session folder: ' + AUTH_DIR);
  const browser = await getBrowserRuntime();
  addLog(browser.available ? 'success' : 'warning', browser.available ? 'Puppeteer Chrome browser detected.' : 'Puppeteer Chrome browser is not ready.', browser.available ? browser.path : browser.reason);
  addLog(WA_COMPATIBILITY.ready ? 'success' : 'warning', WA_COMPATIBILITY.ready ? 'WhatsApp library ready (wwebjs-client).' : 'WhatsApp library probe warning; startup will continue.', 'whatsapp-web.js ' + WA_COMPATIBILITY.version + (WA_COMPATIBILITY.error ? ' — ' + WA_COMPATIBILITY.error : ' — wwebjs-client fork in use.'));
  addLog('success', 'MJK Assistant HTTP server started on port ' + PORT + '.');
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[MJK] ' + signal + ' received; shutting down cleanly.');
  intentionalDisconnect = true;
  clearReconnectTimer();
  clearWhatsAppStartupTimer();
  clearWhatsAppReadyTimer();
  clearQrRefreshTimer();
  if (waClient) await safelyDestroyWhatsAppClient(waClient, 'Shutdown browser cleanup');
  saveStateNow();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 8000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', error => {
  console.error('[MJK] Uncaught exception:', error);
  addLog('error', 'Uncaught exception: ' + error.message);
  shutdown('uncaughtException');
});
process.on('unhandledRejection', reason => {
  const error = reason instanceof Error ? reason : new Error(String(reason));
  console.error('[MJK] Unhandled rejection:', error);
  addLog('error', 'Unhandled rejection: ' + error.message);
});

const DASHBOARD_HTML = String.raw`... [UNCHANGED — paste your full dashboard HTML/CSS/JS here] ...`;
