// One broker per Codex desktop connection. A Web decision answers an original
// server request. Settings and interrupts use distinct, narrowly scoped client RPCs.
import { randomUUID } from 'node:crypto';
import type { AiAnswerArgs, AiAnswerData, AiApproveArgs, AiApproveData, AiCodexApprovalMode, AiCodexApprovalSettings, AiPendingApproval, AiPendingQuestion } from '@aiomne/protocol';
import { AgentError } from '../errors.js';
import { codexApprovalCapabilities, codexApprovalDetails, codexApprovalKind, codexApprovalResponse } from './codex-approvals.js';
import { CODEX_EFFORTS, CODEX_MODEL_ID } from './codex-models.js';
import { codexQuestions, directReply } from './codex-questions.js';
import { codexSettingsMatch, codexSettingsOf, codexSettingsParams } from './codex-settings.js';
import { asRecord, str } from './util.js';

type WireId = string | number;
type Frame = Record<string, unknown>;
type WriteReply = (response: { id: WireId; result: Frame }) => Promise<void>;
type ReleaseStep = 'thread/read' | 'thread/queue/list' | 'thread/unsubscribe';
type WriteControl = (request: { id: string; method: 'thread/settings/update' | 'turn/interrupt' | ReleaseStep; params: Frame }) => Promise<void>;
const settingsPrefix = 'aiomne-settings:';
const interruptPrefix = 'aiomne-interrupt:';
const releasePrefix = 'aiomne-release:';

interface Release {
  rpc: string;
  step: ReleaseStep;
  receive: (result?: Frame) => void;
  stop: (error?: AgentError) => void;
}

function explicitlyIdle(status: Frame | undefined): boolean {
  return status?.type === 'idle' &&
    (status.activeFlags === undefined || (Array.isArray(status.activeFlags) && !status.activeFlags.length));
}

export type DesktopTurnEnd = 'interrupted' | 'completed' | 'failed';
interface Interrupt {
  turnId: string;
  rpc: string;
  acknowledged: boolean;
  observed?: DesktopTurnEnd;
  finish: (error?: AgentError) => void;
}

export type DesktopModel = { model: string; effort?: string };

// Validate again at the desktop boundary. Do not copy a caller's settings
// object, even when the local transport has authenticated the request.
export function desktopModelPatch(model: string, effort?: string): DesktopModel {
  if (typeof model !== 'string' || !CODEX_MODEL_ID.test(model) || model.startsWith('-') ||
      (effort !== undefined && (typeof effort !== 'string' || !CODEX_EFFORTS.includes(effort)))) {
    throw new AgentError('BAD_REQUEST', '无效的 Codex 模型或推理强度。');
  }
  return { model, ...(effort !== undefined && { effort }) };
}

interface Update {
  rpc: string;
  acknowledge: () => void;
  observe: (raw: Frame) => void;
  finish: (error?: AgentError) => void;
}

function threadId(value: unknown): value is string {
  return typeof value === 'string' && !!value && value.trim() === value && value.length <= 200 && !/^-|[\x00-\x1f]/.test(value);
}

interface Pending {
  wireId: WireId;
  approval: AiPendingApproval;
  params: Frame;
  writing: boolean;
}

export type DesktopQuestion = { id: string; itemId: string; request: AiPendingQuestion };
type PendingQuestion = DesktopQuestion & {
  wireId: WireId;
  writing: boolean;
  resolve?: (confirmed: boolean) => void;
};

function wireId(value: unknown): value is WireId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value));
}

