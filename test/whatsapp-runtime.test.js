'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createSerialTaskQueue } = require('../src/util/serial-task-queue');
const { buildChatList } = require('../src/whatsapp/chat-list');
const { extractInboundMetadata } = require('../src/whatsapp/message-metadata');

test('serial queue runs concurrent sends one at a time and preserves order', async () => {
  const queue = createSerialTaskQueue({ maxPending: 5 });
  const order = [];
  let active = 0;
  let maxActive = 0;
  const send = value => queue.run(async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise(resolve => setTimeout(resolve, 10));
    order.push(value);
    active -= 1;
    return value;
  });
  const values = await Promise.all([send('one'), send('two'), send('three')]);
  assert.deepEqual(values, ['one', 'two', 'three']);
  assert.deepEqual(order, ['one', 'two', 'three']);
  assert.equal(maxActive, 1);
  assert.equal(queue.pending, 0);
});

test('a rejected outbound send does not block later messages', async () => {
  const queue = createSerialTaskQueue();
  await assert.rejects(queue.run(async () => { throw new Error('send failed'); }), /send failed/);
  assert.equal(await queue.run(async () => 'next send'), 'next send');
  assert.equal(queue.pending, 0);
});

test('outbound queue applies a finite pending limit', async () => {
  const queue = createSerialTaskQueue({ maxPending: 1 });
  let release;
  const first = queue.run(() => new Promise(resolve => { release = resolve; }));
  await assert.rejects(queue.run(async () => 'overflow'), error => error.code === 'OUTBOUND_QUEUE_FULL');
  release('finished');
  assert.equal(await first, 'finished');
  assert.equal(queue.pending, 0);
});

test('chat inbox is built locally, sorted by recent activity and applies controls', () => {
  const chats = buildChatList({
    '111@c.us': { name: 'Older', phone: '111', lastInboundAt: '2026-12-20T10:00:00.000Z', totalIn: 2 },
    '222@c.us': { name: 'Recent', phone: '222', lastInboundAt: '2026-12-27T10:00:00.000Z', paused: true, totalOut: 1 },
    '333@g.us': { name: 'Group', isGroup: true, lastOutboundAt: '2026-12-26T10:00:00.000Z' },
    'status@broadcast': { name: 'Status', lastInboundAt: '2026-12-27T11:00:00.000Z' },
    'bad-id': { name: 'Ignore' }
  }, { allowChats: ['111@c.us'], excludeChats: ['333@g.us'] }, 10);

  assert.deepEqual(chats.map(chat => chat.id), ['222@c.us', '333@g.us', '111@c.us']);
  assert.equal(chats[0].paused, true);
  assert.equal(chats[1].excluded, true);
  assert.equal(chats[2].allowed, true);
  assert.equal(chats[0].unreadCount, 0);
});

test('incoming event metadata uses event fields and never calls Puppeteer-backed chat/contact lookups', () => {
  let lookupCalls = 0;
  const message = {
    from: '447700900123@c.us',
    body: 'Hello',
    _data: { notifyName: 'Alex' },
    getChat() { lookupCalls += 1; throw new Error('must not call getChat'); },
    getContact() { lookupCalls += 1; throw new Error('must not call getContact'); }
  };
  const result = extractInboundMetadata(message);
  assert.deepEqual(result, {
    chatId: '447700900123@c.us',
    isGroup: false,
    senderId: '447700900123@c.us',
    senderNumber: '447700900123',
    name: 'Alex'
  });
  assert.equal(lookupCalls, 0);
});

test('group event metadata uses sender identity without confusing it for the group name', () => {
  const result = extractInboundMetadata({
    from: '120363000000@g.us',
    author: '447700900321@c.us',
    _data: { notifyName: 'Group Sender' }
  });
  assert.equal(result.chatId, '120363000000@g.us');
  assert.equal(result.isGroup, true);
  assert.equal(result.senderNumber, '447700900321');
  assert.equal(result.name, 'WhatsApp group');
});

test('group event metadata preserves a supplied group label', () => {
  const result = extractInboundMetadata({
    from: '120363000000@g.us',
    author: '447700900321@c.us',
    _data: { notifyName: 'Group Sender', chatName: 'MJK Test Group' }
  });
  assert.equal(result.name, 'MJK Test Group');
  assert.equal(result.senderNumber, '447700900321');
});

