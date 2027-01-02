// One private local channel per desktop app-server. Only normalized approval
// state, questions, explicit replies, model/preset choices and turn identifiers cross it. No transcript or raw RPC.
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { AiAnswerArgs, AiAnswerData, AiApproveArgs, AiApproveData, AiCodexApprovalMode, AiCodexApprovalSettings, AiPendingApproval } from '@aiomne/protocol';
import { AgentError } from '../errors.js';
import { desktopModelPatch, type DesktopApprovalBroker, type DesktopModel, type DesktopQuestion, type DesktopTurnEnd } from './codex-desktop-broker.js';
import { codexSettingsMatch, codexSettingsOf } from './codex-settings.js';

type Peer = { id: string; key: string; pid: number; home: string };
type Command = { op: 'list' } | { op: 'decide'; args: AiApproveArgs } |
  { op: 'answer'; args: AiAnswerArgs } |
  { op: 'interrupt'; id: string; turnId: string } |
  { op: 'releaseIdle'; id: string; ticket: string } |
  ({ op: 'model'; id: string } & DesktopModel) |
  { op: 'settings'; id: string; mode: AiCodexApprovalMode; current: AiCodexApprovalSettings };
type Snapshot = {
  items: AiPendingApproval[];
  questions?: DesktopQuestion[];
  modelSwitch?: boolean;
  threads?: Array<{ id: string; settings: AiCodexApprovalSettings; activeTurnId?: string; releaseTicket?: string }>;
  waiting?: string[];
};
type Reply = Snapshot & {
  answer?: AiApproveData;
  inputResult?: AiAnswerData;
  updated?: { id: string; settings: AiCodexApprovalSettings };
  modelUpdated?: { id: string } & DesktopModel;
  stopped?: { id: string; turnId: string; outcome: DesktopTurnEnd | 'notActive' };
  release?: { id: string; released: boolean };
  rejected?: boolean;
  timeout?: boolean;
  restricted?: boolean;
};
type Connection = Snapshot & { peer: Peer };
const random = () => randomBytes(32).toString('hex');
const valid = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
export const defaultDirectory = () => path.join(os.homedir(), '.aiomne', 'codex-approvals');
const home = () => path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
function endpoint(dir: string, id: string) {
  // A Unix-domain socket permits the same transport to be exercised in CI.
  return process.platform === 'win32' ? '\\\\.\\pipe\\aiomne-codex-' + id : path.join(dir, id.slice(0, 24) + '.sock');
}

function frame(key: string, challenge: string, data: Command | Reply): string {
  const payload = JSON.stringify(data);
  const mac = createHmac('sha256', key).update(challenge).update(payload).digest('hex');
  return mac + payload + '\n';
}

function unframe(key: string, challenge: string, value: string) {
  const mac = value.slice(0, 64);
  const payload = value.slice(64);
  const expected = createHmac('sha256', key).update(challenge).update(payload).digest();
  if (!valid(mac) || !timingSafeEqual(expected, Buffer.from(mac, 'hex'))) throw new Error('Invalid local approval peer');
  return JSON.parse(payload);
}

