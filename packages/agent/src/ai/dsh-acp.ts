// DSH control over ACP (Agent Client Protocol) — the channel that can answer
// permission prompts, which the one-shot headless CLI cannot.
//
// `dsh --profile acp` serves ACP v1 over stdio. This module owns one long-lived
// child per agent, maps `session/update` notifications to normalized AiEvents,
// forwards `session/request_permission` into the approval queue surfaced by
// `ai.session.pendingApprovals`, and answers them from `ai.approve`.
//
// Everything here is transport + protocol; the adapter decides when to resume a
// session, send a prompt, cancel a turn or close the session.
import { spawn, type ChildProcess } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { client as createAcpClient, ndJsonStream } from '@agentclientprotocol/sdk';
import { dshModelRoute, type AiApprovalKind, type AiEvent, type AiModelOption, type AiPendingApproval } from '@aiomne/protocol';
import { AgentError } from '../errors.js';
import { nextLiveSeq, spawnCli } from './control.js';
import { asArray, asRecord, str } from './util.js';

/** Launcher the ACP child is started through (same resolution as headless). */
export interface DshAcpLauncher {
  kind: 'cmd' | 'electron';
  cmd?: string;
  exe?: string;
  cli?: string;
  via?: string;
}

export interface DshAcpHooks {
  /** One `session/update` from the agent (already session-scoped). */
  onUpdate(sessionId: string, update: Record<string, unknown>): void;
  /** The long-lived ACP child exited (the adapter may fall back to headless). */
  onClosed(reason: string): void;
}

interface PendingPermission {
  requestId: string;
  sessionId: string;
  createdAt: number;
  kind: AiApprovalKind;
  method: string;
  command?: string;
  options: Array<{ optionId: string; name: string; kind: string }>;
  finish: (optionId: string | null) => void;
}

const APPROVAL_TIMEOUT_MS = Number(process.env.AIOMNE_DSH_APPROVAL_TIMEOUT_MS ?? 10 * 60 * 1000);
/** Handshake deadline: a launcher that cannot speak ACP must not hang the agent. */
const HANDSHAKE_TIMEOUT_MS = Number(process.env.AIOMNE_DSH_ACP_TIMEOUT_MS ?? 15_000);

interface AcpModelState {
  models: AiModelOption[];
  current: string;
  effort?: string;
}

/** DSH's ACP model selector is an opaque JSON pair. Never infer a route from a label. */
function modelState(raw: unknown): AcpModelState | undefined {
  const fields = asArray(raw).map(asRecord);
  const selector = fields.find(field => field?.id === 'model');
  const current = str(selector?.currentValue);
  if (selector?.type !== 'select' || !current) return;
  const models = new Map<string, AiModelOption>();
  for (const group of asArray(selector.options).map(asRecord)) {
    if (!group) continue;
    for (const row of asArray(group.options).map(asRecord)) {
      const id = str(row?.value);
      const route = dshModelRoute(id);
      if (!id || !route || models.has(id)) continue;
      const { provider, model } = route;
      if (group.group !== undefined && provider !== group.group) continue;
      const source = str(group.name)?.trim().slice(0, 120) || provider;
      const name = str(row?.name)?.trim().slice(0, 160) || model;
      models.set(id, { id, name: source + ' · ' + name, efforts: [] });
    }
  }
  const active = models.get(current);
  if (!active) return;
  active.isCurrent = true;
  // ACP advertises effort choices only for the selected route. An empty value
  // represents the provider default, never an implicit request to reset it.
  const reasoning = fields.find(field => field?.id === 'reasoning_effort');
  const labels = new Map<string, string>();
  if (reasoning?.type === 'select') {
    for (const row of asArray(reasoning.options).map(asRecord)) {
      const value = str(row?.value);
      if (!value || value.length > 80 || value !== value.trim() || /[\x00-\x1f\x7f]/.test(value)) continue;
      labels.set(value, str(row?.name)?.trim().slice(0, 120) || value);
    }
  }
  if (labels.size) {
    active.efforts = [...labels.keys()];
    active.effortNames = Object.fromEntries(labels);
  }
  const effort = str(reasoning?.currentValue);
  return { models: [...models.values()], current, ...(effort && labels.has(effort) && { effort }) };
}

/** In-memory approval requests waiting for `ai.approve` (shared with the UI). */
export class AcpApprovalQueue {
  private pending = new Map<string, PendingPermission>();