function approvalOf(id: WireId, method: string, raw: Frame): Pending | undefined {
  const nativeForm = method === 'mcpServer/elicitation/request' && !!str(raw.serverName) && !!str(raw.mode);
  const kind = nativeForm ? 'other' : codexApprovalKind(method);
  if (!kind) return;
  const thread = str(raw.threadId) ?? str(raw.conversationId);
  if (!threadId(thread) ||
      (raw.threadId != null && raw.threadId !== thread) ||
      (raw.conversationId != null && raw.conversationId !== thread)) return;
  if (kind === 'command' && raw.kind != null &&
      raw.kind !== 'command' && raw.kind !== 'humanCommand' && raw.kind !== 'writeStdin') return;
  // Verification challenges, forms, and login links belong to the original
  // desktop. Keep only enough information to display a read-only notice.
  const params = nativeForm ? { turnId: raw.turnId } as Frame : structuredClone(raw);
  const choices = codexApprovalCapabilities(kind, params);
  const approval: AiPendingApproval = {
    provider: 'codex', source: 'desktop', id: thread, requestId: 'desktop:' + randomUUID(),
    kind, method, ...choices,
    time: typeof params.startedAtMs === 'number' && params.startedAtMs > 0 ? params.startedAtMs : Date.now(),
  };
  const command = str(params.command) ?? (Array.isArray(params.command) && params.command.every(s => typeof s === 'string')
    ? params.command.join(' ') : undefined);
  const item = str(params.itemId) ?? str(params.callId);
  const details = nativeForm ? 'Codex 正在等待桌面端完成验证或填写表单。' : codexApprovalDetails(kind, params);
  if (item) approval.itemId = item;
  if (typeof params.turnId === 'string') approval.turnId = params.turnId;
  if (typeof params.cwd === 'string') approval.cwd = params.cwd;
  if (typeof params.reason === 'string') approval.reason = params.reason;
  if (command) approval.command = command;
  if (details) approval.details = details;
  return { wireId: id, approval, params, writing: false };
}

export class DesktopApprovalBroker {
  private readonly pending = new Map<WireId, Pending>();
  private readonly inputs = new Map<WireId, PendingQuestion>();
  // Some native approvals cannot be represented by Web buttons. Remember
  // their identity only, so a matching resolution can clear a status notice.
  private readonly nativeOnly = new Map<WireId, { id: string; turnId?: string }>();
  // A desktop reply can race an explicit Web decision. Hold one short-lived
  // receipt per wire ID, with no command, credentials or permission payload.
  private readonly receipts = new Map<WireId, { expires: number }>();

  private readonly loaded = new Map<string, AiCodexApprovalSettings>();
  private readonly released = new Set<string>();
  private readonly waiting = new Set<string>();
  private readonly desktopRequests = new Map<WireId, { method: string; thread?: string }>();
  private readonly updates = new Map<string, Update>();
  private readonly activeTurns = new Map<string, string>();
  private readonly interrupts = new Map<string, Interrupt>();
  private readonly idle = new Map<string, string>();
  private readonly releases = new Map<string, Release>();
  // Keep outstanding private IDs after a timeout. A late reply still belongs
  // to the bridge and must never be mistaken for a desktop response.
  private readonly ownRequests = new Map<string, string>();

  constructor(private readonly write: WriteReply, private readonly writeControl?: WriteControl,
    private readonly timeoutMs = 5_000, private readonly clearWire = () => true) {}

  threads() {
    return [...this.loaded].map(([id, settings]) => {
      const activeTurnId = this.activeTurns.get(id);
      return { id, settings: { ...settings }, ...(activeTurnId ? { activeTurnId } : {}),
        ...(!this.releases.has(id) && this.canRelease(id) && { releaseTicket: this.idle.get(id) }) };
    });
  }

  waitingIds(): string[] {
    const notices = new Set(this.waiting);
    for (const row of this.pending.values()) notices.delete(row.approval.id);
    return [...notices];
  }

  private resolved(key: WireId, expectedThread?: string, serverConfirmed = false): void {
    const input = this.inputs.get(key);
    if (input && (serverConfirmed ? expectedThread === input.id : !expectedThread || input.id === expectedThread)) {
      this.inputs.delete(key);
      input.resolve?.(serverConfirmed);
    }
    const id = this.pending.get(key)?.approval.id ?? this.nativeOnly.get(key)?.id;
    if (!id || (expectedThread && id !== expectedThread)) return;
    this.pending.delete(key);
    this.nativeOnly.delete(key);
    if (![...this.nativeOnly.values()].some(other => other.id === id)) this.waiting.delete(id);
  }

