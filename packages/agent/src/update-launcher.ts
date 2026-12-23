import { type KeyObject } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { compileFunction } from 'node:vm';
import {
  CLIENT_VERSION, MAX_PACKAGE, RELEASE_KEY, newer, preferences, readFile, stable, verifyBundle, writeAtomic,
} from './update-bundle.js';

function readCandidate(file: string, key: KeyObject) {
  try {
    const bytes = readFile(file, MAX_PACKAGE);
    return { bytes, bundle: verifyBundle(bytes, key) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[updates] ignored invalid package');
  }
}

// A failed trial stays quarantined until the user explicitly retries or a
// newer release appears. If it never bound the port, active.json is untouched.
export function failedTrial(dir: string): string | undefined {
  try {
    const version = readFile(path.join(dir, 'trial')).toString();
    return stable(version) ? version : undefined;
  } catch { return undefined; }
}

export function launchInstalled(dir: string, entry: string, key = RELEASE_KEY): boolean {
  const activePath = path.join(dir, 'active.json');
  const pendingPath = path.join(dir, 'pending.json');
  const trialPath = path.join(dir, 'trial');
  const active = readCandidate(activePath, key);
  const prefs = preferences(dir);
  const pending = prefs.enabled || prefs.manual ? readCandidate(pendingPath, key) : undefined;
  for (const candidate of [pending, active]) {
    if (!candidate) continue;
    const { version, agent } = candidate.bundle;
    if (!newer(version, CLIENT_VERSION)) continue;
    const trial = candidate === pending;
    if (trial && ((!prefs.enabled && prefs.manual !== version) ||
        (active && !newer(version, active.bundle.version)) || failedTrial(dir) === version)) continue;
    try {
      if (trial) writeAtomic(trialPath, version);
      // Compile exactly the verified bytes, never require a file from the cache.
      // Use the original package's require for built-ins and its node-pty addon.
      const run = compileFunction(agent, ['exports', 'require', 'module', '__filename', '__dirname'], { filename: entry });
      const mod = { exports: {} as { VERSION?: string; start?: (ready: () => void, busy: () => void) => void } };
      run(mod.exports, createRequire(entry), mod, entry, path.dirname(entry));
      if (mod.exports.VERSION !== version || typeof mod.exports.start !== 'function') throw new Error('Bad entry point');
      mod.exports.start(() => {
        if (!trial) return;
        try {
          writeAtomic(activePath, candidate.bytes);
          fs.rmSync(pendingPath, { force: true });
          fs.rmSync(trialPath, { force: true });
        } catch {
          console.warn('[updates] could not persist the active version');
        }
      }, () => {
        // A second launch can lose the port race to the still-running client.
        // This says nothing about the health of the new version.
        if (trial && failedTrial(dir) === version) {
          try { fs.unlinkSync(trialPath); } catch { /* already cleared */ }
        }
      });
      return true;
    } catch {
      console.warn('[updates] client package could not start, falling back');
    }
  }
  return false;
}
