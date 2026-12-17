// AIOmne-side AI session and project metadata overlay.
//
// Provider transcripts are the source of truth for *content*, but not every
// provider lets a client change a session's name or archive it (dsh has no such
// API, claude has no CLI here). The overlay gives every provider the same
// management surface without touching provider data:
//
//   ~/.aiomne/ai-meta.json   { "<provider>\0<id>": { title?, pinned?, archived?,
//                              hidden?, deletedAt?, updatedAt },
//                            "project:<normalized cwd>": { title, updatedAt } }
//
// Codex additionally persists renames/archives natively through the app-server
// (`thread/name/set`, `thread/archive`). The overlay stays authoritative for the
// display title so a UI change never depends on the provider being online.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { normalizeProjectCwd, type AiProviderId, type AiSessionSummary } from '@aiomne/protocol';
import { aiomneHome } from '../config.js';
import { AgentError } from '../errors.js';

export interface AiSessionMeta {
  /** Explicit WebUI creation, separate from the native client's list. */
  createdByAiomne?: boolean;
  /** Display title override (overlay always wins over the provider title). */
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  /** Hidden from the default list (deleted-via-overlay, or user hide). */
  hidden?: boolean;
  /** Unix ms of the delete/hide, when it came from `ai.delete`. */
  deletedAt?: number;
  updatedAt: number;
}

export type AiSessionMetaPatch = Partial<Omit<AiSessionMeta, 'updatedAt'>>;

export function metaKey(provider: AiProviderId, id: string): string {
  return `${provider}\u0000${id}`;
}

// Session keys always contain NUL. A project key never does, so a session
// rename or deletion cannot target a directory. Legacy stores retain title.
function projectMetaKey(cwd: string): string {
  return 'project:' + normalizeProjectCwd(cwd).key;
}

function sameVersion(a?: fs.Stats, b?: fs.Stats): boolean {
  return a?.ino === b?.ino && a?.size === b?.size && a?.mtimeMs === b?.mtimeMs && a?.ctimeMs === b?.ctimeMs;
}

function readOverlay(file: string): Record<string, AiSessionMeta> {
  const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid metadata object');
  return parsed as Record<string, AiSessionMeta>;
}

/** Persisted, mtime-cached metadata overlay shared by the registry and tests. */
export class AiMetaStore {
  private cache: { path: string; stat: fs.Stats; data: Record<string, AiSessionMeta> } | null = null;
  private readonly explicit?: string;

  constructor(file?: string) {
    this.explicit = file;
  }

  /** `AIOMNE_AI_META` is read lazily so tests can point it at a temp file. */
  path(): string {
    return this.explicit ?? process.env.AIOMNE_AI_META ?? path.join(aiomneHome(), 'ai-meta.json');
  }

  private read(): Record<string, AiSessionMeta> {
    const file = this.path();
    const data: Record<string, AiSessionMeta> = Object.create(null);
    try {
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat) return data;
      if (this.cache?.path === file && sameVersion(this.cache.stat, stat)) return this.cache.data;
      for (const [key, entry] of Object.entries(readOverlay(file))) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        data[key] = {
          ...(entry.createdByAiomne === true ? { createdByAiomne: true } : {}),
          ...(typeof entry.title === 'string' && entry.title ? { title: entry.title } : {}),
          ...(typeof entry.pinned === 'boolean' ? { pinned: entry.pinned } : {}),
          ...(typeof entry.archived === 'boolean' ? { archived: entry.archived } : {}),
          ...(entry.hidden === true ? { hidden: true } : {}),
          ...(typeof entry.deletedAt === 'number' ? { deletedAt: entry.deletedAt } : {}),
          updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0,
        };
      }
      this.cache = { path: file, stat, data };
    } catch {
      // A broken overlay must not stop transcript discovery. Writes below
      // always read the original file strictly, never this fallback value.
      this.cache = null;
    }
    return data;
  }

  private update(key: string, patch?: AiSessionMetaPatch): AiSessionMeta | undefined {
    const file = this.path();
    const before = fs.statSync(file, { throwIfNoEntry: false });
    // Read a fresh copy to preserve other writers' fields. Never mutate the
    // cached snapshot before the atomic replacement has actually succeeded.
    let data: Record<string, AiSessionMeta>;
    try {
      data = before ? readOverlay(file) : {};
      if (Object.values(data).some(v => !v || typeof v !== 'object' || Array.isArray(v))) {
        throw new Error('Invalid metadata record');
      }
    } catch {
      throw new AgentError('INTERNAL', 'ai.meta: cannot read existing metadata safely, file unchanged');
    }
    const previous = data[key];
    if (!patch && !previous) return undefined;
    const next = patch ? { ...previous, ...patch, updatedAt: Date.now() } : undefined;
    if (next) data[key] = next;
    else delete data[key];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      if (!sameVersion(before, fs.statSync(file, { throwIfNoEntry: false }))) {
        throw new AgentError('BUSY', 'ai.meta: metadata changed while saving, retry the update', true);
      }
      fs.renameSync(tmp, file);
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch { /* already absent or inaccessible */ }
      throw error;
    }
    this.cache = null;
    return next ?? previous;
  }

  get(provider: AiProviderId, id: string): AiSessionMeta | undefined {
    return this.read()[metaKey(provider, id)];
  }

  all(): Record<string, AiSessionMeta> {
    return this.read();
  }

  patch(provider: AiProviderId, id: string, patch: AiSessionMetaPatch): AiSessionMeta {
    return this.update(metaKey(provider, id), patch)!;
  }

  remove(provider: AiProviderId, id: string): boolean {
    return !!this.update(metaKey(provider, id));
  }

  setProjectName(cwd: string, name: string): void {
    if (!cwd.trim() || cwd.includes('\0')) throw new AgentError('BAD_REQUEST', 'ai.meta: invalid project directory');
    this.update(projectMetaKey(cwd), name ? { title: name } : undefined);
  }
}

/** Process-wide overlay (tests swap `AIOMNE_AI_META` before importing). */
export const aiMeta = new AiMetaStore();

/** Merge the overlay onto one provider summary (title / pin / archive / hidden). */
export function applySessionMeta(summary: AiSessionSummary, snapshot = aiMeta.all()): AiSessionSummary {
  const meta = snapshot[metaKey(summary.provider, summary.id)];
  const projectName = summary.cwd && !summary.cwd.includes('\0') ? snapshot[projectMetaKey(summary.cwd)]?.title : undefined;
  if (!meta && !projectName) return summary;
  return {
    ...summary,
    ...(projectName ? { projectName } : {}),
    ...(meta?.createdByAiomne ? { createdByAiomne: true } : {}),
    ...(meta?.title ? { title: meta.title } : {}),
    ...(meta?.pinned !== undefined ? { pinned: meta.pinned } : {}),
    ...(meta?.archived !== undefined ? { archived: meta.archived } : {}),
    ...(meta?.hidden ? { hidden: true } : {}),
  };
}

/** True when `ai.delete`/hide removed this session from the default list. */
export function isSessionHidden(summary: AiSessionSummary): boolean {
  return summary.hidden === true || aiMeta.get(summary.provider, summary.id)?.hidden === true;
}