  shouldInspectLargeResponse(line: Buffer): boolean {
    // A desktop resume may include a very large history. Observe its reply
    // to close the matching operation, never suppress it on account of size.
    if (this.desktopRequests.size && line.includes('"id"')) return true;
    if (!this.ownRequests.size ||
        (!line.includes(settingsPrefix) && !line.includes(interruptPrefix) && !line.includes(releasePrefix))) return false;
    for (const id of this.ownRequests.keys()) if (line.includes('"' + id + '"')) return true;
    return false;
  }

  private attach(id: string): void {
    this.released.delete(id);
    if (!this.loaded.has(id)) this.loaded.set(id, {});
  }

  private detach(id: string): void {
    const release = this.releases.get(id);
    // thread/closed may precede the unsubscribe response. It is not an ACK.
    if (release?.step !== 'thread/unsubscribe') release?.stop();
    this.idle.delete(id);
    for (const [key, row] of this.inputs) if (row.id === id) this.resolved(key, id);
    this.loaded.delete(id);
    this.activeTurns.delete(id);
    const interrupt = this.interrupts.get(id);
    if (interrupt && !interrupt.observed) interrupt.finish(new AgentError('BUSY', '桌面端已释放会话，请在原客户端确认是否已停止。'));
    this.waiting.delete(id);
    // A settings notification already in flight is not a new subscription.
    this.released.add(id);
    if (this.released.size > 1024) this.released.delete(this.released.values().next().value!);
    this.updates.get(id)?.finish(new AgentError('BUSY', 'Codex 已释放该会话，请刷新确认设置。'));
    for (const [key, req] of this.desktopRequests) if (req.thread === id) this.desktopRequests.delete(key);
  }

  private status(id: string, value: unknown): void {
    const status = asRecord(value);
    this.idle.delete(id);
    if (status?.type !== 'notLoaded' && !explicitlyIdle(status)) this.releases.get(id)?.stop();
    if (!status) return;
    if (status.type === 'notLoaded' || status.type === 'systemError') return this.detach(id);
    if (status.type !== 'idle' && status.type !== 'active') return;
    if (explicitlyIdle(status) && !this.released.has(id)) this.idle.set(id, randomUUID());
    this.attach(id);
    if (status.type === 'idle') this.activeTurns.delete(id);
    if (status.type === 'active' && Array.isArray(status.activeFlags) && status.activeFlags.includes('waitingOnApproval')) {
      this.waiting.add(id);
    } else this.waiting.delete(id);
  }

  async updateSettings(id: string, mode: AiCodexApprovalMode, current: AiCodexApprovalSettings): Promise<AiCodexApprovalSettings> {
    if (!['manual', 'auto', 'never', 'full'].includes(mode)) throw new AgentError('BAD_REQUEST', '无效的审批模式。');
    const params = codexSettingsParams(mode, { ...current, ...this.loaded.get(id) });
    const settings = await this.requestSettings(id, params, raw => {
      const observed = codexSettingsOf(raw);
      return Object.keys(observed).length ? observed : undefined;
    });
    if (!codexSettingsMatch(mode, settings)) throw new AgentError('MODE_DENIED', 'Codex 返回了不同的有效审批设置。');
    return settings;
  }

  get canUpdateModel(): boolean { return !!this.writeControl; }

  async updateModel(id: string, model: string, effort?: string): Promise<DesktopModel> {
    const params = desktopModelPatch(model, effort);
    const observed = await this.requestSettings(id, params, raw => {
      if (typeof raw.model !== 'string') return;
      return { model: raw.model, effort: str(raw.effort) };
    });
    if (observed.model !== model || (effort !== undefined && observed.effort !== effort)) {
      throw new AgentError('MODE_DENIED', 'Codex 返回了不同的模型或推理强度。');
    }
    return desktopModelPatch(observed.model, observed.effort);
  }

