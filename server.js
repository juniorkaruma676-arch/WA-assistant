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
const { evaluateChatPolicy } = require('./src/policy/chat-policy');
const { isEligibleInboundMessage, rememberMessageId } = require('./src/policy/message-guard');
const { clearStaleChromiumProfileLocks } = require('./src/util/chromium-profile-locks');
const { createSerialTaskQueue } = require('./src/util/serial-task-queue');
const { buildChatList } = require('./src/whatsapp/chat-list');
const { extractInboundMetadata } = require('./src/whatsapp/message-metadata');
let puppeteer = null;
try { puppeteer = require('puppeteer'); } catch (_) { /* Report a clear diagnostic when WhatsApp is requested. */ }

/*
 * WhatsApp Web changed its logged-out route to /login and changed the QR
 * payload. The pinned whatsapp-web.js revision handles the new socket and
 * painted QR. This final compatibility patch makes its post-auth state hook
 * route-aware too, so it never requests WAWebSocketModel on /login.
 */
function applyWhatsAppWebCompatibilityPatch() {
  try {
    const entry = require.resolve('whatsapp-web.js');
    const packageRoot = path.dirname(entry);
    const packageMeta = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
    const clientFile = path.join(packageRoot, 'src', 'Client.js');
    const puppeteerHelperFile = path.join(packageRoot, 'src', 'util', 'Puppeteer.js');
    let source = fs.readFileSync(clientFile, 'utf8');
    let helper = fs.readFileSync(puppeteerHelperFile, 'utf8');
    let patchedClient = false;
    let patchedHelper = false;

    const requiredMarkers = [
      'BackendEventBus.socketState',
      "document.querySelector('[data-ref]')",
      'triggerRefreshQR',
      "window.location.pathname.startsWith('/login')",
      'Socket.hasSynced = Socket.isMainStreamReadyMd;',
      "'open_socket_stream'",
      'onAppStateHasSyncedEvent'
    ];
    const missing = requiredMarkers.filter(marker => !source.includes(marker));
    if (missing.length) {
      throw new Error('Pinned WhatsApp library is missing required compatibility code: ' + missing.join(', '));
    }

    const oldAppState = [
      "            const { Msg, Chat } = window.require('WAWebCollections');",
      "            const AppState = window.require('WAWebSocketModel').Socket;"
    ].join('\n');
    const newAppState = [
      '            // MJK_ATTACH_ROUTE_AWARE_STATE',
      "            const isLoginRoute = window.location.pathname.startsWith('/login');",
      "            const collections = window.require('WAWebCollections');",
      '            if (!collections || !collections.Msg || !collections.Chat) {',
      "                throw new Error('[MJK] WAWebCollections was unavailable after the readiness gate.');",
      '            }',
      '            const { Msg, Chat } = collections;',
      '            const AppState = isLoginRoute',
      "                ? window.require('WAWebBackendEventBus').BackendEventBus",
      "                : window.require('WAWebSocketModel').Socket;"
    ].join('\n');

    const oldStateListener = [
      "            AppState.on('change:state', (_AppState, state) => {",
      '                window.onAppStateChangedEvent(state);',
      '            });'
    ].join('\n');
    const newStateListener = [
      '            if (isLoginRoute) {',
      "                AppState.on('set_socket_state', (state) => {",
      '                    window.onAppStateChangedEvent(state);',
      '                });',
      '            } else {',
      "                AppState.on('change:state', (_AppState, state) => {",
      '                    window.onAppStateChangedEvent(state);',
      '                });',
      '            }'
    ].join('\n');

    const alreadyPatched = source.includes(newAppState) && source.includes(newStateListener);
    if (!alreadyPatched) {
      if (!source.includes(oldAppState) || !source.includes(oldStateListener)) {
        throw new Error('WhatsApp source does not match the expected pinned revision; refusing an unsafe patch.');
      }
      source = source.replace(oldAppState, newAppState);
      source = source.replace(oldStateListener, newStateListener);
      patchedClient = true;
    }

    // The linked-device screenshots match upstream issue #201946: a transient
    // iframe can close while Puppeteer exposes a page function, preventing READY.
    // Retry only known transient page/frame lifecycle failures; surface everything else.
    if (!helper.includes('MJK_EXPOSE_FUNCTION_TRANSIENT_RETRY')) {
      const functionStart = 'async function exposeFunctionIfAbsent(page, name, fn) {';
      const exportStart = helper.indexOf('module.exports');
      const startAt = helper.indexOf(functionStart);
      const endAt = exportStart > -1 ? helper.lastIndexOf('\n}', exportStart) : -1;
      if (startAt < 0 || endAt < startAt) {
        throw new Error('WhatsApp Puppeteer helper does not match the expected exposeFunctionIfAbsent implementation.');
      }
      const retryHelper = [
        'async function exposeFunctionIfAbsent(page, name, fn) {',
        '    // MJK_EXPOSE_FUNCTION_TRANSIENT_RETRY — fixes transient iframe/navigation races.',
        '    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));',
        '    const isTransientPageError = error => {',
        '        const message = String(error && error.message ? error.message : error);',
        '        return /target closed|execution context was destroyed|cannot find context|frame was detached|session closed|most likely because of a navigation|protocol error.*target/i.test(message);',
        '    };',
        '    for (let attempt = 0; attempt < 5; attempt++) {',
        '        try {',
        '            if (page.isClosed()) throw new Error("Target closed");',
        '            const exists = await page.evaluate(functionName => !!window[functionName], name);',
        '            if (exists) return;',
        '            if (page.isClosed()) throw new Error("Target closed");',
        '            await page.exposeFunction(name, fn);',
        '            return;',
        '        } catch (error) {',
        '            if (!isTransientPageError(error) || attempt === 4) throw error;',
        '            await wait(200 * (attempt + 1));',
        '        }',
        '    }',
        '}'
      ].join('\n');
      helper = helper.slice(0, startAt) + retryHelper + helper.slice(endAt + 2);
      patchedHelper = true;
    }

    // Make phone-code generation part of initialize()'s awaited path so any
    // failure reaches the server's normal startup handler instead of floating away.
    const pairCall = [
      '                    this.requestPairingCode(',
      '                        pairWithPhoneNumber.phoneNumber,',
      '                        pairWithPhoneNumber.showNotification,',
      '                        pairWithPhoneNumber.intervalMs,',
      '                    );'
    ].join('\n');
    const awaitedPairCall = pairCall.replace('                    this.requestPairingCode(', '                    await this.requestPairingCode(');
    if (!source.includes(awaitedPairCall) && source.includes(pairCall)) {
      source = source.replace(pairCall, awaitedPairCall);
      patchedClient = true;
    }

    // The latest WhatsApp Web logged-out /login route exposes transport state
    // through BackendEventBus, not WAWebSocketModel. The library's pairing-code
    // polling loop must use the same route-aware state source as initialization.
    const oldPairingState = "const state = window.require('WAWebSocketModel').Socket.state;";
    const newPairingState = "const state = window.require('WAWebBackendEventBus').BackendEventBus.socketState;";
    const hasRouteAwarePairingState = /const state = window\.require\(['\"]WAWebBackendEventBus['\"]\)\s*\.BackendEventBus\.socketState;/.test(source);
    if (!hasRouteAwarePairingState) {
      if (!source.includes(oldPairingState)) {
        throw new Error('WhatsApp pairing-code state check does not match the expected pinned revision.');
      }
      source = source.replace(oldPairingState, newPairingState);
      patchedClient = true;
    }

    const verifiedClient = source.includes(newAppState) && source.includes(newStateListener) &&
      source.includes("document.querySelector('[data-ref]')") && source.includes('triggerRefreshQR') &&
      /const state = window\.require\(['\"]WAWebBackendEventBus['\"]\)\s*\.BackendEventBus\.socketState;/.test(source) &&
      (source.includes(awaitedPairCall) || !source.includes(pairCall));
    const verifiedHelper = helper.includes('MJK_EXPOSE_FUNCTION_TRANSIENT_RETRY') &&
      helper.includes('page.exposeFunction(name, fn)');
    // The pinned fork performs a second inject() from an async frame-navigation
    // callback. If navigation interrupts the socket-state wait, that promise
    // otherwise becomes an unhandled rejection. Record the failure explicitly;
    // the server's authenticated->READY watchdog performs the controlled retry.
    const frameMethodStart = source.indexOf('    _registerFramenavigatedHandler() {');
    const frameMethodEnd = source.indexOf('\n    /**', frameMethodStart);
    if (frameMethodStart < 0 || frameMethodEnd < 0) {
      throw new Error('WhatsApp frame-navigation handler does not match the expected pinned revision.');
    }
    let frameMethod = source.slice(frameMethodStart, frameMethodEnd);
    if (!frameMethod.includes('MJK_FRAME_INJECT_REJECTION_GUARD')) {
      const oldInjectCall = '            await this.inject();';
      const guardedInjectCall = [
        '            await this.inject().catch(error => {',
        '                // MJK_FRAME_INJECT_REJECTION_GUARD',
        "                const detail = error && (error.stack || error.message) ? (error.stack || error.message) : String(error);",
        "                console.error('[MJK] WhatsApp frame reinjection failed:', detail);",
        "                this.emit('mjk_inject_error', error);",
        '            });'
      ].join('\n');
      if (!frameMethod.includes(oldInjectCall)) {
        throw new Error('WhatsApp frame-navigation inject call was not found; refusing an unsafe patch.');
      }
      frameMethod = frameMethod.replace(oldInjectCall, guardedInjectCall);
      source = source.slice(0, frameMethodStart) + frameMethod + source.slice(frameMethodEnd);
      patchedClient = true;
    }

    // A failure while attaching WA event listeners must not reject a browser
    // callback with no awaiter. Leave READY un-emitted; the server watchdog
    // then closes this browser safely and retries with the saved LocalAuth data.
    const attachCall = '                        await this.attachEventListeners();';
    const guardedAttachCall = [
      '                        try {',
        '                            await this.attachEventListeners();',
        '                        } catch (error) {',
        "                            console.error('[MJK] WhatsApp event-listener setup failed:', error && (error.stack || error.message) ? (error.stack || error.message) : String(error));",
        "                            this.emit('mjk_ready_setup_error', error);",
        '                            return;',
        '                        }'
    ].join('\n');
    if (!source.includes(guardedAttachCall) && source.includes(attachCall)) {
      source = source.replace(attachCall, guardedAttachCall);
      patchedClient = true;
    }
    if (!source.includes(guardedAttachCall)) {
      throw new Error('WhatsApp READY setup guard could not be verified.');
    }

    // WhatsApp can emit the synced event before its message/chat collections are
    // registered in the page module registry. Wait immediately before the
    // library destructures WAWebCollections inside attachEventListeners().
    const attachReadyGateMarker = 'MJK_ATTACH_COLLECTIONS_READY_GATE';
    const attachEvaluationAnchor = [
      '        await this.pupPage.evaluate(() => {',
      '            // MJK_ATTACH_ROUTE_AWARE_STATE'
    ].join('\n');
    if (!source.includes(attachReadyGateMarker)) {
      const attachReadyGate = [
        '        // MJK_ATTACH_COLLECTIONS_READY_GATE — wait for WA Web stores before listener registration.',
        '        await this.pupPage.waitForFunction(() => {',
        '            try {',
        '                const req = window.require;',
        '                if (typeof req !== "function") return false;',
        '                const collections = req("WAWebCollections");',
        '                const gating = req("WAWebSyncGatingUtils");',
        '                const isLoginRoute = window.location.pathname.startsWith("/login");',
        '                const appState = isLoginRoute',
        '                    ? req("WAWebBackendEventBus")?.BackendEventBus',
        '                    : req("WAWebSocketModel")?.Socket;',
        '                const webJs = window.WWebJS;',
        '                return Boolean(',
        '                    collections?.Msg && typeof collections.Msg.on === "function" &&',
        '                    collections?.Chat && typeof collections.Chat.on === "function" &&',
        '                    gating && appState && typeof appState.on === "function" &&',
        '                    webJs && typeof webJs.injectToFunction === "function" &&',
        '                    typeof webJs.getMessageModel === "function" &&',
        '                    typeof webJs.getChatModel === "function"',
        '                );',
        '            } catch (_) {',
        '                return false;',
        '            }',
        '        }, { timeout: 45000, polling: 250 });',
        '        await this.pupPage.evaluate(() => {',
        '            // MJK_ATTACH_ROUTE_AWARE_STATE'
      ].join('\n');
      if (!source.includes(attachEvaluationAnchor)) {
        throw new Error('WhatsApp final event-listener evaluation was not found; refusing an unsafe readiness patch.');
      }
      source = source.replace(attachEvaluationAnchor, attachReadyGate);
      patchedClient = true;
    }

    // Battery events are optional on some multi-device/login-route builds.
    const oldBatteryListener = [
      '            window',
      "                .require('WAWebConnModel')",
      "                .Conn.on('change:battery', (state) => {",
      '                    window.onBatteryStateChangedEvent(state);',
      '                });'
    ].join('\n');
    const newBatteryListener = [
      "            const connectionModel = window.require('WAWebConnModel');",
      '            const connection = connectionModel && connectionModel.Conn;',
      "            if (connection && typeof connection.on === 'function') {",
      "                connection.on('change:battery', (state) => {",
      '                    window.onBatteryStateChangedEvent(state);',
      '                });',
      '            }'
    ].join('\n');
    if (!source.includes(newBatteryListener) && source.includes(oldBatteryListener)) {
      source = source.replace(oldBatteryListener, newBatteryListener);
      patchedClient = true;
    }

    const verifiedAttachReadyGate = source.includes(attachReadyGateMarker) &&
      source.includes('MJK_ATTACH_ROUTE_AWARE_STATE') && source.includes(newAppState) &&
      source.includes(newStateListener) && source.includes('typeof webJs.injectToFunction === \"function\"');
    if (!verifiedAttachReadyGate) {
      throw new Error('WhatsApp message-collection readiness and /login listener patch verification failed.');
    }

    const verifiedFrameGuard = source.includes('MJK_FRAME_INJECT_REJECTION_GUARD');
    if (!verifiedClient || !verifiedHelper || !verifiedFrameGuard || !verifiedAttachReadyGate) throw new Error('WhatsApp compatibility/retry patch verification failed.');

    if (patchedClient) fs.writeFileSync(clientFile, source, { encoding: 'utf8', mode: 0o644 });
    if (patchedHelper) fs.writeFileSync(puppeteerHelperFile, helper, { encoding: 'utf8', mode: 0o644 });

    return {
      ready: true,
      version: String(packageMeta.version || 'unknown'),
      error: '',
      patched: patchedClient || patchedHelper,
      retryPatch: true
    };
  } catch (error) {
    console.error('[MJK] WhatsApp compatibility setup failed:', error.message);
    return { ready: false, version: 'unknown', error: error.message, patched: false, retryPatch: false };
  }
}
const WA_COMPATIBILITY = applyWhatsAppWebCompatibilityPatch();
let Client = null;
let LocalAuth = null;
try {
  ({ Client, LocalAuth } = require('whatsapp-web.js'));
} catch (error) {
  console.error('[MJK] whatsapp-web.js could not be loaded:', error.message);
}

const APP_NAME = 'MJK ASSISTANT';
const APP_VERSION = '1.3.5';;;
const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '.mjk-data'));
const AUTH_DIR = path.join(DATA_DIR, 'whatsapp-auth');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const GEMINI_FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.5-flash-lite';
const parsedGeminiTimeoutMs = Number(process.env.GEMINI_REQUEST_TIMEOUT_MS || 30000);
const GEMINI_REQUEST_TIMEOUT_MS = Number.isFinite(parsedGeminiTimeoutMs)
  ? Math.max(10000, Math.min(60000, parsedGeminiTimeoutMs))
  : 30000;
const APP_TIMEZONE = process.env.APP_TIMEZONE || 'Africa/Harare';
const DEFAULT_COUNTRY_CODE = String(process.env.DEFAULT_COUNTRY_CODE || '263').replace(/[^0-9]/g, '') || '263';
const GEMINI_KEY_FILE = path.join(DATA_DIR, 'gemini-api-key.enc');
const MAX_LOGS = 350;
const MAX_KNOWLEDGE = 500;
const MAX_CONTACTS = 500;
const MAX_MEMORY_MESSAGES = 20;
const MAX_REPLY_MEMORY = 10;
const WHATSAPP_START_TIMEOUT_MS = 120000;
const WHATSAPP_INIT_TIMEOUT_MS = 90000;
const WHATSAPP_READY_TIMEOUT_MS = 120000;
const WHATSAPP_PROTOCOL_TIMEOUT_MS = 20000;
const QR_REFRESH_WINDOW_MS = 60000;
const QR_REFRESH_AT_MS = 40000;
const QR_REFRESH_GUARD_MS = 15000;
const PAIRING_CODE_REFRESH_GUARD_MS = 80000;
const MAX_AUTO_RECONNECT_ATTEMPTS = 5;
const SERVER_STARTED_AT = Date.now();
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 });

function configEncryptionSecret(){const secret=process.env.CONFIG_ENCRYPTION_KEY||process.env.SESSION_SECRET||process.env.DASHBOARD_PASSWORD;if(!secret)throw new Error('Configure CONFIG_ENCRYPTION_KEY, SESSION_SECRET or DASHBOARD_PASSWORD.');return String(secret)}
function encryptionKeyFromSalt(salt){return crypto.scryptSync(configEncryptionSecret(),salt,32)}
function saveEncryptedGeminiKey(value){
 const salt=crypto.randomBytes(16),iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',encryptionKeyFromSalt(salt),iv);
 const ciphertext=Buffer.concat([cipher.update(String(value),'utf8'),cipher.final()]);
 const data={version:1,algorithm:'aes-256-gcm',salt:salt.toString('base64'),iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),ciphertext:ciphertext.toString('base64')};
 const tmp=GEMINI_KEY_FILE+'.tmp';fs.writeFileSync(tmp,JSON.stringify(data),{mode:0o600});fs.renameSync(tmp,GEMINI_KEY_FILE);
}
function readEncryptedGeminiKey(){
 if(!fs.existsSync(GEMINI_KEY_FILE))return '';
 const p=JSON.parse(fs.readFileSync(GEMINI_KEY_FILE,'utf8'));
 if(!p||p.version!==1||p.algorithm!=='aes-256-gcm')throw new Error('Unsupported encrypted config.');
 const salt=Buffer.from(p.salt,'base64'),iv=Buffer.from(p.iv,'base64'),tag=Buffer.from(p.tag,'base64'),data=Buffer.from(p.ciphertext,'base64');
 if(salt.length!==16||iv.length!==12||tag.length!==16||!data.length)throw new Error('Incomplete encrypted config.');
 const d=crypto.createDecipheriv('aes-256-gcm',encryptionKeyFromSalt(salt),iv);d.setAuthTag(tag);
 return Buffer.concat([d.update(data),d.final()]).toString('utf8');
}
try{const key=readEncryptedGeminiKey();if(key)process.env.GEMINI_API_KEY=key}catch(_){console.error('[MJK] Could not decrypt saved Gemini override; host secret remains active.')}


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
  metrics: { totalMessages: 0, totalReplies: 0, totalHandovers: 0, aiErrors: 0, deliveryErrors: 0 },
  daily: { date: '', incoming: 0, replies: 0, byChat: {} },
  dailyDigestSent: '',
  dailyDigestAttempted: '',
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

