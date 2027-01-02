// AI provider registry + the `ai.*` data/control surface.
//
// The registry is provider-agnostic: adapters (codex/claude/dsh) are registered
// in order and expose the same normalized `AiSessionSummary` / `AiEvent` model.
// It also owns the `ai.session` live-event fan-out used by `ai.watch` and by
// `ai.send` (provider stdout → classified events → watchers).
import fs from 'node:fs';
import path from 'node:path';
import type {
  AiApproveArgs,
  AiAnswerArgs,
  AiAnswerData,
  AiApproveData,
  AiDeleteArgs,
  AiDeleteData,
  AiEvent,
  AiEventKind,
  AiExportArgs,
  AiExportData,
  AiForkArgs,
  AiForkData,
  AiInterruptArgs,
  AiCancelQueuedArgs,
  AiCancelQueuedData,
  AiInterruptData,
  AiMetaArgs,
  AiMetaData,
  AiNewArgs,
  AiNewData,
  AiPendingApproval,
  AiProviderDescriptor,
  AiProviderId,
  AiQueueArgs,
  AiQueueData,
  AiUpdateQueueArgs,
  AiUpdateQueueData,
  AiSearchArgs,
  AiSearchData,
  AiSearchHit,
  AiSendArgs,
  AiSendData,
  AiSessionDetail,
  AiSessionSummary,
  AiSessionUsage,
  AiSteerArgs,
  AiSteerData,
  AiUsage,
  AiUsageArgs,
  AiUsageData,
  AiUsageProvider,
} from '@aiomne/protocol';
import { AI_MAX_PAGE, normalizeProjectCwd } from '@aiomne/protocol';
import { AgentError, toFleetError } from '../errors.js';
import { createProjectDirectory, parseProject, projectRoot } from './projects.js';
import { aiControl } from './control.js';
import { createClaudeAdapter } from './claude.js';
import { createCodexAdapter } from './codex.js';
import { createDshAdapter } from './dsh.js';
import { aiMeta, applySessionMeta, type AiSessionMetaPatch } from './meta.js';
import type { AiFollowHandle, AiFollowHooks, AiProviderAdapter, AiSessionQuery } from './types.js';

export interface AiListOptions {
  deferProviders?: boolean;
  provider?: string;
  query?: string;
  limit?: number;
  /** Include hidden/archived sessions (admin/debug views). */
  includeHidden?: boolean;
}

export interface AiListResult {
  sessions: AiSessionSummary[];
  providers: AiProviderDescriptor[];
  total: number;
}

type SessionListener = (event: AiEvent) => void;

/** Search caps: bounded so an explicit search never scans a whole machine. */
const SEARCH_MAX_SESSIONS = 30;
const SEARCH_MAX_EVENTS = 2000;
const SEARCH_MAX_HITS = 200;
const EXPORT_DEFAULT_EVENTS = 20_000;
const EXPORT_MAX_EVENTS = 50_000;

function sessionKey(provider: string, id: string): string {
  return `${provider}\u0000${id}`;
}

function matchingLabel(session: AiSessionSummary, needle: string): string | undefined {
  return [session.title, session.projectName, session.cwd, session.id].find(label => label?.toLowerCase().includes(needle));
}

export class AiRegistry {
  private adapters: AiProviderAdapter[] = [];
  private byId = new Map<string, AiProviderAdapter>();
  private listeners = new Map<string, Set<SessionListener>>();
  /** Last live `ai.send` events per session, for watchers that attach late. */
  private liveHistory = new Map<string, AiEvent[]>();

  constructor(adapters: AiProviderAdapter[] = []) {
    for (const adapter of adapters) this.register(adapter);
  }

  /** Register a provider adapter. Re-registering the same id replaces it (order kept). */
  register(adapter: AiProviderAdapter): void {
    const existing = this.byId.get(adapter.id);
    if (existing) {
      const at = this.adapters.indexOf(existing);
      if (at >= 0) this.adapters[at] = adapter;
    } else {
      this.adapters.push(adapter);
    }
    this.byId.set(adapter.id, adapter);
  }

  /** Providers in display order. */
  listAdapters(): readonly AiProviderAdapter[] {
    return this.adapters;
  }

  getAdapter(provider: string): AiProviderAdapter | undefined {
    return this.byId.get(provider);
  }

  private probing?: Promise<AiProviderDescriptor[]>;

  /** Share the cold control-channel handshake with a concurrent ai.providers. */
  providers(): Promise<AiProviderDescriptor[]> {
    return this.probing ??= this.describeProviders().finally(() => { this.probing = undefined; });
  }