  // Both settings operations share a single exclusive slot per thread. An
  // acknowledgment alone does not prove which settings Codex actually applied.
  private async requestSettings<T>(id: string, params: Frame, read: (raw: Frame) => T | undefined): Promise<T> {
    const send = this.writeControl;
    if (!threadId(id) || !this.loaded.has(id) || !send) throw new AgentError('NOT_FOUND', '该会话未在当前桌面连接加载。');
    if (this.releases.has(id) || this.updates.has(id) || this.ownRequests.size >= 128 ||
        [...this.desktopRequests.values()].some(v => v.method === 'thread/settings/update' && v.thread === id)) {
      throw new AgentError('BUSY', '桌面端正在更新设置，请稍后刷新。');
    }
    // No arbitrary method, request ID or raw settings come from the client.
    const rpc = settingsPrefix + randomUUID();
    return new Promise<T>((resolve, reject) => {
      let acknowledged = false;
      let observed: T | undefined;
      const update: Update = {
        rpc,
        acknowledge: () => { acknowledged = true; update.finish(); },
        observe: raw => {
          const value = read(raw);
          if (value !== undefined) { observed = value; update.finish(); }
        },
        finish: error => {
          if (this.updates.get(id) !== update) return;
          if (!error && (!acknowledged || observed === undefined)) return;
          this.updates.delete(id);
          clearTimeout(timer);
          if (error) reject(error);
          else resolve(observed!);
        },
      };
      const timer = setTimeout(() => update.finish(new AgentError('TIMEOUT', '未收到 Codex 设置确认，请刷新核实。')), this.timeoutMs);
      this.updates.set(id, update);
      this.ownRequests.set(rpc, id);
      const failed = () => update.finish(new AgentError('BUSY', '桌面连接已变化，请刷新核实设置。'));
      try { void send({ id: rpc, method: 'thread/settings/update', params: { ...params, threadId: id } }).catch(failed); }
      catch { failed(); }
    });
  }

  private canRelease(id: string): boolean {
    return !!this.writeControl && this.loaded.has(id) && this.idle.has(id) &&
      !this.activeTurns.has(id) && !this.waiting.has(id) && !this.updates.has(id) && !this.interrupts.has(id) &&
      ![...this.pending.values()].some(row => row.approval.id === id) &&
      ![...this.nativeOnly.values()].some(row => row.id === id) &&
      ![...this.inputs.values()].some(row => row.id === id) &&
      ![...this.desktopRequests.values()].some(row => row.thread === id || (!row.thread && row.method === 'thread/resume')) &&
      ![...this.ownRequests.values()].includes(id);
  }

  /** An explicit send encountered a writer conflict. Never resume, start a
   * turn, accept an approval or transmit any transcript on this connection. */
  async releaseIdle(id: string, ticket: string, connected = () => true): Promise<boolean> {
    const send = this.writeControl;
    if (!send || !threadId(id) || this.releases.has(id) || this.idle.get(id) !== ticket || !this.canRelease(id)) return false;
    return new Promise<boolean>((resolve, reject) => {
      const current = () => this.releases.get(id) === release;
      const timeout = () => release.stop(new AgentError('TIMEOUT', '未确认桌面端已释放空闲会话。'));
      const deadline = Date.now() + this.timeoutMs;
      const timer = setTimeout(timeout, this.timeoutMs);
      const request = (method: ReleaseStep) => {
        if (!current()) return;
        if (Date.now() >= deadline) return timeout();
        if (!connected() || !this.clearWire() || this.idle.get(id) !== ticket ||
            !this.canRelease(id) || this.ownRequests.size >= 128) return release.stop();
        const params = method === 'thread/read' ? { threadId: id, includeTurns: false }
          : method === 'thread/queue/list' ? { threadId: id, limit: 1 } : { threadId: id };
        const rpc = releasePrefix + randomUUID();
        release.step = method;
        release.rpc = rpc;
        this.ownRequests.set(rpc, id);
        const failed = () => release.stop(new AgentError('BUSY', '桌面连接已变化，未确认空闲会话释放。'));
        try { void send({ id: rpc, method, params }).catch(failed); } catch { failed(); }
      };
      const release: Release = {
        rpc: '', step: 'thread/read',
        stop: error => {
          if (!current()) return;
          this.releases.delete(id);
          clearTimeout(timer);
          if (error) reject(error);
          else resolve(false);
        },
        receive: result => {
          if (Date.now() >= deadline) return timeout();
          if (!result || !connected()) return release.stop();
          // Let adjoining lifecycle frames invalidate the attempt before
          // writing the next request. A return to idle cannot revive it.
          if (release.step === 'thread/read') {
            const thread = asRecord(result.thread);
            if (thread?.id !== id || !explicitlyIdle(asRecord(thread.status))) return release.stop();
            queueMicrotask(() => request('thread/queue/list'));
          } else if (release.step === 'thread/queue/list') {
            if (!Array.isArray(result.data) || result.data.length || result.nextCursor != null) return release.stop();
            queueMicrotask(() => request('thread/unsubscribe'));
          } else {
            if (result.status !== 'unsubscribed') return release.stop();
            queueMicrotask(() => {
              if (!current()) return;
              if (!connected() || (this.loaded.has(id) && this.idle.get(id) !== ticket)) return release.stop();
              this.releases.delete(id);
              clearTimeout(timer);
              this.detach(id);
              resolve(true);
            });
          }
        },
      };
      this.releases.set(id, release);
      request('thread/read');
    });
  }

