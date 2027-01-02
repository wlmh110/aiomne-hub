// Import before the adapters, which capture os.homedir() on module load.
// The test's normal tmp-directory cleanup also removes these fake transcripts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const offlineHome = process.argv.includes('--offline')
  ? fs.mkdtempSync(path.join(os.tmpdir(), 'aiomne-offline-'))
  : undefined;

if (offlineHome) {
  process.env.HOME = process.env.USERPROFILE = offlineHome;
  process.env.CODEX_HOME = path.join(offlineHome, '.codex');
  process.env.DSH_HOME = path.join(offlineHome, '.dsh');
  process.env.AIOMNE_AI_META = path.join(offlineHome, 'ai-meta.json');
  for (const key of Object.keys(process.env)) {
    if (/^AIOMNE_(CODEX_|SHIM_|DSH_BIN$)/.test(key)) delete process.env[key];
  }
  fs.mkdirSync(path.join(process.env.CODEX_HOME, 'sessions'), { recursive: true });
  if (os.homedir() !== offlineHome) throw new Error('Failed to isolate test home');
}
