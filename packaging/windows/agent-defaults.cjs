// Shared by the Electron and Tauri installers. Never package a local runtime config.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const template = path.join(__dirname, 'agent', 'agent-config.example.json');
const defaults = {
  hub: 'ws://127.0.0.1:8787',
  room: 'main',
  token: '',
  mode: 'plan',
  name: '',
  e2e: '',
  tags: [],
};

// Compare all fields, including any duplicate JSON keys or accidental additions.
// Do not echo JSON parse errors or differences that may contain credentials.
function readDefaults(file) {
  const content = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  if (content.trim() !== JSON.stringify(defaults, null, 2)) {
    throw new Error('Expected the unmodified local-only installer defaults with empty token and e2e in ' + file);
  }
  return content;
}

function stageDefaults(dir) {
  const data = readDefaults(template);
  fs.writeFileSync(path.join(dir, 'agent-config.json'), data, { flag: 'wx' });
}

function verifyDefaults(dir) {
  readDefaults(path.join(dir, 'agent-config.json'));
}

module.exports = { stageDefaults, verifyDefaults };

if (require.main === module) {
  const [, , command, dir] = process.argv;
  if (command === 'stage') stageDefaults(dir);
  else if (command === 'verify') verifyDefaults(dir);
  else throw new Error('Expected stage or verify and an agent payload directory');
}
