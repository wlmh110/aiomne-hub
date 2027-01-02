// Only a native desktop can ask the Agent to issue a device invitation. The
// invitation key stays in the URL fragment. The Hub receives neither that key
// nor the long-lived device key wrapped separately for the browser and Agents.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import { effectiveMode, opNeedsWrite, type AgentMode, type CmdFrame, type DeviceGrant, type SubFrame } from '@aiomne/protocol';
import { deriveE2eKey, isSealed, open, seal } from '@aiomne/protocol/crypto';
import { isAgentMode } from './config.js';
import { createComputerInvite } from './connection-code.js';
import { decodePayload, e2eEnabled, encodePayload } from './e2e.js';
import { AgentError } from './errors.js';

type Fields = Record<string, unknown>;
interface DeviceRecord extends DeviceGrant {
  name: string;
  createdAt: number;
  pairedAt?: number;
  expiresAt?: number;
  online: boolean;
}
interface ComputerRecord extends Omit<DeviceRecord, 'grant' | 'mode'> {
  ownerBox: unknown;
  missing: string[];
}
interface ManagementResult {
  devices: DeviceRecord[];
  agents?: ComputerRecord[];
  expiresAt?: number;
}
export interface DeviceResult extends Partial<ManagementResult> {
  type: 'device.result';
  requestId: string;
  ok: boolean;
  error?: string;
}
export interface DesktopDevices {
  devices: Omit<DeviceRecord, 'grant'>[];
  url?: string;
  qr?: string;
  expiresAt?: number;
}

const ID = /^[\w-]{22}$/;
const SECRET = /^[\w-]{43}$/;
const COMPUTER_PREFIX = '[AIOmne-PC] ';
const random = (size: number) => randomBytes(size).toString('base64url');
const disconnected = () => new AgentError('BUSY', '请先连接服务器并启用端到端加密。', true);
const denied = () => new AgentError('MODE_DENIED', '设备授权无效，请在本地客户端重新配对。');
const invalid = () => new AgentError('BAD_REQUEST', '设备管理参数无效。');