  add(request: {
    requestId: string;
    sessionId: string;
    kind: AiApprovalKind;
    command?: string;
    options: Array<{ optionId: string; name: string; kind: string }>;
    finish: (optionId: string | null) => void;
  }): AiPendingApproval {
    const entry: PendingPermission = {
      requestId: request.requestId,
      sessionId: request.sessionId,
      createdAt: Date.now(),
      kind: request.kind,
      method: 'session/request_permission',
      ...(request.command ? { command: request.command } : {}),
      options: request.options,
      finish: request.finish,
    };
    this.pending.set(entry.requestId, entry);
    return {
      requestId: entry.requestId,
      provider: 'dsh',
      id: entry.sessionId,
      kind: entry.kind,
      method: 'session/request_permission',
      time: entry.createdAt,
      ...(entry.command ? { command: entry.command } : {}),
    };
  }

  list(sessionId?: string): AiPendingApproval[] {
    return [...this.pending.values()]
      .filter((entry) => !sessionId || entry.sessionId === sessionId)
      .map((entry) => ({
        requestId: entry.requestId,
        provider: 'dsh',
        id: entry.sessionId,
        kind: entry.kind,
        method: 'session/request_permission',
        time: entry.createdAt,
        ...(entry.command ? { command: entry.command } : {}),
      }));
  }

  /** Answer one request: pick the provider option matching allow/deny + scope. */
  answer(requestId: string, decision: 'allow' | 'deny', scope: 'once' | 'session'): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    const want =
      decision === 'allow' ? (scope === 'session' ? 'allow_always' : 'allow_once') : scope === 'session' ? 'reject_always' : 'reject_once';
    const option =
      entry.options.find((candidate) => candidate.kind === want) ??
      entry.options.find((candidate) => candidate.kind.startsWith(decision === 'allow' ? 'allow' : 'reject')) ??
      entry.options[0];
    this.pending.delete(requestId);
    entry.finish(option?.optionId ?? null);
    return true;
  }

  /** Drop every pending request (disconnect/shutdown): the agent sees cancel. */
  cancelAll(): void {
    for (const entry of this.pending.values()) entry.finish(null);
    this.pending.clear();
  }

  get size(): number {
    return this.pending.size;
  }
}

/** Map one ACP `session/update` payload to normalized live events. */
export function acpUpdateEvents(update: Record<string, unknown>): AiEvent[] {
  const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';
  const base = (event: AiEvent): AiEvent => ({ ...event, seq: nextLiveSeq(), time: Date.now(), control: { ...(event.control ?? {}), source: 'dsh.acp', live: true } });
  const textOf = (content: unknown): string | undefined => {
    const record = content as Record<string, unknown> | null;
    if (!record) return undefined;
    const text = record.text;
    return typeof text === 'string' ? text : undefined;
  };
  switch (kind) {
    case 'user_message_chunk':
      return [base({ seq: 0, time: 0, kind: 'message.user', role: 'user', ...(textOf(update.content) ? { text: textOf(update.content) } : {}) })];
    case 'agent_message_chunk':
      return [base({ seq: 0, time: 0, kind: 'message.assistant', role: 'assistant', ...(textOf(update.content) ? { text: textOf(update.content) } : {}) })];
    case 'agent_thought_chunk':
      return [base({ seq: 0, time: 0, kind: 'reasoning', role: 'reasoning', ...(textOf(update.content) ? { text: textOf(update.content) } : {}) })];
    case 'tool_call': {
      const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : undefined;
      const title = typeof update.title === 'string' ? update.title : typeof update.kind === 'string' ? update.kind : 'tool';
      return [
        base({
          seq: 0,
          time: 0,
          kind: 'tool.call',
          tool: {
            name: title,
            ...(toolCallId ? { id: toolCallId } : {}),
            ...(update.rawInput !== undefined ? { input: update.rawInput } : {}),
            status: 'running',
          },
        }),
      ];
    }
    case 'tool_call_update': {
      const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : undefined;
      const status = typeof update.status === 'string' ? update.status : '';
      const output = typeof update.rawOutput === 'string' ? update.rawOutput : undefined;
      const failed = status === 'failed';
      return [
        base({
          seq: 0,
          time: 0,
          kind: failed ? 'tool.error' : 'tool.result',
          ...(output ? { text: output } : {}),
          tool: {
            name: typeof update.title === 'string' ? update.title : 'tool',
            ...(toolCallId ? { id: toolCallId } : {}),
            ...(output ? { output } : {}),
            status: failed ? 'error' : 'ok',
          },
        }),
      ];
    }
    case 'usage_update': {
      const used = typeof update.used === 'number' ? update.used : undefined;
      const size = typeof update.size === 'number' ? update.size : undefined;
      return [base({ seq: 0, time: 0, kind: 'token.usage', control: { source: 'dsh.acp', live: true, used, size } })];
    }
    case 'notice': {
      const text = typeof update.text === 'string' ? update.text : typeof update.message === 'string' ? update.message : undefined;
      return [base({ seq: 0, time: 0, kind: 'message.system', role: 'system', ...(text ? { text } : {}) })];
    }
    case 'session_info_update': {
      const title = typeof update.title === 'string' ? update.title : undefined;
      return [base({ seq: 0, time: 0, kind: 'session.meta', ...(title ? { text: title } : {}) })];
    }
    case 'config_option_update': {
      const state = modelState(update.configOptions);
      if (!state) return [];
      const [provider, model] = JSON.parse(state.current);
      return [base({ seq: 0, time: 0, kind: 'session.meta', control: { provider, model, reasoningEffort: state.effort } })];
    }
    case 'current_mode_update':
      return [base({ seq: 0, time: 0, kind: 'permission.preset', control: { source: 'dsh.acp', live: true, ...(update.currentModeId ? { mode: update.currentModeId } : {}) } })];
    case 'compaction_update':
      return [base({ seq: 0, time: 0, kind: 'compaction' })];
    case 'subagent_update':
      return [base({ seq: 0, time: 0, kind: 'subagent.progress', control: { source: 'dsh.acp', live: true, raw: update } })];
    case 'plan':
    case 'plan_update':
    case 'plan_removed':
    case 'available_commands_update':
    case 'compaction_summary_chunk':
    case 'session_message_chunk':
      return [base({ seq: 0, time: 0, kind: 'raw', raw: update })];
    default:
      return [base({ seq: 0, time: 0, kind: 'raw', raw: update })];
  }
}

