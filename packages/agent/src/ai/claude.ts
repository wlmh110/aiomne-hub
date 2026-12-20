// claude provider adapter.
//
// Data: `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl` (one JSONL per
// session; appended while the session runs).
//
// Line taxonomy:
//   assistant  -> assistant message; `message.content[]` blocks:
//                 text -> message.assistant, thinking -> reasoning,
//                 tool_use -> tool.call, tool_use name "Task"/"Agent" -> subagent.start
//   user       -> user text -> message.user; tool_result blocks -> tool.result /
//                 tool.error; `<ide_opened_file>` boilerplate is cleaned for text
//   system     -> message.system
//   summary    -> compaction
//   queue-operation -> queue.enqueue / queue.dequeue (the queue/steering trace)
//   progress   -> subagent.progress for Task/agent progress; hook progress is raw
//   file-history-snapshot -> workspace.changes
//   anything unknown -> raw (original object preserved on read)
import { open } from 'node:fs/promises';
import path from 'node:path';
import type {
  AiEvent,
  AiLastTurnStatus,
  AiProviderCapabilities,
  AiProviderDescriptor,
  AiSessionDetail,
  AiSessionStats,
  AiSessionSummary,
  AiSubagentNode,
  AiUsage,
} from '@aiomne/protocol';
import { AgentError } from '../errors.js';
import { mapLimit } from '../util.js';
import { FileTail } from './tail.js';
import { LocalUsageCache, type LocalSessionUsage } from './local-model-usage.js';
import type { AiFollowHandle, AiFollowHooks, AiProviderAdapter, AiSessionQuery } from './types.js';
import {
  HOME,
  addUsage,
  asArray,
  asRecord,
  cleanText,
  compactControl,
  exists,
  firstLine,
  looksLikeToolError,
  makeTool,
  num,
  parseJsonLine,
  readLineAt,
  sessionStatus,
  statOrNull,
  str,
  timeOf,
  walkFiles,
} from './util.js';

const PROVIDER = 'claude';
const CLAUDE_HOME = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const PROJECTS_ROOT = path.join(CLAUDE_HOME, 'projects');
const FOLLOW_POLL_MS = 700;
const ACCEPT_JSON = (text: string): boolean => parseJsonLine(text) !== undefined;

interface ClaudeState {
  id: string;
  file: string;
  dirName: string;
  tail: FileTail;
  parsing: Promise<void> | null;
  events: AiEvent[];
  rawOffsets: Map<number, number>;
  toolNames: Map<string, { name: string; task: boolean }>;
  createdAt: number;
  activityAt: number;
  heartbeatAt: number;
  lastTurnEndedAt?: number;
  cwd: string;
  model?: string;
  version?: string;
  gitBranch?: string;
  slug?: string;
  permissionMode?: string;
  firstUserText?: string;
  customTitle?: string;
  aiTitle?: string;
  parentId?: string;
  sidechain?: boolean;
  turns: number;
  lastTurnStatus: AiLastTurnStatus;
  queueEnqueued: number;
  queueDequeued: number;
  stats: AiSessionStats;
  tasks: Map<string, AiSubagentNode>;
  doneMarked: boolean;
  lastTimestamp: number;
}

interface ClaudeFileRef {
  file: string;
  id: string;
  createdAt: number;
}

/** `e--Project-x` ->?`e:\Project\x` (claude's lossy directory encoding). */
export function decodeClaudeDir(name: string): string {
  const m = /^([a-zA-Z])--(.*)$/.exec(name);
  return m ? `${m[1]}:\\${(m[2] ?? '').replace(/-/g, '\\')}` : name.replace(/-/g, '/');
}

/** Claude `input_tokens` already excludes reads. Newly written cache entries
 * are non-cached input, distinct from the cached input used in this call. */
export function claudeUsage(usage: Record<string, unknown>): AiUsage | undefined {
  const input = num(usage.input_tokens);
  const output = num(usage.output_tokens);
  const cached = num(usage.cache_read_input_tokens) ?? 0;
  const cacheWrite = num(usage.cache_creation_input_tokens) ?? 0;
  if (input === undefined && output === undefined && !cached && !cacheWrite) return undefined;
  return {
    input: (input ?? 0) + cacheWrite,
    output: output ?? 0,
    cached,
    total: (input ?? 0) + cacheWrite + cached + (output ?? 0),
  };
}