  /** The desktop must have observed this exact turn on its own connection.
   * The empty RPC reply alone never proves that a turn has stopped. */
  async interrupt(id: string, turnId: string): Promise<DesktopTurnEnd | 'notActive'> {
    const send = this.writeControl;
    if (!send || !threadId(id) || !threadId(turnId) || this.activeTurns.get(id) !== turnId ||
        !this.loaded.has(id)) return 'notActive';
    if (this.interrupts.has(id) || this.ownRequests.size >= 128) {
      throw new AgentError('BUSY', '正在等待桌面端确认中断，请稍后刷新。');
    }
    const rpc = interruptPrefix + randomUUID();
    return new Promise<DesktopTurnEnd>((resolve, reject) => {
      const pending: Interrupt = {
        rpc, turnId, acknowledged: false,
        finish: error => {
          if (this.interrupts.get(id) !== pending) return;
          if (!error && !(pending.acknowledged && pending.observed)) return;
          clearTimeout(timer);
          this.interrupts.delete(id);
          if (error) reject(error);
          else resolve(pending.observed!);
        },
      };
      const timer = setTimeout(() => pending.finish(new AgentError('TIMEOUT',
        '尚未收到桌面端的回合结束确认，请在原客户端确认或停止任务。')), this.timeoutMs);
      this.interrupts.set(id, pending);
      this.ownRequests.set(rpc, id);
      const failed = () => pending.finish(new AgentError('BUSY', '中断未送达，请在原客户端停止任务。'));
      try { void send({ id: rpc, method: 'turn/interrupt', params: { threadId: id, turnId } }).catch(failed); }
      catch { failed(); }
    });
  }

  /** Only hide replies to an exact private ID. Start and resume responses
   * supply settings only after matching a desktop request on this connection. */
  private response(message: Frame): boolean {
    const key = message.id;
    if (!wireId(key) || !('result' in message || 'error' in message)) return true;
    const thread = typeof key === 'string' ? this.ownRequests.get(key) : undefined;
    if (thread && typeof key === 'string') {
      this.ownRequests.delete(key);
      const release = this.releases.get(thread);
      if (release?.rpc === key) {
        release.receive('error' in message ? undefined : asRecord(message.result));
        return false;
      }
      const interrupt = this.interrupts.get(thread);
      if (interrupt?.rpc === key) {
        if ('error' in message || !asRecord(message.result)) {
          interrupt.finish(new AgentError('BUSY', '桌面端未接受中断，请在原客户端停止任务。'));
        } else {
          interrupt.acknowledged = true;
          interrupt.finish();
        }
        return false;
      }
      const update = this.updates.get(thread);
      if (update?.rpc === key) {
        if ('error' in message || !asRecord(message.result)) update.finish(new AgentError('BUSY', 'Codex 未接受设置变更。'));
        else update.acknowledge();
      }
      return false;
    }
    const req = this.desktopRequests.get(key);
    this.desktopRequests.delete(key);
    if (!req || 'error' in message || !['thread/start', 'thread/fork', 'thread/resume'].includes(req.method)) return true;
    const result = asRecord(message.result);
    const item = asRecord(result?.thread);
    const id = item?.id;
    if (!threadId(id) || (req.method === 'thread/resume' && req.thread !== id)) return true;
    this.releases.get(id)?.stop();
    this.attach(id);
    this.loaded.set(id, codexSettingsOf(result));
    this.status(id, item?.status);
    return true;
  }

