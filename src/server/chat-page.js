'use strict';

const fs = require('node:fs');
const path = require('node:path');

// A dedicated Windows profile can limit session discovery without being a lab.
function loadChatPage(webDir, isolated = process.env.WORK_ISOLATE_IMPORTS === '1' && !process.env.ACC_DESKTOP_LANG, read = fs.readFileSync) {
  const html = read(path.join(webDir, 'chat.html'), 'utf8');
  return html.replace('{{CHAT_TITLE}}', isolated ? 'ACC Studio · 작업 버전 시험판' : 'ACC Studio — Agent Chat & Code')
    .replace('{{CHAT_HEADING}}', isolated ? 'ACC Studio · 시험판' : 'ACC Studio');
}

module.exports = { loadChatPage };