function blockText(blocks: unknown): string {
  const parts: string[] = [];
  for (const raw of asArray(blocks)) {
    const rec = asRecord(raw);
    if (!rec) {
      if (typeof raw === 'string') parts.push(raw);
      continue;
    }
    if (typeof rec.text === 'string') parts.push(rec.text);
    else if (typeof rec.thinking === 'string') parts.push(rec.thinking);
  }
  return parts.join('\n');
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  const parts: string[] = [];
  for (const raw of asArray(content)) {
    const rec = asRecord(raw);
    if (!rec) {
      if (typeof raw === 'string') parts.push(raw);
      continue;
    }
    if (typeof rec.text === 'string') parts.push(rec.text);
    else if (rec.type === 'image') parts.push('[image]');
  }
  return parts.join('\n');
}

export class ClaudeAdapter implements AiProviderAdapter {
  readonly id = PROVIDER;
  readonly label = 'Claude';
  readonly kind = 'local-file' as const;
  readonly capabilities: AiProviderCapabilities = {
    read: true,
    watch: true,
    create: false,
    manage: false,
    fork: false,
    attach: false,
    modelSwitch: false,
    send: false,
    queue: false,
    steer: false,
    interrupt: false,
    approve: false,
  };

  private states = new Map<string, ClaudeState>();
  private discoverCache: { at: number; files: ClaudeFileRef[] } | null = null;
  private discovering?: Promise<ClaudeFileRef[]>;
  private readonly usageCache = new LocalUsageCache();

  roots(): string[] {
    return [PROJECTS_ROOT];
  }

  /* --------------------------------------------------------------- discovery */

  private async discover(): Promise<ClaudeFileRef[]> {
    if (this.discoverCache && Date.now() - this.discoverCache.at < 1500) return this.discoverCache.files;
    return this.discovering ??= this.scanProjects().finally(() => { this.discovering = undefined; });
  }

  private async scanProjects(): Promise<ClaudeFileRef[]> {
    if (!(await exists(PROJECTS_ROOT))) {
      this.discoverCache = { at: Date.now(), files: [] };
      return [];
    }
    const files = await walkFiles(PROJECTS_ROOT, (p) => p.endsWith('.jsonl'), 5);
    const refs: ClaudeFileRef[] = [];
    const seen = new Set<string>();
    const stats = await mapLimit(files, 8, statOrNull);
    for (const [i, file] of files.entries()) {
      const st = stats[i];
      if (!st?.isFile()) continue;
      const id = path.basename(file).replace(/\.jsonl$/, '');
      if (seen.has(id)) continue;
      seen.add(id);
      refs.push({ file, id, createdAt: st.birthtimeMs || 0 });
    }
    this.discoverCache = { at: Date.now(), files: refs };
    return refs;
  }

  async describe(): Promise<AiProviderDescriptor> {
    const files = await this.discover();
    const available = await exists(PROJECTS_ROOT);
    return {
      id: PROVIDER,
      label: this.label,
      kind: this.kind,
      capabilities: this.capabilities,
      status: available ? 'available' : 'unavailable',
      count: files.length,
      roots: this.roots(),
      ...(available ? {} : { error: 'no claude transcripts found (~/.claude/projects)' }),
    };
  }

  /* --------------------------------------------------------------- parsing */