// Bound persisted in-memory contact state to the same cap exposed by the dashboard.
// This prevents chatProfiles/conversations from growing without limit on a small host.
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
    // Puppeteer versions may return a Promise from executablePath(). Always await it
    // before passing the result to Node filesystem APIs such as existsSync().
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
function clearWhatsAppStartupTimer() {
  if (waStartupTimer) clearTimeout(waStartupTimer);
  waStartupTimer = null;
}
function clearWhatsAppReadyTimer() {
  if (waReadyTimer) clearTimeout(waReadyTimer);
  waReadyTimer = null;
}
function clearQrRefreshTimer() {
  if (waQrRefreshTimer) clearTimeout(waQrRefreshTimer);
  waQrRefreshTimer = null;
}
function clearQrRefreshGuardTimer() {
  if (waQrRefreshGuardTimer) clearTimeout(waQrRefreshGuardTimer);
  waQrRefreshGuardTimer = null;
}
function scheduleQrRefreshGuard(client) {
  clearQrRefreshGuardTimer();
  waQrRefreshGuardTimer = setTimeout(() => {
    waQrRefreshGuardTimer = null;
    if (client !== waClient || !waQrRefreshPending || waStatus !== 'qr' || intentionalDisconnect) return;
    waQrRefreshPending = false;
    addLog('error', 'WhatsApp did not emit a replacement QR before the refresh watchdog expired.', 'Starting controlled browser recovery. The saved WhatsApp profile will be retained.');
    broadcast('state', { whatsapp: getWhatsAppSnapshot(), settings: safeSettings() });
    restartWhatsAppLinkSession(client, '', 'QR refresh did not produce a replacement code.').catch(error => {
      addLog('error', 'Automatic QR recovery failed.', error.stack || error.message || String(error));
      planReconnect(error.message || 'QR refresh recovery failed.');
    });
  }, QR_REFRESH_GUARD_MS);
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
function clearPairingCodeRefreshTimer() {
  if (waPairingCodeRefreshTimer) clearTimeout(waPairingCodeRefreshTimer);
  waPairingCodeRefreshTimer = null;
}
function restartWhatsAppLinkSession(expectedClient, pairingPhone, reason) {
  if (waLinkRecoveryPromise) return waLinkRecoveryPromise;
  const recovery = (async () => {
    if (expectedClient && expectedClient !== waClient) return { ok: true, superseded: true };
    if (intentionalDisconnect) return { ok: false, intentionalDisconnect: true };
    const pendingInit = waInitPromise;
    if (waClient || pendingInit) await stopWhatsApp(false);
    if (pendingInit) {
      let timeoutId;
      await Promise.race([
        pendingInit.catch(() => {}),
        new Promise((_, reject) => {
          timeoutId = setTimeout(() => reject(new Error('The previous WhatsApp browser did not release initialization. The saved login profile was preserved.')), 15000);
        })
      ]).finally(() => clearTimeout(timeoutId));
    }
    if (waInitPromise) throw new Error('Previous WhatsApp initialization is still running; refusing to start a second browser.');
    if (waClient) await stopWhatsApp(false);
    await waCleanupPromise.catch(() => {});
    waClient = null;
    waPairingPhone = pairingPhone || '';
    waPairingCode = '';
    waPairingCodeIssuedAt = 0;
    clearPairingCodeRefreshTimer();
    intentionalDisconnect = false;
    clearReconnectTimer();
    clearWhatsAppStartupTimer();
    clearWhatsAppReadyTimer();
    clearQrState();
    addLog('warning', 'Restarting the WhatsApp linking flow while preserving the saved login profile.', reason || 'A linking credential did not refresh.');
    return startWhatsApp(pairingPhone ? 'automatic-pairing-recovery' : 'automatic-qr-recovery', pairingPhone || '');
  })();
  waLinkRecoveryPromise = recovery;
  recovery.finally(() => {
    if (waLinkRecoveryPromise === recovery) waLinkRecoveryPromise = null;
  }).catch(() => {});
  return recovery;
}
async function requestWhatsAppQrRefresh(client) {
  if (!client || client !== waClient || !client.pupPage || client.pupPage.isClosed()) {
    throw new Error('The active WhatsApp page is not available. Start a new QR connection instead.');
  }
  const requested = await client.pupPage.evaluate(() => {
    const bus = window.require('WAWebBackendEventBus').BackendEventBus;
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
      addLog('error', 'Automatic QR refresh request failed; restarting the WhatsApp linking browser.', error.stack || error.message || String(error));
      broadcast('state', { whatsapp: getWhatsAppSnapshot(), settings: safeSettings() });
      restartWhatsAppLinkSession(client, '', 'WhatsApp rejected or could not run its automatic QR refresh request.').catch(recoveryError => {
        addLog('error', 'Automatic QR refresh recovery failed.', recoveryError.stack || recoveryError.message || String(recoveryError));
        planReconnect(recoveryError.message || 'Automatic QR refresh recovery failed.');
      });
    }
  }, QR_REFRESH_AT_MS);
  if (waQrRefreshTimer.unref) waQrRefreshTimer.unref();
}
function schedulePairingCodeRefreshGuard(client, issuedAt) {
  clearPairingCodeRefreshTimer();
  waPairingCodeRefreshTimer = setTimeout(() => {
    waPairingCodeRefreshTimer = null;
    if (client !== waClient || waStatus !== 'pairing_code' || intentionalDisconnect || waPairingCodeIssuedAt !== issuedAt) return;
    addLog('error', 'WhatsApp did not issue a replacement phone-linking code before its refresh watchdog expired.', 'Restarting phone pairing with the same phone number; the saved WhatsApp profile is retained.');
    restartWhatsAppLinkSession(client, waPairingPhone, 'Phone-linking code did not refresh.').catch(error => {
      addLog('error', 'Automatic phone-code recovery failed.', error.stack || error.message || String(error));
      planReconnect(error.message || 'Phone pairing-code recovery failed.');
    });
  }, PAIRING_CODE_REFRESH_GUARD_MS);
  if (waPairingCodeRefreshTimer.unref) waPairingCodeRefreshTimer.unref();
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
function persistStateNowOrThrow() {
  if (writeTimer) clearTimeout(writeTimer);
  writeTimer = null;
  const temp = STATE_FILE + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp';
  let fd = null;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(state, null, 2), 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(temp, STATE_FILE);
    let dirFd = null;
    try {
      dirFd = fs.openSync(DATA_DIR, 'r');
      fs.fsyncSync(dirFd);
    } catch (error) {
      if (!error || !['EINVAL', 'ENOTSUP', 'EISDIR', 'EPERM'].includes(error.code)) throw error;
    } finally {
      if (dirFd !== null) fs.closeSync(dirFd);
    }
  } catch (error) {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
    try { fs.rmSync(temp, { force: true }); } catch (_) {}
    throw error;
  }
}
function saveStateNow() {
  try { persistStateNowOrThrow(); }
  catch (error) { console.error('[MJK] Final state save failed:', error.message); }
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
    timeZone: APP_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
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

// Dashboard credential is independent of the WhatsApp owner number.
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_REFRESH_WINDOW_MS = 15 * 24 * 60 * 60 * 1000;
const loginAttempts=new Map();
const requestRateBuckets=new Map();
function rateLimit({windowMs=60000,max=10,keyPrefix='api'}={}){
 return (req,res,next)=>{
  const now=Date.now(),key=keyPrefix+':'+String(req.ip||req.socket.remoteAddress||'unknown');let b=requestRateBuckets.get(key);
  if(!b||now-b.startedAt>=windowMs){b={startedAt:now,count:0};requestRateBuckets.set(key,b)}b.count++;
  if(requestRateBuckets.size>3000)for(const [k,v] of requestRateBuckets)if(now-v.startedAt>windowMs*2)requestRateBuckets.delete(k);
  if(b.count>max){const retry=Math.max(1,Math.ceil((windowMs-(now-b.startedAt))/1000));res.setHeader('Retry-After',String(retry));return res.status(429).json({ok:false,error:'Too many requests. Wait '+retry+' seconds and try again.'})}
  next();
 };
}
const liveDashboardClients=new Set();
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
function readDashboardSession(req) {
  return verifyDashboardSessionToken(getCookie(req, 'mjk_session'));
}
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
app.use((req,res,next)=>{
 res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');
 res.setHeader('Referrer-Policy','strict-origin-when-cross-origin');res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()');res.setHeader('Cache-Control','no-store');
 res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
 if(req.secure||req.headers['x-forwarded-proto']==='https')res.setHeader('Strict-Transport-Security','max-age=31536000; includeSubDomains');
 if(!['GET','HEAD','OPTIONS'].includes(String(req.method).toUpperCase())){
  const origin=req.headers.origin,site=String(req.headers['sec-fetch-site']||'').toLowerCase();
  if(origin){try{const u=new URL(origin),scheme=req.headers['x-forwarded-proto']?String(req.headers['x-forwarded-proto']).split(',')[0].trim()+':':req.protocol+':';if(u.host!==req.get('host')||u.protocol!==scheme)return res.status(403).json({ok:false,error:'Cross-origin request blocked.'})}catch(_){return res.status(403).json({ok:false,error:'Invalid request origin.'})}}
  else if(site==='cross-site')return res.status(403).json({ok:false,error:'Cross-site request blocked.'});
 }
 next();
});

app.get(['/health','/healthz'],(req,res)=>res.json({ok:true,app:APP_NAME,version:APP_VERSION,uptimeSeconds:Math.floor(process.uptime()),whatsappLibrary:{version:WA_COMPATIBILITY.version,compatible:WA_COMPATIBILITY.ready}}));
app.get('/',(req,res)=>res.redirect(302,'/dashboard'));
app.get(['/login','/dashboard','/chats','/teach','/controls','/settings','/logs','/statistics'],(req,res)=>res.type('html').send(DASHBOARD_HTML));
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
  const heartbeat = setInterval(() => { try { res.write(': heartbeat\n\n'); } catch (_) { clearInterval(heartbeat); } }, 10000);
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
    pairingCodeIssuedAt: waPairingCodeIssuedAt,
    pairingCodeExpiresAt: waPairingCodeIssuedAt ? waPairingCodeIssuedAt + PAIRING_CODE_REFRESH_GUARD_MS : 0,
    qrRefreshPending: waQrRefreshPending,
    readyPending: ['authenticated', 'recovering'].includes(waStatus),
    pairingCode: waPairingCode && (!waPairingCodeIssuedAt || waPairingCodeIssuedAt + PAIRING_CODE_REFRESH_GUARD_MS > Date.now()) ? waPairingCode : '',
    pairingPhone: waPairingPhone,
    account: waAccount,
    lastError: waLastError,
    reconnectAttempts,
    libraryVersion: WA_COMPATIBILITY.version,
    libraryCompatible: WA_COMPATIBILITY.ready,
    libraryError: WA_COMPATIBILITY.ready ? '' : WA_COMPATIBILITY.error,
    sessionSaved: fs.existsSync(path.join(AUTH_DIR, 'session-mjk-assistant')) && ['authenticated', 'recovering', 'connected'].includes(waStatus)
  };
}
async function overviewPayload() {
  const browserRuntime = await getBrowserRuntime();
  return {
    app: APP_NAME,
    version: APP_VERSION,
    timezone: APP_TIMEZONE,
    sessionStorage: { configuredDataDir:Boolean(process.env.DATA_DIR), durabilityVerified:false, path:DATA_DIR },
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
app.post('/api/logs/clear',requireDashboard,(req,res)=>{state.logs=[];saveStateNow();addLog('security','Logs cleared by administrator');broadcast('logs-cleared',{cleared:true});res.json({ok:true,logs:state.logs.slice().reverse()})});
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
  const previous = structuredClone(state.settings);
  try {
    const changes = validateSettings(req.body || {});
    Object.assign(state.settings, changes);
    try { persistStateNowOrThrow(); }
    catch (error) { state.settings = previous; throw new Error('Settings were not saved to persistent storage: ' + error.message); }
    addLog('settings', 'Dashboard settings updated and persisted.');
    broadcast('state', { settings: safeSettings(), whatsapp: getWhatsAppSnapshot() });
    res.json({ ok: true, persisted: true, settings: safeSettings() });
  } catch (error) { res.status(error.message.includes('persistent storage') ? 500 : 400).json({ ok: false, error: error.message, persisted: false }); }
});

app.post('/api/settings/gemini-key',requireDashboard,rateLimit({windowMs:60000,max:4,keyPrefix:'gemini-key'}),(req,res)=>{
 const key=trimText(req.body&&req.body.apiKey,400);if(key.length<15||/paste_here|your_api_key|replace_me/i.test(key))return res.status(400).json({ok:false,error:'That does not look like a valid Gemini API key.'});
 try{saveEncryptedGeminiKey(key)}catch(_){return res.status(500).json({ok:false,error:'Could not encrypt Gemini key. Check DATA_DIR permissions and configure a stable CONFIG_ENCRYPTION_KEY.'})}
 process.env.GEMINI_API_KEY=key;geminiClient=null;addLog('security','Gemini API key updated and encrypted at rest. The key value was not logged.');
 res.json({ok:true,configured:true,note:'Gemini key saved encrypted and applied immediately. Keep DATA_DIR and CONFIG_ENCRYPTION_KEY stable across restarts.'});
});
function geminiStatusCode(error){for(const v of [error&&error.status,error&&error.statusCode,error&&error.response&&error.response.status]){const n=Number(v);if(Number.isInteger(n)&&n>=400&&n<=599)return n}return 0}
function geminiUserError(error,status){
 if(status===400)return 'Gemini rejected the request. Check model ID and request configuration.';
 if(status===401||status===403)return 'Gemini authentication or permissions failed. Verify API key and API access.';
 if(status===429)return 'Gemini quota or rate limit exceeded. Check project quota and billing limits.';
 if(status===503)return 'Gemini is temporarily unavailable. Retry shortly.';
 return trimText(error&&error.message?error.message:'Gemini connection failed.',240);
}
app.post('/api/gemini/test',requireDashboard,rateLimit({windowMs:60000,max:5,keyPrefix:'gemini-test'}),async(req,res)=>{
 const started=Date.now();let modelUsed=GEMINI_MODEL;
 try{
  const ai=await getGeminiClient();
  const generated=await generateGeminiContentWithFallback(ai,'Reply with the single word OK.');
  modelUsed=generated.model;
  const output=extractGeminiText(generated.result);
  if(!output)throw new Error('Gemini returned no text from either configured model. Check the model response and API access.');
  res.json({ok:true,httpStatus:200,modelUsed,latencyMs:Date.now()-started});
 }catch(error){const status=geminiStatusCode(error),safe=geminiUserError(error,status);addLog('error','Gemini connection test failed.','Model: '+modelUsed+'; HTTP: '+(status||'unknown')+'; '+safe);
  res.status(status===429?429:502).json({ok:false,httpStatus:status,modelUsed,latencyMs:Date.now()-started,error:safe})}
});

