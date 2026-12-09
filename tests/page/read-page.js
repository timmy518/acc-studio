'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { loadChatPage } = require('../../src/server/chat-page');

function webDirFor(serverFile) {
  const dir = path.dirname(path.resolve(serverFile));
  const candidates = [path.resolve(dir, '../../web'), path.join(dir, 'web'), dir];
  return candidates.find(p => fs.existsSync(path.join(p, 'chat.html'))) || candidates[0];
}

function readPage(serverFile) {
  return loadChatPage(webDirFor(serverFile));
}

module.exports = { readPage, webDirFor };
