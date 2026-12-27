'use strict';
function evaluateChatPolicy(input={}){if(input.paused)return{allowed:false,reason:'chat-paused'};if(input.excluded)return{allowed:false,reason:'chat-excluded'};if(input.allowListConfigured&&!input.allowed)return{allowed:false,reason:'not-allow-listed'};if(input.isGroup&&!input.replyInGroups)return{allowed:false,reason:'groups-disabled'};if(!input.botEnabled)return{allowed:false,reason:'global-paused'};return{allowed:true,reason:'allowed'}}
module.exports={evaluateChatPolicy};
