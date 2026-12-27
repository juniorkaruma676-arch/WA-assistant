'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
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

test('group event metadata uses author identity and preserves group name if present', () => {
  const result = extractInboundMetadata({
    from: '120363000000@g.us',
    author: '447700900321@c.us',
    _data: { notifyName: 'Group Sender' }
  });
  assert.equal(result.chatId, '120363000000@g.us');
  assert.equal(result.isGroup, true);
  assert.equal(result.senderNumber, '447700900321');
  assert.equal(result.name, 'Group Sender');
});
