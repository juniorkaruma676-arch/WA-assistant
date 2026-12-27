'use strict';

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

function normalizeRemoteJid(value) {
  const jid = String(value || '');
  if (jid.endsWith('@s.whatsapp.net')) return jid.slice(0, -'@s.whatsapp.net'.length) + '@c.us';
  return jid;
}

function phoneFromJid(value) {
  const jid = String(value || '');
  if (!jid.endsWith('@s.whatsapp.net')) return '';
  const digits = jid.slice(0, -'@s.whatsapp.net'.length).replace(/\D/g, '');
  return /^\d{7,15}$/.test(digits) ? digits : '';
}

function extractBody(message) {
  if (!message || typeof message !== 'object') return '';
  const node = message.ephemeralMessage?.message
    || message.viewOnceMessage?.message
    || message.viewOnceMessageV2?.message
    || message.documentWithCaptionMessage?.message
    || message;
  return String(
    node.conversation
    || node.extendedTextMessage?.text
    || node.imageMessage?.caption
    || node.videoMessage?.caption
    || node.documentMessage?.caption
    || node.buttonsResponseMessage?.selectedDisplayText
    || node.templateButtonReplyMessage?.selectedDisplayText
    || node.listResponseMessage?.title
    || node.listResponseMessage?.singleSelectReply?.selectedRowId
    || ''
  ).trim();
}

function normalizeInboundMessage(raw) {
  const key = raw?.key || {};
  const rawJid = String(key.remoteJid || '');
  const from = normalizeRemoteJid(rawJid);
  const participant = normalizeRemoteJid(key.participant || key.participantAlt || '');
  const alternate = key.participantAlt || key.remoteJidAlt || '';
  const senderNumber = phoneFromJid(alternate) || phoneFromJid(rawJid);
  const body = extractBody(raw?.message);
  const id = String(key.id || '');
  const isGroup = from.endsWith('@g.us');
  return {
    from,
    author: isGroup ? participant : '',
    body,
    fromMe: Boolean(key.fromMe),
    isStatus: from === 'status@broadcast',
    isStatusBroadcast: from === 'status@broadcast',
    isNewsletter: from.endsWith('@newsletter'),
    isChannel: from.endsWith('@channel'),
    type: 'chat',
    timestamp: Number(raw?.messageTimestamp || 0),
    id: { _serialized: (from || 'unknown') + '_' + id, id },
    _data: {
      from,
      author: isGroup ? participant : '',
      notifyName: String(raw?.pushName || ''),
      pushName: String(raw?.pushName || ''),
      sender: {
        id: participant || normalizeRemoteJid(alternate),
        number: senderNumber
      }
    }
  };
}

function toBaileysJid(value) {
  const jid = String(value || '');
  if (jid.endsWith('@c.us')) return jid.slice(0, -'@c.us'.length) + '@s.whatsapp.net';
  return jid;
}

class LocalAuth {
  constructor(options = {}) {
    this.clientId = String(options.clientId || 'mjk-assistant');
    this.dataPath = path.resolve(options.dataPath || '.');
    this.sessionPath = path.join(this.dataPath, 'session-' + this.clientId + '-baileys');
  }
}

class Client extends EventEmitter {
  constructor(options = {}) {
    super();
    this.authStrategy = options.authStrategy || new LocalAuth();
    this.pairWithPhoneNumber = options.pairWithPhoneNumber || null;
    this.socket = null;
    this.info = null;
    this.pupPage = null;
    this.intentionalClose = false;
    this.authenticatedEmitted = false;
    this.pairingRequested = false;
    this.messageStore = new Map();
    this.maxStoredMessages = 1000;
  }

  rememberMessage(id, message) {
    if (!id || !message) return;
    this.messageStore.set(String(id), message);
    while (this.messageStore.size > this.maxStoredMessages) {
      this.messageStore.delete(this.messageStore.keys().next().value);
    }
  }

  emitAuthenticated() {
    if (this.authenticatedEmitted) return;
    this.authenticatedEmitted = true;
    this.emit('authenticated');
  }

