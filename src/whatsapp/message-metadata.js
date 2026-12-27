'use strict';

function digits(value) {
  return String(value || '').replace(/[^0-9]/g, '');
}

function phoneFromJid(value, allowPlainNumber = false) {
  if (typeof value !== 'string') return '';
  const input = value.trim();
  const suffix = '@c.us';
  if (input.toLowerCase().endsWith(suffix)) {
    const number = input.slice(0, -suffix.length);
    if (/^\+?\d{7,15}$/.test(number)) return digits(number);
    return '';
  }
  // Only explicit phone fields may provide a bare digit string. Never infer a
  // phone number from a WhatsApp sender/account identifier.
  if (allowPlainNumber && /^\+?\d{7,15}$/.test(input)) return digits(input);
  return '';
}

function serializedId(value) {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  if (value._serialized) return String(value._serialized);
  const user = String(value.user || '');
  const server = String(value.server || '');
  return user && server ? user + '@' + server : user;
}

function extractInboundMetadata(message, knownProfile = {}) {
  const source = message && typeof message === 'object' ? message : {};
  const data = source._data && typeof source._data === 'object' ? source._data : {};
  const chatId = String(source.from || data.from || '');
  const isGroup = chatId.endsWith('@g.us');
  const sender = data.sender && typeof data.sender === 'object' ? data.sender : {};
  const author = serializedId(source.author || data.author || '');
  const senderAddress = serializedId(sender.id);
  const senderId = isGroup ? author : (senderAddress || chatId);

  // WhatsApp LIDs are opaque account identifiers, not phone numbers. Do not
  // accidentally display or compare their numeric portion as a phone number.
  const numberCandidates = [
    phoneFromJid(sender.number, true),
    phoneFromJid(sender.phoneNumber, true),
    phoneFromJid(senderAddress),
    phoneFromJid(senderId),
    phoneFromJid(knownProfile.phone, true)
  ];
  const senderNumber = numberCandidates.find(Boolean) || '';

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
    senderNumber || (senderId.toLowerCase().endsWith('@c.us') ? senderId.slice(0, -5) : ''),
    'Unknown contact'
  ].find(value => typeof value === 'string' && value.trim());

  const name = String(isGroup ? groupName : (contactName || 'Unknown contact'))
    .replace(/[\r\n<>]/g, '')
    .slice(0, 80);

  return { chatId, isGroup, senderId, senderNumber, name };
}
module.exports = { extractInboundMetadata };