let waClient = null;
let waInitPromise = null;
let waFreshConnectPromise = null;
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
let waPairingCodeIssuedAt = 0;
let waPairingCodeRefreshTimer = null;
let waLinkRecoveryPromise = null;
let geminiClient = null;
const processedMessageIds = new Set();
const chatQueues = new Map();
const whatsappOutboundQueue = createSerialTaskQueue({ maxPending: 40 });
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
  // initialize() can resolve as soon as the QR/auth hooks are installed, while
  // the browser must remain alive. Treat QR/code/authenticated as an active
  // client too; never launch a second Chrome against the same LocalAuth profile.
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
        // Detach it before destroying so late events from the old browser cannot
        // schedule a reconnect while the replacement client is starting.
        waClient = null;
        await safelyDestroyWhatsAppClient(previousClient, 'Previous WhatsApp browser cleanup');
      }

      if (!Client || !LocalAuth) throw new Error('whatsapp-web.js is not installed correctly. Check the Render Build Command and deploy again.');
      if (!WA_COMPATIBILITY.ready) throw new Error('WhatsApp Web compatibility patch is not ready: ' + WA_COMPATIBILITY.error + ' Check the pinned WhatsApp dependency in the Render Build Command.');

      const browser = await getBrowserRuntime();
      if (!browser.available) throw new Error(browser.reason);

      const profileDir = path.join(AUTH_DIR, 'session-mjk-assistant');
      const lockRecovery = clearStaleChromiumProfileLocks(profileDir, { hostname: os.hostname() });
      if (lockRecovery.status === 'stale-lock-cleared') {
        addLog('warning', 'Recovered stale Chromium singleton lock from the WhatsApp profile.', 'Removed only ' + lockRecovery.removed.join(', ') + '; previous host: ' + lockRecovery.ownerHost + '; PID: ' + lockRecovery.ownerPid + '. WhatsApp session data was preserved.');
      } else if (lockRecovery.status === 'active-lock') {
        throw new Error('The WhatsApp Chrome profile is owned by a live process (' + lockRecovery.ownerHost + ':' + lockRecovery.ownerPid + '). No profile files were changed.');
      } else if (lockRecovery.status !== 'no-lock') {
        addLog('warning', 'Chromium profile lock could not be safely classified; no profile files were changed.', lockRecovery.detail || lockRecovery.status);
      }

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
        // Phone pairing is opt-in. An empty option can stall ordinary QR initialisation.
        ...(pairingPhoneNumber ? { pairWithPhoneNumber: { phoneNumber: pairingPhoneNumber, showNotification: true, intervalMs: 60000 } } : {}),
        puppeteer: {
          executablePath: browser.path,
          headless: true,
          args: [
            '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage',
            '--disable-gpu', '--no-zygote', '--disable-extensions',
            '--disable-background-networking', '--disable-background-timer-throttling',
            '--disable-renderer-backgrounding', '--renderer-process-limit=1'
          ],
          timeout: 60000,
          protocolTimeout: WHATSAPP_PROTOCOL_TIMEOUT_MS
        },
        // There is one controlled browser on this service. Disabling takeover
        // also avoids a legacy WAWebSocketModel call on WhatsApp's /login route.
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
          waPairingCodeIssuedAt = 0;
          clearPairingCodeRefreshTimer();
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
        waPairingCodeIssuedAt = Date.now();
        clearQrState();
        clearWhatsAppReadyTimer();
        schedulePairingCodeRefreshGuard(client, waPairingCodeIssuedAt);
        clearWhatsAppStartupTimer();
        setWhatsAppStatus('pairing_code');
        addLog('success', 'WhatsApp phone-number pairing code generated.', 'Enter it in WhatsApp → Linked devices → Link with phone number instead.');
      });
      client.on('authenticated', () => {
        if (waClient !== client) return;
        clearWhatsAppStartupTimer();
        clearQrState();
        clearPairingCodeRefreshTimer();
        waPairingCode = '';
        waPairingCodeIssuedAt = 0;
        setWhatsAppStatus('authenticated');
        addLog('success', 'WhatsApp authentication succeeded. Waiting for the client to become ready.');
        scheduleReadyWatchdog(client);
      });
      client.on('ready', () => {
        if (waClient !== client) return;
        clearWhatsAppStartupTimer();
        clearWhatsAppReadyTimer();
        clearQrState();
        clearPairingCodeRefreshTimer();
        reconnectAttempts = 0;
        waPairingCode = '';
        waPairingCodeIssuedAt = 0;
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
        clearPairingCodeRefreshTimer();
        waPairingCode = '';
        waPairingCodeIssuedAt = 0;
        setWhatsAppStatus('auth_failure', message || 'WhatsApp authentication failed. Scan a fresh QR code.');
        addLog('error', 'WhatsApp authentication failure.', String(message || 'No additional details').slice(0, 300));
      });
      client.on('disconnected', reasonText => {
        // Ignore disconnect notifications from retired clients. They must never
        // restart the browser after a new QR or pairing-code flow has begun.
        if (waClient !== client) return;
        waClient = null;
        clearWhatsAppStartupTimer();
        clearWhatsAppReadyTimer();
        clearQrState();
        clearPairingCodeRefreshTimer();
        waPairingCode = '';
        waPairingCodeIssuedAt = 0;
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
        // Fully close the old Chrome process before scheduling a replacement.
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
        if (waClient !== client) return;
        const from = String(message && message.from || '');
        const kind = from.endsWith('@g.us') ? 'group' : from.endsWith('@lid') ? 'lid' : 'direct';
        const messageId = message && message.id && (message.id._serialized || message.id.id) || 'unidentified';
        addLog('info', 'WhatsApp inbound message event received.', 'kind=' + kind + '; messageId=' + String(messageId).slice(0, 100));
        queueIncomingMessage(message);
      });

      // Do not let an unresponsive browser leave the dashboard stuck on STARTING forever.
      waStartupTimer = setTimeout(() => {
        if (waStatus !== 'starting' || waClient !== client) return;
        const message = 'WhatsApp Web did not produce a QR code within 120 seconds. Check the WhatsApp Web compatibility log, Render memory and outbound network access.';
        waClient = null;
        setWhatsAppStatus('error', message);
        addLog('error', 'WhatsApp startup watchdog expired.', message);
        // Do not start another Chrome until the timed-out browser has actually
        // been destroyed; otherwise LocalAuth can fail with SingletonLock.
        (async () => {
          await safelyDestroyWhatsAppClient(client, 'Timed-out browser cleanup');
          if (!intentionalDisconnect) planReconnect(message);
        })();
      }, WHATSAPP_START_TIMEOUT_MS);
      if (waStartupTimer.unref) waStartupTimer.unref();

      let initTimer;
      let browserDiagnosticsTimer;
      const initializePromise = client.initialize();
      // Attach diagnostics as soon as whatsapp-web.js exposes its Puppeteer page.
      // These events identify whether a timeout is Chrome startup, WhatsApp page
      // JavaScript, or failed outbound requests without logging query tokens.
      browserDiagnosticsTimer = setInterval(() => {
        const page = client && client.pupPage;
        if (!page || page.__mjkDiagnosticsAttached) return;
        page.__mjkDiagnosticsAttached = true;
        page.on('pageerror', error => {
          if (waClient === client) addLog('error', 'WhatsApp Web page JavaScript error.', String(error && (error.stack || error.message) || error).slice(0, 500));
        });
        page.on('console', message => {
          if (waClient === client && message.type() === 'error') {
            addLog('warning', 'WhatsApp Web browser console error.', String(message.text() || '').slice(0, 350));
          }
        });
        page.on('requestfailed', request => {
          if (waClient !== client) return;
          let host = 'unknown host';
          try { host = new URL(request.url()).host; } catch (_) {}
          const failure = request.failure();
          addLog('warning', 'WhatsApp Web network request failed.', host + ' — ' + String(failure && failure.errorText || 'request failed').slice(0, 180));
        });
        page.on('domcontentloaded', () => {
          if (waClient === client) addLog('info', 'WhatsApp Web document loaded.', String(page.url() || '').split('?')[0].slice(0, 180));
        });
        addLog('info', 'WhatsApp browser page diagnostics attached.');
      }, 250);
      if (browserDiagnosticsTimer.unref) browserDiagnosticsTimer.unref();
      try {
        await Promise.race([
          initializePromise,
          new Promise((_, reject) => {
            initTimer = setTimeout(() => {
              const page = client && client.pupPage;
              let pageState = 'Puppeteer page not exposed by whatsapp-web.js.';
              try { if (page) pageState = 'Page URL: ' + String(page.url() || 'blank').split('?')[0] + '; closed: ' + page.isClosed(); } catch (_) {}
              reject(new Error('Puppeteer initialize() did not finish within ' + Math.round(WHATSAPP_INIT_TIMEOUT_MS / 1000) + ' seconds. ' + pageState));
            }, WHATSAPP_INIT_TIMEOUT_MS);
          })
        ]);
      } finally {
        if (initTimer) clearTimeout(initTimer);
        if (browserDiagnosticsTimer) clearInterval(browserDiagnosticsTimer);
      }
      addLog('info', 'Puppeteer initialize() returned. Waiting for WhatsApp QR/authentication event.');
      return { ok: true, status: waStatus };
    } catch (error) {
      clearWhatsAppStartupTimer();
      clearWhatsAppReadyTimer();
      clearPairingCodeRefreshTimer();
      waPairingCodeIssuedAt = 0;
      clearQrState();
      if (waClient === client) waClient = null;
      if (client) await safelyDestroyWhatsAppClient(client, 'Failed-start browser cleanup');
      qrDataUrl = '';
      setWhatsAppStatus('error', error.message || 'WhatsApp startup failed.');
      addLog('error', 'WhatsApp browser startup failed.', error.stack || error.message || String(error));
      const savedProfilePath = path.join(AUTH_DIR, 'session-mjk-assistant');
      const shouldFallBackToFreshQr =
        reason === 'saved-session-restore' &&
        fs.existsSync(savedProfilePath) &&
        !intentionalDisconnect &&
        !/auth_failure/i.test(error.message || '');
      if (shouldFallBackToFreshQr) {
        addLog(
          'warning',
          'Saved WhatsApp restore did not initialise; switching to a fresh unlinked QR profile.',
          'The old login profile will be backed up, not deleted. MJK will now request a new QR.'
        );
        setTimeout(() => {
          startFreshWhatsAppQr().catch(freshError => {
            addLog('error', 'Fresh QR fallback after restore failure also failed.', freshError.stack || freshError.message || String(freshError));
            planReconnect(freshError.message || 'Fresh QR fallback failed.');
          });
        }, 1200).unref();
      } else if (!intentionalDisconnect && !/auth_failure/i.test(error.message || '')) {
        planReconnect(error.message);
      }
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
  clearPairingCodeRefreshTimer();
  waPairingCodeIssuedAt = 0;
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
    addLog('error', 'Manual QR refresh failed; beginning controlled recovery.', error.stack || error.message);
    const failedClient = waClient;
    restartWhatsAppLinkSession(failedClient, '', 'Manual QR refresh request failed.').catch(recoveryError => {
      addLog('error', 'Manual QR recovery failed.', recoveryError.stack || recoveryError.message || String(recoveryError));
      planReconnect(recoveryError.message || 'Manual QR recovery failed.');
    });
    res.status(202).json({ ok: true, recovering: true, message: 'The QR refresh request failed. MJK is restarting the linking browser while preserving the saved WhatsApp profile.' });
  }
});

async function startFreshWhatsAppQr() {
  // An explicit dashboard CONNECT is a relink request when the old client is
  // stuck restoring or has a saved LocalAuth profile but is not READY.
  const pendingInit = waInitPromise;
  const savedSessionDir = path.join(AUTH_DIR, 'session-mjk-assistant');
  const hadSavedSession = fs.existsSync(savedSessionDir);

  if (waClient || pendingInit) {
    await stopWhatsApp(false);
  }

  // Destroying Chrome should reject/settle initialize(). Do not delete the
  // profile while an old browser may still be using it.
  if (pendingInit) {
    let timeoutId;
    await Promise.race([
      pendingInit.catch(() => {}),
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error(
          'The previous WhatsApp browser did not stop within 12 seconds. The saved session was preserved; check Render logs before retrying.'
        )), 12000);
      })
    ]).finally(() => clearTimeout(timeoutId));
  }

  // The first stop may happen while startWhatsApp() is still checking Chrome
  // and has not assigned waClient yet. Check again after initialization settles.
  if (waClient) await stopWhatsApp(false);
  await waCleanupPromise.catch(() => {});

  // CONNECT is explicitly a fresh-link action. Keep the previous LocalAuth
  // profile as a recoverable backup, but never let it suppress the new QR.
  // This avoids silently treating an old/stale login as an already-linked bot.
  let previousProfileBackup = '';
  if (hadSavedSession && fs.existsSync(savedSessionDir)) {
    previousProfileBackup = path.join(AUTH_DIR, 'session-mjk-assistant.backup-' + Date.now());
    fs.renameSync(savedSessionDir, previousProfileBackup);
    addLog(
      'warning',
      'Previous WhatsApp login profile safely backed up before fresh linking.',
      'Backup folder: ' + path.basename(previousProfileBackup) + '. No WhatsApp authentication data was deleted.'
    );
  } else {
    addLog('info', 'No previous WhatsApp login profile exists; starting a fresh QR link.');
  }

  waClient = null;
  waPairingCode = '';
  waPairingPhone = '';
  intentionalDisconnect = false;
  clearReconnectTimer();
  clearWhatsAppStartupTimer();
  clearWhatsAppReadyTimer();
  clearQrState();
  return startWhatsApp('dashboard-connect');
}

app.post('/api/whatsapp/connect',requireDashboard,(req,res)=>{
 if(waStatus==='connected'&&waClient)return res.json({ok:true,whatsapp:getWhatsAppSnapshot()});
 if(waFreshConnectPromise)return res.status(202).json({ok:true,starting:true,alreadyStarting:true,whatsapp:getWhatsAppSnapshot()});
 if(waClient&&!['disconnected','error','auth_failure'].includes(waStatus))return res.status(202).json({ok:true,starting:true,alreadyActive:true,whatsapp:getWhatsAppSnapshot()});
 addLog('info','Dashboard requested a fresh WhatsApp QR connection.');setWhatsAppStatus('starting','Preparing a clean WhatsApp QR session.');
 const request=startFreshWhatsAppQr();waFreshConnectPromise=request;
 request.catch(error=>{setWhatsAppStatus('error',error.message||'Could not prepare a fresh WhatsApp QR session.');addLog('error','Fresh WhatsApp QR startup failed.',error.stack||error.message||String(error));console.error('[MJK] Fresh WhatsApp QR startup failed:',error.message)}).finally(()=>{if(waFreshConnectPromise===request)waFreshConnectPromise=null});
 return res.status(202).json({ok:true,starting:true,freshQrRequested:true,whatsapp:getWhatsAppSnapshot()});
});
app.post('/api/whatsapp/pair-code',requireDashboard,rateLimit({windowMs:60000,max:4,keyPrefix:'pairing'}),async(req,res)=>{
  if (waStatus === 'connected') return res.json({ ok: true, whatsapp: getWhatsAppSnapshot() });
  const phoneNumber = normalizeNumber(req.body && req.body.phoneNumber);
  if (phoneNumber.length < 7 || phoneNumber.length > 15) {
    return res.status(400).json({ ok: false, error: 'Enter your full WhatsApp number with international country code, digits only. Example: 26377XXXXXXX.' });
  }
  try {
    // Let a just-generated QR finish initialize() before deliberately switching
    // methods. Then close its single browser and release LocalAuth's lock before
    // starting phone pairing. Never run two WhatsApp browsers in parallel.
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
    waPairingCodeIssuedAt = 0;
    clearPairingCodeRefreshTimer();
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
    geminiClient = new GoogleGenAI({
      apiKey: key,
      httpOptions: { timeout: GEMINI_REQUEST_TIMEOUT_MS, retryOptions: { attempts: 1 } }
    });
  }
  return geminiClient;
}
function extractGeminiText(response){
 let output=response&&response.text;
 if(typeof output==='function')output=output.call(response);
 if(!output&&response&&Array.isArray(response.candidates)){
  output=response.candidates.flatMap(candidate=>candidate&&candidate.content&&Array.isArray(candidate.content.parts)?candidate.content.parts:[]).map(part=>part&&part.text||'').filter(Boolean).join(' ');
 }
 return String(output||'').trim();
}
async function generateGeminiContentWithFallback(ai, prompt) {
  const models = Array.from(new Set([GEMINI_MODEL, GEMINI_FALLBACK_MODEL].filter(Boolean)));
  let lastError = null;
  for (let index = 0; index < models.length; index += 1) {
    const model = models[index];
    try {
      const result = await ai.models.generateContent({
        model,
        contents: prompt,
        config: {
          maxOutputTokens: 1200,
          httpOptions: { timeout: GEMINI_REQUEST_TIMEOUT_MS, retryOptions: { attempts: 1 } }
        }
      });
      if (!extractGeminiText(result)) {
        lastError = new Error('Gemini model ' + model + ' returned no text content.');
        if (index + 1 < models.length) {
          addLog('warning', 'Gemini primary model returned an empty response; switching to fallback.', 'Primary: ' + model + '; fallback: ' + models[index + 1]);
          continue;
        }
        throw lastError;
      }
      return { result, model };
    } catch (error) {
      lastError = error;
      const status = geminiStatusCode(error);
      if (status === 429 || status === 503) {
        if (index + 1 < models.length) {
          addLog('warning', 'Gemini model is temporarily unavailable; switching to fallback.', 'Model: ' + model + '; fallback: ' + models[index + 1] + '; HTTP: ' + status);
          continue;
        }
      }
      throw error;
    }
  }
  throw lastError || new Error('Gemini generation failed.');
}
async function callGemini(prompt, useSearch = false) {
  const ai = await getGeminiClient();
  // Current, high-impact queries can use Gemini's Google Search grounding.
  // If grounding is unavailable on the user's quota/tier, gracefully fall back.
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
  const generated=await generateGeminiContentWithFallback(ai,prompt);
  return trimText(stripEmoji(extractGeminiText(generated.result)), 5800);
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
  const previousKnowledge = state.knowledge.slice();
  const existing = state.knowledge.findIndex(item => item.question.toLowerCase().replace(/\s+/g, ' ').trim() === key);
  const entry = { id: crypto.randomUUID(), question: q, answer: a, source, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  if (existing >= 0) {
    entry.id = state.knowledge[existing].id;
    state.knowledge[existing] = entry;
  } else state.knowledge.push(entry);
  if (state.knowledge.length > MAX_KNOWLEDGE) state.knowledge.splice(0, state.knowledge.length - MAX_KNOWLEDGE);
  try { persistStateNowOrThrow(); }
  catch (error) { state.knowledge = previousKnowledge; throw new Error('Knowledge entry was not saved to persistent storage: ' + error.message); }
  addLog('success', 'Knowledge base updated and persisted: ' + q.slice(0, 120));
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
  const previousKnowledge = state.knowledge;
  const before = state.knowledge.length;
  state.knowledge = state.knowledge.filter(item => item.id !== req.params.id);
  if (before === state.knowledge.length) return res.status(404).json({ ok: false, error: 'Teaching entry not found.' });
  try { persistStateNowOrThrow(); }
  catch (error) { state.knowledge = previousKnowledge; return res.status(500).json({ ok: false, persisted: false, error: 'Teaching entry was not deleted from persistent storage: ' + error.message }); }
  addLog('warning', 'A teaching entry was deleted and persisted.');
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
  const profile = state.chatProfiles[chatId];
  const decision = evaluateChatPolicy({
    paused: Boolean(profile && profile.paused),
    excluded: state.settings.excludeChats.includes(chatId),
    allowListConfigured: state.settings.allowChats.length > 0,
    allowed: state.settings.allowChats.includes(chatId),
    isGroup: Boolean(isGroup),
    replyInGroups: Boolean(state.settings.replyInGroups),
    botEnabled: Boolean(state.settings.botEnabled)
  });
  if (!decision.allowed) {
    addLog('info', 'Automatic reply skipped by chat policy.', 'reason=' + decision.reason + '; kind=' + (isGroup ? 'group' : 'direct'));
  }
  return decision.allowed;
}
function replyDelay() {
  // Keep a tiny anti-burst buffer without making normal replies feel delayed.
  if (state.settings.replySpeed === 'ultra') return Math.floor(Math.random() * 80);
  if (state.settings.replySpeed === 'fast') return 80 + Math.floor(Math.random() * 120);
  return 150 + Math.floor(Math.random() * 200);
}
function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
async function sendWhatsAppMessage(chatId, text, options = {}) {
  const destination = trimText(chatId, 180);
  const body = trimText(text, 5500);
  if (!destination || !body) throw new Error('WhatsApp message destination and body are required.');
  const enqueuedAt = Date.now();
  return whatsappOutboundQueue.run(async () => {
    const client = waClient;
    if (!client || waStatus !== 'connected') throw new Error('WhatsApp is not connected.');
    const waitMs = Number(options.delayMs || 0);
    if (waitMs > 0) await delay(Math.max(0, Math.min(1000, waitMs)));
    if (client !== waClient || waStatus !== 'connected') throw new Error('WhatsApp disconnected before this queued message could be sent.');
    const startedAt = Date.now();
    try {
      const result = await client.sendMessage(destination, body);
      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs > 5000) addLog('warning', 'WhatsApp outbound send was slower than expected.', 'elapsedMs=' + elapsedMs + '; queueWaitMs=' + (startedAt - enqueuedAt));
      return result;
    } catch (error) {
      const errorText = trimText(error && error.message || error, 450);
      addLog('error', 'WhatsApp outbound send failed.', 'elapsedMs=' + (Date.now() - startedAt) + '; queueWaitMs=' + (startedAt - enqueuedAt) + '; ' + errorText);
      if (client === waClient && /Runtime\\.callFunctionOn timed out|Protocol error.*timed out|Target closed|Session closed|Execution context was destroyed|WebSocket.*closed/i.test(errorText)) {
        addLog('warning', 'WhatsApp Web stopped responding during a send; restoring the saved session without deleting its login.', errorText);
        planReconnect('WhatsApp Web browser command timed out during an outbound send.');
      }
      throw error;
    }
  });
}
function recordDeliveryFailure(chatId, stage, error, operationId = '') {
  state.metrics.deliveryErrors = Number(state.metrics.deliveryErrors || 0) + 1;
  saveStateSoon();
  const detail = trimText(error && error.message || error || 'Unknown WhatsApp delivery error.', 350);
  addLog('error', 'WhatsApp message delivery failed during ' + stage + '.', detail);
  broadcast('send-status', {
    operationId,
    chatId,
    status: 'failed',
    error: detail
  });
}
async function sendOwnerNotice(text) {
  const to = ownerChatId();
  if (!to || !waClient || waStatus !== 'connected') return false;
  try {
    await sendWhatsAppMessage(to, stripEmoji(text).slice(0, 1000));
    return true;
  } catch (error) {
    const level = error && error.code === 'OUTBOUND_QUEUE_FULL' ? 'warning' : 'error';
    addLog(level, 'Owner WhatsApp notification delivery was not confirmed.', error.message || String(error));
    return false;
  }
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
  await sendWhatsAppMessage(chatId, body, { delayMs: replyDelay() });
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
    return false; // let Gemini respond in the current personality
  }
  return false;
}

