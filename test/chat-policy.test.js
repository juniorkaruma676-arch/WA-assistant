'use strict';const test=require('node:test'),assert=require('node:assert/strict');const{evaluateChatPolicy}=require('../src/policy/chat-policy');
test('per-chat pause has priority',()=>assert.equal(evaluateChatPolicy({paused:true,excluded:true,allowListConfigured:true,allowed:false,isGroup:true,replyInGroups:false,botEnabled:false}).reason,'chat-paused'));
test('excluded chat wins over allow-list',()=>assert.equal(evaluateChatPolicy({excluded:true,allowListConfigured:true,allowed:true,botEnabled:true}).reason,'chat-excluded'));
test('allow-list blocks unapproved contact',()=>assert.equal(evaluateChatPolicy({allowListConfigured:true,allowed:false,botEnabled:true}).reason,'not-allow-listed'));
test('group option precedes global pause',()=>assert.equal(evaluateChatPolicy({isGroup:true,replyInGroups:false,botEnabled:false}).reason,'groups-disabled'));
test('global pause blocks chat',()=>assert.equal(evaluateChatPolicy({botEnabled:false}).reason,'global-paused'));
test('eligible direct chat is allowed',()=>assert.deepEqual(evaluateChatPolicy({botEnabled:true}),{allowed:true,reason:'allowed'}));
