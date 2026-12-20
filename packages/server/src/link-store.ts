import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AgentInfo } from '@aiomne/protocol';

// Only validate the wire format. The Hub has no E2E keys.
type Sealed = { enc: { v: number; iv: string; ct: string } };

const DAY = 86400000;
const idPattern = /^[A-Za-z0-9_-]{22}$/;
const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
type Fields = Record<string, unknown>;
export interface Link {
  id: string;
  kind: 'pair' | 'share';
  roomKey: string;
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
  agentId?: string;
  grant?: Sealed;
}

export function envelope(value: unknown, max = 16384): Sealed {
  const { v, iv, ct } = (value as Sealed | null)?.enc ?? {};
  if (v !== 1 || typeof iv !== 'string' || iv.length !== 16 || typeof ct !== 'string' ||
      ct.length < 24 || ct.length > max) throw new Error('无效的加密数据');
  return { enc: { v, iv, ct } };
}

function ownerRecord(link: Link) {
  const { id, kind, label, grant, createdAt, expiresAt, usedAt, revokedAt, permission, canWrite } = link;
  return { id, kind, label, grant, createdAt, expiresAt, usedAt, revokedAt, permission, canWrite };
}

function valid(value: unknown, digest?: string): boolean {
  return !!digest && typeof value === 'string' && secretPattern.test(value) &&
    timingSafeEqual(Buffer.from(hash(value)), Buffer.from(digest));
}

export function linkState(link: Link, now = Date.now()) {
  return link.revokedAt ? 'revoked' : link.expiresAt <= now ? 'expired' : 'online';
}

// Single-writer Hub. Never deliver a box or acknowledge a change before the
// new snapshot is committed. A failed write leaves the old state intact.
export class LinkStore {
  private links = new Map<string, Link>();
  constructor(private file?: string) {
    if (!file) return;
    try {
      for (const item of JSON.parse(readFileSync(file, 'utf8')) as Link[]) {
        if (this.retain(item)) this.links.set(item.id, item);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  private retain(link: Link) {
    return (link.revokedAt ?? (link.kind === 'pair' && link.usedAt || link.expiresAt)) > Date.now() - DAY;
  }

  private commit(link: Link) {
    const next = new Map<string, Link>();
    for (const [id, previous] of this.links) {
      if (!this.retain(previous)) continue;
      next.set(id, linkState(previous) === 'online' ? previous :
        { ...previous, box: undefined, grant: undefined, proofHash: undefined, ticketHash: undefined });
    }
    next.set(link.id, link);
    if (this.file) {
      try {
        mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
        const tmp = this.file + '.tmp';
        writeFileSync(tmp, JSON.stringify([...next.values()]), { mode: 0o600, flush: true });
        renameSync(tmp, this.file);
      } catch { throw new Error('服务器无法保存链接，请检查数据目录。'); }
    }
    this.links = next;
    return ownerRecord(link);
  }

  get(id: string) { return this.links.get(id); }

  manage(roomKey: string, op: string, args: Fields, agent?: AgentInfo) {
    const now = Date.now();
    if (op === 'hub.link.list') {
      return [...this.links.values()].filter(l => l.roomKey === roomKey && this.retain(l)).reverse().map(ownerRecord);
    }
    const { id, kind, permission, expiresAt, proof } = args;
    if (typeof id !== 'string' || !idPattern.test(id)) throw new Error('链接编号无效');
    const old = this.get(id);
    const creating = op === 'hub.link.create';
    if (!creating) {
      if (!old || old.roomKey !== roomKey || linkState(old) !== 'online' || (old.kind === 'pair' && old.usedAt))
        throw new Error('链接已失效或已使用');
      if (op === 'hub.link.revoke') {
        return this.commit({ ...old, revokedAt: now, ticketHash: undefined, proofHash: undefined, grant: undefined, box: undefined });
      }
      if (op !== 'hub.link.update' || old.kind !== 'share') throw new Error('仅可修改会话分享');
    } else {
      if (old || (kind !== 'share' && kind !== 'pair') || typeof proof !== 'string' || !secretPattern.test(proof))
        throw new Error('创建参数无效');
      if (this.links.size >= 2000 && [...this.links.values()].filter(l => this.retain(l)).length >= 2000)
        throw new Error('链接记录已满，请稍后重试。');
    }
    const pair = (old?.kind ?? kind) === 'pair';
    if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= now ||
        expiresAt > now + (pair ? 600000 : 7 * DAY)) throw new Error('有效期超出范围');
    if (permission !== 'read' && permission !== 'write') throw new Error('权限无效');
    if (creating && !pair && (!agent || !agent.caps['ai.sessionShare'] || !agent.caps.e2e))
      throw new Error('请连接已开启端到端加密且支持会话分享的电脑。');
    const canWrite = old?.canWrite ?? (!pair && args.canWrite === true && agent?.mode !== 'plan');
    if (permission === 'write' && !canWrite) throw new Error('该会话不支持读写分享');
    const base: Link = old ?? {
      id, roomKey, kind: pair ? 'pair' : 'share', createdAt: now, canWrite, expiresAt, permission,
      agentId: pair ? undefined : agent!.id, label: envelope(args.label), box: envelope(args.box),
      proofHash: hash(proof as string),
    };
    return this.commit({ ...base, permission, expiresAt, grant: pair ? undefined : envelope(args.grant) });
  }

  claim(args: Fields) {
    const link = typeof args.id === 'string' && this.get(args.id);
    if (!link || link.kind !== args.kind) throw new Error();
    if (args.ticket !== undefined) {
      if (link.kind !== 'share' || !valid(args.ticket, link.ticketHash)) throw new Error();
      return { link, box: undefined, ticket: undefined };
    }
    if (link.usedAt || !valid(args.proof, link.proofHash) || linkState(link) !== 'online') throw new Error();
    const ticket = link.kind === 'share' ? randomBytes(32).toString('base64url') : undefined;
    const used = { ...link, usedAt: Date.now(), proofHash: undefined, box: undefined, ticketHash: ticket && hash(ticket) };
    this.commit(used);
    return { link: used, box: link.box, ticket };
  }
}