  private async describeProviders(): Promise<AiProviderDescriptor[]> {
    return Promise.all(this.adapters.map(async (adapter): Promise<AiProviderDescriptor> => {
      try {
        const description = await adapter.describe();
        return description.capabilities.create ? { ...description, projectRoot: projectRoot() } : description;
      } catch (e) {
        return {
          id: adapter.id,
          label: adapter.label,
          kind: adapter.kind,
          capabilities: adapter.capabilities,
          status: 'error',
          roots: adapter.roots(),
          error: (e as Error).message || String(e),
        };
      }
    }));
  }

  /* -------------------------------------------------------------- sessions */

  async listSessions(opts: AiListOptions = {}): Promise<AiListResult> {
    const wanted = opts.provider ? this.adapters.filter((a) => a.id === opts.provider) : this.adapters;
    if (opts.provider && !wanted.length) {
      throw new AgentError('UNSUPPORTED', `unknown AI provider: ${opts.provider} (known: ${this.adapters.map((a) => a.id).join(', ')})`);
    }
    const providersPending = this.providers();
    const failures = new Map<string, string>();
    const lists = await Promise.all(wanted.map(async (adapter) => {
      try {
        return await adapter.listSessions();
      } catch (e) {
        failures.set(adapter.id, (e as Error).message || String(e));
        return [];
      }
    }));
    // The UI can render history before optional CLI helpers start. Preserve
    // complete descriptors for legacy callers and when reporting a list error.
    const ready = opts.deferProviders && !failures.size
      ? await Promise.race([providersPending, new Promise<AiProviderDescriptor[]>((resolve) => setTimeout(() => resolve([]), 20))])
      : await providersPending;
    const providers = ready.map((p): AiProviderDescriptor => failures.has(p.id)
      ? { ...p, status: 'error', error: failures.get(p.id) } : p);
    const meta = aiMeta.all();
    const merged = lists.flat().map((s) => applySessionMeta(s, meta)).filter((s) => opts.includeHidden || !s.hidden);
    // Pinned sessions surface first (then the normal recency order).
    merged.sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true) || b.updatedAt - a.updatedAt);
    const needle = opts.query?.trim().toLowerCase();
    const filtered = needle ? merged.filter(s => matchingLabel(s, needle)) : merged;
    const limit = Math.max(1, Math.trunc(opts.limit ?? 200));
    return { sessions: filtered.slice(0, limit), providers, total: filtered.length };
  }

  async getSession(provider: string, id: string, query: AiSessionQuery = {}): Promise<AiSessionDetail> {
    const adapter = this.byId.get(provider);
    if (!adapter) throw new AgentError('UNSUPPORTED', `unknown AI provider: ${provider}`);
    const limit = Math.min(AI_MAX_PAGE, Math.max(1, Math.trunc(query.limit ?? 500)));
    const offset = Math.max(0, Math.trunc(query.offset ?? 0));
    const kinds: readonly AiEventKind[] | undefined = query.kinds?.length ? query.kinds : undefined;
    // Keep metadata overlays off provider-owned objects, including cached details.
    const detail = { ...await adapter.getSession(id, { offset, limit, kinds, withRaw: query.withRaw, tail: query.tail,
      ...(query.acceptPreview && { acceptPreview: true }) }) };
    if (detail.summary) detail.summary = applySessionMeta(detail.summary);
    if (detail.preview) return detail;
    // Approval requests block the provider turn; expose them on the session
    // detail so a UI can render/answer them (adapter-owned, live state).
    if (!detail.pendingApprovals || detail.pendingApprovals.length === 0) {
      const pending = adapter.pendingApprovals?.(id) ?? [];
      if (pending.length) detail.pendingApprovals = pending;
    }
    return detail;
  }

  /* ----------------------------------------------------------------- watch */

  /** Fan a live (non-durable) provider event out to `ai.session` watchers. */
  emitSessionEvent(provider: AiProviderId, id: string, event: AiEvent): void {
    const key = sessionKey(provider, id);
    const history = this.liveHistory.get(key) ?? [];
    history.push(event);
    if (history.length > 200) history.splice(0, history.length - 200);
    this.liveHistory.set(key, history);
    for (const listener of this.listeners.get(key) ?? []) {
      try {
        listener(event);
      } catch {
        /* a broken listener must not break the provider stream */
      }
    }
  }

  onSessionEvents(provider: AiProviderId, id: string, listener: SessionListener): () => void {
    const key = sessionKey(provider, id);
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.listeners.delete(key);
    };
  }

  /**
   * Tail a session: durable transcript events older than/equal to `sinceSeq` are
   * skipped, everything appended after is emitted; live `ai.send` stdout events
   * are emitted as they arrive.
   */
  follow(provider: string, id: string, sinceSeq: number, hooks: AiFollowHooks): AiFollowHandle {
    const adapter = this.byId.get(provider);
    if (!adapter) throw new AgentError('UNSUPPORTED', `unknown AI provider: ${provider}`);
    if (!adapter.follow) throw new AgentError('UNSUPPORTED', `provider ${provider} does not support ai.watch`);
    const fileHandle = adapter.follow(id, Number.isFinite(sinceSeq) ? sinceSeq : -1, hooks);
    const offLive = this.onSessionEvents(provider, id, (event) => {
      try {
        hooks.onEvents([event]);
      } catch (e) {
        hooks.onError?.(e instanceof Error ? e : new Error(String(e)));
      }
    });
    return {
      close: (): void => {
        fileHandle.close();
        offLive();
      },
    };
  }

  /* ------------------------------------------------------------- ai.new */

  /**
   * Start a brand-new provider session. The adapter owns the provider-specific
   * way to create a thread (codex app-server/CLI, dsh headless); it streams the
   * first turn through `emit`, which is routed to `ai.session` watchers by the
   * session id the provider reports.
   */
  async newSession(args: AiNewArgs): Promise<AiNewData> {
    const adapter = this.byId.get(args.provider);
    if (!adapter) throw new AgentError('UNSUPPORTED', `unknown AI provider: ${args.provider}`);
    if (!adapter.capabilities.create) await adapter.ensureCapabilities?.();
    if (!adapter.capabilities.create || !adapter.create) {
      throw new AgentError(
        'UNSUPPORTED',
        `provider ${args.provider} does not support ai.new: no channel to start a new session (see ai.providers error field)`,
      );
    }
    const { createProject, ...session } = args;
    const project = parseProject(createProject, session.cwd);
    const cwd = project && await createProjectDirectory(project);
    if (cwd) session.cwd = cwd;
    let result: AiNewData;
    try {
      result = await adapter.create(session, (id, event) => this.emitSessionEvent(args.provider, id, event));
    } catch (error) {
      if (!cwd) throw error;
      // A provider may already have started writing. Keep the folder and
      // prevent automatic retries even when the original error was transient.
      const failure = toFleetError(error);
      throw new AgentError(failure.code, `项目目录已创建（${cwd}）。请先检查会话列表，确认未创建会话后可选「已有目录」继续。\n${failure.message}`);
    }
    if (adapter.id === 'dsh' && result.id) {
      // Registration on the desktop and explicit creation in this UI are
      // independent. Never retry an already created session on a metadata error.
      try {
        aiMeta.patch(adapter.id, result.id, { createdByAiomne: true });
      } catch {
        console.warn('[agent] DSH session created, but its local visibility marker could not be saved');
      }
    }
    return cwd ? { ...result, cwd } : result;
  }

  /* ---------------------------------------------------- ai.search */

  /**
   * Full-text search across sessions: titles/cwd/id first, then a bounded scan
   * of each session's classified event text. `truncated` says the caps stopped
   * the scan, so a UI can offer "narrow the query" instead of pretending the
   * result is complete.
   */
  async search(args: AiSearchArgs): Promise<AiSearchData> {
    const needle = String(args.q ?? '').trim();
    if (!needle) throw new AgentError('BAD_REQUEST', 'ai.search: q must not be empty');
    const lower = needle.toLowerCase();
    const adapters = args.provider ? this.adapters.filter((a) => a.id === args.provider) : this.adapters;
    if (args.provider && !adapters.length) {
      throw new AgentError('UNSUPPORTED', `unknown AI provider: ${args.provider} (known: ${this.adapters.map((a) => a.id).join(', ')})`);
    }
    const limit = clamp(Math.trunc(args.limit ?? 50), 1, SEARCH_MAX_HITS);
    const hits: AiSearchHit[] = [];
    let scanned = 0;
    let truncated = false;
    for (const adapter of adapters) {
      let sessions: AiSessionSummary[] = [];
      try {
        const rows = await adapter.listSessions();
        const meta = aiMeta.all();
        sessions = rows.map((s) => applySessionMeta(s, meta)).filter((s) => !s.hidden);
      } catch {
        continue;
      }
      const candidates = sessions.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, SEARCH_MAX_SESSIONS);
      if (sessions.length > SEARCH_MAX_SESSIONS) truncated = true;
      for (const s of candidates) {
        scanned += 1;
        const base = { provider: s.provider, id: s.id, title: s.title, cwd: s.cwd, ...(s.projectName && { projectName: s.projectName }) };
        const label = matchingLabel(s, lower);
        if (label) {
          hits.push({ ...base, snippet: snippetAround(label, needle), score: 100 });
          continue;
        }
        try {
          const detail = await adapter.getSession(s.id, { offset: 0, limit: SEARCH_MAX_EVENTS, withRaw: false });
          if (detail.hasMore) truncated = true;
          let best: AiSearchHit | null = null;
          for (const event of detail.events) {
            const text = event.text;
            if (!text || !text.toLowerCase().includes(lower)) continue;
            const score = 10 + Math.min(20, countIn(text.toLowerCase(), lower));
            if (!best || score > best.score) {
              best = { ...base, kind: event.kind, seq: event.seq, time: event.time, snippet: snippetAround(text, needle), score };
            }
          }
          if (best) hits.push(best);
        } catch {
          /* unreadable transcript: skip it, keep searching the rest */
        }
        if (hits.length >= limit * 4) {
          truncated = true;
          break;
        }
      }
    }
    hits.sort((a, b) => b.score - a.score);
    return { hits: hits.slice(0, limit), scanned, truncated };
  }

  /* ------------------------------------------------------ ai.meta */

  /** Rename / pin / archive / hide: overlay always, native provider when it has an API. */
  async setMeta(args: AiMetaArgs): Promise<AiMetaData> {
    const adapter = this.requireAdapter(args.provider, 'ai.meta');
    if (args.cwd !== undefined || args.projectName !== undefined || args.syncCodexProject !== undefined) {
      if (args.title !== undefined || args.pinned !== undefined || args.archived !== undefined || args.hidden !== undefined) {
        throw new AgentError('BAD_REQUEST', 'ai.meta: project and session updates must be separate');
      }
      const { provider, id, cwd } = args;
      if (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0') || typeof args.projectName !== 'string') {
        throw new AgentError('BAD_REQUEST', 'ai.meta: project updates require a directory and projectName');
      }
      const projectName = args.projectName.trim();
      if ((!projectName && args.projectName !== '') || projectName.length > 200 || /[\u0000-\u001f\u007f]/.test(projectName)) {
        throw new AgentError('BAD_REQUEST', 'ai.meta: projectName must be 1–200 characters or an empty string to clear');
      }
      if (args.syncCodexProject !== undefined && (typeof args.syncCodexProject !== 'boolean' || (args.syncCodexProject && !projectName))) {
        throw new AgentError('BAD_REQUEST', 'ai.meta: syncCodexProject must be a boolean and requires a non-empty name when enabled');
      }
      // Only a currently discoverable session can authorize a project key.
      // Never resolve, open or rename a path supplied by the caller.
      const row = (await adapter.listSessions()).find(s => s.id === id && s.provider === provider);
      const summary = row && applySessionMeta(row);
      if (!summary || summary.hidden) throw new AgentError('NOT_FOUND', 'ai.meta: project session not found');
      if (!summary.cwd || normalizeProjectCwd(summary.cwd).key !== normalizeProjectCwd(cwd).key) {
        throw new AgentError('BAD_REQUEST', 'ai.meta: session directory does not match this project');
      }
      if (args.syncCodexProject) {
        const codex = this.requireAdapter('codex', 'ai.meta');
        if (!codex.renameProject) throw new AgentError('UNSUPPORTED', 'ai.meta: Codex project rename is unavailable');
        // Native sync is explicit. Do not fall back to an overlay on failure.
        await codex.renameProject(summary.cwd, projectName);
      }
      try {
        aiMeta.setProjectName(summary.cwd, projectName);
      } catch (error) {
        if (!args.syncCodexProject) throw error;
        throw new AgentError('INTERNAL', 'ai.meta: Codex project was renamed but AIOmne could not save the local name', true);
      }
      return {
        provider, id, projectName, via: args.syncCodexProject ? 'codex.appserver' : 'aiomne.overlay', title: summary.title,
        pinned: !!summary.pinned, archived: !!summary.archived, hidden: false,
      };
    }
    const patch: AiSessionMetaPatch = {};
    if (args.title !== undefined) {
      const title = String(args.title).trim();
      if (!title) throw new AgentError('BAD_REQUEST', 'ai.meta: title must not be empty');
      if (title.length > 200) throw new AgentError('BAD_REQUEST', 'ai.meta: title is too long (max 200)');
      patch.title = title;
    }
    if (args.pinned !== undefined) patch.pinned = args.pinned === true;
    if (args.archived !== undefined) patch.archived = args.archived === true;
    if (args.hidden !== undefined) patch.hidden = args.hidden === true;
    if (!Object.keys(patch).length) throw new AgentError('BAD_REQUEST', 'ai.meta: nothing to update (title/pinned/archived/hidden)');
    let via = 'aiomne.overlay';
    if (patch.title !== undefined && adapter.rename) {
      try {
        await adapter.rename(args.id, patch.title);
        via = 'codex.appserver';
      } catch {
        via = 'aiomne.overlay';
      }
    }
    if (args.archived !== undefined && adapter.archive) {
      try {
        await adapter.archive(args.id, args.archived);
        via = 'codex.appserver';
      } catch {
        via = 'aiomne.overlay';
      }
    }
    const meta = aiMeta.patch(args.provider, args.id, patch);
    const summary = await this.findSummary(args.provider, args.id);
    return {
      provider: args.provider,
      id: args.id,
      title: meta.title ?? summary?.title ?? args.id,
      pinned: meta.pinned ?? summary?.pinned ?? false,
      archived: meta.archived ?? summary?.archived ?? false,
      hidden: meta.hidden === true,
      via,
    };
  }

  /* ---------------------------------------------------- ai.delete */

  /**
   * Hide a session (default) or delete its transcript files. File removal is
   * restricted to files under the adapter's declared roots, so a provider cannot
   * be tricked into deleting arbitrary paths.
   */
  async deleteSession(args: AiDeleteArgs): Promise<AiDeleteData> {
    const adapter = this.requireAdapter(args.provider, 'ai.delete');
    // A Codex rawRef can point into a volume shared with another thread.
    // Only the provider knows which history is safe to delete. Plain hide
    // must never issue thread/delete, even on hosts with an app-server.
    if (args.deleteFiles && (adapter.deleteSession || args.provider === 'codex')) {
      if (!adapter.deleteSession) throw new AgentError('UNSUPPORTED', '此客户端不支持原生删除，未修改历史文件。');
      await adapter.deleteSession(args.id);
      aiMeta.patch(args.provider, args.id, { hidden: true, deletedAt: Date.now() });
      return { provider: args.provider, id: args.id, deleted: true, files: 0, via: 'codex.appserver' };
    }
    const files = new Set<string>();
    if (args.deleteFiles === true) {
      try {
        const first = await adapter.getSession(args.id, { offset: 0, limit: 1, withRaw: false });
        for (const event of first.events) if (event.rawRef?.file) files.add(event.rawRef.file);
        if (first.hasMore && first.total > 0) {
          const last = await adapter.getSession(args.id, { offset: Math.max(0, first.total - 1), limit: 1, withRaw: false });
          for (const event of last.events) if (event.rawRef?.file) files.add(event.rawRef.file);
        }
      } catch {
        /* unknown session id: the overlay still hides it */
      }
    }
    const roots = adapter.roots().map((root) => path.resolve(root));
    let removed = 0;
    for (const file of files) {
      const resolved = path.resolve(file);
      if (!roots.some((root) => resolved === root || resolved.startsWith(`${root}${path.sep}`))) continue;
      try {
        await fs.promises.rm(resolved, { force: true });
        removed += 1;
      } catch {
        /* locked file: the overlay still hides the session */
      }
    }
    if (removed) aiMeta.remove(args.provider, args.id);
    else aiMeta.patch(args.provider, args.id, { hidden: true, deletedAt: Date.now() });
    return {
      provider: args.provider,
      id: args.id,
      deleted: true,
      files: removed,
      via: removed ? 'files' : 'aiomne.overlay',
    };
  }

  /* ------------------------------------------------------ ai.fork */

  /** Fork a session into a new thread (codex app-server `thread/fork`). */
  async fork(args: AiForkArgs): Promise<AiForkData> {
    const adapter = this.requireAdapter(args.provider, 'ai.fork');
    if (!adapter.capabilities.fork || !adapter.fork) {
      throw new AgentError(
        'UNSUPPORTED',
        `provider ${args.provider} does not support ai.fork: no fork channel is available (see ai.providers error field)`,
      );
    }
    return adapter.fork(args, (id, event) => this.emitSessionEvent(args.provider, id, event));
  }

  /* ---------------------------------------------------- ai.export */

  /** Export a transcript as markdown (readable) or JSONL (one AiEvent per line). */
  async exportSession(args: AiExportArgs): Promise<AiExportData> {
    const adapter = this.requireAdapter(args.provider, 'ai.export');
    const format = args.format ?? 'markdown';
    if (format !== 'markdown' && format !== 'jsonl') throw new AgentError('BAD_REQUEST', 'ai.export: format must be "markdown" or "jsonl"');
    const limit = clamp(Math.trunc(args.limit ?? EXPORT_DEFAULT_EVENTS), 1, EXPORT_MAX_EVENTS);
    const events: AiEvent[] = [];
    let summary: AiSessionSummary | undefined;
    let offset = 0;
    let hasMore = true;
    while (hasMore && events.length < limit) {
      const page = await adapter.getSession(args.id, {
        offset,
        limit: Math.min(5000, limit - events.length),
        withRaw: false,
      });
      summary = page.summary ?? summary;
      events.push(...page.events);
      hasMore = page.hasMore;
      if (!page.events.length) break;
      offset += page.events.length;
    }
    const truncated = hasMore;
    const text =
      format === 'jsonl'
        ? events.map((event) => JSON.stringify(event)).join('\n')
        : exportMarkdown(summary ? applySessionMeta(summary) : undefined, events);
    return { provider: args.provider, id: args.id, format, text, bytes: Buffer.byteLength(text, 'utf8'), events: events.length, truncated };
  }

  /* ----------------------------------------------------- ai.usage */

  /** Legacy requests use only summaries. Read per-call data only for an
   * explicit selection, restricted to discovered, visible sessions. */
  async usage(args: AiUsageArgs = {}): Promise<AiUsageData> {
    const adapters = args.provider ? this.adapters.filter((a) => a.id === args.provider) : this.adapters;
    if (args.provider && !adapters.length) {
      throw new AgentError('UNSUPPORTED', `unknown AI provider: ${args.provider} (known: ${this.adapters.map((a) => a.id).join(', ')})`);
    }
    const providers: AiUsageProvider[] = [];
    const total = emptyUsage();
    const detailed = args.sessionIds !== undefined;
    const modelsBySession: AiSessionUsage[] = [];
    const failedProviders: string[] = [];
    let sessions = 0;
    for (const adapter of adapters) {
      const requested = detailed
        ? new Set(args.sessionIds!.filter(s => s.provider === adapter.id).map(s => s.id))
        : undefined;
      if (requested && !requested.size) continue;
      let list: AiSessionSummary[] = [];
      const tokens = emptyUsage();
      try {
        const rows = await adapter.listSessions();
        const meta = aiMeta.all();
        list = rows.filter(s => (!requested || requested.has(s.id)) && !applySessionMeta(s, meta).hidden);
        if (requested) {
          const details = list.length && adapter.modelUsage
            ? await adapter.modelUsage(list.map(s => s.id)) : [];
          const byId = new Map(details.map(s => [s.id, s]));
          for (const session of list) {
            const detail = byId.get(session.id);
            const models = detail?.models ?? (!adapter.modelUsage && session.tokens
              ? [{ model: session.model, tokens: session.tokens, estimated: true }] : []);
            modelsBySession.push({ ...detail, provider: adapter.id, id: session.id, models });
            for (const model of models) addUsage(tokens, model.tokens);
          }
        } else {
          for (const session of list) if (session.tokens) addUsage(tokens, session.tokens);
        }
      } catch {
        failedProviders.push(adapter.id);
        continue;
      }
      providers.push({ provider: adapter.id, sessions: list.length, tokens: finalizeUsage(tokens) });
      sessions += list.length;
      addUsage(total, tokens);
    }
    return { providers, sessions, tokens: finalizeUsage(total),
      ...(detailed ? { modelsBySession, ...(failedProviders.length ? { failedProviders } : {}) } : {}) };
  }

  private requireAdapter(provider: string, op: string): AiProviderAdapter {
    const adapter = this.byId.get(provider);
    if (!adapter) throw new AgentError('UNSUPPORTED', `${op}: unknown AI provider: ${provider}`);
    return adapter;
  }

  private async findSummary(provider: string, id: string): Promise<AiSessionSummary | undefined> {
    const adapter = this.byId.get(provider);
    if (!adapter) return undefined;
    try {
      return (await adapter.listSessions()).find((session) => session.id === id);
    } catch {
      return undefined;
    }
  }

  /* ------------------------------------------------------------ ai.send */

  async send(args: AiSendArgs, allowIdleHandoff = false): Promise<AiSendData> {
    const adapter = this.byId.get(args.provider);
    if (!adapter) throw new AgentError('UNSUPPORTED', `unknown AI provider: ${args.provider}`);
    if (!adapter.capabilities.send) await adapter.ensureCapabilities?.();
    if (!adapter.capabilities.send || !adapter.send) {
      throw new AgentError('UNSUPPORTED', `provider ${args.provider} does not support ai.send (read-only in this phase)`);
    }
    const data = await adapter.send(args, (event) => this.emitSessionEvent(args.provider, args.id, event), allowIdleHandoff);
    return data;
  }

  /* ----------------------------------------------------------- ai.queue */

  async queue(args: AiQueueArgs): Promise<AiQueueData> {
    const adapter = this.byId.get(args.provider);
    if (!adapter) throw new AgentError('UNSUPPORTED', `unknown AI provider: ${args.provider}`);
    if (!adapter.capabilities.queue) await adapter.ensureCapabilities?.();
    if (!adapter.capabilities.queue || !adapter.queue) {
      throw new AgentError(
        'UNSUPPORTED',
        `provider ${args.provider} does not support ai.queue: no queue channel is available (see ai.providers error field)`,
      );
    }
    const customTurn = args.model || args.effort;
    // A Codex helper retires when idle so the desktop can resume writing.
    if (adapter.id === 'codex' && ((args.attachments?.length && !adapter.capabilities.queueAttachments) ||
        (customTurn && !adapter.capabilities.queueModelSwitch))) {
      await adapter.describe();
    }
    if (args.attachments?.length && !adapter.capabilities.queueAttachments) {
      throw new AgentError('UNSUPPORTED', '当前客户端不支持图片排队，消息未提交');
    }
    if (customTurn && !adapter.capabilities.queueModelSwitch) {
      throw new AgentError('UNSUPPORTED', '当前客户端不支持为排队消息指定模型或推理强度，消息未提交');
    }
    return adapter.queue(args, (event) => this.emitSessionEvent(args.provider, args.id, event));
  }

  async updateQueue(args: AiUpdateQueueArgs): Promise<AiUpdateQueueData> {
    const adapter = this.requireAdapter(args.provider, 'ai.updateQueue');
    if (!adapter.updateQueue) throw new AgentError('UNSUPPORTED', '此客户端不支持修改排队消息');
    return adapter.updateQueue(args);
  }

  /* ------------------------------------------------------- ai.interrupt */

  async interrupt(args: AiInterruptArgs): Promise<AiInterruptData> {
    const adapter = this.byId.get(args.provider);
    if (!adapter) throw new AgentError('UNSUPPORTED', `unknown AI provider: ${args.provider}`);
    if (!adapter.capabilities.interrupt) await adapter.ensureCapabilities?.();
    if (!adapter.capabilities.interrupt || !adapter.interrupt) {
      throw new AgentError(
        'UNSUPPORTED',
        `provider ${args.provider} does not support ai.interrupt: no interrupt channel is available (see ai.providers error field)`,
      );
    }
    return adapter.interrupt(args);
  }

  async cancelQueued(args: AiCancelQueuedArgs): Promise<AiCancelQueuedData> {
    const adapter = this.requireAdapter(args.provider, 'ai.cancelQueued');
    if (!adapter.cancelQueued) throw new AgentError('UNSUPPORTED', 'provider cannot withdraw pending messages');
    return adapter.cancelQueued(args);
  }

  /* --------------------------------------------------------- ai.steer */

  async steer(args: AiSteerArgs): Promise<AiSteerData> {
    const adapter = this.byId.get(args.provider);
    if (!adapter) throw new AgentError('UNSUPPORTED', `unknown AI provider: ${args.provider}`);
    // The Codex helper retires after an idle period. Re-probe before using
    // its transient readiness as the capability gate.
    if (adapter.id === 'codex' && adapter.steer && !adapter.capabilities.steer) await adapter.describe();
    if (!adapter.capabilities.steer) await adapter.ensureCapabilities?.();
    if (!adapter.capabilities.steer || !adapter.steer) {
      throw new AgentError(
        'UNSUPPORTED',
        `provider ${args.provider} does not support ai.steer: no mid-turn steering channel is available (see ai.providers error field)`,
      );
    }
    return adapter.steer(args, (event) => this.emitSessionEvent(args.provider, args.id, event));
  }

  async answer(args: AiAnswerArgs): Promise<AiAnswerData> {
    const adapter = this.requireAdapter(args.provider, 'ai.answer');
    if (!adapter.answer) throw new AgentError('UNSUPPORTED', '此客户端不支持在网页回答问题');
    return adapter.answer(args, (event) => this.emitSessionEvent(args.provider, args.id, event));
  }

  /* ------------------------------------------------------- ai.approve */

  async approve(args: AiApproveArgs): Promise<AiApproveData> {
    const adapter = this.byId.get(args.provider);
    if (!adapter) throw new AgentError('UNSUPPORTED', `unknown AI provider: ${args.provider}`);
    if (!adapter.capabilities.approve) await adapter.ensureCapabilities?.();
    if (!adapter.capabilities.approve || !adapter.approve) {
      throw new AgentError(
        'UNSUPPORTED',
        `provider ${args.provider} does not support ai.approve: no approval-answer channel is available (see ai.providers error field)`,
      );
    }
    return adapter.approve(args, (event) => this.emitSessionEvent(args.provider, args.id, event));
  }

  /** Pending approval requests for one provider session (empty when none). */
  pendingApprovals(provider: string, id: string): AiPendingApproval[] {
    const adapter = this.byId.get(provider);
    return adapter?.pendingApprovals?.(id) ?? [];
  }

  /** Kill every provider child process this agent spawned (shutdown). */
  disposeAll(): void {
    for (const adapter of this.adapters) {
      try {
        adapter.dispose?.();
      } catch {
        /* shutdown must continue */
      }
    }
    aiControl.disposeAll();
  }
}