// A fresh server challenge binds one request and one reply to this socket.
// Nothing supplied by the remote UI can select a local address or RPC id.
export async function listenDesktopApprovals(broker: DesktopApprovalBroker, dir = defaultDirectory()) {
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const peer: Peer = { id: random(), key: random(), pid: process.pid, home: home() };
  const file = path.join(dir, peer.id + '.json');
  const server = net.createServer(socket => {
    const challenge = random();
    let buf = '';
    socket.setEncoding('utf8');
    socket.setTimeout(3500, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.write(challenge + '\n');
    socket.on('data', function read(chunk) {
      buf += chunk;
      // Bound normal requests tightly. A multi-question reply can contain
      // 256 KiB of answers plus JSON escapes and validated question IDs.
      if (buf.length > (buf.startsWith('{"op":"answer",', 64) ? 3 * 1024 * 1024 : 8192)) return socket.destroy();
      if (!buf.includes('\n')) return;
      socket.removeListener('data', read);
      let req: Command;
      try {
        req = unframe(peer.key, 'cmd:' + challenge, buf.slice(0, buf.indexOf('\n')));
      } catch { return socket.destroy(); }
      const reply = (r: Reply) => {
        if (!socket.destroyed) socket.end(frame(peer.key, 'reply:' + challenge, r));
      };
      const snapshot = (): Snapshot => ({ items: broker.list(), questions: broker.questions(),
        threads: broker.threads(), waiting: broker.waitingIds(),
        ...(broker.canUpdateModel && { modelSwitch: true }) });
      if (req?.op === 'list') return reply(snapshot());
      if (req?.op === 'releaseIdle') {
        const { id, ticket } = req;
        if (typeof id !== 'string' || typeof ticket !== 'string' ||
            Object.keys(req).some(k => !['op', 'id', 'ticket'].includes(k))) return reply({ ...snapshot(), rejected: true });
        socket.setTimeout(6500);
        void broker.releaseIdle(id, ticket, () => !socket.destroyed && socket.writable).then(
          released => reply({ ...snapshot(), release: { id, released } }),
          error => reply({ ...snapshot(), rejected: true, timeout: error instanceof AgentError && error.code === 'TIMEOUT' }),
        );
        return;
      }
      if (req?.op === 'answer') {
        socket.setTimeout(6500);
        void broker.answer(req.args).then(
          inputResult => reply({ ...snapshot(), inputResult }),
          error => reply({ ...snapshot(), rejected: true, timeout: error instanceof AgentError && error.code === 'TIMEOUT' }),
        );
        return;
      }
      if (req?.op === 'interrupt') {
        socket.setTimeout(6500);
        const { id, turnId } = req;
        void broker.interrupt(id, turnId).then(
          outcome => reply({ ...snapshot(), stopped: { id, turnId, outcome } }),
          error => reply({ ...snapshot(), rejected: true, timeout: error instanceof AgentError && error.code === 'TIMEOUT' }),
        );
        return;
      }
      if (req?.op === 'model') {
        if (!broker.canUpdateModel || Object.keys(req).some(k => !['op', 'id', 'model', 'effort'].includes(k))) {
          return reply({ ...snapshot(), rejected: true });
        }
        socket.setTimeout(6500);
        const { id, model, effort } = req;
        void broker.updateModel(id, model, effort).then(
          applied => reply({ ...snapshot(), modelUpdated: { id, ...applied } }),
          error => reply({ ...snapshot(), rejected: true, timeout: error instanceof AgentError && error.code === 'TIMEOUT',
            restricted: error instanceof AgentError && error.code === 'MODE_DENIED' }),
        );
        return;
      }
      if (req?.op === 'settings') {
        socket.setTimeout(6500);
        const { id, mode, current } = req;
        void broker.updateSettings(id, mode, codexSettingsOf(current)).then(
          settings => reply({ ...snapshot(), updated: { id, settings } }),
          error => reply({ ...snapshot(), rejected: true, timeout: error instanceof AgentError && error.code === 'TIMEOUT',
            restricted: error instanceof AgentError && error.code === 'MODE_DENIED' }),
        );
        return;
      }
      if (req?.op !== 'decide' || req.args?.provider !== 'codex') return socket.destroy();
      void broker.decide(req.args).then(
        answer => reply({ ...snapshot(), answer }),
        () => reply({ ...snapshot(), rejected: true }),
      );
    });
  });
  server.maxConnections = 12;
  const close = () => {
    server.close();
    try { fs.unlinkSync(file); } catch { /* Already closed or never published. */ }
  };
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint(dir, peer.id), () => {
      server.off('error', reject);
      server.on('error', close);
      resolve();
    });
  });
  try {
    await fs.promises.writeFile(file, JSON.stringify(peer), { flag: 'wx', mode: 0o600 });
  } catch (error) { server.close(); throw error; }
  return { close };
}

