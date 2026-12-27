'use strict';

function timestampSeconds(profile) {
  const candidates = [profile.lastInboundAt, profile.lastOutboundAt, profile.createdAt];
  for (const candidate of candidates) {
    const value = Date.parse(candidate || '');
    if (Number.isFinite(value) && value > 0) return Math.floor(value / 1000);
  }
  return 0;
}

function buildChatList(chatProfiles, settings = {}, limit = 500) {
  const allowChats = Array.isArray(settings.allowChats) ? settings.allowChats : [];
  const excludeChats = Array.isArray(settings.excludeChats) ? settings.excludeChats : [];
  const profiles = chatProfiles && typeof chatProfiles === 'object' && !Array.isArray(chatProfiles)
    ? chatProfiles
    : {};

  return Object.entries(profiles)
    .filter(([id, profile]) => profile && typeof profile === 'object' &&
      /@(c\.us|g\.us|lid)$/.test(id) && id !== 'status@broadcast')
    .map(([id, profile]) => ({
      id,
      name: String(profile.name || profile.phone || id.split('@')[0] || 'Unknown chat'),
      phone: String(profile.phone || (id.endsWith('@lid') ? '' : id.split('@')[0]) || ''),
      isGroup: Boolean(profile.isGroup || id.endsWith('@g.us')),
      unreadCount: 0,
      timestamp: timestampSeconds(profile),
      allowed: allowChats.includes(id),
      excluded: excludeChats.includes(id),
      paused: Boolean(profile.paused),
      totalIn: Number(profile.totalIn || 0),
      totalOut: Number(profile.totalOut || 0)
    }))
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, Math.max(0, Number.isInteger(limit) ? limit : 500));
}

module.exports = { buildChatList };
