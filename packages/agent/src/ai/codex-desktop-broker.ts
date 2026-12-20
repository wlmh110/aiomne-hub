// One broker per Codex desktop connection. A Web decision answers an original
// server request. Settings and interrupts use distinct, narrowly scoped client RPCs.
import { randomUUID } from 'node:crypto';
import type { AiApproveArgs, AiApproveData, AiCodexApprovalMode, AiCodexApprovalSettings, AiPendingApproval } from '@aiomne/protocol';
import { AgentError } from '../errors.js';
import { codexApprovalCapabilities, codexApprovalDetails, codexApprovalKind, codexApprovalResponse } from './codex-approvals.js';
import { codexSettingsMatch, codexSettingsOf, codexSettingsParams } from './codex-settings.js';
import { asRecord, str } from './util.js';

type WireId = string | number;
type Frame = Record<string, unknown>;
type WriteReply = (response: { id: WireId; result: Frame }) => Promise<void>;
type WriteControl = (request: { id: string; method: 'thread/settings/update' | 'turn/interrupt'; params: Frame }) => Promise<void>;
const settingsPrefix = 'aiomne-settings:';
const interruptPrefix = 'aiomne-interrupt:';

export type DesktopTurnEnd = 'interrupted' | 'completed' | 'failed';
interface Interrupt {
  turnId: string;
  rpc: string;
  acknowledged: boolean;
  observed?: DesktopTurnEnd;
  finish: (error?: AgentError) => void;
}

interface Update {
  mode: AiCodexApprovalMode;
  rpc: string;
  acknowledged: boolean;
  observed?: AiCodexApprovalSettings;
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
  // Keep outstanding private IDs after a timeout. A late reply still belongs
  // to the bridge and must never be mistaken for a desktop response.
  private readonly ownRequests = new Map<string, string>();

  constructor(private readonly write: WriteReply, private readonly writeControl?: WriteControl,
    private readonly timeoutMs = 5_000) {}

  threads() {
    return [...this.loaded].map(([id, settings]) => {
      const activeTurnId = this.activeTurns.get(id);
      return { id, settings: { ...settings }, ...(activeTurnId ? { activeTurnId } : {}) };
    });
  }

  waitingIds(): string[] {
    const notices = new Set(this.waiting);
    for (const row of this.pending.values()) notices.delete(row.approval.id);
    return [...notices];
  }

  private resolved(key: WireId, expectedThread?: string): void {
    const id = this.pending.get(key)?.approval.id ?? this.nativeOnly.get(key)?.id;
    if (!id || (expectedThread && id !== expectedThread)) return;
    this.pending.delete(key);
    this.nativeOnly.delete(key);
    if (![...this.nativeOnly.values()].some(other => other.id === id)) this.waiting.delete(id);
  }

  mayContainPrivateResponse(line: Buffer): boolean {
    if (!this.ownRequests.size || (!line.includes(settingsPrefix) && !line.includes(interruptPrefix))) return false;
    for (const id of this.ownRequests.keys()) if (line.includes('"' + id + '"')) return true;
    return false;
  }

  private attach(id: string): void {
    this.released.delete(id);
    if (!this.loaded.has(id)) this.loaded.set(id, {});
  }

  private detach(id: string): void {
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
    if (!status) return;
    if (status.type === 'notLoaded' || status.type === 'systemError') return this.detach(id);
    if (status.type !== 'idle' && status.type !== 'active') return;
    this.attach(id);
    if (status.type === 'idle') this.activeTurns.delete(id);
    if (status.type === 'active' && Array.isArray(status.activeFlags) && status.activeFlags.includes('waitingOnApproval')) {
      this.waiting.add(id);
    } else this.waiting.delete(id);
  }

  private verify(id: string) {
    const update = this.updates.get(id);
    if (!update?.acknowledged || !update.observed) return;
    update.finish(codexSettingsMatch(update.mode, update.observed) ? undefined :
      new AgentError('MODE_DENIED', 'Codex 返回了不同的有效审批设置。'));
  }