  server(message: Frame): boolean {
    if (!('method' in message)) return this.response(message);
    this.observe(message);
    return true;
  }

  private observe(message: Frame): void {
    const method = str(message.method);
    if (!method) return;
    const params = asRecord(message.params);
    if (wireId(message.id)) {
      // Every server request reclaims its ID, including unsupported requests.
      // Client-initiated RPCs have their own independent ID space.
      this.receipts.delete(message.id);
      this.resolved(message.id);
      if (!params) return;
      const requested = str(params.threadId) ?? str(params.conversationId);
      if (requested) {
        this.releases.get(requested)?.stop();
        // This also guards native requests a future Codex sends that cannot
        // yet be represented by approval or question cards.
        this.idle.delete(requested);
      }
      try {
        if (method === 'item/tool/requestUserInput') {
          const { threadId: id, itemId, turnId } = params;
          if (!threadId(id) || !threadId(itemId) || !threadId(turnId) ||
              (params.conversationId != null && params.conversationId !== id)) return;
          const questions = codexQuestions(params.questions);
          if (!questions.length) return;
          this.attach(id);
          this.inputs.set(message.id, { id, itemId, wireId: message.id, writing: false, request: {
            requestId: 'desktop-input:' + randomUUID(), mode: 'direct', canSkip: true, turnId, time: Date.now(), questions,
          } });
          return;
        }
        const row = approvalOf(message.id, method, params);
        if (row) {
          this.attach(row.approval.id);
          this.pending.set(message.id, row);
        } else if ((method.endsWith('/requestApproval') || method === 'mcpServer/elicitation/request') &&
            threadId(params.threadId) && (params.conversationId == null || params.conversationId === params.threadId)) {
          this.nativeOnly.set(message.id, { id: params.threadId, turnId: str(params.turnId) });
          if (this.nativeOnly.size > 256) this.nativeOnly.delete(this.nativeOnly.keys().next().value!);
        }
      } catch {
        // An unrepresentable payload still belongs to the original desktop.
      }
      return;
    }
    if (!params) return;
    const thread = str(params.threadId) ?? str(asRecord(params.thread)?.id);
    if (method === 'serverRequest/resolved' && wireId(params.requestId)) {
      this.resolved(params.requestId, thread, true);
      return;
    }
    if (!threadId(thread)) return;
    if (method !== 'thread/closed' && method !== 'thread/status/changed') this.releases.get(thread)?.stop();
    if (method === 'thread/started') {
      const item = asRecord(params.thread);
      if (item?.id !== thread) return;
      this.attach(thread);
      this.status(thread, item.status);
      return;
    }
    if (params.threadId !== thread) return;
    if (method === 'thread/status/changed') return this.status(thread, params.status);
    if (method === 'thread/settings/updated') {
      const raw = asRecord(params.threadSettings);
      if (!raw || this.released.has(thread)) return;
      // Model-only notifications do not erase existing approval settings.
      this.loaded.set(thread, { ...this.loaded.get(thread), ...codexSettingsOf(raw) });
      this.updates.get(thread)?.observe(raw);
      return;
    }
    if (method === 'turn/started') {
      this.attach(thread);
      this.idle.delete(thread);
      const turnId = asRecord(params.turn)?.id ?? params.turnId;
      if (threadId(turnId) && (params.turnId == null || params.turnId === turnId)) this.activeTurns.set(thread, turnId);
      else this.activeTurns.delete(thread);
      this.waiting.delete(thread);
      return;
    }
    if (method !== 'thread/closed' && method !== 'turn/completed') return;
    const turn = asRecord(params.turn);
    if (method === 'turn/completed' && turn?.status === 'inProgress') return;
    const turnId = method === 'turn/completed' ? str(turn?.id) ?? str(params.turnId) : undefined;
    if (method === 'thread/closed') this.detach(thread);
    else {
      const interrupt = this.interrupts.get(thread);
      const status = turn?.status;
      if (interrupt && turnId === interrupt.turnId && (params.turnId == null || params.turnId === turnId) &&
          (status === 'interrupted' || status === 'completed' || status === 'failed')) {
        interrupt.observed = status;
        interrupt.finish();
      }
      // A late terminal notification must leave a replacement turn alone.
      if (!turnId || !this.activeTurns.has(thread) || this.activeTurns.get(thread) === turnId) {
        this.activeTurns.delete(thread);
        this.waiting.delete(thread);
      }
    }
    for (const [key, row] of this.nativeOnly) {
      if (row.id === thread && (!turnId || !row.turnId || row.turnId === turnId)) this.nativeOnly.delete(key);
    }
    for (const [key, row] of this.inputs) {
      if (row.id === thread && (!turnId || row.request.turnId === turnId)) this.resolved(key, thread);
    }
    for (const [id, { approval }] of this.pending) {
      if (approval.id !== thread || (turnId && approval.turnId && turnId !== approval.turnId)) continue;
      this.pending.delete(id);
    }
  }

