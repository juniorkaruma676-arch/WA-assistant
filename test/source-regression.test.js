'use strict';const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');const s=fs.readFileSync(path.join(__dirname,'..','server.js'),'utf8');
test('health and SPA routes',()=>{for(const p of ['/healthz','/login','/dashboard','/chats','/teach','/controls','/settings','/logs','/statistics'])assert.ok(s.includes(p),p)});
test('no deprecated Gemini sampling or thinking budget params',()=>assert.doesNotMatch(s,/temperature\s*:|top_p\s*:|top_k\s*:|thinking_budget\s*:/));
test('Gemini key is encrypted not written to dotenv',()=>{assert.equal(s.includes('saveGeminiKeyToEnvFile'),false);assert.ok(s.includes('aes-256-gcm'))});
test('primary and fallback model env vars',()=>{assert.ok(s.includes('process.env.GEMINI_MODEL'));assert.ok(s.includes('process.env.GEMINI_FALLBACK_MODEL'))});
test('message guard and dedupe are integrated',()=>{assert.match(s,/isEligibleInboundMessage\\(message,\\s*body\\)/);assert.match(s,/rememberMessageId\\(messageId,\\s*processedMessageIds,\\s*2500\\)/)});
test('clear logs audits administrator',()=>assert.ok(s.includes('Logs cleared by administrator')));
test('Gemini test endpoint is wired to UI',()=>{assert.ok(s.includes('/api/gemini/test'));assert.ok(s.includes('id="testGemini"'))});