/** Build a registry with the built-in providers in display order. */
export function createAiRegistry(adapters?: AiProviderAdapter[]): AiRegistry {
  if (adapters) return new AiRegistry(adapters);
  return new AiRegistry([createCodexAdapter(), createClaudeAdapter(), createDshAdapter()]);
}

/** Process-wide registry shared by the op dispatcher and subscription manager. */
export const aiRegistry = createAiRegistry();

/* ------------------------------------------------------------------ helpers */

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Number.isFinite(value) ? value : min));
}

function emptyUsage(): AiUsage {
  return { input: 0, output: 0, cached: 0, total: 0 };
}

function addUsage(target: AiUsage, usage: AiUsage): void {
  target.input += usage.input || 0;
  target.output += usage.output || 0;
  target.cached = (target.cached ?? 0) + (usage.cached ?? 0);
  // Some providers return a total and others only the parts. Fill it per
  // record so adding a reported total never hides a different provider's use.
  target.total = (target.total ?? 0) + (usage.total || usage.input + usage.output + (usage.cached ?? 0));
}

/** Fill `total` for providers that only report input/output/cached parts. */
function finalizeUsage(usage: AiUsage): AiUsage {
  const total = usage.total && usage.total > 0 ? usage.total : usage.input + usage.output + (usage.cached ?? 0);
  return { ...usage, total };
}

