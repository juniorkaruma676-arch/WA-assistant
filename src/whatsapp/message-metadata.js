'use strict';

function digits(value) {
  return String(value || '').replace(/[^0-9]/g, '');
}

function extractInboundMetadata(message, knownProfile = {}) {
  const source = message && typeof message === 'object' ? message : {};
  const data = source._data && typeof source._data === 'object' ? source._data : {};
  const chatId = String(source.from || data.from || '');
  const isGroup = chatId.endsWith('@g.us');
  const sender = data.sender && typeof data.sender === 'object' ? data.sender : {};
  const author = String(source.author || data.author || '');
  const senderId = isGroup ? author : chatId;
  const senderUser = sender.id && typeof sender.id === 'object'
    ? sender.id.user || sender.id._serialized
    : '';
  const senderNumber = digits(
    sender.number ||
    sender.phoneNumber ||
    senderUser ||
    senderId.split('@')[0] ||
    knownProfile.phone
  );

  const groupName = data.groupName || data.chatName ||
    (data.chat && typeof data.chat === 'object' ? data.chat.name : '') ||
    knownProfile.name || 'WhatsApp group';
  const contactName = [
    data.notifyName,
    data.pushName,
    data.pushname,
    sender.pushname,
    sender.name,
    sender.shortName,
    knownProfile.name,
    senderNumber || senderId.split('@')[0],
    'Unknown contact'
  ].find(value => typeof value === 'string' && value.trim());
  const name = String(isGroup ? groupName : (contactName || 'Unknown contact'))
    .replace(/[\r\n<>]/g, '')
    .slice(0, 80);

  return { chatId, isGroup, senderId, senderNumber, name };
}

module.exports = { extractInboundMetadata };