async function processIncomingMessage(message) {
  const body = trimText(message && message.body, 2500);
  if (!isEligibleInboundMessage(message, body)) return; // block self, status, broadcast, newsletter and channel messages
  const messageId = message.id && (message.id._serialized || message.id.id) ? (message.id._serialized || message.id.id) : '';
  if (messageId && rememberMessageId(messageId, processedMessageIds, 2500)) return;

  // Keep the inbound hot path local. getChat()/getContact() execute inside the
  // WhatsApp Web page via Puppeteer; calling them for every message competes
  // with message delivery and sendMessage() on the same Chrome connection.
  const rawChatId = String(message && message.from || '');
  if (!rawChatId || rawChatId === 'status@broadcast') return;
  const knownProfile = state.chatProfiles[rawChatId] || {};
  const metadata = extractInboundMetadata(message, knownProfile);
  const chatId = metadata.chatId;
  if (!chatId || chatId === 'status@broadcast') return;
  const isGroup = metadata.isGroup;
  const senderNumber = metadata.senderNumber;
  const name = cleanPhoneLabel(metadata.name || (isGroup ? 'WhatsApp group' : senderNumber || 'Unknown contact'));
  const profile = getProfile(chatId, name, isGroup ? '' : senderNumber, isGroup);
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

  const owner = isOwnerNumber(senderNumber) || chatId === ownerChatId();
  if (await handleSpecialCommand(message, chatId, profile, senderNumber, owner)) return;
  if (!allowedToReply(chatId, isGroup)) return;
  if (!owner && spamIsCoolingDown(chatId)) return;
  let response;
  try {
    response = await generateReply(chatId, profile, body);
  } catch (error) {
    if (error && error.code === 'DUPLICATE_REPLY_BLOCKED') {
      addLog('safety', 'Repeated AI reply blocked for ' + (profile.name || chatId) + '. No message was sent.');
      return;
    }
    state.metrics.aiErrors = Number(state.metrics.aiErrors || 0) + 1;
    saveStateSoon();
    addLog('error', 'Gemini response generation failed for ' + (profile.name || chatId) + '.', trimText(error && error.message || error, 400));
    // A single short service notice is sent only when generation failed.
    const fallback = process.env.GEMINI_API_KEY
      ? 'I could not reach my AI service just now. Please try again shortly.'
      : 'The AI service is not configured yet. Please contact the administrator.';
    try {
      await sendBotReply(chatId, fallback, profile);
    } catch (sendError) {
      recordDeliveryFailure(chatId, 'AI error notice', sendError);
    }
    return;
  }

  try {
    await sendBotReply(chatId, response, profile);
  } catch (error) {
    recordDeliveryFailure(chatId, 'AI reply', error);
  }
}
function queueIncomingMessage(message) {
  const key = String(message && message.from || 'unknown');
  const previous = chatQueues.get(key) || Promise.resolve();
  const current = previous.then(() => processIncomingMessage(message)).catch(error => addLog('error', 'Incoming message handler failed: ' + error.message));
  chatQueues.set(key, current);
  current.finally(() => { if (chatQueues.get(key) === current) chatQueues.delete(key); });
}

app.get('/api/chats', requireDashboard, (req, res) => {
  // Serve the local conversation index immediately. Never call waClient.getChats()
  // from an HTTP request: that remote browser evaluation can take minutes and
  // starve the same Puppeteer session used for incoming and outgoing messages.
  const chats = buildChatList(state.chatProfiles, state.settings, MAX_CONTACTS);
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    chats,
    connected: waStatus === 'connected',
    allowListMode: state.settings.allowChats.length > 0,
    source: 'local-conversation-index'
  });
});
app.post('/api/chats/control', requireDashboard, (req, res) => {
  const previousSettings = structuredClone(state.settings);
  const previousProfiles = structuredClone(state.chatProfiles);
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
  try { persistStateNowOrThrow(); }
  catch (error) { state.settings = previousSettings; state.chatProfiles = previousProfiles; return res.status(500).json({ ok: false, persisted: false, error: 'Chat control was not saved: ' + error.message }); }
  addLog('settings', 'Chat control changed and persisted: ' + action + ' for ' + id);
  res.json({ ok: true, persisted: true, settings: safeSettings() });
});
app.post('/api/chats/clear-allowlist', requireDashboard, (req, res) => {
  const previousAllowChats = state.settings.allowChats;
  state.settings.allowChats = [];
  try { persistStateNowOrThrow(); }
  catch (error) { state.settings.allowChats = previousAllowChats; return res.status(500).json({ ok: false, persisted: false, error: 'Allow-list was not saved: ' + error.message }); }
  addLog('settings', 'Chat allow-list cleared; all non-excluded eligible chats can receive replies.');
  res.json({ ok: true, persisted: true });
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

app.post('/api/chats/send', requireDashboard, rateLimit({ windowMs: 10000, max: 8, keyPrefix: 'manual-send' }), (req, res) => {
  const chatId = trimText(req.body && req.body.chatId, 180);
  const body = stripEmoji(trimText(req.body && req.body.message, 5500));
  if (!chatId || !/@(c\.us|g\.us|lid)$/.test(chatId) || !body) {
    return res.status(400).json({ ok: false, error: 'Choose a chat and enter a message.' });
  }
  if (!waClient || waStatus !== 'connected') {
    return res.status(503).json({ ok: false, error: 'WhatsApp is not connected.' });
  }
  if (whatsappOutboundQueue.pending >= 40) {
    return res.status(503).json({ ok: false, error: 'WhatsApp is busy sending earlier messages. Try again shortly.' });
  }

  // Do not hold the mobile dashboard request open while Puppeteer sends.
  // Queue the send immediately, then report its completion over the event stream.
  const operationId = crypto.randomUUID();
  const queuedAt = new Date().toISOString();
  const sendPromise = sendWhatsAppMessage(chatId, body);
  res.status(202).json({
    ok: true,
    queued: true,
    operationId,
    queuePosition: whatsappOutboundQueue.pending
  });

  sendPromise.then(() => {
    const profile = getProfile(chatId, '', '', chatId.endsWith('@g.us'));
    appendConversation(chatId, 'assistant', body);
    profile.lastOutboundAt = new Date().toISOString();
    profile.totalOut = (profile.totalOut || 0) + 1;
    state.metrics.totalReplies += 1;
    updateDailyReply();
    saveStateSoon();
    addLog('operator', 'Manual dashboard message accepted by WhatsApp transport for ' + (profile.name || chatId) + '.', 'operationId=' + operationId + '; queuedAt=' + queuedAt);
    broadcast('reply', { chatId, name: profile.name || chatId, text: body, time: profile.lastOutboundAt });
    broadcast('send-status', { operationId, chatId, status: 'accepted' });
  }).catch(error => {
    recordDeliveryFailure(chatId, 'manual dashboard message', error, operationId);
  });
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
    if (!state.settings.dailyDigestEnabled || hour !== Number(state.settings.dailyDigestHour)) return;
    if (state.dailyDigestSent === today || state.dailyDigestAttempted === today) return;
    if (!ownerChatId() || waStatus !== 'connected') return;

    // Mark the attempt before sending. Puppeteer sendMessage timeouts can have
    // ambiguous delivery state; retrying every minute could duplicate a report.
    state.dailyDigestAttempted = today;
    saveStateSoon();
    const sent = await sendOwnerNotice(dailyReportText());
    if (sent) {
      state.dailyDigestSent = today;
      saveStateSoon();
      addLog('success', 'Daily owner report delivered.');
    } else {
      addLog('warning', 'Daily owner report delivery was not confirmed; automatic duplicate retries are disabled for today.');
    }
  } catch (error) { addLog('error', 'Daily report scheduler error: ' + error.message); }
}, 60000).unref();

// Start the WhatsApp bridge on every server boot. A saved LocalAuth profile
// is restored when present; a genuinely new installation immediately enters
// the QR state instead of waiting for the dashboard's CONNECT button.
const whatsappProfileExistsAtBoot = fs.existsSync(path.join(AUTH_DIR, 'session-mjk-assistant'));
if (process.env.NODE_ENV !== 'test') {
  setTimeout(() => {
    const bootReason = whatsappProfileExistsAtBoot ? 'saved-session-restore' : 'fresh-default-start';
    startWhatsApp(bootReason).catch(error => {
      console.error('[MJK] WhatsApp automatic boot start failed:', error.message || String(error));
    });
  }, 2500).unref();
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
  addLog(WA_COMPATIBILITY.ready ? 'success' : 'error', WA_COMPATIBILITY.ready ? 'WhatsApp Web compatibility patch verified.' : 'WhatsApp Web compatibility patch is NOT ready.', 'whatsapp-web.js ' + WA_COMPATIBILITY.version + (WA_COMPATIBILITY.error ? ' — ' + WA_COMPATIBILITY.error : ' — /login socket, painted QR, login-route sync events, store readiness gate and transient-frame retry checked.'));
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
  // Do not silently continue after an unknown state-corrupting exception.
  shutdown('uncaughtException');
});
process.on('unhandledRejection', reason => {
  const error = reason instanceof Error ? reason : new Error(String(reason));
  console.error('[MJK] Unhandled rejection:', error);
  addLog('error', 'Unhandled rejection: ' + error.message);
});