  async updateSettings(id: string, mode: AiCodexApprovalMode, current: AiCodexApprovalSettings): Promise<AiCodexApprovalSettings> {
    const existing = this.loaded.get(id);
    const send = this.writeControl;
    if (!existing || !send) throw new AgentError('NOT_FOUND', '该会话未在当前桌面连接加载。');
    if (!['manual', 'auto', 'never', 'full'].includes(mode)) throw new AgentError('BAD_REQUEST', '无效的审批模式。');
    if (this.updates.has(id) || this.ownRequests.size >= 128 ||
        [...this.desktopRequests.values()].some(v => v.method === 'thread/settings/update' && v.thread === id)) {
      throw new AgentError('BUSY', '桌面端正在更新设置，请稍后刷新。');
    }
    // No arbitrary method, request ID or raw settings come from the client.
    const params = codexSettingsParams(mode, { ...current, ...existing });
    const rpc = settingsPrefix + randomUUID();
    return new Promise<AiCodexApprovalSettings>((resolve, reject) => {
      const update: Update = {
        rpc, mode, acknowledged: false,
        finish: error => {
          if (this.updates.get(id) !== update) return;
          this.updates.delete(id);
          clearTimeout(timer);
          if (error) reject(error);
          else resolve({ ...update.observed });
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
        else {
          update.acknowledged = true;
          this.verify(thread);
        }
      }
      return false;
    }
    const req = this.desktopRequests.get(key);
    this.desktopRequests.delete(key);
    if (!req || 'error' in message || req.method === 'thread/settings/update') return true;
    const result = asRecord(message.result);
    const item = asRecord(result?.thread);
    const id = item?.id;
    if (!threadId(id) || (req.method === 'thread/resume' && req.thread !== id)) return true;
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
      try {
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
      this.resolved(params.requestId, thread);
      return;
    }
    if (!threadId(thread)) return;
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
      const settings = codexSettingsOf(raw);
      this.loaded.set(thread, settings);
      const update = this.updates.get(thread);
      if (update) {
        update.observed = settings;
        this.verify(thread);
      }
      return;
    }
    if (method === 'turn/started') {
      this.attach(thread);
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
      const thread = asRecord(message.params)?.threadId;
      this.desktopRequests.delete(id);
      if (typeof id === 'string') {
        const collision = this.ownRequests.get(id);
        if (collision) {
          this.ownRequests.delete(id);
          const interrupt = this.interrupts.get(collision);
          if (interrupt?.rpc === id) interrupt.finish(new AgentError('BUSY', '桌面请求冲突，请在原客户端确认或停止任务。'));
          const update = this.updates.get(collision);
          if (update?.rpc === id) update.finish(new AgentError('BUSY', '桌面请求冲突，请刷新核实设置。'));
        }
      }
      if (method === 'thread/unsubscribe' && threadId(thread)) this.detach(thread);
      if (method === 'thread/start' || method === 'thread/fork' ||
          (threadId(thread) && (method === 'thread/resume' || method === 'thread/settings/update'))) {
        if (method === 'thread/settings/update' && threadId(thread)) {
          this.updates.get(thread)?.finish(new AgentError('BUSY', '桌面端同时修改了设置，请刷新后确认。'));
        }
        if (this.desktopRequests.size >= 256) this.desktopRequests.delete(this.desktopRequests.keys().next().value!);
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
      throw new AgentError('INTERNAL', '无法确认 Codex 已收到审批回复，请刷新后核对。');
    }
    if (this.pending.get(key) === row) this.resolved(key);
    receipt.expires = Date.now() + 60_000;
    if (this.receipts.size > 256) this.receipts.delete(this.receipts.keys().next().value!);
    return { provider, id, requestId, decision, scope, answered: true, via: 'Codex desktop approval' };
  }

  clear(keepResponseIds = false): void {
    this.pending.clear();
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