  /** Only a server-request response may be a duplicate. Requests sent by
   * the desktop itself always go through, even if their IDs happen to match. */
  desktop(message: Frame): boolean {
    const id = message.id;
    if (!wireId(id)) return true;
    if ('method' in message) {
      const method = str(message.method);
      const params = asRecord(message.params);
      const thread = params?.threadId ?? params?.conversationId;
      if (threadId(thread)) {
        this.releases.get(thread)?.stop();
        if (method === 'thread/resume' || method === 'turn/start') this.idle.delete(thread);
      }
      else if (method === 'thread/resume') for (const release of this.releases.values()) release.stop();
      this.desktopRequests.delete(id);
      if (typeof id === 'string') {
        const collision = this.ownRequests.get(id);
        if (collision) {
          this.ownRequests.delete(id);
          this.releases.get(collision)?.stop();
          const interrupt = this.interrupts.get(collision);
          if (interrupt?.rpc === id) interrupt.finish(new AgentError('BUSY', '桌面请求冲突，请在原客户端确认或停止任务。'));
          const update = this.updates.get(collision);
          if (update?.rpc === id) update.finish(new AgentError('BUSY', '桌面请求冲突，请刷新核实设置。'));
        }
      }
      if (method === 'thread/unsubscribe' && threadId(thread)) this.detach(thread);
      if (method && (method === 'thread/start' || method === 'thread/fork' || method === 'thread/resume' || threadId(thread))) {
        if (method === 'thread/settings/update' && threadId(thread)) {
          this.updates.get(thread)?.finish(new AgentError('BUSY', '桌面端同时修改了设置，请刷新后确认。'));
        }
        if (this.desktopRequests.size >= 256) {
          const oldest = this.desktopRequests.keys().next().value!;
          const lost = this.desktopRequests.get(oldest);
          if (lost?.thread) this.idle.delete(lost.thread);
          this.desktopRequests.delete(oldest);
        }
        this.desktopRequests.set(id, { method, thread: str(thread) });
      }
      return true;
    }
    if (!('result' in message || 'error' in message)) return true;
    const receipt = this.receipts.get(id);
    if (receipt) {
      this.receipts.delete(id);
      if (receipt.expires > Date.now()) return false;
    }
    this.resolved(id);
    return true;
  }

  list(): AiPendingApproval[] {
    return [...this.pending.values()].filter(row => !row.writing).map(row => ({ ...row.approval }));
  }