  private stateFor(ref: ClaudeFileRef): ClaudeState {
    let state = this.states.get(ref.id);
    if (!state || state.file !== ref.file) {
      state = {
        id: ref.id,
        file: ref.file,
        dirName: path.basename(path.dirname(ref.file)),
        // Claude writes delegated sessions under <parent>/subagents/agent-*.jsonl.
        parentId: path.basename(path.dirname(ref.file)) === 'subagents' && ref.id.startsWith('agent-')
          ? path.basename(path.dirname(path.dirname(ref.file))) : undefined,
        tail: new FileTail(ref.file, ACCEPT_JSON),
        parsing: null,
        events: [],
        rawOffsets: new Map(),
        toolNames: new Map(),
        createdAt: ref.createdAt,
        activityAt: 0,
        heartbeatAt: 0,
        cwd: '',
        turns: 0,
        lastTurnStatus: 'unknown',
        queueEnqueued: 0,
        queueDequeued: 0,
        stats: { turns: 0, steps: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
        tasks: new Map(),
        doneMarked: false,
        lastTimestamp: 0,
      };
      this.states.set(ref.id, state);
    }
    return state;
  }

  private async ensureParsed(state: ClaudeState): Promise<void> {
    if (state.parsing) return state.parsing;
    state.parsing = this.parse(state).finally(() => {
      state.parsing = null;
    });
    return state.parsing;
  }

  private async parse(state: ClaudeState): Promise<void> {
    for (;;) {
      const read = await state.tail.readNew();
      if (read.reset && state.events.length) {
        state.events = [];
        state.rawOffsets.clear();
        state.toolNames.clear();
        state.turns = 0;
        state.firstUserText = state.customTitle = state.aiTitle = undefined;
        state.sidechain = undefined;
        state.lastTurnStatus = 'unknown';
        state.lastTurnEndedAt = undefined;
        state.lastTimestamp = state.activityAt = state.heartbeatAt = 0;
        state.queueEnqueued = 0;
        state.queueDequeued = 0;
        state.stats = { turns: 0, steps: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
        state.tasks.clear();
      }
      if (!read.lines.length) break;
      for (const line of read.lines) {
        const obj = parseJsonLine(line.text);
        state.events.push(this.classify(state, obj, line.line, line.offset, line.text));
      }
      if (!read.more) break;
    }
  }

  /* ---------------------------------------------------------- classification */

  private base(state: ClaudeState, line: number, time: number): AiEvent {
    return { seq: line, time, kind: 'raw', rawRef: { file: state.file, line } };
  }

  private classify(state: ClaudeState, raw: unknown, line: number, offset: number, text: string): AiEvent {
    if (raw === undefined) {
      return {
        seq: line,
        time: 0,
        kind: 'error',
        text: `malformed JSONL record: ${text.slice(0, 200)}`,
        raw: text,
        rawRef: { file: state.file, line },
      };
    }
    const obj = asRecord(raw);
    if (!obj) {
      state.rawOffsets.set(line, offset);
      return { ...this.base(state, line, 0), raw };
    }
    const type = str(obj.type) ?? 'unknown';
    if ((type === 'user' || type === 'assistant') && state.sidechain === undefined) {
      state.sidechain = obj.isSidechain === true;
    }
    const timestamp = timeOf(obj.timestamp);
    const time = timestamp || state.lastTimestamp;
    if (time) state.lastTimestamp = time;
    if (!state.cwd) {
      const cwd = str(obj.cwd);
      if (cwd) state.cwd = cwd;
    }
    if (str(obj.version)) state.version = str(obj.version);
    if (obj.gitBranch !== undefined) state.gitBranch = str(obj.gitBranch) ?? '';
    if (str(obj.slug)) state.slug = str(obj.slug);
    if (str(obj.permissionMode)) state.permissionMode = str(obj.permissionMode);
    const ev = this.base(state, line, time);
    const markRaw = (): AiEvent => {
      state.rawOffsets.set(line, offset);
      return ev;
    };
    switch (type) {
      case 'custom-title':
      case 'ai-title': {
        if (type === 'custom-title') state.customTitle = str(obj.customTitle)?.trim() || undefined;
        else state.aiTitle = str(obj.aiTitle)?.trim() || undefined;
        ev.kind = 'session.meta';
        ev.text = state.customTitle ?? state.aiTitle;
        return ev;
      }
      case 'assistant':
      case 'user': {
        const message = type === 'assistant'
          ? this.classifyAssistant(state, ev, obj)
          : this.classifyUser(state, ev, obj, markRaw);
        if (message.kind === 'message.system' || (type === 'user' && message.kind === 'raw')) return message;
        // The display time may be inherited from an unrelated metadata record.
        // Use only the message's own timestamp for ordering and completion.
        state.activityAt = Math.max(state.activityAt, timestamp);
        state.heartbeatAt = timestamp || state.tail.lastMtimeMs;
        state.lastTurnEndedAt = state.lastTurnStatus === 'unknown' ? undefined : timestamp || undefined;
        return message;
      }
      case 'system': {
        const message = asRecord(obj.message);
        ev.kind = 'message.system';
        ev.role = 'system';
        const content = message?.content ?? obj.content;
        const body = typeof content === 'string' ? content : blockText(content);
        if (body) ev.text = body;
        ev.control = compactControl({ subtype: str(message?.subtype) ?? str(obj.subtype), level: str(obj.level) });
        return ev;
      }
      case 'summary': {
        ev.kind = 'compaction';
        const summary = str(obj.summary) ?? str(obj.content) ?? str(obj.message);
        if (summary) ev.text = summary;
        ev.control = compactControl({ leafUuid: str(obj.leafUuid) });
        return ev;
      }
      case 'queue-operation':
        return this.classifyQueue(state, ev, obj);
      case 'progress': {
        const data = asRecord(obj.data) ?? {};
        const progressType = str(data.type) ?? 'progress';
        const toolUseID = str(obj.toolUseID) ?? str(obj.parentToolUseID) ?? str(data.toolUseID);
        const known = toolUseID ? state.toolNames.get(toolUseID) : undefined;
        const isAgentProgress = /agent/i.test(progressType) || known?.task === true;
        if (!isAgentProgress) return markRaw();
        ev.kind = 'subagent.progress';
        ev.subagent = {
          id: toolUseID ?? 'task',
          name: known?.name ?? str(data.hookName),
          parentId: state.id,
          status: progressType,
          progress: str(data.hookName) ?? str(data.message),
        };
        ev.control = compactControl({ progressType, toolUseId: toolUseID, hookEvent: str(data.hookEvent), hookName: str(data.hookName) });
        return ev;
      }
      case 'file-history-snapshot': {
        ev.kind = 'workspace.changes';
        const snapshot = asRecord(obj.snapshot);
        const files = Object.keys(asRecord(snapshot?.trackedFileBackups) ?? {});
        ev.control = compactControl({
          snapshotId: str(obj.messageId) ?? str(snapshot?.messageId),
          isSnapshotUpdate: obj.isSnapshotUpdate === true,
          trackedFileCount: files.length,
          files: files.length ? files.slice(0, 50) : undefined,
        });
        return ev;
      }
      default:
        return markRaw();
    }
  }

  private classifyAssistant(state: ClaudeState, ev: AiEvent, obj: Record<string, unknown>): AiEvent {
    const message = asRecord(obj.message) ?? {};
    // A model can emit text before calling a tool or reaching its token limit.
    state.lastTurnStatus = obj.isApiErrorMessage === true ? 'failed' : message.stop_reason === 'end_turn' ? 'completed' : 'unknown';
    const blocks = asArray(message.content);
    const usage = claudeUsage(asRecord(message.usage) ?? {});
    if (usage) {
      ev.usage = usage;
      addUsage(state.stats, usage);
    }
    const model = str(message.model);
    if (model) state.model = model;
    state.stats.steps += 1;
    ev.turn = state.turns || 1;
    ev.role = 'assistant';

    const textBlocks: string[] = typeof message.content === 'string' ? [message.content] : [];
    const thinkingBlocks: string[] = [];
    const toolUses: Array<{ id?: string; name: string; input?: unknown }> = [];
    for (const rawBlock of blocks) {
      const block = asRecord(rawBlock);
      if (!block) continue;
      const btype = str(block.type) ?? '';
      if (btype === 'text') textBlocks.push(str(block.text) ?? '');
      else if (btype === 'thinking' || btype === 'redacted_thinking') thinkingBlocks.push(str(block.thinking) ?? '[redacted thinking]');
      else if (btype === 'tool_use') toolUses.push({ id: str(block.id), name: str(block.name) ?? 'unknown', input: block.input });
    }
    const taskUses = toolUses.filter((t) => t.name === 'Task' || t.name === 'Agent');
    const normalUses = toolUses.filter((t) => t.name !== 'Task' && t.name !== 'Agent');
    if (taskUses.length) {
      const task = taskUses[0]!;
      const input = asRecord(task.input) ?? {};
      ev.kind = 'subagent.start';
      ev.subagent = {
        id: task.id ?? str(input.description) ?? 'task',
        name: str(input.subagent_type) ?? str(input.description) ?? 'Task',
        parentId: state.id,
        depth: 1,
        status: 'started',
        progress: str(input.description),
      };
      ev.control = compactControl({
        toolUseId: task.id,
        description: str(input.description),
        prompt: str(input.prompt) ? '[prompt omitted]' : undefined,
        additionalTasks: taskUses.length > 1 ? taskUses.slice(1).map((t) => ({ id: t.id, name: str(asRecord(t.input)?.description) })) : undefined,
      });
      for (const t of taskUses) {
        if (t.id) state.toolNames.set(t.id, { name: 'Task', task: true });
        const nodeId = t.id ?? str(asRecord(t.input)?.description) ?? 'task';
        if (!state.tasks.has(nodeId)) {
          state.tasks.set(nodeId, {
            id: nodeId,
            name: str(asRecord(t.input)?.subagent_type) ?? str(asRecord(t.input)?.description),
            label: str(asRecord(t.input)?.description),
            parentId: state.id,
            depth: 1,
            provider: 'local-file',
            status: 'started',
            startedAt: ev.time || undefined,
            control: { toolUseId: t.id },
          });
        }
      }
      const text = textBlocks.filter(Boolean).join('\n');
      if (text) ev.text = text;
      return ev;
    }
    if (normalUses.length) {
      const first = normalUses[0]!;
      ev.kind = 'tool.call';
      ev.tool = makeTool({ name: first.name, id: first.id, input: first.input, status: 'running' });
      ev.text = textBlocks.filter(Boolean).join('\n') || undefined;
      if (first.id) state.toolNames.set(first.id, { name: first.name, task: false });
      for (const extra of normalUses.slice(1)) {
        if (extra.id) state.toolNames.set(extra.id, { name: extra.name, task: false });
      }
      state.stats.toolCalls += 1;
      if (normalUses.length > 1) {
        ev.control = { additionalToolCalls: normalUses.slice(1).map((t) => ({ id: t.id, name: t.name })) };
      }
      return ev;
    }
    const text = textBlocks.filter(Boolean).join('\n');
    if (text) {
      ev.kind = 'message.assistant';
      ev.text = text;
      return ev;
    }
    const thinking = thinkingBlocks.filter(Boolean).join('\n');
    if (thinking) {
      ev.kind = 'reasoning';
      ev.role = 'reasoning';
      ev.text = thinking;
      return ev;
    }
    return ev; // empty assistant message stays raw
  }

  private classifyUser(state: ClaudeState, ev: AiEvent, obj: Record<string, unknown>, markRaw: () => AiEvent): AiEvent {
    const message = asRecord(obj.message) ?? {};
    const content = message.content ?? obj.content;
    const blocks = Array.isArray(content) ? content : null;
    const results: Array<Record<string, unknown>> = [];
    const textParts: string[] = [];
    if (blocks) {
      for (const rawBlock of blocks) {
        const block = asRecord(rawBlock);
        if (!block) {
          if (typeof rawBlock === 'string') textParts.push(rawBlock);
          continue;
        }
        if (block.type === 'tool_result') results.push(block);
        else if (block.type === 'text') textParts.push(str(block.text) ?? '');
        else if (block.type === 'image') textParts.push('[image]');
      }
    } else if (typeof content === 'string') {
      textParts.push(content);
    }
    ev.role = 'user';
    if (results.length) {
      state.lastTurnStatus = 'unknown';
      const first = results[0]!;
      const callId = str(first.tool_use_id);
      const known = callId ? state.toolNames.get(callId) : undefined;
      const output = toolResultText(first.content);
      const isError = first.is_error === true || looksLikeToolError(output);
      ev.kind = isError ? 'tool.error' : 'tool.result';
      ev.tool = makeTool({
        name: known?.name ?? str(first.name) ?? 'unknown',
        id: callId,
        output,
        status: isError ? 'error' : 'ok',
      });
      ev.text = output;
      ev.turn = state.turns || 1;
      if (results.length > 1) {
        ev.control = {
          additionalResults: results.slice(1).map((r) => ({ id: str(r.tool_use_id), isError: r.is_error === true })),
        };
      }
      return ev;
    }
    // IDE context is a separate block. Keep the user's text (including XML,
    // Markdown and line breaks) verbatim instead of cleaning the whole prompt.
    const context = /^\s*<(ide_opened_file|ide_selection|system-reminder)>[\s\S]*?<\/\1>\s*$/i;
    const text = textParts.filter((part) => part && !context.test(part)).join('\n');
    if (obj.isMeta === true || obj.isCompactSummary === true || (!text && textParts.some((part) => context.test(part)))) {
      ev.kind = 'message.system';
      ev.role = 'system';
      ev.text = textParts.join('\n');
      return ev;
    }
    if (!text.trim()) return markRaw();
    // A real prompt starts a new turn; tool_result-only messages do not.
    state.lastTurnStatus = 'unknown';
    state.turns += 1;
    state.stats.turns = state.turns;
    if (!state.firstUserText) {
      const cleaned = cleanText(text);
      if (cleaned) state.firstUserText = cleaned;
    }
    ev.kind = 'message.user';
    ev.text = text;
    ev.turn = state.turns;
    return ev;
  }

  private classifyQueue(state: ClaudeState, ev: AiEvent, obj: Record<string, unknown>): AiEvent {
    const operation = str(obj.operation) ?? 'unknown';
    if (operation === 'enqueue') {
      ev.kind = 'queue.enqueue';
      state.queueEnqueued += 1;
    } else {
      ev.kind = 'queue.dequeue';
      state.queueDequeued += 1;
    }
    ev.control = compactControl({ operation, sessionId: str(obj.sessionId) });
    const content = obj.content ?? obj.message;
    const text = typeof content === 'string' ? content : blockText(content);
    if (text) ev.text = text;
    return ev;
  }

  /* -------------------------------------------------------------- summaries */

  private async allStates(): Promise<ClaudeState[]> {
    const refs = await this.discover();
    const states = refs.map((ref) => this.stateFor(ref));
    await mapLimit(states, 4, (s) => this.ensureParsed(s));
    return states;
  }

  private summaryOf(state: ClaudeState): AiSessionSummary {
    const updatedAt = state.activityAt || state.createdAt;
    const open = state.lastTurnStatus === 'unknown' && Date.now() - state.heartbeatAt < 90_000;
    const status = open ? 'active' : sessionStatus(false, updatedAt, state.doneMarked);
    return {
      id: state.id,
      provider: PROVIDER,
      title: state.customTitle ?? state.aiTitle ?? (state.firstUserText ? firstLine(state.firstUserText) : `Untitled · ${state.id.slice(0, 8)}`),
      kind: state.parentId || state.sidechain ? 'subagent' : 'main',
      ...(state.parentId ? { parentId: state.parentId } : {}),
      cwd: state.cwd || decodeClaudeDir(state.dirName),
      createdAt: state.createdAt,
      updatedAt,
      model: state.model,
      status,
      lastTurnStatus: state.lastTurnStatus,
      lastTurnEndedAt: state.lastTurnEndedAt,
      turns: state.turns,
      events: state.events.length,
      queued: Math.max(0, state.queueEnqueued - state.queueDequeued),
      subagents: state.tasks.size,
      control: compactControl({
        permissionPreset: state.permissionMode,
        agentPreset: state.slug,
        sandboxMode: undefined,
        approvalPolicy: undefined,
        delegationDepth: 0,
      }) as AiSessionSummary['control'],
    };
  }

  async listSessions(): Promise<AiSessionSummary[]> {
    const states = await this.allStates();
    const summaries = states.map((s) => this.summaryOf(s));
    summaries.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    return summaries;
  }

  async modelUsage(ids: readonly string[]): Promise<LocalSessionUsage[]> {
    if (!ids.length) return [];
    const requested = new Set(ids);
    const refs = (await this.discover()).filter(ref => requested.has(ref.id));
    return mapLimit(refs, 4, async ({ id, file }) => {
      const usage = await this.usageCache.read(file, async calls => {
        const handle = await open(file, 'r');
        let lastModel: string | undefined;
        try {
          for await (const line of handle.readLines()) {
            if (!line.trim()) continue;
            const row = asRecord(parseJsonLine(line));
            if (!row) { calls.partial = true; continue; }
            if (row.type !== 'assistant') continue;
            const message = asRecord(row.message);
            const model = str(message?.model)?.trim();
            if (model === '<synthetic>') continue;
            if (model) lastModel = model;
            const tokens = asRecord(message?.usage);
            if (!tokens) continue;
            // A request can emit one JSONL record per content block, with
            // different UUIDs and the same API message + request identifiers.
            const request = str(row.requestId) || str(row.request_id);
            const messageId = str(message?.id);
            const key = request || messageId ? JSON.stringify([request, messageId]) : str(row.uuid) || undefined;
            calls.record(key, claudeUsage(tokens), model, lastModel);
          }
        } finally {
          await handle.close();
        }
      });
      return { id, ...usage };
    });
  }

  /* ---------------------------------------------------------------- detail */

  async getSession(id: string, query: AiSessionQuery = {}): Promise<AiSessionDetail> {
    const ref = (await this.discover()).find((r) => r.id === id);
    if (!ref) throw new AgentError('NOT_FOUND', `claude session not found: ${id}`);
    const state = this.stateFor(ref);
    await this.ensureParsed(state);
    const summary = this.summaryOf(state);
    const kinds = query.kinds?.length ? new Set<string>(query.kinds) : null;
    const all = kinds ? state.events.filter((e) => kinds.has(e.kind)) : state.events;
    const limit = Math.min(5000, Math.max(1, Math.trunc(query.limit ?? 500)));
    const offset = Math.max(0, query.tail ? all.length - limit : Math.trunc(query.offset ?? 0));
    const page = all.slice(offset, offset + limit);
    if (query.withRaw !== false) {
      for (const event of page) {
        if ((event.kind === 'raw' || event.kind === 'error') && event.raw === undefined) {
          const at = state.rawOffsets.get(event.seq);
          if (at !== undefined) {
            const line = await readLineAt(state.file, at);
            if (line !== undefined) {
              const parsed = parseJsonLine(line);
              event.raw = parsed === undefined ? line : parsed;
            }
          }
        }
      }
    }
    return {
      summary,
      events: page,
      total: all.length,
      offset,
      limit,
      hasMore: offset + page.length < all.length,
      ...(query.kinds?.length ? { kinds: [...query.kinds] } : {}),
      stats: { ...state.stats },
      subagents: [...state.tasks.values()],
      queue: this.queueItems(state),
      controls: compactControl({
        permissionPreset: state.permissionMode,
        cwd: state.cwd,
        version: state.version,
        gitBranch: state.gitBranch,
        slug: state.slug,
        model: state.model,
        title: summary.title,
        permissionMode: state.permissionMode,
      }),
      providers: [PROVIDER],
    };
  }

  private queueItems(state: ClaudeState): AiSessionDetail['queue'] {
    const items: AiSessionDetail['queue'] = [];
    let delivered = 0;
    for (const event of state.events) {
      if (event.kind === 'queue.enqueue' && event.text) {
        items.push({ id: undefined, text: event.text, time: event.time, target: 'next-turn', status: 'queued', seq: event.seq });
      } else if (event.kind === 'queue.dequeue') {
        const next = items.find((i) => i.status === 'queued');
        if (next) next.status = 'delivered';
        delivered += 1;
      }
    }
    return items;
  }

  /* ------------------------------------------------------------------ tail */

  follow(id: string, sinceSeq: number, hooks: AiFollowHooks): AiFollowHandle {
    let closed = false;
    let timer: NodeJS.Timeout | null = null;
    let state: ClaudeState | null = null;
    let cursor = Number.isFinite(sinceSeq) ? sinceSeq : -1;
    const poll = async (): Promise<void> => {
      if (closed) return;
      try {
        if (!state) {
          const ref = (await this.discover()).find((r) => r.id === id);
          if (!ref) return;
          state = this.stateFor(ref);
          await this.ensureParsed(state);
          const fresh = state.events.filter((e) => e.seq > cursor);
          if (fresh.length) {
            cursor = Math.max(cursor, fresh[fresh.length - 1]?.seq ?? cursor);
            hooks.onEvents(fresh);
          }
          return;
        }
        if (!(await state.tail.changed())) return;
        await this.ensureParsed(state);
        const fresh = state.events.filter((e) => e.seq > cursor);
        if (fresh.length) {
          cursor = Math.max(cursor, fresh[fresh.length - 1]?.seq ?? cursor);
          hooks.onEvents(fresh);
        }
      } catch (e) {
        hooks.onError?.(e instanceof Error ? e : new Error(String(e)));
      }
    };
    timer = setInterval(() => void poll(), FOLLOW_POLL_MS);
    timer.unref();
    void poll();
    return {
      close: (): void => {
        closed = true;
        if (timer) clearInterval(timer);
        timer = null;
      },
    };
  }
}

export function createClaudeAdapter(): ClaudeAdapter {
  return new ClaudeAdapter();
}