const DASHBOARD_HTML = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#05070b"><title>MJK Assistant — Control Room</title>
<style>
:root{--bg:#05070b;--panel:#0b111a;--panel2:#0e1722;--line:rgba(130,170,210,.13);--muted:#7f91a6;--text:#edf4fc;--red:#e32636;--blue:#28a7ff;--cyan:#75d2ff;--green:#42dc9b;--radius:18px;--shadow:0 16px 50px rgba(0,0,0,.32)}
*{box-sizing:border-box}html,body{margin:0;min-height:100%;background:var(--bg);color:var(--text);font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}body{overflow-x:hidden}button,input,textarea,select{font:inherit}button{cursor:pointer}#ambient{position:fixed;inset:0;width:100%;height:100%;z-index:0;pointer-events:none;opacity:.82}#login{position:relative;z-index:2;min-height:100vh;display:grid;place-items:center;padding:22px;background:radial-gradient(ellipse at 50% 30%,rgba(20,89,139,.2),transparent 53%)}.login-card{width:min(430px,100%);background:rgba(10,16,25,.94);border:1px solid rgba(81,166,226,.23);border-radius:24px;padding:30px;box-shadow:0 24px 90px rgba(0,0,0,.5);backdrop-filter:blur(20px)}.brand-mark{display:flex;align-items:center;gap:12px}.mark{width:42px;height:42px;border:1px solid rgba(40,167,255,.55);border-radius:13px;display:grid;place-items:center;color:var(--blue);font-size:17px;font-weight:900;box-shadow:inset 0 0 25px rgba(40,167,255,.1),0 0 25px rgba(40,167,255,.13)}.brand-name{font-weight:900;letter-spacing:.12em;font-size:14px}.brand-sub{font-size:10px;color:var(--muted);letter-spacing:.19em;margin-top:3px}.login-title{font-size:28px;line-height:1.08;font-weight:850;margin:36px 0 8px}.muted{color:var(--muted)}.small{font-size:12px}.field{display:flex;flex-direction:column;gap:8px;margin:18px 0}.field label{font-size:11px;text-transform:uppercase;letter-spacing:.12em;color:#a9bbce;font-weight:800}.field input,.field textarea,.field select,.control-input{background:#080e16;border:1px solid rgba(125,165,204,.2);border-radius:12px;padding:13px 14px;color:var(--text);outline:none;width:100%;min-width:0}.field input:focus,.field textarea:focus,.field select:focus,.control-input:focus{border-color:var(--blue);box-shadow:0 0 0 3px rgba(40,167,255,.11)}.btn{border:1px solid rgba(55,166,244,.45);background:linear-gradient(135deg,rgba(29,123,185,.95),rgba(16,68,111,.95));color:white;padding:12px 17px;border-radius:12px;font-size:11px;font-weight:900;letter-spacing:.1em;text-transform:uppercase;box-shadow:0 6px 24px rgba(31,139,210,.12);transition:transform .15s,filter .15s,border-color .15s}.btn:hover{filter:brightness(1.15);border-color:rgba(100,205,255,.8)}.btn:active{transform:scale(.97)}.btn.red{background:linear-gradient(135deg,#d92739,#7f1724);border-color:rgba(255,70,87,.6)}.btn.ghost{background:rgba(15,26,39,.8);border-color:var(--line);box-shadow:none}.btn.green{background:linear-gradient(135deg,#137d5b,#0b493d);border-color:rgba(66,220,155,.42)}.btn:disabled{opacity:.45;cursor:not-allowed}.full{width:100%}.hidden{display:none!important}.error{color:#ff8c98;font-size:12px;margin-top:12px;min-height:16px}
#app{position:relative;z-index:1;min-height:100vh;display:grid;grid-template-columns:250px minmax(0,1fr)}.sidebar{border-right:1px solid var(--line);background:rgba(6,10,16,.86);backdrop-filter:blur(20px);min-height:100vh;padding:23px 15px;display:flex;flex-direction:column;position:sticky;top:0;height:100vh;z-index:5}.side-brand{padding:0 8px 25px;border-bottom:1px solid var(--line)}.side-nav{display:flex;flex-direction:column;gap:6px;margin-top:22px}.nav-btn{display:flex;align-items:center;gap:12px;text-align:left;width:100%;padding:12px 13px;border-radius:11px;border:1px solid transparent;background:transparent;color:#9aabbe;font-size:12px;font-weight:700;letter-spacing:.02em}.nav-btn .nav-ico{width:20px;height:20px;display:grid;place-items:center;color:#7799b8;font-size:15px}.nav-btn:hover{background:rgba(40,167,255,.06);color:white}.nav-btn.active{background:linear-gradient(90deg,rgba(40,167,255,.14),rgba(40,167,255,.025));border-color:rgba(40,167,255,.17);color:white}.nav-btn.active .nav-ico{color:var(--blue)}.side-bottom{margin-top:auto;border-top:1px solid var(--line);padding:16px 7px 0}.owner-chip{display:flex;align-items:center;gap:10px}.owner-avatar{width:34px;height:34px;display:grid;place-items:center;background:rgba(227,38,54,.16);border:1px solid rgba(227,38,54,.3);border-radius:50%;font-weight:900;color:#ff7582;font-size:11px}.main{min-width:0;padding:22px 26px 40px;max-width:1700px;width:100%;margin:0 auto}.topbar{display:flex;align-items:center;justify-content:space-between;gap:18px;margin-bottom:23px}.eyebrow{font-size:10px;text-transform:uppercase;letter-spacing:.2em;color:var(--blue);font-weight:900}.page-title{font-size:23px;font-weight:850;letter-spacing:-.03em;margin:5px 0 0}.top-actions{display:flex;align-items:center;gap:9px;flex-wrap:wrap}.status-pill{display:flex;align-items:center;gap:8px;border:1px solid var(--line);border-radius:100px;padding:8px 12px;background:rgba(9,17,27,.75);font-size:10px;font-weight:900;letter-spacing:.1em;color:#aab8c8;text-transform:uppercase}.status-dot{width:7px;height:7px;background:#687586;border-radius:50%;box-shadow:0 0 0 4px rgba(104,117,134,.12)}.status-dot.online{background:var(--green);box-shadow:0 0 0 4px rgba(66,220,155,.12),0 0 13px rgba(66,220,155,.8);animation:pulse 1.8s infinite}.status-dot.offline{background:var(--red);box-shadow:0 0 0 4px rgba(227,38,54,.11)}@keyframes pulse{50%{box-shadow:0 0 0 7px rgba(66,220,155,0),0 0 20px rgba(66,220,155,.9)}}.content{min-height:65vh}.grid{display:grid;gap:15px}.stats-grid{grid-template-columns:repeat(4,minmax(0,1fr));margin-bottom:16px}.panel{background:linear-gradient(145deg,rgba(15,24,36,.93),rgba(8,14,22,.96));border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--shadow);min-width:0}.stat-card{padding:17px 18px;position:relative;overflow:hidden}.stat-card:after{content:"";position:absolute;right:-30px;top:-50px;width:110px;height:110px;border-radius:50%;background:rgba(40,167,255,.05);filter:blur(2px)}.stat-label{font-size:10px;color:#8da1b7;text-transform:uppercase;letter-spacing:.14em;font-weight:850}.stat-number{font-size:29px;font-weight:900;letter-spacing:-.05em;margin-top:10px}.stat-foot{font-size:10px;color:#73869b;margin-top:3px}.hero{position:relative;min-height:360px;overflow:hidden;padding:24px;display:grid;grid-template-columns:1.1fr .9fr;align-items:center;background:radial-gradient(ellipse at 70% 50%,rgba(20,104,157,.2),transparent 49%),linear-gradient(130deg,#0b1521,#070b12 70%)}.hero-copy{position:relative;z-index:2;max-width:560px}.hero h2{font-size:clamp(30px,4.7vw,56px);letter-spacing:-.065em;line-height:.99;margin:15px 0}.hero h2 span{color:var(--blue);text-shadow:0 0 30px rgba(40,167,255,.35)}.hero p{color:#91a3b7;font-size:13px;line-height:1.65;max-width:480px}.hero-orbit{position:relative;min-height:320px;display:grid;place-items:center}.globe{width:220px;height:220px;border-radius:50%;border:1px solid rgba(107,188,238,.2);box-shadow:inset 0 0 40px rgba(40,167,255,.08),0 0 75px rgba(40,167,255,.12);position:relative;animation:float 7s ease-in-out infinite}.globe:before,.globe:after{content:"";position:absolute;inset:13px;border:1px solid rgba(40,167,255,.19);border-radius:50%;transform:rotateX(68deg)}.globe:after{transform:rotateY(68deg)}.globe canvas{width:100%;height:100%;position:absolute;inset:0}.orbit-ring{position:absolute;width:295px;height:110px;border:1px solid rgba(40,167,255,.23);border-radius:50%;transform:rotate(-25deg);animation:orbit 14s linear infinite}.orbit-ring.two{width:310px;height:135px;transform:rotate(58deg);border-color:rgba(227,38,54,.18);animation-direction:reverse}.orbit-tag{position:absolute;padding:7px 10px;background:rgba(5,13,21,.82);border:1px solid rgba(40,167,255,.28);border-radius:8px;color:#c4eaff;font-size:9px;font-weight:900;letter-spacing:.11em;box-shadow:0 0 22px rgba(40,167,255,.1);animation:float 5s ease-in-out infinite}.orbit-tag.redtag{border-color:rgba(227,38,54,.35);color:#ff929b}.tag-a{top:30px;right:12%}.tag-b{bottom:44px;left:4%;animation-delay:-2s}.tag-c{top:50%;right:0;animation-delay:-3s}@keyframes float{50%{transform:translateY(-9px)}}@keyframes orbit{to{transform:rotate(335deg)}}.connected-glow .globe{border-color:rgba(66,220,155,.48);box-shadow:inset 0 0 50px rgba(66,220,155,.11),0 0 90px rgba(66,220,155,.15)}.hero-actions{display:flex;gap:10px;flex-wrap:wrap;margin-top:22px}.section-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:22px 0 13px}.section-title{font-size:11px;letter-spacing:.17em;font-weight:900;text-transform:uppercase}.section-note{color:var(--muted);font-size:11px}.two-col{grid-template-columns:1.15fr .85fr}.panel-pad{padding:19px}.panel-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:15px}.panel-title{font-size:13px;font-weight:850}.connection-body{display:flex;align-items:center;gap:18px;flex-wrap:wrap}.connection-emblem{width:66px;height:66px;border-radius:50%;border:1px solid var(--line);display:grid;place-items:center;color:var(--muted);font-size:25px;background:rgba(0,0,0,.16)}.connection-emblem.online{color:var(--green);border-color:rgba(66,220,155,.4);box-shadow:0 0 26px rgba(66,220,155,.11)}.qr-img{width:210px;height:210px;background:white;border-radius:14px;padding:9px;display:block}.qr-wrap{display:flex;flex-direction:column;align-items:center;gap:10px;padding:18px;background:rgba(1,5,10,.45);border:1px dashed rgba(112,159,203,.22);border-radius:15px}.qr-placeholder{width:210px;height:210px;border-radius:14px;border:1px dashed rgba(112,159,203,.3);display:grid;place-items:center;color:#71859b;text-align:center;font-size:11px;padding:20px}.chat-list{display:flex;flex-direction:column;gap:8px}.chat-row{display:flex;align-items:center;gap:11px;padding:11px;border:1px solid transparent;border-radius:12px;background:rgba(255,255,255,.018);cursor:pointer}.chat-row:hover{border-color:rgba(40,167,255,.22);background:rgba(40,167,255,.045)}.chat-avatar{width:36px;height:36px;border-radius:11px;background:linear-gradient(145deg,rgba(40,167,255,.19),rgba(227,38,54,.13));display:grid;place-items:center;color:#a9dfff;font-size:11px;font-weight:900;flex:none}.chat-row-main{min-width:0;flex:1}.chat-name{font-size:12px;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.chat-meta{font-size:10px;color:var(--muted);margin-top:4px}.tag{font-size:9px;text-transform:uppercase;letter-spacing:.1em;font-weight:900;padding:5px 7px;border-radius:6px;border:1px solid var(--line);color:#9caec1}.tag.green{color:var(--green);border-color:rgba(66,220,155,.23)}.tag.red{color:#ff7c87;border-color:rgba(227,38,54,.23)}.tag.blue{color:var(--blue);border-color:rgba(40,167,255,.23)}.empty{padding:30px 15px;text-align:center;color:#71849a;font-size:12px;border:1px dashed var(--line);border-radius:13px}.tool-row{display:flex;gap:9px;flex-wrap:wrap}.toggle-row{display:flex;align-items:center;justify-content:space-between;gap:15px;padding:13px 0;border-bottom:1px solid var(--line)}.toggle-row:last-child{border-bottom:0}.toggle-label{font-size:12px;font-weight:750}.toggle-help{font-size:10px;color:var(--muted);margin-top:4px;line-height:1.45}.switch{position:relative;width:43px;height:24px;flex:none}.switch input{opacity:0;width:0;height:0}.slider{position:absolute;inset:0;border-radius:30px;background:#263446;transition:.2s;border:1px solid rgba(255,255,255,.08)}.slider:before{content:"";position:absolute;width:16px;height:16px;left:3px;top:3px;background:#93a2b4;border-radius:50%;transition:.2s}.switch input:checked+.slider{background:#0d614b;border-color:rgba(66,220,155,.4)}.switch input:checked+.slider:before{transform:translateX(19px);background:#8affcb}.table-wrap{overflow:auto}.data-table{width:100%;border-collapse:collapse;min-width:560px}.data-table th{text-align:left;font-size:9px;text-transform:uppercase;letter-spacing:.14em;color:#72869d;padding:11px;border-bottom:1px solid var(--line)}.data-table td{padding:12px 11px;border-bottom:1px solid rgba(130,170,210,.08);font-size:11px;color:#c7d3e0;vertical-align:middle}.data-table tr:last-child td{border-bottom:0}.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}.log-level{font-size:9px;font-weight:900;letter-spacing:.08em;text-transform:uppercase;color:var(--blue)}.log-level.error{color:#ff7b86}.log-level.success{color:var(--green)}.log-level.warning{color:#ffbd66}.chat-layout{display:grid;grid-template-columns:minmax(220px,.75fr) minmax(0,1.45fr);gap:14px;min-height:560px}.chat-picker{padding:13px;max-height:680px;overflow:auto}.chat-thread{display:flex;flex-direction:column;min-height:560px}.thread-head{padding:15px;border-bottom:1px solid var(--line);display:flex;align-items:center;justify-content:space-between;gap:10px}.thread-messages{padding:15px;flex:1;overflow:auto;display:flex;flex-direction:column;gap:10px;max-height:520px}.bubble{max-width:min(82%,620px);padding:10px 12px;border-radius:13px;font-size:12px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere}.bubble.in{align-self:flex-start;background:#111d2b;border:1px solid rgba(105,147,190,.15);border-top-left-radius:4px}.bubble.out{align-self:flex-end;background:rgba(15,89,136,.28);border:1px solid rgba(40,167,255,.2);border-top-right-radius:4px}.bubble-time{font-size:9px;color:#8194a8;margin-top:6px}.thread-compose{padding:12px;border-top:1px solid var(--line);display:flex;gap:8px}.thread-compose textarea{flex:1;resize:vertical;min-height:44px;max-height:110px;background:#080e16;border:1px solid var(--line);border-radius:10px;padding:11px;color:var(--text);outline:none}.teach-list{display:flex;flex-direction:column;gap:9px;margin-top:17px}.teach-item{padding:14px;border:1px solid var(--line);border-radius:12px;background:rgba(0,0,0,.12)}.teach-q{font-size:12px;font-weight:850}.teach-a{font-size:11px;color:#9cabbc;white-space:pre-wrap;line-height:1.5;margin-top:7px}.teach-tools{display:flex;justify-content:flex-end;margin-top:10px}.form-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:13px}.notice{padding:12px 14px;border:1px solid rgba(40,167,255,.18);background:rgba(40,167,255,.055);border-radius:12px;font-size:11px;color:#a8c6df;line-height:1.55}.notice.warn{border-color:rgba(227,38,54,.25);background:rgba(227,38,54,.06);color:#e2b1b7}.toast{position:fixed;bottom:20px;right:20px;z-index:20;background:#0e1a28;border:1px solid rgba(40,167,255,.35);color:#e9f6ff;padding:12px 15px;border-radius:12px;box-shadow:var(--shadow);font-size:12px;max-width:min(360px,90vw);opacity:0;transform:translateY(10px);pointer-events:none;transition:.22s}.toast.show{opacity:1;transform:translateY(0)}.mobile-menu{display:none}.mobile-brand{display:none}.bottom-nav{display:none}.divider{height:1px;background:var(--line);margin:17px 0}.metric-line{display:flex;align-items:center;justify-content:space-between;font-size:11px;color:#9aaabe;padding:8px 0;border-bottom:1px solid rgba(130,170,210,.07)}.metric-line strong{color:#eaf4ff}.pill-row{display:flex;gap:6px;flex-wrap:wrap}.checkbox-line{display:flex;align-items:center;gap:10px;padding:11px 0;border-bottom:1px solid rgba(130,170,210,.08)}.checkbox-line input{accent-color:var(--blue);width:15px;height:15px}.checkbox-line .chat-info{flex:1;min-width:0}.checkbox-line .chat-info b{display:block;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.checkbox-line .chat-info small{display:block;color:var(--muted);font-size:9px;margin-top:3px}.search{max-width:340px}.search input{width:100%;background:#080e16;border:1px solid var(--line);padding:10px 12px;border-radius:10px;color:var(--text);outline:none;font-size:11px}
@media(max-width:1050px){#app{grid-template-columns:210px minmax(0,1fr)}.main{padding:19px}.hero{grid-template-columns:1fr .8fr}.globe{width:190px;height:190px}.orbit-ring{width:260px}.stats-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:760px){#app{display:block}.sidebar{position:fixed;left:-260px;top:0;width:245px;transition:left .22s;box-shadow:var(--shadow)}.sidebar.open{left:0}.main{padding:15px 13px 86px}.topbar{margin-bottom:16px;align-items:flex-start}.topbar .page-title{font-size:19px}.top-actions{justify-content:flex-end}.top-actions .status-pill{display:none}.mobile-menu{display:inline-flex}.hero{grid-template-columns:1fr;min-height:470px;padding:20px}.hero-copy{z-index:3}.hero-orbit{position:absolute;right:-20px;bottom:0;width:100%;height:280px;opacity:.7}.globe{width:170px;height:170px}.orbit-ring{width:240px}.hero p{max-width:95%}.stats-grid{gap:9px}.stat-card{padding:14px}.stat-number{font-size:24px}.two-col{grid-template-columns:1fr}.chat-layout{grid-template-columns:1fr;min-height:0}.chat-picker{max-height:220px}.chat-thread{min-height:460px}.thread-messages{max-height:370px}.form-grid{grid-template-columns:1fr}.bottom-nav{position:fixed;bottom:0;left:0;right:0;z-index:8;display:flex;justify-content:space-around;gap:2px;padding:8px 5px calc(8px + env(safe-area-inset-bottom));background:rgba(5,9,15,.96);border-top:1px solid var(--line);backdrop-filter:blur(15px)}.bottom-nav button{border:0;background:transparent;color:#7f91a6;font-size:9px;font-weight:800;padding:5px;display:flex;flex-direction:column;align-items:center;gap:4px}.bottom-nav button.active{color:var(--blue)}.bottom-nav span{font-size:15px}.connection-body{align-items:flex-start}.qr-img,.qr-placeholder{width:190px;height:190px}.section-head{margin-top:17px}.mobile-brand{display:flex;align-items:center;gap:8px}.mobile-brand .mark{width:34px;height:34px}.top-left{display:flex;align-items:center;gap:9px}}
@media(prefers-reduced-motion:reduce){*,*:before,*:after{animation-duration:.001ms!important;animation-iteration-count:1!important;scroll-behavior:auto!important}}
</style>
<style>
/* MJK ASSISTANT 1.1 — premium planetary control-room polish */
.hero{isolation:isolate}
.hero-orbit{min-height:350px;perspective:900px;overflow:visible;contain:layout paint}
.globe{width:210px;height:210px;border-radius:50%;overflow:hidden;border-color:rgba(115,205,255,.36);background:radial-gradient(circle at 33% 28%,rgba(110,205,255,.24),rgba(18,61,96,.14) 36%,rgba(2,8,16,.94) 72%);box-shadow:inset -24px -20px 46px rgba(0,0,0,.76),inset 10px 8px 28px rgba(112,211,255,.18),0 0 45px rgba(31,153,226,.22),0 0 115px rgba(31,153,226,.12);z-index:2}
.globe:before{inset:7px;border-color:rgba(100,195,255,.16);transform:rotateX(72deg)}
.globe:after{inset:7px;border-color:rgba(100,195,255,.12);transform:rotateY(72deg)}
.globe canvas{z-index:1}
.orbit-ring,.orbit-ring.two{display:none}
.orbit-aura{position:absolute;width:290px;height:290px;border-radius:50%;background:radial-gradient(circle,rgba(31,152,230,.12),rgba(31,152,230,.035) 45%,transparent 70%);filter:blur(9px);animation:auraPulse 5s ease-in-out infinite}
.orbit-track{position:absolute;left:50%;top:50%;width:340px;height:142px;margin-left:-170px;margin-top:-71px;border:1px solid rgba(87,189,246,.45);border-radius:50%;transform-style:preserve-3d;pointer-events:none;z-index:3;box-shadow:0 0 17px rgba(40,167,255,.08),inset 0 0 15px rgba(40,167,255,.04)}
.orbit-track:after{content:"";position:absolute;inset:8px;border:1px solid rgba(110,202,249,.12);border-radius:50%}
.orbit-track-one{animation:planetOrbitOne 18s linear infinite}
.orbit-track-two{width:370px;height:112px;margin-left:-185px;margin-top:-56px;border-color:rgba(227,65,82,.4);animation:planetOrbitTwo 24s linear infinite}
.orbit-track-three{width:300px;height:178px;margin-left:-150px;margin-top:-89px;border-color:rgba(91,219,183,.27);animation:planetOrbitThree 30s linear infinite}
.orbit-label{position:absolute;left:50%;top:-11px;transform:translateX(-50%);display:block;white-space:nowrap;padding:6px 10px;border-radius:7px;background:rgba(4,12,20,.94);border:1px solid rgba(91,191,246,.36);color:#d6f1ff;font-size:9px;font-weight:900;letter-spacing:.14em;box-shadow:0 0 17px rgba(40,167,255,.18);backdrop-filter:blur(8px)}
.orbit-track-two .orbit-label{top:auto;bottom:-11px;border-color:rgba(227,65,82,.36);color:#ffb1ba;box-shadow:0 0 17px rgba(227,65,82,.11)}
.orbit-track-three .orbit-label{top:50%;left:-14px;transform:translateY(-50%);border-color:rgba(66,220,155,.3);color:#b6ffe0}
@keyframes planetOrbitOne{from{transform:rotateX(68deg) rotateZ(-22deg)}to{transform:rotateX(68deg) rotateZ(338deg)}}
@keyframes planetOrbitTwo{from{transform:rotateX(76deg) rotateZ(42deg)}to{transform:rotateX(76deg) rotateZ(-318deg)}}
@keyframes planetOrbitThree{from{transform:rotateY(64deg) rotateZ(5deg)}to{transform:rotateY(64deg) rotateZ(365deg)}}
@keyframes auraPulse{50%{opacity:.55;transform:scale(1.09)}}
.connected-glow .orbit-track{border-color:rgba(66,220,155,.5);box-shadow:0 0 23px rgba(66,220,155,.14)}
.connected-glow .globe{border-color:rgba(66,220,155,.65)}
.log-details{display:block;color:#8298ad;font-size:10px;line-height:1.5;margin-top:4px;max-width:720px;white-space:pre-wrap;overflow-wrap:anywhere}
.log-tools{display:flex;gap:9px;flex-wrap:wrap;margin-bottom:12px}
.log-tools input,.log-tools select{background:#080e16;border:1px solid rgba(125,165,204,.2);border-radius:10px;padding:10px 12px;color:var(--text);min-width:0}
.log-tools input{flex:1}
.log-live{font-size:9px;letter-spacing:.12em;color:var(--green);font-weight:900;white-space:nowrap}
.connection-error{width:100%;padding:10px 12px;border:1px solid rgba(227,65,82,.25);border-radius:10px;background:rgba(227,65,82,.07);color:#ff9ca5;font-size:11px;line-height:1.5;overflow-wrap:anywhere}
.connection-note{font-size:11px;color:#8da1b7;line-height:1.55}
.content>.panel,.content>.grid{animation:contentEnter .28s ease both}
@keyframes contentEnter{from{opacity:0;transform:translateY(7px)}to{opacity:1;transform:translateY(0)}}
@media(max-width:1050px){.hero-orbit{min-height:310px}.orbit-track{width:300px;margin-left:-150px}.orbit-track-two{width:325px;margin-left:-162px}.orbit-track-three{width:270px;margin-left:-135px}}
@media(max-width:760px){.hero-orbit{height:270px;min-height:270px;right:0;bottom:0;opacity:.82}.globe{width:158px;height:158px}.orbit-track{width:248px;height:105px;margin-left:-124px;margin-top:-52px}.orbit-track-two{width:270px;height:90px;margin-left:-135px;margin-top:-45px}.orbit-track-three{width:220px;height:135px;margin-left:-110px;margin-top:-67px}.orbit-label{font-size:7px;padding:5px 7px}.log-tools input{flex-basis:100%}}
@media(prefers-reduced-motion:reduce){.orbit-track,.orbit-aura,.content>.panel,.content>.grid{animation:none!important}}
.content>.panel,.content>.grid{animation:contentEnter .16s ease both}
@keyframes contentEnter{from{opacity:0;transform:translate3d(0,4px,0)}to{opacity:1;transform:translate3d(0,0,0)}}
.tag,.pill-row .tag{white-space:nowrap;flex-shrink:0}
.field select,.log-tools select{appearance:none;-webkit-appearance:none;padding-right:38px;background-repeat:no-repeat;background-position:right 13px center;background-size:12px;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%2393a9bf' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E")}
.field select:focus,.log-tools select:focus{outline:2px solid rgba(40,167,255,.65);outline-offset:2px}
.toast{color:#f6fbff;background:#12283a;border:1px solid rgba(117,210,255,.55);box-shadow:0 14px 40px rgba(0,0,0,.55),0 0 20px rgba(40,167,255,.15);font-weight:750}
@media(prefers-reduced-motion:reduce){.content>.panel,.content>.grid{animation:none!important}}
</style>
</head>
<body>
<canvas id="ambient"></canvas>
<div id="login">
  <div class="login-card">
    <div class="brand-mark"><div class="mark">M</div><div><div class="brand-name">MJK ASSISTANT</div><div class="brand-sub">PRIVATE CONTROL ROOM</div></div></div>
    <div class="login-title">Command access<span style="color:var(--blue)">.</span></div>
    <div class="muted small">Secure dashboard sign-in. Your WhatsApp session and AI controls are protected behind this login.</div>
    <div class="field"><label>Dashboard password</label><input id="loginPassword" type="password" autocomplete="current-password" placeholder="Enter your private password"></div>
    <button class="btn full" id="loginButton">Unlock dashboard</button>
    <div class="error" id="loginError"></div>
    <div class="divider"></div><div class="small muted">MJK / JUNIOR · HARARE · PRIVATE INSTANCE</div>
  </div>
</div>
<div id="app" class="hidden">
  <aside class="sidebar" id="sidebar">
    <div class="side-brand"><div class="brand-mark"><div class="mark">M</div><div><div class="brand-name">MJK ASSISTANT</div><div class="brand-sub">AI CONTROL SYSTEM</div></div></div></div>
    <nav class="side-nav" id="sideNav">
      <button class="nav-btn active" data-page="dashboard"><span class="nav-ico">◈</span>Dashboard</button>
      <button class="nav-btn" data-page="chats"><span class="nav-ico">▤</span>Live Chats</button>
      <button class="nav-btn" data-page="teach"><span class="nav-ico">＋</span>Teach Bot</button>
      <button class="nav-btn" data-page="controls"><span class="nav-ico">⌘</span>Chats Control</button>
      <button class="nav-btn" data-page="settings"><span class="nav-ico">⚙</span>Settings</button>
      <button class="nav-btn" data-page="logs"><span class="nav-ico">≡</span>System Logs</button>
      <button class="nav-btn" data-page="stats"><span class="nav-ico">▥</span>Statistics</button>
    </nav>
    <div class="side-bottom"><div class="owner-chip"><div class="owner-avatar">MJK</div><div><div style="font-size:11px;font-weight:850">Junior / Owner</div><div class="small muted">Administrator</div></div></div><button class="nav-btn" id="logoutButton" style="margin-top:13px;padding-left:8px"><span class="nav-ico" aria-hidden="true"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="10" width="16" height="11" rx="2"></rect><path d="M8 10V7a4 4 0 0 1 8 0v3"></path></svg></span>Lock dashboard</button></div>
  </aside>
  <main class="main">
    <header class="topbar">
      <div class="top-left"><button class="btn ghost mobile-menu" id="menuButton">MENU</button><div><div class="eyebrow">MJK / PRIVATE AI SYSTEM</div><div class="page-title" id="pageTitle">Command dashboard</div></div></div>
      <div class="top-actions"><div class="status-pill"><i class="status-dot" id="topDot"></i><span id="topStatus">DISCONNECTED</span></div><button class="btn ghost" id="topBotToggle">BOT ON</button><button class="btn" id="topConnect">CONNECT</button></div>
    </header>
    <section class="content" id="content"></section>
  </main>
  <nav class="bottom-nav" id="bottomNav"><button class="active" data-page="dashboard"><span>◈</span>Home</button><button data-page="chats"><span>▤</span>Chats</button><button data-page="teach"><span>＋</span>Teach</button><button data-page="controls"><span>⌘</span>Controls</button><button data-page="settings"><span>⚙</span>Settings</button></nav>
</div>
<div class="toast" id="toast" role="status" aria-live="polite"></div>
<script>
(function(){
'use strict';
// Server configuration must be explicitly serialized into the browser scope.
// These values are intentionally data-only JSON, never executable fragments.
var DEFAULT_COUNTRY_CODE = ${JSON.stringify(DEFAULT_COUNTRY_CODE)};
var GEMINI_MODEL = ${JSON.stringify(GEMINI_MODEL)};
var GEMINI_FALLBACK_MODEL = ${JSON.stringify(GEMINI_FALLBACK_MODEL)};
var $=function(id){return document.getElementById(id)};
var currentPage='dashboard',overview=null,chatList=[],selectedChat='',toastTimer=null,eventSource=null,allowSound=false,ambientFrame=0,ambientConnected=false,logCache=[],pendingRoute='',botToggleBusy=false,pageRenderSequence=0;
var pageRoutes={dashboard:'/dashboard',chats:'/chats',teach:'/teach',controls:'/controls',settings:'/settings',logs:'/logs',stats:'/statistics'};
function pageFromPath(pathname){return Object.keys(pageRoutes).find(function(p){return pageRoutes[p]===pathname})||'dashboard'}
function pathForPage(page){return pageRoutes[page]||pageRoutes.dashboard}
var pageTitles={dashboard:'Command dashboard',chats:'Live conversations',teach:'Teach the brain',controls:'Chat access control',settings:'System settings',logs:'System logs',stats:'Performance analytics'};
function esc(value){return String(value==null?'':value).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function prettyDate(value){if(!value)return '—';var d=new Date(value);if(isNaN(d.getTime()))return '—';return d.toLocaleString('en-GB',{timeZone:(overview&&overview.timezone)||'Africa/Harare',day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false})}
function duration(seconds){seconds=Math.max(0,Number(seconds)||0);var d=Math.floor(seconds/86400),h=Math.floor(seconds%86400/3600),m=Math.floor(seconds%3600/60);return (d?d+'d ':'')+h+'h '+m+'m'}
function toast(message){var node=$('toast');node.textContent=message;node.classList.add('show');clearTimeout(toastTimer);toastTimer=setTimeout(function(){node.classList.remove('show')},3200)}
async function api(url,options){options=options||{};options.credentials='same-origin';options.headers=Object.assign({'Content-Type':'application/json'},options.headers||{});var response=await fetch(url,options);var data={};try{data=await response.json()}catch(_){}if(response.status===401){showLogin();throw new Error('Dashboard session expired. Sign in again.')}if(!response.ok||data.ok===false)throw new Error(data.error||('Request failed: '+response.status));return data}
function showLogin(){if(location.pathname!=='/login'){pendingRoute=location.pathname;history.replaceState({page:'login'},'','/login')} $('app').classList.add('hidden');$('login').classList.remove('hidden');if(eventSource){eventSource.close();eventSource=null}}
function renderPageError(error){
 var app=$('app'),content=$('content');
 if(!app||app.classList.contains('hidden')||!content)return;
 var message=error&&error.message?String(error.message):'An unexpected error stopped this page from loading.';
 content.innerHTML='<div class="panel panel-pad page-error" role="alert"><div class="panel-title">This page could not be opened</div><p class="small muted" style="margin:12px 0 16px;line-height:1.6">'+esc(message)+'</p><button class="btn" id="retryPageRender" type="button">RETRY</button></div>';
 var retry=$('retryPageRender');
 if(retry)retry.addEventListener('click',async function(){
  retry.disabled=true;retry.textContent='RELOADING…';
  var data=await refreshOverview(false);
  if(!data){renderPageError(new Error('The dashboard data request failed. Check your connection and retry.'));return}
  await renderPage();
 });
}
async function showApp(){
 if(location.pathname==='/login'||location.pathname==='/'){
  var target=pendingRoute||pathForPage(currentPage);pendingRoute='';
  history.replaceState({page:pageFromPath(target)},'',target);
 }
 currentPage=pageFromPath(location.pathname);
 $('login').classList.add('hidden');$('app').classList.remove('hidden');
 $('content').innerHTML='<div class="empty">Opening your private control room…</div>';
 try{
  connectEvents();
  var loaded=await refreshOverview(false);
  if(!loaded)throw new Error('The dashboard data could not be loaded. Tap Retry to try again.');
  await renderPage();
 }catch(error){renderPageError(error)}
}
async function checkAuth(){
 if(location.pathname!=='/login'&&location.pathname!=='/')currentPage=pageFromPath(location.pathname);
 try{
  var result=await api('/api/auth/check',{method:'GET',headers:{}});
  if(result&&result.authenticated){if(location.pathname==='/login')currentPage='dashboard';await showApp()}
  else showLogin();
 }catch(_){showLogin()}
}
$('loginButton').addEventListener('click',login);$('loginPassword').addEventListener('keydown',function(e){if(e.key==='Enter')login()});
async function login(){var password=$('loginPassword').value; $('loginError').textContent='';try{await api('/api/auth/login',{method:'POST',body:JSON.stringify({password:password})});$('loginPassword').value='';await showApp()}catch(error){$('loginError').textContent=error.message}}
$('logoutButton').addEventListener('click',async function(){try{await api('/api/auth/logout',{method:'POST',body:'{}'})}catch(_){}showLogin()});
$('menuButton').addEventListener('click',function(){$('sidebar').classList.toggle('open')});
function setPage(page){currentPage=page;var target=pathForPage(page);if(location.pathname!==target)history.pushState({page:page},'',target);$('pageTitle').textContent=pageTitles[page]||'MJK Assistant';document.querySelectorAll('[data-page]').forEach(function(button){button.classList.toggle('active',button.getAttribute('data-page')===page)});$('sidebar').classList.remove('open');renderPage()}
window.addEventListener('popstate',function(){if(location.pathname==='/login'){checkAuth();return}currentPage=pageFromPath(location.pathname);if(!$('app').classList.contains('hidden')){$('pageTitle').textContent=pageTitles[currentPage]||'MJK Assistant';renderPage()}else checkAuth()});
document.addEventListener('click',function(event){var nav=event.target.closest('[data-page]');if(nav){setPage(nav.getAttribute('data-page'))}});
$('topConnect').addEventListener('click',function(){setPage('dashboard');connectWhatsApp()});
$('topBotToggle').addEventListener('click',toggleBot);
function runBackground(task){Promise.resolve().then(task).catch(function(error){console.warn('[MJK] Background dashboard update failed:',error);if($('app')&&!$('app').classList.contains('hidden')&&$('content')&&/Opening|Loading/.test($('content').innerText||''))renderPageError(error);else toast(error.message||'A background update failed.')})}
function connectEvents(){if(eventSource)return;eventSource=new EventSource('/api/events');eventSource.addEventListener('state',function(){runBackground(async function(){await refreshOverview(currentPage==='dashboard'||currentPage==='stats')})});eventSource.addEventListener('incoming',function(event){var data={};try{data=JSON.parse(event.data||'{}')}catch(_){}toast('New message: '+(data.name||'contact'));notifyNewMessage(data);if(currentPage==='chats')runBackground(async function(){await loadChats();renderChatPicker();if(selectedChat&&selectedChat===data.chatId)await loadThread(selectedChat)});else if(currentPage==='dashboard'||currentPage==='stats')runBackground(function(){return refreshOverview(true)})});eventSource.addEventListener('reply',function(){if(currentPage==='chats')runBackground(function(){return loadThread(selectedChat)})});eventSource.addEventListener('send-status',function(event){var data={};try{data=JSON.parse(event.data||'{}')}catch(_){}if(data.status==='accepted'){if(currentPage==='chats'&&data.chatId===selectedChat)runBackground(function(){return loadThread(selectedChat)});toast('WhatsApp accepted the manual message.')}else if(data.status==='failed'&&(!data.chatId||data.chatId===selectedChat)){toast('WhatsApp send failed: '+(data.error||'Check System Logs.'))}});eventSource.addEventListener('knowledge',function(){if(currentPage==='teach')runBackground(loadKnowledge)});eventSource.addEventListener('log',function(){if(currentPage==='logs')runBackground(loadLogs)});eventSource.addEventListener('logs-cleared',function(){logCache=[];if(currentPage==='logs')runBackground(loadLogs)});eventSource.onerror=function(){/* EventSource retries automatically. */};}
function notifyNewMessage(data){if(overview&&overview.settings&&overview.settings.notificationsEnabled&&allowSound){try{var AC=window.AudioContext||window.webkitAudioContext;if(AC){var ctx=new AC(),osc=ctx.createOscillator(),gain=ctx.createGain();osc.frequency.value=780;gain.gain.value=.035;osc.connect(gain);gain.connect(ctx.destination);osc.start();osc.stop(ctx.currentTime+.09);osc.onended=function(){ctx.close()}}}catch(_){}}if(overview&&overview.settings&&overview.settings.notificationsEnabled&&'Notification'in window&&Notification.permission==='granted'&&document.hidden){new Notification('MJK Assistant — new message',{body:(data.name||'A contact')+' sent a message.'})}}
function normalizeOverview(data){
 if(!data||typeof data!=='object'||Array.isArray(data))throw new Error('The overview API returned an invalid response.');
 return Object.assign({},data,{
  settings:Object.assign({botEnabled:false,replyInGroups:false,allowChats:[],excludeChats:[],ownerNumber:'',replySpeed:'standard',dailyDigestEnabled:false,dailyDigestHour:19,notificationsEnabled:false,geminiConfigured:false},data.settings&&typeof data.settings==='object'?data.settings:{}),
  whatsapp:Object.assign({status:'disconnected',connected:false,qr:'',qrExpired:false,qrRefreshPending:false,readyPending:false,pairingCode:'',pairingPhone:'',account:'',lastError:'',sessionSaved:false},data.whatsapp&&typeof data.whatsapp==='object'?data.whatsapp:{}),
  metrics:Object.assign({totalMessages:0,totalReplies:0,totalHandovers:0,aiErrors:0,deliveryErrors:0,activeChats:0},data.metrics&&typeof data.metrics==='object'?data.metrics:{}),
  recentChats:Array.isArray(data.recentChats)?data.recentChats:[],
  daily:Object.assign({date:'',incoming:0,replies:0,byChat:{}},data.daily&&typeof data.daily==='object'?data.daily:{})
 });
}
async function refreshOverview(renderVisible){
 try{
  overview=normalizeOverview(await api('/api/overview',{method:'GET'}));
  updateHeader();
  if(renderVisible&&!$('app').classList.contains('hidden'))await renderPage();
  return overview;
 }catch(error){
  console.warn('[MJK] Overview refresh failed:',error);
  if(renderVisible)renderPageError(error);
  return null;
 }
}
function updateHeader(){if(!overview)return;var wa=overview.whatsapp||{},connected=wa.connected;ambientConnected=Boolean(connected);var status=String(wa.status||'DISCONNECTED').replace(/_/g,' ').toUpperCase();if(status==='AUTHENTICATED')status='FINALISING SYNC';$('topDot').className='status-dot '+(connected?'online':'offline');$('topStatus').textContent=connected?'CONNECTED':status;$('topConnect').textContent=connected?'CONNECTED':'CONNECT';$('topConnect').classList.toggle('green',connected);$('topBotToggle').textContent=botToggleBusy?'SAVING…':(overview.settings.botEnabled?'PAUSE BOT':'RESUME BOT');$('topBotToggle').disabled=botToggleBusy;$('topBotToggle').classList.toggle('red',Boolean(overview.settings.botEnabled));$('topBotToggle').classList.toggle('green',!overview.settings.botEnabled)}
async function connectWhatsApp(){try{setPage('dashboard');toast('Starting WhatsApp browser…');await api('/api/whatsapp/connect',{method:'POST',body:'{}'});await refreshOverview(true);toast('Connection process started. The QR will appear when WhatsApp Web provides it.')}catch(error){toast(error.message);await refreshOverview(true)}}
async function connectWhatsAppWithCode(){var field=$('pairPhone');var number=field?field.value.trim():'';if(!number){toast('Enter your WhatsApp number with country code first.');return}var switching=Boolean(overview&&overview.whatsapp&&overview.whatsapp.status==='qr');try{toast(switching?'Closing the QR session safely and switching to phone pairing…':'Requesting WhatsApp pairing code…');await api('/api/whatsapp/pair-code',{method:'POST',body:JSON.stringify({phoneNumber:number})});await refreshOverview(true);toast('Pairing request started. The first code will appear as soon as WhatsApp Web is ready.')}catch(error){toast(error.message);await refreshOverview(true)}}
var qrCountdownInterval=null;
function startQrCountdown(expiresAt,hasQr){if(qrCountdownInterval)clearInterval(qrCountdownInterval);var timerNode=$('qrTimer'),expiredNode=$('qrExpiredNotice'),imageNode=$('activeQrImage'),refreshButton=$('qrRefresh');if(!timerNode)return;if(!hasQr||!expiresAt){timerNode.textContent='';return}function tick(){var remaining=Math.max(0,Math.ceil((Number(expiresAt)-Date.now())/1000));if(remaining>0){timerNode.textContent='QR refresh window: '+remaining+'s remaining.'}else{timerNode.textContent='QR refresh requested. Keep this page open.';if(imageNode)imageNode.style.display='none';if(expiredNode)expiredNode.classList.remove('hidden');if(refreshButton){refreshButton.disabled=false;refreshButton.textContent='REQUEST FRESH QR NOW'}}}tick();qrCountdownInterval=setInterval(tick,1000)}
async function refreshWhatsAppQr(){var button=$('qrRefresh');if(button){button.disabled=true;button.textContent='REQUESTING FRESH QR…'}try{await api('/api/whatsapp/refresh-qr',{method:'POST',body:'{}'});toast('WhatsApp has been asked for a fresh QR.');await refreshOverview(true)}catch(error){toast(error.message);if(button){button.disabled=false;button.textContent='RETRY QR REFRESH'}}}
async function disconnectWhatsApp(){if(!confirm('Log out this WhatsApp Web session? You will need to scan a new QR code.'))return;try{await api('/api/whatsapp/disconnect',{method:'POST',body:'{}'});await refreshOverview();renderPage();toast('WhatsApp session logged out.')}catch(error){toast(error.message)}}
async function toggleBot(){if(botToggleBusy)return;if(!overview)await refreshOverview();var next=!(overview&&overview.settings&&overview.settings.botEnabled);botToggleBusy=true;updateHeader();var hero=$('heroBot');if(hero){hero.disabled=true;hero.textContent='SAVING…'}try{await api('/api/settings',{method:'PATCH',body:JSON.stringify({botEnabled:next})});await refreshOverview();toast(next?'Bot is active.':'Bot is paused globally.')}catch(error){await refreshOverview();toast('Bot setting was not changed: '+error.message)}finally{botToggleBusy=false;updateHeader();if(currentPage==='dashboard')renderDashboard()}}
function statCard(label,value,foot){return '<div class="panel stat-card"><div class="stat-label">'+esc(label)+'</div><div class="stat-number">'+esc(value)+'</div><div class="stat-foot">'+esc(foot)+'</div></div>'}
function renderDashboard(){var wa=overview?overview.whatsapp:{};var metrics=overview?overview.metrics:{};var settings=overview?overview.settings:{};var connected=Boolean(wa&&wa.connected);var rawStatus=wa&&wa.status?String(wa.status).replace(/_/g,' ').toUpperCase():'DISCONNECTED';var status=rawStatus==='AUTHENTICATED'?'FINALISING SYNC':rawStatus;var waBusy=connected||['STARTING','RECONNECTING','RECOVERING','QR','PAIRING CODE','FINALISING SYNC'].includes(status);var canSwitchToPairing=!connected&&(status==='QR'||!waBusy);var qrPlaceholder='A genuine QR code will appear here after WhatsApp Web starts.';if(connected)qrPlaceholder='This device is linked and the WhatsApp client is ready.';else if(wa&&wa.sessionSaved&&['STARTING','RECONNECTING','RECOVERING','FINALISING SYNC'].includes(status))qrPlaceholder='Restoring the saved WhatsApp login. A new QR is only needed if WhatsApp rejects that session.';else if(status==='STARTING')qrPlaceholder='Starting secure WhatsApp browser…';else if(status==='RECONNECTING')qrPlaceholder='Restoring the WhatsApp connection…';else if(status==='FINALISING SYNC')qrPlaceholder='WhatsApp has authenticated. Finishing secure chat synchronisation…';else if(status==='RECOVERING')qrPlaceholder='WhatsApp is linked. MJK is safely retrying message-listener initialisation…';else if(wa&&wa.qrExpired)qrPlaceholder='This QR is being refreshed. A new code will appear shortly.';else if(status==='ERROR'||status==='AUTH FAILURE')qrPlaceholder='Connection failed. Use reconnect below or inspect the diagnostic.';var qr=wa&&wa.qr?'<img id="activeQrImage" class="qr-img" alt="WhatsApp Web QR code" src="'+esc(wa.qr)+'">':'<div class="qr-placeholder">'+esc(qrPlaceholder)+'</div>';
$('content').innerHTML='<div class="grid stats-grid">'+statCard('Total messages',metrics.totalMessages||0,'Inbound messages received')+statCard('Replies sent',metrics.totalReplies||0,'AI and operator replies')+statCard('Active chats',metrics.activeChats||0,'Contacts active in 30 days')+statCard('System uptime',duration(overview?overview.uptimeSeconds:0),'Current server process')+'</div>'+
'<div class="panel hero '+(connected?'connected-glow':'')+'"><div class="hero-copy"><div class="eyebrow">PERSONAL AI / WHATSAPP BRIDGE</div><h2>Quiet control.<br><span>Sharp intelligence.</span></h2><p>MJK Assistant runs as a private AI sidekick, keeps conversation context, learns facts you teach it, and hands a chat back to you when a human is needed.</p><div class="pill-row"><span class="tag '+(connected?'green':'red')+'">'+esc(status)+'</span><span class="tag '+(settings.botEnabled?'green':'red')+'">'+(settings.botEnabled?'BOT ACTIVE':'BOT PAUSED')+'</span><span class="tag">GEMINI '+(settings.geminiConfigured?'READY':'NOT SET')+'</span></div><div class="hero-actions"><button class="btn '+(connected?'green':'')+'" id="heroConnect" '+(waBusy?'disabled':'')+'> '+(connected?'WHATSAPP CONNECTED':'CONNECT NUMBER')+'</button><button class="btn red" id="heroDisconnect" '+(connected?'':'disabled')+'>DISCONNECT</button><button class="btn ghost" id="heroBot" '+(botToggleBusy?'disabled':'')+'>'+(botToggleBusy?'SAVING…':(settings.botEnabled?'PAUSE BOT':'RESUME BOT'))+'</button></div></div><div class="hero-orbit"><div class="orbit-aura"></div><div class="orbit-track orbit-track-one"><span class="orbit-label">MEMORY CORE</span></div><div class="orbit-track orbit-track-two"><span class="orbit-label">'+(connected?'LIVE WHATSAPP LINK':'SECURE LINK READY')+'</span></div><div class="orbit-track orbit-track-three"><span class="orbit-label">KNOWLEDGE SYNC</span></div><div class="globe"><canvas id="globeCanvas"></canvas></div></div></div>'+
'<div class="section-head"><div class="section-title">Connection status</div><div class="section-note">Messaging runs independently while the hosting instance is awake.</div></div>'+
'<div class="grid two-col"><div class="panel panel-pad"><div class="panel-head"><div class="panel-title">WhatsApp bridge</div><span class="tag '+(connected?'green':(status==='STARTING'||status==='RECONNECTING'||status==='PAIRING CODE'||status==='FINALISING SYNC'||status==='RECOVERING'||status==='QR'?'blue':'red'))+'">'+esc(status)+'</span></div><div class="connection-body"><div class="connection-emblem '+(connected?'online':'')+'">◉</div><div style="flex:1;min-width:170px"><div style="font-size:15px;font-weight:850">'+(connected?'Account linked':(status==='STARTING'?'Starting browser…':(status==='RECONNECTING'?'Restoring connection…':(status==='FINALISING SYNC'?'Authentication complete · finishing setup…':(status==='RECOVERING'?'Repairing WhatsApp message listeners…':(status==='ERROR'||status==='AUTH FAILURE'?'Connection needs attention':'Waiting for connection'))))))+'</div><div class="small muted" style="margin-top:5px">'+(connected?'Account ending in '+esc(wa.account||'linked'):(wa.pairingCode?'Enter the displayed code in WhatsApp → Linked devices → Link with phone number instead.':'Use the QR method or enter your phone number below for a pairing code.'))+'</div><div class="small muted" style="margin-top:8px">Session profile: '+(wa.sessionSaved?'saved login found — restoring/available':'no saved login found')+'</div></div></div>'+(wa.lastError?'<div class="connection-error"><b>Last connection error</b><br>'+esc(wa.lastError)+'</div>':'')+'<div class="divider"></div><div class="connection-note">Your WhatsApp session is stored in the server data directory. A free Render instance can lose local files when it restarts or spins down.</div></div><div class="panel panel-pad"><div class="panel-head"><div class="panel-title">Device linking</div><span class="tag">WHATSAPP WEB</span></div><div class="qr-wrap">'+(wa.pairingCode?'<div style="padding:14px 10px;border:1px solid rgba(40,167,255,.32);border-radius:14px;background:rgba(16,58,91,.24);text-align:center;margin-bottom:12px"><div class="small muted">YOUR WHATSAPP LINKING CODE</div><div style="font-size:28px;font-weight:950;letter-spacing:.16em;margin:8px 0;color:#70caff">'+esc(wa.pairingCode)+'</div><div class="small muted">Enter this code in WhatsApp → Linked devices → Link with phone number instead.</div></div>':qr)+'<div id="qrTimer" class="small muted">QR is refreshed within 60 seconds if WhatsApp has not already rotated it.</div><div id="qrExpiredNotice" class="small muted hidden">This QR refresh window has ended. A fresh code is being requested.</div><div class="small muted">QR method: WhatsApp → Linked devices → Link a device. Scan the latest code. WhatsApp controls its token expiry; MJK requests a fresh code after 60 seconds without restarting Chrome.</div><button class="btn full" id="qrConnect" '+(waBusy?'disabled':'')+'>'+(connected?'CONNECTED':(status==='QR'?'SCAN CURRENT QR CODE':(status==='PAIRING CODE'?'PAIRING CODE ACTIVE':(status==='FINALISING SYNC'?'FINISHING SETUP…':(status==='RECOVERING'?'RECOVERING…':(status==='STARTING'?'STARTING…':(status==='RECONNECTING'?'RECONNECTING…':(status==='ERROR'||status==='AUTH FAILURE'||status==='DISCONNECTED'?'RECONNECT WHATSAPP':'GENERATE QR CODE'))))))))+'</button><button class="btn full ghost '+(status==='QR'?'':'hidden')+'" id="qrRefresh" type="button" '+(wa.qrRefreshPending?'disabled':'')+'>'+(wa.qrRefreshPending?'REQUESTING FRESH QR…':'REFRESH QR CODE')+'</button><div class="divider"></div><div class="field"><label for="pairPhone">Pair using your phone number</label><input id="pairPhone" type="tel" inputmode="numeric" autocomplete="tel" '+(canSwitchToPairing?'':'disabled')+' placeholder="'+esc(DEFAULT_COUNTRY_CODE)+'7XXXXXXXX" value="'+esc(wa.pairingPhone||'')+'"><div class="small muted">Use the full international number, including country code. No plus sign is needed. The first code is requested as soon as the WhatsApp page is ready.</div></div><button class="btn full ghost" id="pairConnect" '+(canSwitchToPairing?'':'disabled')+'>'+(status==='QR'?'SWITCH TO PHONE PAIRING':'GET PHONE PAIRING CODE')+'</button></div></div></div>'+
'<div class="section-head"><div class="section-title">Recent contacts</div><button class="btn ghost" id="goChats">OPEN LIVE CHATS</button></div><div class="panel panel-pad"><div id="recentChats" class="chat-list">'+recentChatsHtml()+'</div></div>';
$('heroConnect').addEventListener('click',connectWhatsApp);$('qrConnect').addEventListener('click',connectWhatsApp);$('pairConnect').addEventListener('click',connectWhatsAppWithCode);if($('qrRefresh'))$('qrRefresh').addEventListener('click',refreshWhatsAppQr);$('heroDisconnect').addEventListener('click',disconnectWhatsApp);$('heroBot').addEventListener('click',toggleBot);$('goChats').addEventListener('click',function(){setPage('chats')});startQrCountdown(wa&&wa.qrExpiresAt,Boolean(wa&&wa.qr));drawGlobe(connected);}
function initAmbient(){var canvas=$('ambient');if(!canvas||canvas.getAttribute('data-ready')==='1')return;canvas.setAttribute('data-ready','1');var ctx=canvas.getContext('2d'),w=0,h=0,dpr=1,particles=[];function resize(){w=window.innerWidth;h=window.innerHeight;dpr=Math.min(window.devicePixelRatio||1,1.35);canvas.width=Math.floor(w*dpr);canvas.height=Math.floor(h*dpr);ctx.setTransform(dpr,0,0,dpr,0,0);var count=w<700?28:55;particles=[];for(var i=0;i<count;i++)particles.push({x:Math.random()*w,y:Math.random()*h,vx:(Math.random()-.5)*.22,vy:(Math.random()-.5)*.22,r:.5+Math.random()*1.2})}function frame(){ctx.clearRect(0,0,w,h);var speed=ambientConnected?1.8:0.75;for(var i=0;i<particles.length;i++){var p=particles[i];p.x+=p.vx*speed;p.y+=p.vy*speed;if(p.x<0)p.x=w;if(p.x>w)p.x=0;if(p.y<0)p.y=h;if(p.y>h)p.y=0;ctx.beginPath();ctx.arc(p.x,p.y,p.r,0,Math.PI*2);ctx.fillStyle=ambientConnected?'rgba(66,220,155,.56)':'rgba(68,149,205,.42)';ctx.fill();for(var j=i+1;j<particles.length;j++){var q=particles[j],dx=p.x-q.x,dy=p.y-q.y,dist=dx*dx+dy*dy;if(dist<10500){ctx.beginPath();ctx.moveTo(p.x,p.y);ctx.lineTo(q.x,q.y);ctx.strokeStyle=ambientConnected?'rgba(66,220,155,'+(0.11*(1-dist/10500))+')':'rgba(40,167,255,'+(0.085*(1-dist/10500))+')';ctx.lineWidth=.6;ctx.stroke()}}}ambientFrame=requestAnimationFrame(frame)}resize();window.addEventListener('resize',resize,{passive:true});frame()}
function recentChatsHtml(){var rows=overview&&overview.recentChats||[];if(!rows.length)return '<div class="empty">No WhatsApp conversations recorded yet.</div>';return rows.map(function(chat){return '<div class="chat-row" data-open-chat="'+esc(chat.id)+'"><div class="chat-avatar">'+esc((chat.name||'?').slice(0,2).toUpperCase())+'</div><div class="chat-row-main"><div class="chat-name">'+esc(chat.name)+'</div><div class="chat-meta">'+esc(prettyDate(chat.lastInboundAt))+' · '+esc(chat.totalIn||0)+' messages · mood '+esc(chat.mood||'unknown')+'</div></div><span class="tag '+(chat.paused?'red':'green')+'">'+(chat.paused?'PAUSED':'ACTIVE')+'</span></div>'}).join('')}
function drawGlobe(connected){
  var canvas=$('globeCanvas');
  if(!canvas)return;
  var ctx=canvas.getContext('2d');
  if(!ctx)return;
  var w=Math.max(1,canvas.clientWidth),h=Math.max(1,canvas.clientHeight);
  var dpr=Math.min(window.devicePixelRatio||1,1.25);
  canvas.width=Math.floor(w*dpr);canvas.height=Math.floor(h*dpr);ctx.setTransform(dpr,0,0,dpr,0,0);
  var dots=[],count=130;
  for(var i=0;i<count;i++){var y=1-(i/(count-1))*2;var radius=Math.sqrt(1-y*y);var angle=Math.PI*(3-Math.sqrt(5))*i;dots.push({x:Math.cos(angle)*radius,y:y,z:Math.sin(angle)*radius})}
  var rotation=0,lastFrame=0,raf=0,stopped=false;
  var tone=connected?'66,220,155':'76,171,226';
  function frame(now){
    if(stopped||!document.body.contains(canvas))return;
    if(document.hidden){raf=requestAnimationFrame(frame);return;}
    if(now-lastFrame<32){raf=requestAnimationFrame(frame);return;}
    lastFrame=now;rotation+=connected?0.0065:0.0028;
    ctx.clearRect(0,0,w,h);
    var cx=w/2,cy=h/2,r=Math.min(w,h)*.445;
    var glow=ctx.createRadialGradient(cx-r*.28,cy-r*.35,r*.08,cx,cy,r*1.18);
    glow.addColorStop(0,'rgba(88,190,255,.15)');glow.addColorStop(.55,'rgba(20,104,168,.07)');glow.addColorStop(1,'rgba(0,5,12,.02)');
    ctx.beginPath();ctx.arc(cx,cy,r,0,Math.PI*2);ctx.fillStyle=glow;ctx.fill();
    // Latitude curves give the dotted sphere a clear planet silhouette.
    for(var lat=-2;lat<=2;lat++){
      var y=lat*.29,rx=r*Math.sqrt(1-y*y);
      ctx.beginPath();ctx.ellipse(cx,cy-y*r,rx,Math.max(2,rx*.20),0,0,Math.PI*2);
      ctx.strokeStyle='rgba('+tone+','+(lat===0?.16:.075)+')';ctx.lineWidth=.55;ctx.stroke();
    }
    var points=dots.map(function(p){var x=p.x*Math.cos(rotation)-p.z*Math.sin(rotation),z=p.x*Math.sin(rotation)+p.z*Math.cos(rotation);return{x:cx+x*r,y:cy-p.y*r,z:z,depth:(z+1)/2}}).sort(function(a,b){return a.depth-b.depth});
    points.forEach(function(p){var alpha=.12+p.depth*.72;ctx.beginPath();ctx.arc(p.x,p.y,.55+p.depth*.95,0,Math.PI*2);ctx.fillStyle='rgba('+tone+','+alpha+')';ctx.fill()});
    // A few luminous network links, kept intentionally sparse for mobile performance.
    for(var j=0;j<points.length;j+=13){var a=points[j],b=points[(j+17)%points.length],dx=a.x-b.x,dy=a.y-b.y;if(dx*dx+dy*dy<1050){ctx.beginPath();ctx.moveTo(a.x,a.y);ctx.lineTo(b.x,b.y);ctx.strokeStyle='rgba('+tone+',.10)';ctx.lineWidth=.5;ctx.stroke()}}
    // Soft specular highlight on the upper-left edge.
    var shine=ctx.createRadialGradient(cx-r*.4,cy-r*.42,1,cx-r*.4,cy-r*.42,r*.74);
    shine.addColorStop(0,'rgba(176,229,255,.14)');shine.addColorStop(1,'rgba(176,229,255,0)');
    ctx.beginPath();ctx.arc(cx,cy,r,0,Math.PI*2);ctx.fillStyle=shine;ctx.fill();
    raf=requestAnimationFrame(frame);
  }
  raf=requestAnimationFrame(frame);
  // This loop naturally stops on navigation because its canvas is removed.
}

async function loadChats(){var data=await api('/api/chats',{method:'GET'});if(!data||!Array.isArray(data.chats))throw new Error('The chats API returned an invalid response.');chatList=data.chats;return chatList}
function renderChats(){ $('content').innerHTML='<div class="section-head" style="margin-top:0"><div><div class="section-title">WhatsApp inbox</div><div class="section-note">Inbound context, AI replies and operator handover.</div></div><span class="tag '+(overview&&overview.whatsapp.connected?'green':'red')+'">'+(overview&&overview.whatsapp.connected?'CONNECTED':'OFFLINE')+'</span></div><div class="chat-layout"><div class="panel chat-picker"><div class="field" style="margin:0 0 12px"><input id="chatSearch" placeholder="Search chats or numbers"></div><div class="chat-list" id="chatPickerList"></div></div><div class="panel chat-thread"><div class="thread-head"><div><div class="panel-title" id="threadTitle">Select a conversation</div><div class="small muted" id="threadMeta">Messages appear here when a chat is selected.</div></div><div class="tool-row"><button class="btn ghost" id="threadForget" disabled>FORGET MEMORY</button><button class="btn ghost" id="threadPause" disabled>PAUSE</button></div></div><div class="thread-messages" id="threadMessages"><div class="empty">Choose a conversation from the list.</div></div><div class="thread-compose"><textarea id="operatorMessage" placeholder="Write a manual reply…" disabled></textarea><button class="btn" id="sendOperator" disabled>SEND</button></div></div></div>';
renderChatPicker();$('chatSearch').addEventListener('input',renderChatPicker);$('sendOperator').addEventListener('click',sendOperatorMessage);$('threadPause').addEventListener('click',toggleSelectedPause);$('threadForget').addEventListener('click',forgetSelectedMemory);}
function renderChatPicker(){var node=$('chatPickerList');if(!node)return;var q=($('chatSearch').value||'').toLowerCase();var list=chatList.filter(function(c){return (c.name+' '+c.phone+' '+c.id).toLowerCase().includes(q)});node.innerHTML=list.length?list.map(function(c){return '<div class="chat-row" data-chat-select="'+esc(c.id)+'" style="'+(selectedChat===c.id?'border-color:rgba(40,167,255,.42);background:rgba(40,167,255,.07)':'')+'"><div class="chat-avatar">'+(c.isGroup?'G':esc((c.name||'?').slice(0,1).toUpperCase()))+'</div><div class="chat-row-main"><div class="chat-name">'+esc(c.name)+'</div><div class="chat-meta">'+esc(c.phone||c.id)+' · '+(c.isGroup?'GROUP':'DIRECT')+'</div></div><span class="tag '+(c.paused?'red':'')+'">'+(c.paused?'PAUSED':'OPEN')+'</span></div>'}).join(''):'<div class="empty">No chats found. Connect WhatsApp and receive a message first.</div>';node.querySelectorAll('[data-chat-select]').forEach(function(row){row.addEventListener('click',function(){selectedChat=row.getAttribute('data-chat-select');renderChatPicker();loadThread(selectedChat)})})}
async function loadThread(id){if(!id)return;try{var data=await api('/api/chat/'+encodeURIComponent(id),{method:'GET'});var profile=data.profile||{};$('threadTitle').textContent=profile.name||id;$('threadMeta').textContent=(profile.phone||id)+' · '+(profile.paused?'Automated replies paused':'Automated replies active');$('threadPause').disabled=false;$('threadForget').disabled=false;$('threadPause').textContent=profile.paused?'RESUME BOT':'PAUSE BOT';$('operatorMessage').disabled=false;$('sendOperator').disabled=false;var messages=data.messages||[];$('threadMessages').innerHTML=messages.length?messages.map(function(m){return '<div class="bubble '+(m.role==='assistant'?'out':'in')+'">'+esc(m.content)+'<div class="bubble-time">'+esc(prettyDate(m.time))+'</div></div>'}).join(''):'<div class="empty">No stored messages yet.</div>';$('threadMessages').scrollTop=$('threadMessages').scrollHeight}catch(error){$('threadMessages').innerHTML='<div class="empty">'+esc(error.message)+'</div>'}}
async function sendOperatorMessage(){var input=$('operatorMessage'),button=$('sendOperator'),text=input.value.trim();if(!selectedChat||!text||button.disabled)return;button.disabled=true;button.textContent='QUEUING…';try{var result=await api('/api/chats/send',{method:'POST',body:JSON.stringify({chatId:selectedChat,message:text})});input.value='';toast(result.queued?'Message queued for WhatsApp delivery.':'Manual reply sent.')}catch(error){toast(error.message)}finally{button.disabled=false;button.textContent='SEND'}}
async function forgetSelectedMemory(){if(!selectedChat||!confirm('Clear this chat from MJK Assistant local memory? WhatsApp messages are not deleted.'))return;try{await api('/api/chat/'+encodeURIComponent(selectedChat)+'/memory',{method:'DELETE'});await loadThread(selectedChat);toast('Local memory cleared for this chat.')}catch(error){toast(error.message)}}
async function toggleSelectedPause(){var chat=chatList.find(function(c){return c.id===selectedChat});if(!chat)return;var action=chat.paused?'resume':'pause';try{await api('/api/chats/control',{method:'POST',body:JSON.stringify({id:selectedChat,action:action})});await loadChats();renderChatPicker();await loadThread(selectedChat);toast(action==='pause'?'Automation paused for this chat.':'Automation resumed for this chat.')}catch(error){toast(error.message)}}
async function renderChatsPage(renderId){await loadChats();if(renderId!==pageRenderSequence)return;renderChats()}
async function loadKnowledge(){var data=await api('/api/knowledge',{method:'GET'});if(!data||!Array.isArray(data.knowledge))throw new Error('The knowledge API returned an invalid response.');renderKnowledge(data.knowledge)}
async function renderTeach(){ $('content').innerHTML='<div class="grid two-col"><div class="panel panel-pad"><div class="panel-head"><div><div class="panel-title">Teach a verified fact</div><div class="small muted" style="margin-top:4px">Answers are stored in the private knowledge base and retrieved when relevant.</div></div><span class="tag blue">OWNER ONLY</span></div><div class="field"><label>Question / topic</label><input id="teachQuestion" maxlength="500" placeholder="Example: What is MJK Assistant designed to do?"></div><div class="field"><label>Correct answer / fact</label><textarea id="teachAnswer" rows="6" maxlength="1800" placeholder="Write the accurate information the assistant should remember."></textarea></div><button class="btn full" id="saveLesson">SAVE TO BRAIN</button><div class="notice" style="margin-top:14px">Teaching adds a reference fact. Gemini still decides whether it applies to the conversation and rewrites it in the assistant\'s voice. It should not invent facts when no lesson matches.</div></div><div class="panel panel-pad"><div class="panel-head"><div class="panel-title">WhatsApp teaching command</div><span class="tag">OWNER NUMBER</span></div><div class="notice">Send this from the configured owner WhatsApp number:</div><div class="panel" style="padding:13px;margin-top:12px;background:#070c13"><div class="mono small" style="line-height:1.8;white-space:pre-wrap">TEACH: Q: What is the correct answer? A: This is the exact fact MJK wants the assistant to learn.</div><button class="btn ghost" id="copyTeach" style="margin-top:10px">COPY FORMAT</button></div><div class="divider"></div><div class="metric-line"><span>Stored teaching entries</span><strong id="knowledgeCount">—</strong></div><div class="metric-line"><span>Memory scope</span><strong>Private app state</strong></div><div class="metric-line"><span>Retrieval method</span><strong>Keyword relevance</strong></div><div class="notice warn" style="margin-top:14px">For dependable learning, teach verifiable facts and policies. Do not teach the assistant to reveal private credentials or attack people.</div></div></div><div class="section-head"><div class="section-title">Saved knowledge</div><div class="section-note">Edit by replacing the same question with a new answer.</div></div><div id="knowledgeList" class="teach-list"><div class="empty">Loading knowledge…</div></div>';
$('saveLesson').addEventListener('click',saveLesson);$('copyTeach').addEventListener('click',function(){var text='TEACH: Q: What is the correct answer? A: This is the exact fact MJK wants the assistant to learn.';navigator.clipboard&&navigator.clipboard.writeText(text).then(function(){toast('Format copied.')}).catch(function(){toast(text)})});await loadKnowledge()}
function renderKnowledge(list){var node=$('knowledgeList');if(!node)return;$('knowledgeCount').textContent=String(list.length);node.innerHTML=list.length?list.map(function(item){return '<div class="teach-item"><div class="teach-q">'+esc(item.question)+'</div><div class="teach-a">'+esc(item.answer)+'</div><div class="teach-tools"><button class="btn ghost" data-delete-lesson="'+esc(item.id)+'">DELETE</button></div></div>'}).join(''):'<div class="empty">Nothing taught yet. Add the first verified fact above.</div>';node.querySelectorAll('[data-delete-lesson]').forEach(function(btn){btn.addEventListener('click',async function(){if(!confirm('Delete this teaching entry?'))return;try{await api('/api/teach/'+encodeURIComponent(btn.getAttribute('data-delete-lesson')),{method:'DELETE'});loadKnowledge();toast('Teaching entry deleted.')}catch(error){toast(error.message)}})})}
async function saveLesson(){var q=$('teachQuestion').value.trim(),a=$('teachAnswer').value.trim();if(!q||!a){toast('Add both a question and an answer.');return}try{await api('/api/teach',{method:'POST',body:JSON.stringify({question:q,answer:a})});$('teachQuestion').value='';$('teachAnswer').value='';await loadKnowledge();toast('Knowledge saved.')}catch(error){toast(error.message)}}
async function renderControls(renderId){await loadChats();if(renderId!==pageRenderSequence)return;var allow=overview&&overview.settings?overview.settings.allowChats:[];var exclude=overview&&overview.settings?overview.settings.excludeChats:[];$('content').innerHTML='<div class="panel panel-pad"><div class="panel-head"><div><div class="panel-title">Choose where the assistant can reply</div><div class="small muted" style="margin-top:4px">Excluded chats always override the allow-list. Groups remain disabled unless you switch them on in Settings.</div></div><button class="btn ghost" id="clearAllow">CLEAR ALLOW-LIST</button></div><div class="notice">When the allow-list is empty, the assistant can reply to eligible direct chats that message first, except excluded or paused chats. Once you select one or more allowed chats, only those selected chats are eligible.</div><div class="field"><input id="controlSearch" placeholder="Filter contacts by name or number"></div><div class="table-wrap"><table class="data-table"><thead><tr><th>Contact</th><th>Type</th><th>Allow</th><th>Exclude</th><th>Pause</th></tr></thead><tbody id="controlRows"></tbody></table></div><div class="small muted" style="margin-top:12px">Contacts appear after the WhatsApp account has a chat with them. This dashboard does not scrape phone contacts.</div></div>';
function buildRows(){var query=($('controlSearch').value||'').toLowerCase();var list=chatList.filter(function(c){return (c.name+' '+c.phone+' '+c.id).toLowerCase().includes(query)});$('controlRows').innerHTML=list.map(function(c){return '<tr><td><b>'+esc(c.name)+'</b><div class="small muted mono">'+esc(c.phone||c.id)+'</div></td><td>'+ (c.isGroup?'GROUP':'DIRECT')+'</td><td><input type="checkbox" data-access="allow" data-id="'+esc(c.id)+'" '+(allow.indexOf(c.id)>=0?'checked':'')+'></td><td><input type="checkbox" data-access="exclude" data-id="'+esc(c.id)+'" '+(exclude.indexOf(c.id)>=0?'checked':'')+'></td><td><input type="checkbox" data-access="pause" data-id="'+esc(c.id)+'" '+(c.paused?'checked':'')+'></td></tr>'}).join('')||'<tr><td colspan="5">No chats available.</td></tr>';$('controlRows').querySelectorAll('input').forEach(function(input){input.addEventListener('change',async function(){var id=input.getAttribute('data-id'),type=input.getAttribute('data-access'),action;if(type==='allow')action=input.checked?'allow':'disallow';if(type==='exclude')action=input.checked?'exclude':'unexclude';if(type==='pause')action=input.checked?'pause':'resume';try{await api('/api/chats/control',{method:'POST',body:JSON.stringify({id:id,action:action})});await refreshOverview();await renderControls();toast('Chat controls updated.')}catch(error){toast(error.message)}})})}
buildRows();$('controlSearch').addEventListener('input',buildRows);$('clearAllow').addEventListener('click',async function(){try{await api('/api/chats/clear-allowlist',{method:'POST',body:'{}'});await refreshOverview();renderControls();toast('Allow-list cleared.')}catch(error){toast(error.message)}})}
function renderSettings(){var s=overview&&overview.settings||{};$('content').innerHTML='<div class="grid two-col"><div class="panel panel-pad"><div class="panel-head"><div class="panel-title">Bot behaviour</div><span class="tag blue">LIVE CONFIGURATION</span></div><div class="toggle-row"><div><div class="toggle-label">Global bot switch</div><div class="toggle-help">Pause or resume automated replies without logging out.</div></div><label class="switch"><input type="checkbox" id="settingBot" '+(s.botEnabled?'checked':'')+'><span class="slider"></span></label></div><div class="toggle-row"><div><div class="toggle-label">Reply in groups</div><div class="toggle-help">Off by default. Enable only in groups where members expect an automated assistant.</div></div><label class="switch"><input type="checkbox" id="settingGroups" '+(s.replyInGroups?'checked':'')+'><span class="slider"></span></label></div><div class="toggle-row"><div><div class="toggle-label">Daily owner report</div><div class="toggle-help">Send a daily summary to the configured owner number.</div></div><label class="switch"><input type="checkbox" id="settingDigest" '+(s.dailyDigestEnabled?'checked':'')+'><span class="slider"></span></label></div><div class="toggle-row"><div><div class="toggle-label">Browser notifications</div><div class="toggle-help">New-message notification and optional sound while dashboard is open.</div></div><label class="switch"><input type="checkbox" id="settingNotifications" '+(s.notificationsEnabled?'checked':'')+'><span class="slider"></span></label></div><div class="field"><label>Owner WhatsApp number (international format)</label><input id="ownerNumber" value="'+esc(s.ownerNumber||'')+'" placeholder="2637XXXXXXXX" inputmode="numeric"><div class="small muted">Only this number can use BOT ON/OFF and WhatsApp TEACH commands. Include country code, without a plus sign if possible.</div></div><div class="form-grid"><div class="field"><label>Reply speed</label><select id="replySpeed"><option value="standard" '+(s.replySpeed==='standard'?'selected':'')+'>Standard · steady</option><option value="fast" '+(s.replySpeed==='fast'?'selected':'')+'>Fast · reduced delay</option><option value="ultra" '+(s.replySpeed==='ultra'?'selected':'')+'>Ultra · shortest delay</option></select></div><div class="field"><label>Daily report hour (Harare)</label><select id="digestHour">'+Array.from({length:24},function(_,i){return '<option value="'+i+'" '+(Number(s.dailyDigestHour)===i?'selected':'')+'>'+String(i).padStart(2,'0')+':00</option>'}).join('')+'</select></div></div><button class="btn full" id="saveSettings">SAVE SETTINGS</button><div class="divider"></div><div class="notice warn">Speed controls only set a small operational response delay. They are not anti-ban protection and do not authorize mass or unsolicited messaging.</div></div><div class="panel panel-pad"><div class="panel-head"><div class="panel-title">Gemini AI connection</div><span class="tag '+(s.geminiConfigured?'green':'red')+'">'+(s.geminiConfigured?'CONFIGURED':'MISSING KEY')+'</span></div><div class="small muted" style="line-height:1.6">Primary model: <b class="mono">'+esc(GEMINI_MODEL)+'</b><br>Fallback model: <b class="mono">'+esc(GEMINI_FALLBACK_MODEL)+'</b>. The API key is never returned to the browser.</div><div class="field"><label>Paste Gemini API key</label><input id="geminiKey" type="password" autocomplete="new-password" placeholder="Paste key here — never share it with anyone"></div><button class="btn full" id="saveGemini">SAVE GEMINI KEY</button><button class="btn ghost full" id="testGemini" style="margin-top:9px">TEST GEMINI CONNECTION</button><div class="small muted" id="geminiTestResult" role="status" aria-live="polite" style="margin-top:9px">Connection test has not been run.</div><div class="notice" style="margin-top:13px">Local mode: saves to the project .env file. Hosted mode: add GEMINI_API_KEY in the deployment Secrets/Environment panel as well so redeploys do not lose it.</div><div class="divider"></div><div class="panel-head"><div class="panel-title">Notifications</div></div><button class="btn ghost full" id="enableAlerts">ENABLE SOUND + BROWSER ALERTS</button><div class="small muted" style="margin-top:8px">Browser sound needs a user gesture. The server-side WhatsApp bot keeps operating even when the dashboard is closed.</div><div class="divider"></div><div class="metric-line"><span>Memory window</span><strong>Last 20 messages / chat</strong></div><div class="metric-line"><span>Reply variation memory</span><strong>Last 10 replies / chat</strong></div><div class="metric-line"><span>Model</span><strong>Gemini 3.8 Flash</strong></div></div></div>';
$('saveSettings').addEventListener('click',saveSettings);$('saveGemini').addEventListener('click',saveGemini);$('testGemini').addEventListener('click',testGeminiConnection);$('enableAlerts').addEventListener('click',async function(){allowSound=true;if('Notification'in window){try{var permission=await Notification.requestPermission();toast('Browser notifications: '+permission)}catch(_){toast('Sound enabled for this dashboard session.')}}else toast('Sound enabled for this dashboard session.')});}
async function saveSettings(){var payload={botEnabled:$('settingBot').checked,replyInGroups:$('settingGroups').checked,dailyDigestEnabled:$('settingDigest').checked,notificationsEnabled:$('settingNotifications').checked,ownerNumber:$('ownerNumber').value,replySpeed:$('replySpeed').value,dailyDigestHour:Number($('digestHour').value)};try{await api('/api/settings',{method:'PATCH',body:JSON.stringify(payload)});await refreshOverview();toast('Settings saved.')}catch(error){toast(error.message)}}
async function saveGemini(){var key=$('geminiKey').value.trim();if(!key){toast('Paste a Gemini API key first.');return}try{var result=await api('/api/settings/gemini-key',{method:'POST',body:JSON.stringify({apiKey:key})});$('geminiKey').value='';await refreshOverview();toast(result.note||'Gemini key saved.')}catch(error){toast(error.message)}}
async function testGeminiConnection(){var button=$('testGemini'),node=$('geminiTestResult');if(!button||!node)return;button.disabled=true;button.textContent='TESTING GEMINI…';node.textContent='Sending a minimal live Gemini request…';try{var result=await api('/api/gemini/test',{method:'POST',body:'{}'});node.textContent='SUCCESS · HTTP '+result.httpStatus+' · '+result.modelUsed+' · '+result.latencyMs+' ms';toast('Gemini connection verified.')}catch(error){node.textContent='FAILED · '+error.message;toast('Gemini test failed: '+error.message)}finally{button.disabled=false;button.textContent='TEST GEMINI CONNECTION'}}
async function loadLogs(){var data=await api('/api/logs',{method:'GET'});if(!data||!Array.isArray(data.logs))throw new Error('The system logs API returned an invalid response.');renderLogs(data.logs)}
function renderLogs(list){logCache=Array.isArray(list)?list:[];var node=$('logRows');if(!node)return;var query=(($('logSearch')&&$('logSearch').value)||'').toLowerCase();var level=($('logLevel')&&$('logLevel').value)||'all';var visible=logCache.filter(function(log){var hay=(String(log.level||'')+' '+String(log.message||'')+' '+String(log.details||'')).toLowerCase();return (level==='all'||String(log.level)===level)&&(!query||hay.indexOf(query)>=0)});node.innerHTML=visible.length?visible.map(function(log){var detail=log.details?'<span class="log-details">'+esc(log.details)+'</span>':'';return '<tr><td class="mono">'+esc(prettyDate(log.time))+'</td><td><span class="log-level '+esc(log.level)+'">'+esc(log.level)+'</span></td><td>'+esc(log.message)+detail+'</td></tr>'}).join(''):'<tr><td colspan="3">No matching events.</td></tr>'}
async function renderLogsPage(){$('content').innerHTML='<div class="panel panel-pad"><div class="panel-head"><div><div class="panel-title">System event stream</div><div class="small muted" style="margin-top:4px">Live connection, browser, AI, safety, admin, delivery and failure events.</div></div><span class="log-live">● LIVE EVENTS</span></div><div class="log-tools"><input id="logSearch" placeholder="Search events, errors or contacts"><select id="logLevel"><option value="all">All levels</option><option>success</option><option>info</option><option>settings</option><option>security</option><option>message</option><option>operator</option><option>handover</option><option>warning</option><option>error</option><option>safety</option></select><button class="btn ghost" id="refreshLogs">REFRESH</button><button class="btn ghost" id="copyLogs">COPY LOGS</button><button class="btn ghost" id="downloadLogs">DOWNLOAD LOGS</button><button class="btn red" id="clearLogs">CLEAR LOGS</button></div><div class="table-wrap"><table class="data-table"><thead><tr><th>Time · Harare</th><th>Level</th><th>Event / details</th></tr></thead><tbody id="logRows"></tbody></table></div></div>';$('refreshLogs').addEventListener('click',loadLogs);$('copyLogs').addEventListener('click',copySystemLogs);$('downloadLogs').addEventListener('click',downloadSystemLogs);$('clearLogs').addEventListener('click',clearSystemLogs);$('logSearch').addEventListener('input',function(){renderLogs(logCache)});$('logLevel').addEventListener('change',function(){renderLogs(logCache)});await loadLogs()}
function logsAsText(){var lines=['MJK ASSISTANT SYSTEM LOGS','Exported: '+prettyDate(new Date().toISOString()),'Version: '+(overview&&overview.version||'unknown'),'Timezone: Africa/Harare','Entries: '+logCache.length,''];logCache.slice().reverse().forEach(function(log){lines.push('['+prettyDate(log.time)+'] ['+String(log.level||'INFO').toUpperCase()+'] '+String(log.message||''));if(log.details)lines.push(String(log.details));lines.push('')});return lines.join('\n')}
async function copySystemLogs(){try{var text=logsAsText();if(navigator.clipboard&&navigator.clipboard.writeText){await navigator.clipboard.writeText(text)}else{var field=document.createElement('textarea');field.value=text;field.style.position='fixed';field.style.opacity='0';document.body.appendChild(field);field.focus();field.select();var copied=document.execCommand('copy');field.remove();if(!copied)throw new Error('Copy is not supported by this browser. Use Download Logs instead.')}toast('System logs copied. Paste them into ChatGPT.')}catch(error){toast(error.message||'Could not copy logs. Use Download Logs instead.')}}
function downloadSystemLogs(){var text=logsAsText(),blob=new Blob([text],{type:'text/plain;charset=utf-8'}),url=URL.createObjectURL(blob),anchor=document.createElement('a'),stamp=new Date().toISOString().replace(/[:.]/g,'-');anchor.href=url;anchor.download='mjk-assistant-logs-'+stamp+'.txt';document.body.appendChild(anchor);anchor.click();anchor.remove();setTimeout(function(){URL.revokeObjectURL(url)},1500);toast('Log file downloaded to your device.')}
async function clearSystemLogs(){if(!confirm('Clear all saved MJK Assistant system logs? This cannot be undone.'))return;try{await api('/api/logs/clear',{method:'POST',body:'{}'});logCache=[];renderLogs([]);toast('System logs cleared.')}catch(error){toast(error.message)}}
function renderStats(){var m=overview&&overview.metrics||{},d=overview&&overview.daily||{};$('content').innerHTML='<div class="grid stats-grid">'+statCard('Messages received',m.totalMessages||0,'Lifetime inbound')+statCard('Replies delivered',m.totalReplies||0,'Lifetime outbound')+statCard('Human handovers',m.totalHandovers||0,'Escalated to MJK')+statCard('AI errors',m.aiErrors||0,'Gemini generation failures')+statCard('Delivery errors',m.deliveryErrors||0,'WhatsApp send failures')+'</div><div class="grid two-col"><div class="panel panel-pad"><div class="panel-head"><div class="panel-title">Today · Africa/Harare</div><span class="tag blue">'+esc(d.date||'No activity yet')+'</span></div><div class="metric-line"><span>Incoming messages</span><strong>'+esc(d.incoming||0)+'</strong></div><div class="metric-line"><span>Replies</span><strong>'+esc(d.replies||0)+'</strong></div><div class="metric-line"><span>Active contacts today</span><strong>'+esc(Object.keys(d.byChat||{}).length)+'</strong></div><div class="divider"></div><div class="panel-title" style="margin-bottom:12px">Top contacts today</div>'+(Object.entries(d.byChat||{}).sort(function(a,b){return b[1]-a[1]}).slice(0,10).map(function(row){var profile=(overview.recentChats||[]).find(function(c){return c.id===row[0]})||{};return '<div class="metric-line"><span>'+esc(profile.name||row[0])+'</span><strong>'+esc(row[1])+'</strong></div>'}).join('')||'<div class="empty">No new conversations today.</div>')+'</div><div class="panel panel-pad"><div class="panel-title">Runtime health</div><div class="metric-line"><span>Node process uptime</span><strong>'+esc(duration(overview.uptimeSeconds))+'</strong></div><div class="metric-line"><span>WhatsApp status</span><strong>'+esc(overview.whatsapp.status)+'</strong></div><div class="metric-line"><span>AI model</span><strong>Gemini 3.8 Flash</strong></div><div class="metric-line"><span>Node version</span><strong>'+esc((overview.runtime&&overview.runtime.nodeVersion)||'—')+'</strong></div><div class="metric-line"><span>Memory (RSS)</span><strong>'+esc((overview.runtime&&overview.runtime.memoryRssMB)||0)+' MB</strong></div><div class="metric-line"><span>Chrome available</span><strong>'+((overview.runtime&&overview.runtime.browserAvailable)?'YES':'NO')+'</strong></div><div class="metric-line"><span>Knowledge entries</span><strong>'+esc(overview.knowledgeCount)+'</strong></div><div class="metric-line"><span>Active contacts (30 days)</span><strong>'+esc(m.activeChats||0)+'</strong></div><div class="notice" style="margin-top:18px">The dashboard metrics are operational counters, not a business-performance guarantee. The AI can still make mistakes; verify important answers.</div></div></div>'}
async function renderPage(){
 var renderId=++pageRenderSequence;
 var content=$('content');
 if(!content)return;
 content.innerHTML='<div class="empty">Opening this page…</div>';
 try{
  if(!overview){
   var loaded=await refreshOverview(false);
   if(!loaded)throw new Error('Dashboard data could not be loaded.');
  }
  if(renderId!==pageRenderSequence)return;
  $('pageTitle').textContent=pageTitles[currentPage]||'MJK Assistant';
  updateHeader();
  if(currentPage==='dashboard')renderDashboard();
  else if(currentPage==='chats')await renderChatsPage(renderId);
  else if(currentPage==='teach')await renderTeach();
  else if(currentPage==='controls')await renderControls(renderId);
  else if(currentPage==='settings')renderSettings();
  else if(currentPage==='logs')await renderLogsPage();
  else if(currentPage==='stats')renderStats();
  else throw new Error('Unknown dashboard page: '+currentPage);
 }catch(error){
  if(renderId===pageRenderSequence)renderPageError(error);
 }finally{
  if(renderId===pageRenderSequence){
   var visibleText=String(content.innerText||'');
   if(/Opening this page|Opening your private control room|Loading system state/i.test(visibleText))renderPageError(new Error('The page renderer stopped before showing its content. Tap Retry.'));
  }
 }
}
setInterval(async function(){if(!$('app').classList.contains('hidden')&&document.visibilityState==='visible'){await refreshOverview(false);if(currentPage==='stats')renderStats();if(currentPage==='logs')loadLogs()}},12000);
document.addEventListener('visibilitychange',function(){if(document.visibilityState==='visible'&&!$('app').classList.contains('hidden')){refreshOverview(currentPage==='dashboard'||currentPage==='stats');if(currentPage==='logs')loadLogs()}});window.addEventListener('pageshow',function(){if(!$('app').classList.contains('hidden'))refreshOverview(currentPage==='dashboard'||currentPage==='stats')});
window.addEventListener('resize',function(){if(currentPage==='dashboard'&&overview)drawGlobe(overview.whatsapp.connected)});
initAmbient();
checkAuth();
})();
</script>
</body>
</html>`;
