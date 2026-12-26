// The hub relays two envelopes. The owner authenticates the scope with the
// room key or the issuing device key. Guests only have the separate key for
// requests and responses.
import type { AgentMode, AiEvent } from '@aiomne/protocol';
import { deriveE2eKey, isSealed, open, seal, type Sealed } from '@aiomne/protocol/crypto';
import { decodePayload, e2eEnabled } from '../e2e.js';
import { AgentError } from '../errors.js';
import type { AiRegistry } from './index.js';

type ShareOp = 'share.read' | 'share.send';
type Registry = Pick<AiRegistry, 'getAdapter' | 'getSession' | 'send'>;
interface ShareContext {
  agentId: string;
  mode: AgentMode;
  ownerKey?: CryptoKey;
  isCurrent: () => boolean;
}

const ID = /^[A-Za-z0-9_-]{22}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const PAGE_SIZE = 60;
const PAGE_BYTES = 512 * 1024;
const SEND_LIMIT = 16_384;
const MAX_WRITES = 8192;
const MAX_LIFETIME = 7 * 24 * 60 * 60_000 + 60_000;
const MESSAGE_KINDS = ['message.user', 'message.assistant'] as const;

function check(ok: unknown): asserts ok {
  if (!ok) throw new AgentError('MODE_DENIED', '分享授权无效、已过期或不允许此操作。');
}

function fields(value: unknown, names: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every((name) => names.includes(name));
}

function envelope(value: unknown, max: number): value is Sealed {
  return isSealed(value) && value.enc.v === 1 && value.enc.iv.length === 16 && value.enc.ct.length <= max;
}

// Whitelist display fields even when the adapter already filtered events.
// Bound response sizes, retaining the newest messages and a usable cursor.
function messagePage(events: AiEvent[], offset: number) {
  const messages: { role: 'user' | 'assistant'; text: string; ts?: number; key: string }[] = [];
  let bytes = 0;
  let before = offset;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    const role = event.kind === 'message.user' ? 'user' : event.kind === 'message.assistant' ? 'assistant' : null;
    if (!role || (event.role && event.role !== role) || !event.text || typeof event.text !== 'string' ||
      !Number.isSafeInteger(event.seq)) continue;
    let text = event.text;
    if (text.length > PAGE_BYTES || Buffer.byteLength(JSON.stringify(text)) > PAGE_BYTES - 128) {
      text = text.slice(0, 64 * 1024) + '\n[消息太长，仅展示前段]';
    }
    bytes += Buffer.byteLength(JSON.stringify(text)) + 128;
    if (bytes > PAGE_BYTES) {
      before = offset + i + 1;
      break;
    }
    messages.push({ role, text, key: String(event.seq),
      ...(Number.isSafeInteger(event.time) && event.time > 0 ? { ts: event.time } : {}) });
  }
  return { messages: messages.reverse(), ...(before > 0 ? { before } : {}) };
}

export class SessionShares {
  // Key caching only saves PBKDF2 work. Every command still requires a fresh
  // validation of the encrypted grant, expiry and connection.
  private readonly keys = new Map<string, { key: Promise<CryptoKey>; expiresAt: number }>();
  private readonly writes = new Map<string, number>();

  constructor(private readonly registry: Registry) {}

  private guestKey(secret: string, expiresAt: number): Promise<CryptoKey> {
    const now = Date.now();
    for (const [id, entry] of this.keys) if (entry.expiresAt <= now) this.keys.delete(id);
    const cached = this.keys.get(secret);
    if (cached) {
      cached.expiresAt = expiresAt;
      return cached.key;
    }
    if (this.keys.size >= 64) this.keys.delete(this.keys.keys().next().value!);
    const key = deriveE2eKey(secret);
    this.keys.set(secret, { key, expiresAt });
    return key;
  }

  private reserveWrite(linkId: string, nonce: string): void {
    const now = Date.now();
    for (const [id, expiry] of this.writes) if (expiry <= now) this.writes.delete(id);
    const id = linkId + '.' + nonce;
    // Never evict a live write to make space for a replay. Reserve before
    // invoking the provider, which can fail after accepting the message.
    check(!this.writes.has(id) && this.writes.size < MAX_WRITES);
    // The owner may extend access before the initial expiry.
    this.writes.set(id, now + MAX_LIFETIME);
  }

  async execute(op: ShareOp, args: unknown, ctx: ShareContext): Promise<Sealed> {
    check(fields(args, ['linkId', 'grant', 'body', 'permission', 'expiresAt']));
    const { linkId, grant, body, permission, expiresAt } = args;
    check(typeof linkId === 'string' && ID.test(linkId) && (permission === 'read' || permission === 'write'));
    check(typeof expiresAt === 'number' && Number.isSafeInteger(expiresAt) && expiresAt <= Date.now() + MAX_LIFETIME);
    check(envelope(grant, 16 * 1024) && envelope(body, 160 * 1024));
    const current = () => check(ctx.isCurrent() && e2eEnabled() && expiresAt > Date.now());
    current();
    const scope = ctx.ownerKey ? await open(ctx.ownerKey, grant) : await decodePayload(grant);
    check(fields(scope, ['kind', 'linkId', 'agentId', 'provider', 'sessionId', 'secret', 'permission', 'expiresAt']));
    check(scope.kind === 'session.v1' && scope.linkId === linkId && scope.agentId === ctx.agentId &&
      scope.permission === permission && scope.expiresAt === expiresAt);
    const { provider, sessionId, secret } = scope;
    check(typeof provider === 'string' && provider.length > 0 && provider.length <= 64);
    check(typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= 512);
    check(typeof secret === 'string' && SECRET.test(secret));
    const key = await this.guestKey(secret, expiresAt);
    const request = await open(key, body);
    check(fields(request, ['op', 'linkId', 'nonce', op === 'share.read' ? 'before' : 'text']));
    const { nonce, before, text } = request;
    check(request.linkId === linkId && request.op === op && typeof nonce === 'string' && ID.test(nonce));
    current();
    const adapter = this.registry.getAdapter(provider);
    check(adapter?.capabilities.read);
    const canSend = permission === 'write' && ctx.mode !== 'plan' && adapter.capabilities.send && !!adapter.send;
    let response: Sealed;
    if (op === 'share.read') {
      check(before === undefined || (typeof before === 'number' && Number.isSafeInteger(before) && before > 0));
      const limit = before === undefined ? PAGE_SIZE : Math.min(before, PAGE_SIZE);
      const detail = await this.registry.getSession(provider, sessionId, {
        kinds: MESSAGE_KINDS, withRaw: false, limit,
        ...(before === undefined ? { tail: true } : { offset: before - limit }),
      });
      current();
      const { summary, events, offset } = detail;
      check(summary.provider === provider && summary.id === sessionId && !summary.hidden);
      response = await seal(key, {
        linkId, nonce, ...messagePage(events, offset), running: summary.status === 'active', canSend,
      });
    } else {
      check(op === 'share.send' && canSend);
      check(typeof text === 'string' && text.length <= SEND_LIMIT && text.trim() && !text.includes('\0'));
      this.reserveWrite(linkId, nonce);
      const sent = await this.registry.send({ provider, id: sessionId, text });
      current();
      check(sent.provider === provider && sent.id === sessionId && (sent.started || sent.queued));
      response = await seal(key, { linkId, nonce, sent: true });
    }
    current();
    return response;
  }
}
