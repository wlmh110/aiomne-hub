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

/** Credentials belong in separate settings, never in a public Hub address. */
export function isHubAddress(value: string): boolean {
  if (!/^(?:https?|wss?):\/\/[^/?#\\\s]+/i.test(value) || /[?#\\\s]/.test(value)) return false;
  try {
    const url = new URL(value);
    return !!url.hostname && !url.username && !url.password;
  } catch { return false; }
}

/** Keep the reverse-proxy path and TLS policy in the credential scope. */
export function sameHubAddress(a: string, b: string): boolean {
  if (!isHubAddress(a) || !isHubAddress(b)) return false;
  const endpoint = (raw: string) => new URL(raw.replace(/^http/i, 'ws')).href.replace(/\/+$/, '');
  return endpoint(a) === endpoint(b);
}

/** Resolve environment/CLI overrides only after the final destination is
 * known. Changing --hub alone must never send the saved token elsewhere. */
export function startupAccess(stored: Partial<StoredConfig>, target: string,
  explicit: Partial<Pick<StoredConfig, 'token' | 'e2e' | 'mode'>>) {
  const same = sameHubAddress(stored.hub || DEFAULT_HUB, target);
  return {
    token: explicit.token ?? (same ? stored.token ?? '' : ''),
    e2e: explicit.e2e ?? (same ? stored.e2e : undefined),
    mode: explicit.mode ?? (same ? stored.mode : undefined) ?? 'plan',
  } as const;
}

/** The three security modes, in increasing order of trust. */
export const AGENT_MODES: readonly AgentMode[] = ['plan', 'edit', 'bypass'];

export function isAgentMode(v: unknown): v is AgentMode {
  return typeof v === 'string' && (AGENT_MODES as readonly string[]).includes(v);
}

/** Only for an invited computer. Never part of the public AgentInfo or LocalConfig. */
export interface JoinedIdentity {
  id: string;
  privateKey: string;
  grantKey: string;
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
  joined?: JoinedIdentity;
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
    if (j.joined && typeof j.joined === 'object') {
      const { id, privateKey, grantKey } = j.joined;
      if (typeof id === 'string' && /^[\w-]{22}$/.test(id) &&
          typeof privateKey === 'string' && /^[\w-]{100,400}$/.test(privateKey) &&
          typeof grantKey === 'string' && /^[\w-]{43}$/.test(grantKey)) {
        out.joined = { id, privateKey, grantKey };
      }
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Commit one complete private config. A failed save must leave the previous
 * token and room key available to the next process.
 */
export function saveStoredConfig(patch: Partial<StoredConfig>): boolean {
  const file = agentConfigPath();
  const pending = file + '.' + randomUUID() + '.tmp';
  try {
    const next: Partial<StoredConfig> = { ...loadStoredConfig(), ...patch };
    if (patch.tags) next.tags = patch.tags;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(pending, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flush: true, flag: 'wx' });
    fs.renameSync(pending, file);
    return true;
  } catch {
    try { fs.unlinkSync(pending); } catch { /* no pending file */ }
    console.error('[agent] could not save config');
    return false;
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