  questions(): DesktopQuestion[] {
    return [...this.inputs.values()].map(({ id, itemId, request, writing }) => ({
      id, itemId, request: writing ? { ...structuredClone(request), mode: 'desktop', canSkip: false } : structuredClone(request),
    }));
  }

  async answer(args: AiAnswerArgs): Promise<AiAnswerData> {
    const row = [...this.inputs.values()].find(p => p.request.requestId === args.requestId);
    if (!row || row.writing || row.id !== args.id) {
      throw new AgentError('NOT_FOUND', '问题已处理、已过期或不属于本会话，请刷新确认。');
    }
    const result = directReply(row.request, args);
    // Install the waiter before the pipe write: the server can answer before
    // the write callback. Closing a thread or reusing the wire ID isn't a receipt.
    const confirmed = new Promise<boolean>(resolve => { row.resolve = resolve; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const receipt = await Promise.race([
        Promise.all([this.writeOnce(row, result), confirmed]).then(([, ok]) => ok),
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), this.timeoutMs); }),
      ]);
      if (receipt !== true) {
        // Do not replay an uncertain write. Leave the desktop in control.
        if (this.inputs.get(row.wireId) === row) this.receipts.delete(row.wireId);
        throw new AgentError(receipt === false ? 'NOT_FOUND' : 'TIMEOUT', '未确认 Codex 已收到回复，请到桌面端核实。');
      }
    } finally {
      clearTimeout(timer);
      delete row.resolve;
    }
    return args.skip ? { requestId: args.requestId, answered: false, skipped: true }
      : { requestId: args.requestId, answered: true };
  }

  async decide(args: AiApproveArgs): Promise<AiApproveData> {
    const { provider, id, requestId, decision, scope = 'once' } = args;
    const row = [...this.pending.values()].find(p => p.approval.requestId === requestId);
    if (!row || row.writing || provider !== 'codex' || row.approval.id !== id) {
      throw new AgentError('NOT_FOUND', '审批已处理、已过期或不属于本会话，请刷新后确认。');
    }
    if ((decision !== 'allow' && decision !== 'deny') || (scope !== 'once' && scope !== 'session')) {
      throw new AgentError('BAD_REQUEST', '无效的审批操作。');
    }
    const result = codexApprovalResponse(row.approval.kind, row.params, decision, scope);
    await this.writeOnce(row, result);
    return { provider, id, requestId, decision, scope, answered: true, via: 'Codex desktop approval' };
  }

  private async writeOnce(row: Pending | PendingQuestion, result: Frame): Promise<void> {
    const key = row.wireId;
    // Claim synchronously before the writer can yield. A newer ID owner or
    // server withdrawal must win over a late callback from this write.
    row.writing = true;
    const receipt = { expires: Infinity };
    this.receipts.set(key, receipt);
    try {
      await this.write({ id: key, result });
    } catch {
      if (this.receipts.get(key) === receipt) this.receipts.delete(key);
      row.writing = false;
      throw new AgentError('INTERNAL', '无法确认 Codex 已收到回复，请刷新后核对。');
    }
    if (this.pending.get(key) === row) this.resolved(key);
    receipt.expires = Date.now() + 60_000;
    if (this.receipts.size > 256) this.receipts.delete(this.receipts.keys().next().value!);
  }

  clear(keepResponseIds = false): void {
    for (const release of this.releases.values()) release.stop(new AgentError('BUSY', '桌面连接已断开。'));
    this.idle.clear();
    this.pending.clear();
    for (const row of this.inputs.values()) row.resolve?.(false);
    this.inputs.clear();
    this.nativeOnly.clear();
    this.receipts.clear();
    for (const update of this.updates.values()) update.finish(new AgentError('BUSY', '桌面连接已断开。'));
    for (const interrupt of this.interrupts.values()) {
      interrupt.finish(new AgentError('BUSY', '桌面连接已断开，请在原客户端确认或停止任务。'));
    }
    this.activeTurns.clear();
    this.waiting.clear();
    this.loaded.clear();
    this.released.clear();
    this.desktopRequests.clear();
    if (!keepResponseIds) this.ownRequests.clear();
  }
}