function invitationBase(hub: string, webUrl: string) {
  const parse = (raw: string, isHub: boolean) => {
    const error = new AgentError('BAD_REQUEST', '请使用 HTTPS 地址，且不要包含凭据、参数或片段。');
    let url: URL;
    try { url = new URL(raw); } catch { throw error; }
    if (isHub) {
      if (url.protocol === 'ws:') url.protocol = 'http:';
      if (url.protocol === 'wss:') url.protocol = 'https:';
    }
    const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
        url.username || url.password || /[?#]/.test(url.href)) throw error;
    return url;
  };
  const server = parse(hub, true);
  const web = parse(webUrl.trim() || server.origin, false);
  const path = server.href.replace(/\/+$/, '');
  return {
    prefix: web.href + '#connect/',
    suffix: path === web.origin ? '' : '/' + encodeURIComponent(path.replace(/^http/, 'ws')),
  };
}

/** One authenticated Agent socket. Pending requests and derived keys never
 * cross a reconnect, a room change, or a change to the room key. */
export class DeviceSession {
  private readonly pending = new Map<string, (reply?: DeviceResult) => void>();
  private readonly keys = new Map<string, Promise<CryptoKey>>();
  private readonly writes = new Map<string, { high: number; seen: Set<number> }>();
  private closed = false;
  private syncRetry?: NodeJS.Timeout;

  constructor(
    private readonly hub: string,
    private readonly room: string,
    private readonly send: (frame: Fields) => void,
    private readonly channel = random(16),
  ) {}

  receive(reply: DeviceResult): void {
    this.pending.get(reply.requestId)?.(reply);
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.syncRetry);
    this.keys.clear();
    this.writes.clear();
    for (const finish of this.pending.values()) finish();
  }

  private request(fields: Fields): Promise<ManagementResult> {
    if (this.closed || !e2eEnabled()) throw disconnected();
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const finish = (reply?: DeviceResult) => {
        clearTimeout(timer);
        this.pending.delete(requestId);
        if (!reply) return reject(disconnected());
        if (reply.ok !== true || !Array.isArray(reply.devices)) {
          return reject(new AgentError('BAD_REQUEST', reply.error || '服务器无法处理设备管理请求。'));
        }
        resolve({ devices: reply.devices, agents: reply.agents, expiresAt: reply.expiresAt });
      };
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new AgentError('TIMEOUT', '服务器未响应设备管理请求，请检查服务器版本和连接。', true));
      }, 4500);
      this.pending.set(requestId, finish);
      try { this.send({ type: 'device.manage', requestId, ...fields }); } catch { finish(); }
    });
  }

  private async wrap(id: string, mode: AgentMode, secret: string) {
    if (this.closed || !e2eEnabled()) throw disconnected();
    const grant = await encodePayload({ kind: 'device.grant.v1', id, room: this.room, mode, secret });
    if (!isSealed(grant)) throw disconnected();
    return grant;
  }

  private async unwrap(device: DeviceGrant): Promise<string> {
    if (this.closed || !e2eEnabled() || !device || typeof device.id !== 'string' || !ID.test(device.id) ||
        !isAgentMode(device.mode) || !isSealed(device.grant) || device.grant.enc.v !== 1 ||
        device.grant.enc.iv.length !== 16 || device.grant.enc.ct.length > 4096) throw denied();
    const grant = await decodePayload(device.grant).catch(() => { throw denied(); });
    if (this.closed || !grant || grant.kind !== 'device.grant.v1' || grant.room !== this.room ||
        grant.id !== device.id || grant.mode !== device.mode ||
        typeof grant.secret !== 'string' || !SECRET.test(grant.secret)) throw denied();
    return grant.secret;
  }

  /** Only the owner can unwrap the room's browser grants. The new computer
   * gets each grant re-sealed under its own independent key. Hub compares the
   * source IV before committing so a concurrent downgrade cannot be undone. */
  private async provision(computer: ComputerRecord, devices: DeviceRecord[]) {
    if (!computer.missing.length) return;
    if (this.closed || !ID.test(computer.id) || !isSealed(computer.ownerBox)) throw denied();
    const owner = await decodePayload(computer.ownerBox);
    if (this.closed || owner.kind !== 'agent.owner.v1' || owner.id !== computer.id ||
        owner.room !== this.room || typeof owner.grantKey !== 'string' || !SECRET.test(owner.grantKey)) throw denied();
    const key = await deriveE2eKey(owner.grantKey);
    const grants = [];
    for (const device of devices) {
      if (!computer.missing.includes(device.id)) continue;
      // A stale record from a previous room key must not block other browsers.
      // Keep its route closed until a matching owner authorizes it.
      const secret = await this.unwrap(device).catch(() => undefined);
      if (!secret) continue;
      const { id, mode } = device;
      const grant = await seal(key, { kind: 'device.grant.v1', id, room: this.room, mode, secret });
      grants.push({ id, iv: device.grant.enc.iv, grant });
    }
    if (grants.length) await this.request({ action: 'agent.grant', id: computer.id, grants });
  }

  async inviteComputer(): Promise<string> {
    if (this.closed || !e2eEnabled()) throw disconnected();
    const { code, request } = await createComputerInvite(this.hub, this.room);
    const result = await this.request(request);
    const computer = result.agents?.find(item => item.id === request.id);
    if (!computer || !result.expiresAt) throw denied();
    try {
      await this.provision(computer, result.devices);
      if (this.closed) throw disconnected();
      return code;
    } catch (error) {
      if (!this.closed) await this.request({ action: 'agent.revoke', id: request.id }).catch(() => {});
      throw error;
    }
  }

  private syncing = false;
  private syncAgain = false;
  async syncComputers(retries = 2): Promise<void> {
    if (this.syncing) { this.syncAgain = true; return; }
    clearTimeout(this.syncRetry);
    this.syncing = true;
    let incomplete = false;
    try {
      do {
        this.syncAgain = false;
        incomplete = false;
        const { devices, agents } = await this.request({ action: 'list' });
        for (const agent of agents ?? []) {
          if (this.closed) return;
          await this.provision(agent, devices).catch(() => {
            incomplete = true;
            if (!this.closed) console.warn('[agent] computer authorization sync incomplete');
          });
        }
      } while (this.syncAgain && !this.closed);
    } catch {
      incomplete = true;
      if (!this.closed) console.warn('[agent] could not synchronize computer authorizations');
    } finally {
      this.syncing = false;
      if (incomplete && !this.closed && retries > 0) {
        this.syncRetry = setTimeout(() => void this.syncComputers(retries - 1), 2500).unref();
      }
    }
  }

  async manage(body: Fields): Promise<DesktopDevices> {
    if (this.closed || !e2eEnabled()) throw disconnected();
    const { action, id, name = '', webUrl = '' } = body;
    const mode = action === 'create' && body.mode === undefined ? 'plan' : body.mode;
    const only = (...keys: string[]) => Object.keys(body).every(k => k === 'action' || keys.includes(k));
    let result;
    let invitation: Partial<DesktopDevices> = {};
    if (action === 'list' && only()) {
      result = await this.request({ action });
    } else if (action === 'create' && only('mode', 'name', 'webUrl')) {
      if (!isAgentMode(mode) || typeof name !== 'string' || name.trim().length > 80 || name.trim().startsWith(COMPUTER_PREFIX) ||
          typeof webUrl !== 'string') throw invalid();
      const { prefix, suffix } = invitationBase(this.hub, webUrl);
      const id = random(16), invite = random(32), secret = random(32);
      const url = prefix + id + '.' + invite + suffix;
      if (url.length > 2000) throw new AgentError('BAD_REQUEST', '配对地址过长。');
      const proof = createHash('sha256').update('aiomne.claim.v1/' + id + '/' + invite).digest('base64url');
      const [grant, box, qr] = await Promise.all([
        this.wrap(id, mode, secret),
        deriveE2eKey(invite).then(key => seal(key, { kind: 'device.v2', linkId: id, secret })),
        QRCode.toDataURL(url, { width: 400, margin: 4 }),
      ]);
      result = await this.request({ action, id, name: name.trim(), mode, grant, box, proof });
      invitation = { url, qr, expiresAt: result.expiresAt };
    } else if (typeof id === 'string' && ID.test(id) && action === 'update' && isAgentMode(mode) && only('id', 'mode')) {
      const record = (await this.request({ action: 'list' })).devices.find(item => item.id === id);
      if (!record) throw denied();
      const grant = await this.wrap(id, mode, await this.unwrap(record));
      result = await this.request({ action, id, mode, grant });
    } else if (typeof id === 'string' && ID.test(id) && action === 'revoke' && only('id')) {
      const list = await this.request({ action: 'list' });
      result = await this.request({ action: list.agents?.some(a => a.id === id) ? 'agent.revoke' : action, id });
    } else {
      throw invalid();
    }
    if (this.closed) throw disconnected();
    // Never pass Hub responses through to a desktop renderer wholesale.
    const devices = result.devices.map(({ id, name, mode, createdAt, pairedAt, expiresAt, online }) =>
      ({ id, name: name.startsWith(COMPUTER_PREFIX) ? 'Web ' + name : name, mode, createdAt, pairedAt, expiresAt, online }));
    // Installed desktop shells only forward these fields. A computer has a
    // local permission setting and cannot be edited as a browser device.
    for (const { id, name, createdAt, pairedAt, expiresAt, online } of result.agents ?? []) {
      devices.push({ id, name: COMPUTER_PREFIX + (name || ''), mode: 'plan', createdAt, pairedAt, expiresAt, online });
    }
    return { devices, ...invitation };
  }

  async authorize(device: DeviceGrant, machine: AgentMode) {
    // Revalidate the scope for every request, even when key derivation is cached.
    const secret = await this.unwrap(device);
    let promise = this.keys.get(secret);
    if (!promise) {
      if (this.keys.size >= 64) this.keys.delete(this.keys.keys().next().value!);
      promise = deriveE2eKey(secret);
      this.keys.set(secret, promise);
    }
    const key = await promise;
    if (this.closed) throw denied();
    return { key, mode: effectiveMode(machine, device.mode) };
  }

  /** Scope writes to one Agent connection and one browser tab. Parallel
   * encryption can reorder calls, so permit out-of-order delivery within a
   * bounded window. A duplicate or stale write is never retried implicitly. */
  claimWrite(deviceId: string, value: unknown) {
    const { channel, stream, seq } = (value ?? {}) as Fields;
    if (this.closed || channel !== this.channel || typeof stream !== 'string' || !/^[a-f\d-]{36}$/i.test(stream) ||
        typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) throw denied();
    const id = deviceId + '/' + stream;
    let window = this.writes.get(id);
    if (!window) {
      if (this.writes.size >= 8192) throw new AgentError('BUSY', '请重新连接本机客户端。');
      window = { high: 0, seen: new Set() };
      this.writes.set(id, window);
    }
    if (seq <= window.high - 256 || window.seen.has(seq)) throw denied();
    if (seq > window.high) {
      window.high = seq;
      for (const n of window.seen) if (n <= seq - 256) window.seen.delete(n);
    }
    window.seen.add(seq);
  }
}

/** Bind ciphertext to the operation and destination named on the frame.
 * A valid subscription must not double as an operation or share grant. */
export async function openDeviceRequest(frame: CmdFrame | SubFrame, key: CryptoKey, agentId: string, session?: DeviceSession): Promise<Fields> {
  if (frame.to !== agentId || !isSealed(frame.args) || frame.args.enc.v !== 1 || frame.args.enc.iv.length !== 16)
    throw denied();
  const payload = await open(key, frame.args).catch(() => { throw denied(); }) as Fields;
  if (!payload || payload.kind !== frame.type || payload.to !== agentId ||
      payload.op !== (frame.type === 'cmd' ? frame.op : frame.topic) ||
      !payload.args || typeof payload.args !== 'object' || Array.isArray(payload.args)) throw denied();
  if (frame.type === 'cmd' && opNeedsWrite(frame.op)) {
    if (!session || !frame.device) throw denied();
    session.claimWrite(frame.device.id, payload.write);
  }
  return payload.args as Fields;
}