function exchange(dir: string, peer: Peer, cmd: Command) {
  return new Promise<Reply>((resolve, reject) => {
    const socket = net.connect(endpoint(dir, peer.id));
    const finish = (reply?: Reply) => {
      clearTimeout(timer);
      socket.destroy();
      if (reply) resolve(reply);
      else reject(new AgentError('BUSY', cmd.op === 'interrupt'
        ? '中断未得到确认，请在原客户端确认或停止任务。' : '桌面审批连接已变化，请在原窗口核实结果后刷新。'));
    };
    const timer = setTimeout(() => finish(), cmd.op === 'list' ? 600 : cmd.op === 'decide' ? 3000 : 6500);
    let buf = '', challenge = '';
    socket.setEncoding('utf8');
    socket.on('error', () => finish());
    socket.on('end', () => finish());
    socket.on('data', chunk => {
      buf += chunk;
      if (buf.length > 4 * 1024 * 1024) return finish();
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const line = buf.slice(0, nl);
      buf = '';
      if (!challenge) {
        if (!valid(line)) return finish();
        challenge = line;
        socket.write(frame(peer.key, 'cmd:' + challenge, cmd));
        return;
      }
      try {
        const reply = unframe(peer.key, 'reply:' + challenge, line) as Reply;
        if (!Array.isArray(reply?.items)) return finish();
        finish(reply);
      } catch { finish(); }
    });
  });
}

export class DesktopApprovals {
  private peers = new Map<string, Connection>();
  private epoch = 0;
  private read?: Promise<void>;
  private at = 0;
  private discoveryComplete = false;
  constructor(private readonly enabled: () => boolean, private readonly dir = defaultDirectory()) {}

  get connected() { return this.enabled() && this.peers.size > 0; }
  list(id?: string): AiPendingApproval[] {
    if (!this.connected) return [];
    return [...this.peers.values()].flatMap(p => p.items.filter(i => !id || i.id === id));
  }

  questions(id?: string): DesktopQuestion[] {
    if (!this.connected) return [];
    return [...this.peers.values()].flatMap(p => (p.questions ?? []).filter(row => !id || row.id === id));
  }

  async answer(args: AiAnswerArgs): Promise<AiAnswerData> {
    if (!this.enabled()) throw new AgentError('MODE_DENIED', '桌面问题需要端到端加密。');
    await this.refresh(true);
    const owners = [...this.peers.values()].filter(p => p.questions?.some(q =>
      q.id === args.id && q.request.requestId === args.requestId));
    const owner = owners[0];
    const expired = () => new AgentError('NOT_FOUND', '桌面问题已处理、已过期或不属于当前会话，请刷新确认。');
    if (!this.enabled() || !owner || owners.length !== 1) throw expired();
    const result = await exchange(this.dir, owner.peer, { op: 'answer', args });
    this.apply(owner.peer, result);
    if (result.timeout) throw new AgentError('TIMEOUT', '未确认 Codex 已收到回复，请到桌面端核实。');
    const reply = result.inputResult;
    if (result.rejected || !reply || reply.requestId !== args.requestId ||
        (args.skip ? reply.skipped !== true || reply.answered !== false : reply.answered !== true || reply.skipped)) throw expired();
    return reply;
  }

  waitingIds(): string[] {
    if (!this.connected) return [];
    const notices = new Set([...this.peers.values()].flatMap(p => p.waiting ?? []));
    for (const peer of this.peers.values()) for (const row of peer.items) notices.delete(row.id);
    return [...notices];
  }

  hasWaitingApproval(id: string): boolean {
    return this.connected && [...this.peers.values()].some(p => p.waiting?.includes(id)) && !this.list(id).length;
  }

  private owners(id: string): Connection[] {
    return [...this.peers.values()].filter(p => p.threads?.some(row => row.id === id));
  }

  settings(id: string): AiCodexApprovalSettings | undefined {
    if (!this.connected) return;
    const owners = this.owners(id);
    const row = owners.length === 1 ? owners[0]?.threads?.find(t => t.id === id) : undefined;
    return row ? { ...row.settings } : undefined;
  }

  activeTurnId(id: string): string | undefined {
    if (!this.connected) return;
    const owners = this.owners(id);
    if (owners.length === 1) return owners[0]?.threads?.find(t => t.id === id)?.activeTurnId;
  }