test('dashboard chat listing never calls WhatsApp Web getChats', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const start = server.indexOf("app.get('/api/chats'");
  const end = server.indexOf("app.post('/api/chats/control'", start);
  assert.ok(start >= 0 && end > start, 'The chat-list API route must exist.');
  const route = server.slice(start, end);
  assert.match(route, /buildChatList\(state\.chatProfiles/);
  assert.doesNotMatch(route, /await\s+waClient\.getChats\s*\(/);
});

test('incoming WhatsApp handler avoids Puppeteer-backed chat/contact lookups', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const start = server.indexOf('async function processIncomingMessage');
  const end = server.indexOf('function queueIncomingMessage', start);
  assert.ok(start >= 0 && end > start, 'The incoming-message handler must exist.');
  const handler = server.slice(start, end);
  assert.match(handler, /extractInboundMetadata\(message/);
  assert.doesNotMatch(handler, /message\.getChat\s*\(/);
  assert.doesNotMatch(handler, /message\.getContact\s*\(/);
});

test('all app WhatsApp sends route through the single outbound queue', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.equal((server.match(/client\.sendMessage\(destination, body\)/g) || []).length, 1);
  assert.doesNotMatch(server, /waClient\.sendMessage\s*\(/);
  assert.match(server, /whatsappOutboundQueue\.run\(async \(\) =>/);
});

test('Gemini request timeout is always finite and bounded', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(server, /Number\.isFinite\(parsedGeminiTimeoutMs\)/);
  assert.match(server, /Math\.max\(10000, Math\.min\(60000, parsedGeminiTimeoutMs\)\)/);
  assert.match(server, /httpOptions: \{ timeout: GEMINI_REQUEST_TIMEOUT_MS, retryOptions: \{ attempts: 1 \} \}/);
});

test('server declares one Gemini response text extractor', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.equal((server.match(/function extractGeminiText\(/g) || []).length, 1);
});

test('WhatsApp LID identifiers are not exposed as phone numbers', () => {
  const result = extractInboundMetadata({
    from: '51020554051771@lid',
    body: 'Hello',
    _data: { notifyName: 'Craig', sender: { id: '51020554051771@lid' } }
  });
  assert.equal(result.chatId, '51020554051771@lid');
  assert.equal(result.isGroup, false);
  assert.equal(result.senderNumber, '');
  assert.equal(result.name, 'Craig');
});

test('sender number can be recovered from a standard contact JID string', () => {
  const result = extractInboundMetadata({
    from: '447700900555@c.us',
    _data: { sender: { id: '447700900555@c.us' } }
  });
  assert.equal(result.senderNumber, '447700900555');
});

test('manual send API acknowledges queue without awaiting Puppeteer send', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const start = server.indexOf("app.post('/api/chats/send'");
  const end = server.indexOf('function dailyReportText', start);
  assert.ok(start >= 0 && end > start, 'The manual send API route must exist.');
  const route = server.slice(start, end);
  assert.match(route, /res\.status\(202\)\.json/);
  assert.doesNotMatch(route, /await\s+sendWhatsAppMessage\(/);
  assert.match(route, /sendPromise\.then\(/);
});

test('Gemini failures and WhatsApp delivery failures are counted separately', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const start = server.indexOf('async function processIncomingMessage');
  const end = server.indexOf('function queueIncomingMessage', start);
  const handler = server.slice(start, end);
  assert.match(handler, /Gemini response generation failed/);
  assert.match(handler, /recordDeliveryFailure\(chatId, 'AI reply'/);
  assert.equal((server.match(/deliveryErrors/g) || []).length >= 2, true);
});

test('Puppeteer protocol calls have a bounded 20-second timeout', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(server, /WHATSAPP_PROTOCOL_TIMEOUT_MS = 20000/);
  assert.match(server, /protocolTimeout: WHATSAPP_PROTOCOL_TIMEOUT_MS/);
});

test('manual send UI disables the button during queue submission and reports queue status', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(server, /button\.disabled=true;button\.textContent='QUEUING…'/);
  assert.match(server, /Message queued for WhatsApp delivery/);
  assert.match(server, /eventSource\.addEventListener\('send-status'/);
});

test('WhatsApp protocol timeout triggers saved-session reconnect without clearing auth data', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(server, /protocolTimeout: WHATSAPP_PROTOCOL_TIMEOUT_MS/);
  assert.match(server, /WhatsApp Web stopped responding during a send/);
  assert.match(server, /planReconnect\('WhatsApp Web browser command timed out during an outbound send\.'/);
  assert.doesNotMatch(server, /rmSync\([^\n]*whatsapp-auth|rmSync\([^\n]*session-mjk-assistant/);
});

test('reply policy rejection is logged with its reason', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(server, /Automatic reply skipped by chat policy/);
  assert.match(server, /reason=' \+ decision\.reason/);
});

test('incoming WhatsApp event receipt is logged before message processing', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(server, /WhatsApp inbound message event received/);
  assert.match(server, /queueIncomingMessage\(message\)/);
});


test('LID JID objects preserve the opaque server and do not leak the user as a phone number', () => {
  const result = extractInboundMetadata({
    from: '51020554051771@lid',
    body: 'Hello',
    _data: {
      sender: {
        id: { user: '51020554051771', server: 'lid' }
      }
    }
  });
  assert.equal(result.senderId, '51020554051771@lid');
  assert.equal(result.senderNumber, '');
  assert.equal(result.name, 'Unknown contact');
});

test('bare sender IDs are never treated as phone numbers without explicit phone metadata', () => {
  const result = extractInboundMetadata({
    from: '12345678901234@lid',
    _data: { sender: { id: { user: '12345678901234' } } }
  });
  assert.equal(result.senderNumber, '');
  assert.equal(result.name, 'Unknown contact');
});


test('incoming event refreshes the open thread and Home/Statistics overview', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const start = server.indexOf("eventSource.addEventListener('incoming'");
  const end = server.indexOf("eventSource.addEventListener('reply'", start);
  assert.ok(start >= 0 && end > start, 'Incoming SSE listener must exist.');
  const handler = server.slice(start, end);
  assert.match(handler, /currentPage==='chats'/);
  assert.match(handler, /selectedChat===data\.chatId/);
  assert.match(handler, /loadThread\(selectedChat\)/);
  assert.match(handler, /currentPage==='dashboard'\|\|currentPage==='stats'/);
  assert.match(handler, /refreshOverview\(true\)/);
});
