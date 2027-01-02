import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AgentInfo, DeviceGrant, Sealed } from '@aiomne/protocol';

const DAY = 86400000;
const idPattern = /^[A-Za-z0-9_-]{22}$/;
const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
type Fields = Record<string, unknown>;

export interface Link {
  id: string;
  kind: 'share';
  roomKey: string;
  /** Absent only for older, room-key shares. Never supplied by the guest. */
  deviceId?: string;
  createdAt: number;
  expiresAt: number;
  usedAt?: number;
  revokedAt?: number;
  permission: 'read' | 'write';
  canWrite: boolean;
  label: Sealed;
  box?: Sealed;
  proofHash?: string;
  ticketHash?: string;
  agentId: string;
  grant?: Sealed;
  attachmentsRevision?: number;
}

interface Pairing {
  id: string;
  roomKey: string;
  room: string;
  name: string;
  createdAt: number;
  // Pending invitations have a box and deadline. Bound devices have a public
  // key and pairing date instead. They have no time-based access policy.
  expiresAt?: number;
  proofHash?: string;
  box?: Sealed;
  pairedAt?: number;
  publicKey?: string;
}

export interface Device extends Pairing, DeviceGrant {
  kind: 'device.v2';
}

export interface JoinedAgent extends Pairing {
  kind: 'agent.v1';
  /** Only the room's original Agents can unwrap this machine's grant key. */
  ownerBox: Sealed;
  /** Indexed by browser device, bound to the current owner grant revision. */
  grants: Record<string, { iv: string; grant: Sealed }>;
}

export const joinedId = (id: string) => 'joined-' + id;

export function envelope(value: unknown, max = 16384): Sealed {
  const { v, iv, ct } = (value as Sealed | null)?.enc ?? {};
  if (v !== 1 || typeof iv !== 'string' || iv.length !== 16 || typeof ct !== 'string' ||
      ct.length < 24 || ct.length > max) throw new Error('无效的加密数据');
  return { enc: { v, iv, ct } };
}

function ownerRecord(link: Link, writable = true) {
  const { id, kind, label, grant, createdAt, expiresAt, usedAt, revokedAt, permission, canWrite } = link;
  return { id, kind, label, grant, createdAt, expiresAt, usedAt, revokedAt,
    permission: writable ? permission : 'read', canWrite: canWrite && writable,
    ...(!writable && permission === 'write' ? { writeLimited: true } : {}) };
}

function valid(value: unknown, digest?: string): boolean {
  return !!digest && typeof value === 'string' && secretPattern.test(value) &&
    timingSafeEqual(Buffer.from(hash(value)), Buffer.from(digest));
}

export function linkState(link: Link, now = Date.now()) {
  return link.revokedAt ? 'revoked' : link.expiresAt <= now ? 'expired' : 'online';
}

function invalidate(link: Link, revokedAt = link.revokedAt): Link {
  return { ...link, revokedAt, ticketHash: undefined, proofHash: undefined, grant: undefined, box: undefined };
}