  /** Only a single peer that actually observed idle can offer a handoff.
   * Older peers remain usable for approvals but cannot release a writer. */
  writerState(id: string): 'idle' | 'held' | undefined {
    if (!this.connected) return;
    const owners = this.owners(id);
    if (this.list(id).length || this.questions(id).length || this.hasWaitingApproval(id)) return 'held';
    if (!owners.length) return;
    const rows = owners.length === 1 ? owners[0]?.threads?.filter(row => row.id === id) : undefined;
    const writer = rows?.length === 1 ? rows[0] : undefined;
    return this.discoveryComplete && !writer?.activeTurnId && typeof writer?.releaseTicket === 'string' &&
      writer.releaseTicket.length > 0 ? 'idle' : 'held';
  }

  async releaseIdle(id: string): Promise<boolean> {
    if (!this.enabled()) return false;
    await this.refresh(true);
    if (!this.at || this.writerState(id) !== 'idle') return false;
    const owner = this.owners(id)[0]!;
    const ticket = owner.threads!.find(row => row.id === id)!.releaseTicket!;
    const reply = await exchange(this.dir, owner.peer, { op: 'releaseIdle', id, ticket });
    this.apply(owner.peer, reply);
    if (reply.timeout) throw new AgentError('TIMEOUT', '未确认桌面端已释放空闲会话。');
    if (reply.rejected || reply.release?.id !== id) throw new AgentError('BUSY', '桌面连接已变化，未确认会话释放。');
    return this.enabled() && reply.release.released === true && !this.writerState(id);
  }

  async interrupt(id: string, expectedTurnId: string): Promise<DesktopTurnEnd | 'notActive'> {
    if (!this.enabled() || !expectedTurnId) return 'notActive';
    await this.refresh(true);
    // Never send a turn ID read from disk to an unverified connection.
    if (this.activeTurnId(id) !== expectedTurnId) return 'notActive';
    const owner = this.owners(id)[0]!;
    const result = await exchange(this.dir, owner.peer, { op: 'interrupt', id, turnId: expectedTurnId });
    this.apply(owner.peer, result);
    if (result.timeout) throw new AgentError('TIMEOUT', '尚未收到桌面端的回合结束确认，请在原客户端确认或停止任务。');
    const stopped = result.stopped;
    if (result.rejected || stopped?.id !== id || stopped.turnId !== expectedTurnId ||
        !['interrupted', 'completed', 'failed', 'notActive'].includes(stopped.outcome)) {
      throw new AgentError('BUSY', '中断未得到确认，请在原客户端确认或停止任务。');
    }
    return stopped.outcome;
  }

  private apply(peer: Peer, { items, questions, threads, waiting, modelSwitch }: Snapshot) {
    // Prevent an older list poll from restoring an answered card or old settings.
    this.epoch++;
    this.at = 0;
    if (this.peers.has(peer.id)) this.peers.set(peer.id, { peer, items, questions, threads, waiting, modelSwitch });
  }

  async updateModel(id: string, model: string, effort?: string): Promise<DesktopModel | undefined> {
    if (!this.enabled()) return;
    const patch = desktopModelPatch(model, effort);
    await this.refresh(true);
    if (!this.enabled()) throw new AgentError('MODE_DENIED', '桌面连接已停用。');
    const owners = this.owners(id);
    const owner = owners[0];
    if (!owner) return;
    if (owners.length !== 1) throw new AgentError('BUSY', '多个桌面连接加载了该会话，暂时不能确定修改目标。');
    // An older bridge can still handle approvals. Never probe it with a write
    // or let the caller open a competing writer for an already-owned thread.
    if (owner.modelSwitch !== true) throw new AgentError('UNSUPPORTED', '当前桌面连接不支持切换模型，请更新后重新连接。');
    const result = await exchange(this.dir, owner.peer, { op: 'model', id, ...patch });
    this.apply(owner.peer, result);
    if (result.timeout) throw new AgentError('TIMEOUT', '未收到桌面端的模型设置确认，请刷新核实。');
    if (result.restricted) throw new AgentError('MODE_DENIED', 'Codex 返回了不同的模型或推理强度。');
    const applied = result.modelUpdated;
    if (result.rejected || !result.threads?.some(row => row.id === id) || applied?.id !== id ||
        applied.model !== model || (effort !== undefined && applied.effort !== effort)) {
      throw new AgentError('BUSY', '桌面端未确认新的模型设置，请刷新核实。');
    }
    return desktopModelPatch(applied.model, applied.effort);
  }

