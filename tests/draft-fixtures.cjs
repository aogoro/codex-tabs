'use strict';

// Audited native key-generation shapes; identifiers may change between builds.
const COMPOSER_KEY_FIXTURE = 'function key(e){switch(e.kind){case`new`:switch(e.entrypoint){case`home`:return e.homeDraftKey??e.draftThreadLocationId??(e.gptId==null?location({entrypoint:`home`}):`gpt-draft:${e.gptId}`);case`panel`:return location({entrypoint:e.entrypoint});case`pull-request-review`:return e.draftThreadLocationId;case`preview`:return preview(e.draftThreadLocationId,e.previewId);case`library-preview`:return`library-preview:${e.previewId}`}case`local`:return e.clientThreadId;case`cloud`:return`cloud:${e.taskId}`;case`chatgpt`:return e.draftThreadLocationId??`chatgpt:${e.conversationId??`new`}`;case`other`:return`other`}}';
const CHATGPT_HOME_KEY_FIXTURE = 'function homeKey(e,t,n){let{accountId:r,accountLoading:i,authMethod:a,authenticatedAccountId:o,userId:s}=e.get(auth);return n!==`comparison`&&a===`chatgpt`&&(r===o||i&&r==null)&&o!=null&&s!=null?JSON.stringify([s,o,t??`new-conversation`,...n==null?[]:[n]]):null}';

module.exports = { COMPOSER_KEY_FIXTURE, CHATGPT_HOME_KEY_FIXTURE };