/** Count non-overlapping occurrences of `needle` in an already-lowered string. */
function countIn(text: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = text.indexOf(needle, from);
    if (at < 0) return count;
    count += 1;
    from = at + needle.length;
  }
}

/** Highlight the query inside a one-line snippet around the first match. */
function snippetAround(text: string, needle: string, max = 160): string {
  const at = text.toLowerCase().indexOf(needle.toLowerCase());
  const flat = text.replace(/\s+/g, ' ').trim();
  if (at < 0) return flat.length > max ? `${flat.slice(0, max)}…` : flat;
  const start = Math.max(0, at - 48);
  const end = Math.min(text.length, at + needle.length + 64);
  const head = start > 0 ? '…' : '';
  const tail = end < text.length ? '…' : '';
  return `${head}${flat
    .slice(Math.min(start, flat.length), Math.min(end, flat.length))
    .replace(new RegExp(escapeRegExp(needle), 'gi'), (m) => `[${m}]`)}${tail}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Render one transcript as markdown: header, then one line per event. */
function exportMarkdown(summary: AiSessionSummary | undefined, events: AiEvent[]): string {
  const lines: string[] = [];
  if (summary) {
    lines.push(`# ${summary.title || summary.id}`, '');
    lines.push(`- provider: \`${summary.provider}\``);
    lines.push(`- session: \`${summary.id}\``);
    if (summary.cwd) lines.push(`- cwd: \`${summary.cwd}\``);
    if (summary.model) lines.push(`- model: \`${summary.model}\``);
    lines.push(`- status: ${summary.status} · turns: ${summary.turns} · events: ${events.length}`);
    if (summary.createdAt) lines.push(`- created: ${new Date(summary.createdAt).toISOString()}`);
    lines.push('');
  }
  for (const event of events) {
    const when = event.time ? new Date(event.time).toISOString() : '';
    const tags = [event.kind, event.tool?.name ? `tool:${event.tool.name}` : '', when ? when.slice(11, 19) : '']
      .filter(Boolean)
      .join(' · ');
    const text = (event.text ?? '').replace(/\r?\n/g, ' ').trim();
    if (!text && event.kind === 'raw') continue;
    lines.push(`- **${tags}**${text ? ` — ${text.slice(0, 2000)}` : ''}`);
  }
  return `${lines.join('\n')}\n`;
}
