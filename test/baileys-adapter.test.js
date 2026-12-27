'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeInboundMessage,
  normalizeRemoteJid,
  toBaileysJid
} = require('../src/whatsapp/baileys-adapter');

test('normalizes direct WhatsApp JIDs for the existing conversation model', () => {
  assert.equal(normalizeRemoteJid('263771234567@s.whatsapp.net'), '263771234567@c.us');
  assert.equal(toBaileysJid('263771234567@c.us'), '263771234567@s.whatsapp.net');
  assert.equal(toBaileysJid('120363000000000000@g.us'), '120363000000000000@g.us');
  assert.equal(toBaileysJid('opaque-user@lid'), 'opaque-user@lid');
});

test('converts a direct inbound text message without exposing an opaque LID as a phone number', () => {
  const message = normalizeInboundMessage({
    key: {
      remoteJid: '263771234567@s.whatsapp.net',
      remoteJidAlt: '263771234567@s.whatsapp.net',
      id: 'MSG-1',
      fromMe: false
    },
    pushName: 'Test Contact',
    messageTimestamp: 1798392000,
    message: { conversation: 'Hello MJK' }
  });
  assert.equal(message.from, '263771234567@c.us');
  assert.equal(message.body, 'Hello MJK');
  assert.equal(message.fromMe, false);
  assert.equal(message._data.notifyName, 'Test Contact');
  assert.equal(message._data.sender.number, '263771234567');
  assert.equal(message.id._serialized, '263771234567@c.us_MSG-1');
});

test('normalizes group messages with the participant identity and caption text', () => {
  const message = normalizeInboundMessage({
    key: {
      remoteJid: '120363000000000000@g.us',
      participant: 'opaque-user@lid',
      participantAlt: '263771234567@s.whatsapp.net',
      id: 'GROUP-1',
      fromMe: false
    },
    pushName: 'Junior',
    message: { imageMessage: { caption: 'Group update' } }
  });
  assert.equal(message.from, '120363000000000000@g.us');
  assert.equal(message.author, 'opaque-user@lid');
  assert.equal(message.body, 'Group update');
  assert.equal(message._data.sender.number, '263771234567');
});

test('marks self, status and channel messages so the existing inbound guard can reject them', () => {
  const self = normalizeInboundMessage({
    key: { remoteJid: '263771234567@s.whatsapp.net', id: 'SELF', fromMe: true },
    message: { conversation: 'sent by me' }
  });
  const status = normalizeInboundMessage({
    key: { remoteJid: 'status@broadcast', id: 'STATUS', fromMe: false },
    message: { conversation: 'status' }
  });
  assert.equal(self.fromMe, true);
  assert.equal(status.isStatus, true);
  assert.equal(normalizeRemoteJid('news@newsletter'), 'news@newsletter');
});