  async updateSettings(id: string, mode: AiCodexApprovalMode, current: AiCodexApprovalSettings):
    Promise<AiCodexApprovalSettings | undefined> {
    // Non-Windows agents also use this adapter. The op checks encryption and
    // write access before choosing between a linked desktop and its own CLI.
    if (!this.enabled()) return;
    if (!['manual', 'auto', 'never', 'full'].includes(mode)) throw new AgentError('BAD_REQUEST', '无效的审批模式。');
    await this.refresh(true);
    if (!this.enabled()) throw new AgentError('MODE_DENIED', '桌面审批连接已停用。');
    const owners = this.owners(id);
    const owner = owners[0];
    if (!owner) return;
    if (owners.length !== 1) throw new AgentError('BUSY', '多个桌面连接加载了该会话，暂时不能确定修改目标。');
    const result = await exchange(this.dir, owner.peer, { op: 'settings', id, mode, current: codexSettingsOf(current) });
    this.apply(owner.peer, result);
    if (result.timeout) throw new AgentError('TIMEOUT', '未收到桌面端的审批设置确认，请刷新核实。');
    if (result.restricted) throw new AgentError('MODE_DENIED', 'Codex 返回了不同的有效权限，请检查当前模型或组织策略。');
    const observed = result.threads?.find(t => t.id === id)?.settings;
    if (result.rejected || result.updated?.id !== id || !observed || !codexSettingsMatch(mode, observed) ||
        !codexSettingsMatch(mode, result.updated.settings)) {
      throw new AgentError('BUSY', '桌面端未确认新的审批设置，请刷新核实。');
    }
    return { ...observed };
  }

  async refresh(force = false) {
    if (!this.enabled()) { this.peers.clear(); return; }
    if (this.read) await this.read;
    if (!force && Date.now() - this.at < 300) return;
    const epoch = ++this.epoch;
    const run = this.scan(epoch);
    this.read = run;
    try { await run; } finally { if (run === this.read) this.read = undefined; }
  }

  private async scan(epoch: number) {
    const next = new Map<string, Connection>();
    let complete = true;
    const names = await fs.promises.readdir(this.dir).catch(() => [] as string[]);
    await Promise.all(names.filter(n => /^[a-f0-9]{64}\.json$/.test(n)).map(async name => {
      try {
        const peer: Peer = JSON.parse(await fs.promises.readFile(path.join(this.dir, name), 'utf8'));
        if (!valid(peer.id) || !valid(peer.key) || name !== peer.id + '.json' || peer.home !== home() ||
            !Number.isSafeInteger(peer.pid) || peer.pid < 1) return;
        process.kill(peer.pid, 0); // Liveness check only, never signal or stop the desktop.
        const { items, questions, threads, waiting, modelSwitch } = await exchange(this.dir, peer, { op: 'list' })
          .catch(error => { complete = false; throw error; });
        next.set(peer.id, { peer, items, questions, threads, waiting, modelSwitch });
      } catch { /* Incomplete discovery or stopped desktop. Never replay an old prompt. */ }
    }));
    if (this.epoch !== epoch) return;
    this.discoveryComplete = complete;
    this.peers = next;
    this.at = Date.now();
  }

  async approve(args: AiApproveArgs): Promise<AiApproveData> {
    if (!this.enabled()) throw new AgentError('MODE_DENIED', '桌面审批需要端到端加密。');
    await this.refresh(true);
    const owners = [...this.peers.values()].filter(p => p.items.some(i =>
      i.id === args.id && i.requestId === args.requestId && i.source === 'desktop'));
    const owner = owners[0];
    const expired = () => new AgentError('NOT_FOUND', '桌面审批已处理、已过期或不属于当前会话，请刷新确认。');
    if (!owner || owners.length !== 1) throw expired();
    const result = await exchange(this.dir, owner.peer, { op: 'decide', args });
    this.apply(owner.peer, result);
    const { answer } = result;
    if (!answer?.answered || answer.requestId !== args.requestId || answer.id !== args.id ||
        answer.decision !== args.decision || answer.scope !== (args.scope ?? 'once')) throw expired();
    return answer;
  }
}