  async initialize() {
    if (this.socket) return;
    fs.mkdirSync(this.authStrategy.sessionPath, { recursive: true, mode: 0o700 });
    const baileys = await import('@whiskeysockets/baileys');
    const makeWASocket = baileys.default || baileys.makeWASocket;
    if (typeof makeWASocket !== 'function' || typeof baileys.useMultiFileAuthState !== 'function') {
      throw new Error('The installed Baileys package does not expose the expected socket/auth APIs.');
    }
    const pinoModule = await import('pino');
    const pino = pinoModule.default || pinoModule;
    const { state, saveCreds } = await baileys.useMultiFileAuthState(this.authStrategy.sessionPath);
    const socket = makeWASocket({
      auth: state,
      autoConnect: false,
      logger: pino({ level: 'silent' }),
      browser: ['MJK Assistant', 'Chrome', '1.4.0'],
      markOnlineOnConnect: true,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      generateHighQualityLinkPreview: false,
      getMessage: async key => {
        const stored = this.messageStore.get(String(key?.id || ''));
        return stored || undefined;
      }
    });
    this.socket = socket;

    socket.ev.on('creds.update', async () => {
      try {
        await saveCreds();
        if (state.creds?.registered) this.emitAuthenticated();
      } catch (error) {
        this.emit('error', error);
      }
    });

    socket.ev.on('connection.update', update => {
      if (this.intentionalClose || socket !== this.socket) return;

      if (update.qr) {
        if (this.pairWithPhoneNumber?.phoneNumber) {
          const phone = String(this.pairWithPhoneNumber.phoneNumber).replace(/\D/g, '');
          if (!this.pairingRequested && phone) {
            this.pairingRequested = true;
            socket.requestPairingCode(phone).then(code => {
              if (!this.intentionalClose && socket === this.socket && code) this.emit('code', String(code));
            }).catch(error => {
              this.pairingRequested = false;
              if (!this.intentionalClose && socket === this.socket) this.emit('error', error);
            });
          }
        } else {
          this.emit('qr', update.qr);
        }
      }

      if (update.connection === 'open') {
        const rawId = String(socket.user?.id || '');
        const user = rawId.split('@')[0].split(':')[0].replace(/\D/g, '');
        this.info = { wid: { user } };
        this.emitAuthenticated();
        this.emit('ready');
      }

      if (update.connection === 'close') {
        const error = update.lastDisconnect?.error;
        const statusCode = Number(error?.output?.statusCode || error?.data?.statusCode || 0);
        const reason = statusCode === 401 ? 'LOGOUT' : 'CONNECTION_CLOSED_' + (statusCode || 'UNKNOWN');
        this.socket = null;
        if (statusCode === 401) {
          this.emit('auth_failure', 'WhatsApp logged this linked device out. A new QR link is required.');
        }
        this.emit('disconnected', reason);
      }
    });

    socket.ev.on('messages.upsert', event => {
      if (this.intentionalClose || socket !== this.socket) return;
      if (!event || !Array.isArray(event.messages) || event.type !== 'notify') return;
      for (const raw of event.messages) {
        const id = String(raw?.key?.id || '');
        if (id) this.rememberMessage(id, raw?.message);
        const normalized = normalizeInboundMessage(raw);
        if (normalized.from && normalized.id.id && normalized.body && !normalized.fromMe) {
          this.emit('message', normalized);
        }
      }
    });

    // Register all listeners before connecting. connect() resolves only after
    // login, so leave it running in the background while QR/auth events arrive.
    const connecting = socket.connect();
    if (connecting && typeof connecting.catch === 'function') {
      connecting.catch(error => {
        if (!this.intentionalClose && socket === this.socket) this.emit('error', error);
      });
    }
  }

  async sendMessage(destination, body) {
    if (!this.socket) throw new Error('WhatsApp WebSocket is not connected.');
    const jid = toBaileysJid(destination);
    if (!jid || !String(body || '').trim()) throw new Error('WhatsApp message destination and body are required.');
    const result = await this.socket.sendMessage(jid, { text: String(body) });
    if (result?.key?.id) this.rememberMessage(result.key.id, { conversation: String(body) });
    return result;
  }

  async destroy() {
    this.intentionalClose = true;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try { socket.end(undefined); } catch (_) {}
    }
    this.removeAllListeners();
  }

  async logout() {
    this.intentionalClose = true;
    const socket = this.socket;
    this.socket = null;
    try {
      if (socket) await socket.logout();
    } finally {
      try { fs.rmSync(this.authStrategy.sessionPath, { recursive: true, force: true }); } catch (_) {}
      this.removeAllListeners();
    }
  }
}

module.exports = { Client, LocalAuth, normalizeInboundMessage, normalizeRemoteJid, toBaileysJid };