function deviceKey(spki: unknown) {
  if (typeof spki !== 'string' || !/^[A-Za-z0-9_-]{122}$/.test(spki)) throw new Error('无效的设备公钥');
  const key = createPublicKey({ key: Buffer.from(spki, 'base64url'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1' ||
      key.export({ format: 'der', type: 'spki' }).toString('base64url') !== spki) throw new Error('无效的设备公钥');
  return key;
}

export function verifyDevice(device: Device | JoinedAgent, nonce: string, signature: unknown): boolean {
  if (!device.pairedAt || typeof signature !== 'string' || !/^[\w-]{86}$/.test(signature)) return false;
  try {
    const domain = device.kind === 'agent.v1' ? 'aiomne.agent.v1/' : 'aiomne.device.v1/';
    return verify('sha256', Buffer.from(domain + device.id + '/' + nonce),
      { key: deviceKey(device.publicKey), dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'));
  } catch { return false; }
}

type Row = Link | Device | JoinedAgent;

// Single-writer Hub. A device and its shares change in the same snapshot.
// Never release a box, or acknowledge a change, before its durable commit.
export class LinkStore {
  private rows = new Map<string, Row>();
  constructor(private file?: string) {
    if (!file) return;
    try {
      for (const item of JSON.parse(readFileSync(file, 'utf8')) as Row[]) {
        // Do not redeem legacy pair boxes containing room-wide credentials.
        if ((item.kind === 'share' || item.kind === 'device.v2' || item.kind === 'agent.v1') && this.retain(item))
          this.rows.set(item.id, item);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  private retain(row: Row) {
    if (row.kind !== 'share') return !!row.pairedAt || (row.expiresAt ?? 0) > Date.now();
    return (row.revokedAt ?? row.expiresAt) > Date.now() - DAY;
  }

  private commit(row?: Row, revoke?: Device | JoinedAgent) {
    const next = new Map<string, Row>();
    for (const [id, previous] of this.rows) {
      if (!this.retain(previous) || id === revoke?.id) continue;
      if (previous.kind === 'share' && revoke && previous.roomKey === revoke.roomKey &&
          (revoke.kind === 'device.v2' ? previous.deviceId === revoke.id : previous.agentId === joinedId(revoke.id)))
        next.set(id, invalidate(previous, previous.revokedAt ?? Date.now()));
      else next.set(id, previous.kind === 'share' && linkState(previous) !== 'online' ? invalidate(previous) : previous);
    }
    if (row) next.set(row.id, row);
    // Remove obsolete grants in the very same snapshot as a browser permission
    // change, expiry or revocation. Never mutate the live rows before commit.
    for (const [id, agent] of next) {
      if (agent.kind !== 'agent.v1') continue;
      let cleaned: JoinedAgent['grants'] | undefined;
      for (const deviceId of Object.keys(agent.grants)) {
        const device = next.get(deviceId);
        if (device?.kind === 'device.v2' && device.roomKey === agent.roomKey &&
            agent.grants[deviceId]?.iv === device.grant.enc.iv) continue;
        cleaned ??= { ...agent.grants };
        delete cleaned[deviceId];
      }
      if (cleaned) next.set(id, { ...agent, grants: cleaned });
    }
    if (this.file) {
      try {
        mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
        const tmp = this.file + '.tmp';
        writeFileSync(tmp, JSON.stringify([...next.values()]), { mode: 0o600, flush: true });
        renameSync(tmp, this.file);
      } catch { throw new Error('服务器无法保存授权，请检查数据目录。'); }
    }
    this.rows = next;
  }

  get(id: string): Link | undefined {
    const row = this.rows.get(id);
    return row?.kind === 'share' ? row : undefined;
  }

  device(id: unknown): Device | undefined {
    const row = typeof id === 'string' && this.rows.get(id);
    return row && row.kind === 'device.v2' && this.retain(row) ? row : undefined;
  }

  agent(id: unknown): JoinedAgent | undefined {
    const row = typeof id === 'string' && this.rows.get(id);
    return row && row.kind === 'agent.v1' && this.retain(row) ? row : undefined;
  }

  needsAgentSync(roomKey: string): boolean {
    const devices = [...this.rows.values()].filter((row): row is Device =>
      row.kind === 'device.v2' && row.roomKey === roomKey && this.retain(row));
    for (const row of this.rows.values()) {
      if (row.kind === 'agent.v1' && row.roomKey === roomKey && this.retain(row) &&
          devices.some(d => row.grants[d.id]?.iv !== d.grant.enc.iv)) return true;
    }
    return false;
  }

  /** No fallback to the owner grant when a machine-specific wrapper is missing. */
  agentGrant(id: string, device: Device): Sealed | undefined {
    const agent = this.agent(id);
    if (!agent?.pairedAt || agent.roomKey !== device.roomKey || this.device(device.id) !== device) return;
    const wrapped = agent.grants[device.id];
    if (wrapped?.iv === device.grant.enc.iv) return wrapped.grant;
  }

  private manageAgent(roomKey: string, room: string, fields: Fields): number | undefined {
    const { action, id, proof, grants } = fields;
    if (typeof id !== 'string' || !idPattern.test(id)) throw new Error('无效的电脑编号');
    if (action === 'agent.create') {
      if (this.rows.has(id) || typeof proof !== 'string' || !secretPattern.test(proof) ||
          fields.expiresAt !== undefined || fields.duration !== undefined) throw new Error('无效的电脑邀请');
      const count = [...this.rows.values()].filter(r => r.kind === 'agent.v1' && this.retain(r) && r.roomKey === roomKey).length;
      if (count >= 256) throw new Error('电脑过多，请先移除不使用的电脑。');
      const createdAt = Date.now(), expiresAt = createdAt + 600_000;
      this.commit({ kind: 'agent.v1', id, name: '', room, roomKey, createdAt, expiresAt, proofHash: hash(proof),
        box: envelope(fields.box, 4096), ownerBox: envelope(fields.ownerBox, 4096), grants: {} });
      return expiresAt;
    }
    const old = this.agent(id);
    if (!old || old.roomKey !== roomKey) throw new Error('找不到该电脑或邀请已失效');
    if (action === 'agent.revoke') {
      this.commit(undefined, old);
      return;
    }
    if (action !== 'agent.grant' || !Array.isArray(grants) || !grants.length || grants.length > 256)
      throw new Error('无效的电脑授权');
    const updated = { ...old.grants };
    for (const item of grants) {
      const device = this.device(item?.id);
      if (!device || device.roomKey !== roomKey || item.iv !== device.grant.enc.iv)
        throw new Error('设备权限已变更，请重新同步。');
      updated[device.id] = { iv: item.iv, grant: envelope(item.grant, 4096) };
    }
    this.commit({ ...old, grants: updated });
  }

  // Agent-only operations. Route and lifetime come from the authenticated
  // socket and Hub clock. User-supplied room, device keys and deadlines never win.
  manageDevice(roomKey: string, room: string, fields: Fields, online: (id: string) => boolean,
    agentOnline: (id: string) => boolean = () => false) {
    const { action, id, proof, mode, name } = fields;
    let expiresAt: number | undefined;
    if (typeof action === 'string' && action.startsWith('agent.')) {
      expiresAt = this.manageAgent(roomKey, room, fields);
    } else if (action !== 'list') {
      if (typeof id !== 'string' || !idPattern.test(id)) throw new Error('无效的设备编号');
      const old = this.device(id);
      if (action !== 'create' && (!old || old.roomKey !== roomKey)) throw new Error('找不到该设备或邀请已失效');
      if (action === 'revoke' && old) this.commit(undefined, old);
      else {
        if (mode !== 'plan' && mode !== 'edit' && mode !== 'bypass') throw new Error('无效的设备权限');
        const grant = envelope(fields.grant, 4096);
        if (action === 'update' && old) {
          if (grant.enc.iv === old.grant.enc.iv) throw new Error('请重新生成设备授权。');
          this.commit({ ...old, mode, grant });
        } else if (action === 'create') {
          if (this.rows.has(id) || typeof proof !== 'string' || !secretPattern.test(proof) ||
              typeof name !== 'string' || name.length > 80 || /[\p{Cc}\p{Cf}]/u.test(name) ||
              fields.expiresAt !== undefined || fields.duration !== undefined) throw new Error('无效的设备邀请');
          const count = [...this.rows.values()].filter(r => r.kind === 'device.v2' && this.retain(r) && r.roomKey === roomKey).length;
          if (count >= 256) throw new Error('设备过多，请先移除不使用的设备。');
          const createdAt = Date.now();
          expiresAt = createdAt + 600_000;
          this.commit({ kind: 'device.v2', id, name: name.trim(), room, roomKey, mode, grant,
            box: envelope(fields.box, 4096), proofHash: hash(proof), createdAt, expiresAt });
        } else throw new Error('无效的设备操作');
      }
    }
    const devices = [];
    for (const row of this.rows.values()) {
      if (row.kind !== 'device.v2' || row.roomKey !== roomKey || !this.retain(row)) continue;
      const { id, name, grant, mode, createdAt, expiresAt, pairedAt } = row;
      devices.push({ id, name, grant, mode, createdAt, expiresAt, pairedAt, online: !!pairedAt && online(id) });
    }
    const agents = [];
    for (const row of this.rows.values()) {
      if (row.kind !== 'agent.v1' || row.roomKey !== roomKey || !this.retain(row)) continue;
      const { id, name, ownerBox, createdAt, expiresAt, pairedAt } = row;
      const missing = devices.filter(d => row.grants[d.id]?.iv !== d.grant.enc.iv).map(d => d.id);
      agents.push({ id, name, ownerBox, createdAt, expiresAt, pairedAt, online: !!pairedAt && agentOnline(id), missing });
    }
    return { devices: devices.reverse(), agents: agents.reverse(), expiresAt };
  }

  bindAgent(agent: JoinedAgent, args: Fields) {
    const { id, box, expiresAt } = agent;
    const { publicKey, name } = args;
    if (this.agent(id) !== agent || agent.pairedAt || !box || !expiresAt || expiresAt <= Date.now() ||
        args.ticket !== undefined || !valid(args.proof, agent.proofHash) || typeof publicKey !== 'string' ||
        typeof name !== 'string') throw new Error();
    deviceKey(publicKey);
    const machineName = [...name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim()].slice(0, 80).join('');
    this.commit({ ...agent, name: machineName, pairedAt: Date.now(), publicKey,
      expiresAt: undefined, box: undefined, proofHash: undefined });
    return { type: 'agent.ready', id, box };
  }

  bindDevice(device: Device, args: Fields) {
    const { id, box, expiresAt } = device;
    const { publicKey } = args;
    if (this.device(id) !== device || device.pairedAt || !box || !expiresAt || expiresAt <= Date.now() ||
        args.ticket !== undefined || !valid(args.proof, device.proofHash) || typeof publicKey !== 'string') throw new Error();
    deviceKey(publicKey);
    this.commit({ ...device, pairedAt: Date.now(), publicKey, expiresAt: undefined, box: undefined, proofHash: undefined });
    return { type: 'link.ready', kind: 'pair', id, permission: 'read', expiresAt, box };
  }

  manage(roomKey: string, op: string, args: Fields, agent?: AgentInfo, device?: Device,
    mayWrite: (link: Link) => boolean = () => device?.mode !== 'plan' && agent?.mode !== 'plan') {
    const now = Date.now();
    const owns = (link: Link) => link.roomKey === roomKey && link.deviceId === device?.id;
    if (op === 'hub.link.list') {
      return [...this.rows.values()].filter((l): l is Link => l.kind === 'share' && owns(l) && this.retain(l))
        .reverse().map(link => ownerRecord(link, mayWrite(link)));
    }
    const { id, kind, permission, expiresAt, proof } = args;
    if (typeof id !== 'string' || !idPattern.test(id)) throw new Error('链接编号无效');
    const old = this.get(id);
    const creating = op === 'hub.link.create';
    if (!creating) {
      if (!old || !owns(old) || linkState(old) !== 'online') throw new Error('链接已失效或已使用');
      if (op === 'hub.link.revoke') {
        const revoked = invalidate(old, now);
        this.commit(revoked);
        return ownerRecord(revoked);
      }
      if (op !== 'hub.link.update') throw new Error('仅可修改会话分享');
      // Compare at commit time. A concurrent time-only edit must not restore
      // an older encrypted selection after another tab has removed a file.
      if (args.prevGrantIv !== undefined && args.prevGrantIv !== old.grant?.enc.iv)
        throw new Error('分享设置已在其他页面修改，请重新打开后再保存。');
    } else {
      if (this.rows.has(id) || kind !== 'share' || typeof proof !== 'string' || !secretPattern.test(proof))
        throw new Error('仅支持单会话分享，请在本地客户端配对设备。');
      if (this.rows.size >= 2000 && [...this.rows.values()].filter(l => l.kind === 'share' && this.retain(l)).length >= 2000)
        throw new Error('链接记录已满，请稍后重试。');
    }
    if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= now ||
        expiresAt > now + 7 * DAY) throw new Error('有效期超出范围');
    if (permission !== 'read' && permission !== 'write') throw new Error('权限无效');
    if (creating && (!agent || !agent.caps['ai.sessionShare'] || !agent.caps.e2e))
      throw new Error('请连接已开启端到端加密且支持会话分享的电脑。');
    const canWrite = old?.canWrite ?? (args.canWrite === true && agent?.mode !== 'plan' && device?.mode !== 'plan');
    if (permission === 'write' && (!canWrite || device?.mode === 'plan' || agent?.mode === 'plan' ||
        (old && !mayWrite(old))))
      throw new Error('该会话不支持读写分享');
    const base: Link = old ?? {
      id, roomKey, deviceId: device?.id, kind: 'share', createdAt: now, canWrite, expiresAt, permission,
      agentId: agent!.id, label: envelope(args.label), box: envelope(args.box), proofHash: hash(proof as string),
    };
    const share: Link = { ...base, permission, expiresAt, grant: envelope(args.grant) };
    if (old && args.attachmentsChanged === true) share.attachmentsRevision = (old.attachmentsRevision ?? 0) + 1;
    this.commit(share);
    return ownerRecord(share);
  }

  claim(args: Fields) {
    const link = typeof args.id === 'string' && this.get(args.id);
    if (!link || link.kind !== args.kind) throw new Error();
    if (args.ticket !== undefined) {
      if (!valid(args.ticket, link.ticketHash)) throw new Error();
      return { link, box: undefined, ticket: undefined };
    }
    if (link.usedAt || !valid(args.proof, link.proofHash) || linkState(link) !== 'online') throw new Error();
    const ticket = randomBytes(32).toString('base64url');
    const used = { ...link, usedAt: Date.now(), proofHash: undefined, box: undefined, ticketHash: hash(ticket) };
    this.commit(used);
    return { link: used, box: link.box, ticket };
  }
}
