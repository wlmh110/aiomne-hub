// Persisted agent identity/config: ~/.aiomne/agent.json
//
// The desktop GUI writes the same file through POST /config, so it doubles as
// the agent's saved settings. CLI/env override saved values at startup; changes
// made at runtime are written back here so a restart keeps them.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentMode } from '@aiomne/protocol';

export const DEFAULT_HUB = 'ws://127.0.0.1:8787';

/** The three security modes, in increasing order of trust. */
export const AGENT_MODES: readonly AgentMode[] = ['plan', 'edit', 'bypass'];

export function isAgentMode(v: unknown): v is AgentMode {
  return typeof v === 'string' && (AGENT_MODES as readonly string[]).includes(v);
}

export interface StoredConfig {
  id: string;
  name: string;
  hub: string;
  token: string;
  room: string;
  tags: string[];
  mode: AgentMode;
  /** Optional end-to-end encryption secret (never sent to the hub). */
  e2e?: string;
}

/**
 * One-time migration: copy the most recent legacy home (~/.aideskhive, then
 * ~/.fleetkit) to ~/.aiomne when the new home does not exist yet.
 */
function migrateLegacyHome(): void {
  try {
    const next = path.join(os.homedir(), '.aiomne');
    if (fs.existsSync(next)) return;
    for (const legacyName of ['.aideskhive', '.fleetkit']) {
      const legacy = path.join(os.homedir(), legacyName);
      if (!fs.existsSync(legacy)) continue;
      fs.cpSync(legacy, next, { recursive: true });
      console.error(`[agent] migrated legacy config ${legacy} -> ${next}`);
      return;
    }
  } catch {
    /* migration is best effort: a fresh config still works */
  }
}

export function aiomneHome(): string {
  migrateLegacyHome();
  return path.join(os.homedir(), '.aiomne');
}

export function agentConfigPath(): string {
  return path.join(aiomneHome(), 'agent.json');
}

/** Never throws: a missing/corrupt/read-only config simply yields {}. */
export function loadStoredConfig(): Partial<StoredConfig> {
  try {
    const raw = fs.readFileSync(agentConfigPath(), 'utf8');
    const j = JSON.parse(raw) as Partial<StoredConfig>;
    if (!j || typeof j !== 'object') return {};
    const out: Partial<StoredConfig> = {};
    if (typeof j.id === 'string' && j.id) out.id = j.id;
    if (typeof j.name === 'string' && j.name) out.name = j.name;
    if (typeof j.hub === 'string' && j.hub) out.hub = j.hub;
    if (typeof j.token === 'string' && j.token) out.token = j.token;
    if (typeof j.room === 'string' && j.room) out.room = j.room;
    if (Array.isArray(j.tags)) out.tags = j.tags.filter((t): t is string => typeof t === 'string');
    if (j.mode === 'plan' || j.mode === 'edit' || j.mode === 'bypass') out.mode = j.mode;
    if (typeof j.e2e === 'string' && j.e2e) out.e2e = j.e2e;
    return out;
  } catch {
    return {};
  }
}

/**
 * Merge `patch` into the stored config and write it atomically-ish. The file can
 * contain the room token, so try to keep it 0600 (best effort on Windows).
 */
export function saveStoredConfig(patch: Partial<StoredConfig>): void {
  const file = agentConfigPath();
  try {
    const next: Partial<StoredConfig> = { ...loadStoredConfig(), ...patch };
    if (patch.tags) next.tags = patch.tags;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* Windows: mode bits are mostly a no-op */
    }
  } catch (e) {
    console.error('[agent] could not save config:', (e as Error).message);
  }
}

/** Stable machine id: reuse the stored one, otherwise mint + persist it. */
export function resolveIdentity(stored: Partial<StoredConfig> = loadStoredConfig()): { id: string; name: string } {
  if (stored.id) return { id: stored.id, name: stored.name || os.hostname() };
  const id = randomUUID();
  const name = os.hostname();
  saveStoredConfig({ id, name });
  return { id, name };
}