/**
 * One long-lived `dsh --profile acp` child: JSON-RPC over stdio through the
 * official SDK, with a Promise-based ready gate and a permission queue.
 */
export class DshAcpControl {
  readonly approvals = new AcpApprovalQueue();
  private child: ChildProcess | null = null;
  private connection: { request: (method: string, params?: unknown) => Promise<unknown>; notify: (method: string, params?: unknown) => Promise<void> } | null = null;
  private ready: Promise<void> | null = null;
  private stop: (() => void) | null = null;
  private disposed = false;
  private permissionSeq = 0;
  private activePrompts = new Set<string>();
  /** Only a successful new/resume response establishes ownership on this connection. */
  private modelSessions = new Map<string, { state?: AcpModelState; changing?: boolean }>();

  constructor(
    private readonly launcher: DshAcpLauncher,
    private readonly hooks: DshAcpHooks,
  ) {}

  get pid(): number | undefined {
    return this.child?.pid ?? undefined;
  }

  get running(): boolean {
    return this.connection !== null;
  }

  async start(): Promise<void> {
    if (this.connection) return;
    if (this.ready) return this.ready;
    this.ready = this.connect().catch((error: unknown) => {
      this.ready = null;
      throw error;
    });
    return this.ready;
  }

  private spawnChild(): ChildProcess {
    if (this.launcher.kind === 'electron' && this.launcher.exe && this.launcher.cli) {
      return spawn(this.launcher.exe, ['--expose-internals', this.launcher.cli, 'acp'], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    }
    if (this.launcher.cmd) return spawnCli(this.launcher.cmd, ['acp']);
    throw new AgentError('UNSUPPORTED', 'ai: no runnable DSH launcher for the ACP profile');
  }

  private async connect(): Promise<void> {
    const child = this.spawnChild();
    this.child = child;
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 32 * 1024) stderr = stderr.slice(-32 * 1024);
    });
    child.on('close', (code) => {
      const reason = `acp child exited (${code ?? 'null'})${stderr.trim() ? `: ${stderr.trim().slice(-400)}` : ''}`;
      this.connection = null;
      this.modelSessions.clear();
      this.approvals.cancelAll();
      this.stop?.();
      this.stop = null;
      if (!this.disposed) this.hooks.onClosed(reason);
    });

    const stream = ndJsonStream(
      Writable.toWeb(child.stdin as Writable),
      Readable.toWeb(child.stdout as unknown as Readable) as unknown as ReadableStream<Uint8Array>,
    );
    let release: () => void = () => undefined;
    const lifetime = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.stop = release;
    const ready = new Promise<void>((resolve, reject) => {
      // connectWith's callback is the connection scope: it resolves after the
      // initialize handshake and stays pending for the child's lifetime.
      const app = createAcpClient({ name: 'aiomne-agent' })
        .onNotification('session/update', (context) => {
          const params = (context as unknown as { params?: { sessionId?: string; update?: Record<string, unknown> } }).params;
          if (params?.sessionId && params.update && child === this.child) this.onUpdate(params.sessionId, params.update);
        })
        .onRequest('session/request_permission', ((context: unknown) =>
          this.onPermission(context as { params?: Record<string, unknown> })) as never);
      void app.connectWith(stream, async (ctx) => {
        try {
          await ctx.request('initialize', {
            protocolVersion: 1,
            clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
          });
          this.connection = {
            request: (method, params) => ctx.request(method as never, params as never) as Promise<unknown>,
            notify: (method, params) => ctx.notify(method as never, params as never) as Promise<void>,
          };
          resolve();
        } catch (error) {
          reject(error);
          release();
          return;
        }
        await lifetime;
      }).catch((error: unknown) => {
        if (!this.connection) reject(error);
      });
    });
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new AgentError('UNSUPPORTED', `dsh ACP handshake timed out after ${HANDSHAKE_TIMEOUT_MS}ms`)), HANDSHAKE_TIMEOUT_MS);
      timer.unref?.();
    });
    try {
      await Promise.race([ready, deadline]);
    } catch (error) {
      this.dispose();
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private onPermission(context: { params?: Record<string, unknown> }): Promise<unknown> {
    const params = context.params ?? {};
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    if (!sessionId) return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    const rawOptions = Array.isArray(params.options) ? (params.options as Array<Record<string, unknown>>) : [];
    const options = rawOptions
      .map((option) => ({
        optionId: typeof option.optionId === 'string' ? option.optionId : '',
        name: typeof option.name === 'string' ? option.name : '',
        kind: typeof option.kind === 'string' ? option.kind : '',
      }))
      .filter((option) => option.optionId);
    const toolCall = params.toolCall as Record<string, unknown> | undefined;
    const command = typeof toolCall?.title === 'string' ? toolCall.title : undefined;
    const requestId = `acp-${++this.permissionSeq}`;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (optionId: string | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } });
      };
      const timer = setTimeout(() => {
        this.approvals.answer(requestId, 'deny', 'once');
      }, APPROVAL_TIMEOUT_MS);
      timer.unref?.();
      this.approvals.add({
        requestId,
        sessionId,
        kind: 'command',
        ...(command ? { command } : {}),
        options,
        finish,
      });
    });
  }

  async newSession(cwd: string): Promise<string> {
    await this.start();
    const connection = this.connection;
    const response = asRecord(await connection?.request('session/new', { cwd, mcpServers: [] }));
    const id = str(response?.sessionId);
    if (!id) throw new AgentError('UNSUPPORTED', 'ai.new: dsh ACP session/new returned no session id');
    if (connection === this.connection) this.modelSessions.set(id, { state: modelState(response?.configOptions) });
    return id;
  }

  /** Sessions from the same persistence root (smoke test / diagnostics). */
  async listSessions(): Promise<Array<{ sessionId: string; cwd?: string }>> {
    await this.start();
    const response = (await this.connection?.request('session/list', {})) as
      | { sessions?: Array<{ sessionId?: string; cwd?: string }> }
      | undefined;
    return (response?.sessions ?? [])
      .filter((session): session is { sessionId: string; cwd?: string } => typeof session.sessionId === 'string')
      .map((session) => ({ sessionId: session.sessionId, ...(session.cwd ? { cwd: session.cwd } : {}) }));
  }

  async resume(sessionId: string, cwd: string): Promise<void> {
    await this.start();
    const connection = this.connection;
    const response = asRecord(await connection?.request('session/resume', { sessionId, cwd, mcpServers: [] }));
    if (!connection || connection !== this.connection) throw new AgentError('BUSY', 'DSH 连接已变化，请刷新会话。');
    this.modelSessions.set(sessionId, { state: modelState(response?.configOptions) });
  }

  private onUpdate(id: string, update: Record<string, unknown>): void {
    const session = this.modelSessions.get(id);
    if (session && update.sessionUpdate === 'config_option_update') session.state = modelState(update.configOptions);
    this.hooks.onUpdate(id, update);
  }

  /** A picker read must not activate a session or take a desktop writer. */
  modelOptions(id: string): AiModelOption[] | undefined {
    const state = this.connection && this.modelSessions.get(id)?.state;
    return state ? structuredClone(state.models) : undefined;
  }

  /** Return the verified live selection, including effort, without cloning the catalog. */
  currentModel(id: string): { model: string; effort?: string } | undefined {
    const state = this.connection && this.modelSessions.get(id)?.state;
    return state ? { model: state.current, ...(state.effort && { effort: state.effort }) } : undefined;
  }

  async setModel(id: string, model: string, effort?: string): Promise<{ model: string; effort?: string }> {
    const connection = this.connection;
    const session = this.modelSessions.get(id);
    if (!connection || !session?.state) {
      throw new AgentError('UNSUPPORTED', '当前 DSH 连接未提供此会话的模型选项。');
    }
    if (session.changing || this.activePrompts.has(id)) {
      throw new AgentError('BUSY', 'DSH 正在执行任务或修改设置，请稍后重试。', true);
    }
    if (!session.state.models.some(row => row.id === model)) {
      throw new AgentError('BAD_REQUEST', '该模型不在此会话的可用列表中，请刷新后重新选择。');
    }
    // DSH returns the complete effective catalog after every change. The
    // second request may use only the effort options from the first reply.
    const apply = async (configId: 'model' | 'reasoning_effort', value: string): Promise<AcpModelState> => {
      const prior = session.state;
      const failed = () => new AgentError('TIMEOUT', configId === 'model'
        ? '未确认 DSH 模型变更，请刷新核对。'
        : '未确认 DSH 推理强度变更，模型可能已切换，请刷新核对。');
      let timer: NodeJS.Timeout | undefined;
      let next: AcpModelState | undefined;
      try {
        const result = await Promise.race([
          connection.request('session/set_config_option', { sessionId: id, configId, value }),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(failed()), 12_000); }),
        ]);
        next = modelState(asRecord(result)?.configOptions);
      } catch {
        // Lost acknowledgements are ambiguous. Do not retry either mutation.
        if (session.state === prior) session.state = undefined;
        throw failed();
      } finally {
        clearTimeout(timer);
      }
      if (this.connection !== connection || this.modelSessions.get(id) !== session) throw failed();
      // Preserve a concurrent config_option_update, including any removed routes.
      if (session.state === prior) session.state = next;
      if (!next || !session.state || next.current !== model || session.state.current !== model ||
          (configId === 'reasoning_effort' && (next.effort !== value || session.state.effort !== value))) {
        throw failed();
      }
      return session.state;
    };
    session.changing = true;
    try {
      // Even reselecting the same route can reset an existing effort in DSH.
      const changed = session.state.current !== model;
      let state = changed ? await apply('model', model) : session.state;
      if (effort && effort !== state.effort) {
        if (!state.models.find(row => row.id === model)?.efforts?.includes(effort)) {
          throw new AgentError('BAD_REQUEST', changed
            ? 'DSH 已切换模型，但新模型不支持所选推理强度。请刷新后重新选择。'
            : '当前 DSH 模型不支持所选推理强度。');
        }
        state = await apply('reasoning_effort', effort);
      }
      return { model, ...(state.effort && { effort: state.effort }) };
    } finally {
      session.changing = false;
    }
  }

  /** Run one prompt; resolves with the provider stop reason when the turn ends. */
  async prompt(sessionId: string, text: string): Promise<string> {
    await this.start();
    if (this.activePrompts.has(sessionId) || this.modelSessions.get(sessionId)?.changing) {
      throw new AgentError('BUSY', `ai.send: a run is already in flight for session ${sessionId}`, true);
    }
    this.activePrompts.add(sessionId);
    try {
      const response = (await this.connection?.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text }],
      })) as { stopReason?: string } | undefined;
      return response?.stopReason ?? 'end_turn';
    } finally {
      this.activePrompts.delete(sessionId);
    }
  }

  async cancel(sessionId: string): Promise<void> {
    if (!this.connection) return;
    await this.connection.notify('session/cancel', { sessionId });
  }

  async close(sessionId: string): Promise<void> {
    this.modelSessions.delete(sessionId);
    if (!this.connection) return;
    try {
      await this.connection.request('session/close', { sessionId });
    } catch {
      /* closing is best effort */
    }
  }

  dispose(): void {
    this.disposed = true;
    this.modelSessions.clear();
    this.approvals.cancelAll();
    this.stop?.();
    this.stop = null;
    const child = this.child;
    this.child = null;
    this.connection = null;
    if (child && child.exitCode === null) {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    }
  }
}
