/**
 * Hub core: room/peer registry plus v2 command and subscription routing.
 *
 * Responsibilities (the HTTP side lives in http.ts, startup in index.ts):
 * - handshake for agents (caps normalisation, roster broadcast) and UIs;
 * - route UI `cmd` → agent and back with hub-generated routing ids;
 * - route UI `sub` → agent, then `sub_ok`/`event`/`gap` → UI;
 * - own the event sequence: one monotonic seq per (agent, topic), assigned by
 *   the hub (agent seqs are ignored because agents restart them per sub);
 * - keep per-(agent, topic) replay windows except for agent-replayed AI sessions;
 * - drop events for slow UIs (bufferedAmount > 8 MB) and tell them with a gap;
 * - clean every route up when a UI or agent disconnects.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import {
  PROTOCOL_VERSION,
  effectiveMode,
  opNeedsFullAccess,
  opNeedsWrite,
  type AgentInfo,
  type CancelFrame,
  type Capabilities,
  type ClientFrame,
  type CmdFrame,
  type DeviceGrant,
  type ErrorCode,
  type ErrorFrame,
  type EventFrame,
  type PingFrame,
  type ResultFrame,
  type ServerFrame,
  type SubFrame,
  type SubOkFrame,
  type UnsubFrame,
} from '@aiomne/protocol';
import { LinkStore, linkState, envelope, joinedId, verifyDevice, type Device, type JoinedAgent, type Link } from './link-store.js';
import { EventRing, type RingItem } from './ring.js';

/** Hub implementation version reported by `hub.info` / `/api/v1/health`. */
export const HUB_VERSION = '0.2.0';
/** Replay window: events kept per (agent, topic). */
export const MAX_EVENTS_PER_TOPIC = 300;
/** Replay window: max age of a buffered event. */
export const RING_TTL_MS = 5 * 60_000;
/** A UI socket buffering more than this gets events dropped + a gap frame. */
export const UI_BACKPRESSURE_BYTES = 8 * 1024 * 1024;
// 64 MiB / 384 KiB = 171 chunks, plus stat and final version checks.
// Files have their own budget, so a fast download cannot starve chat reads.
const FILE_BURST = 192;
const FILE_REQUESTS_PER_SECOND = 24;
const FILE_BACKPRESSURE_BYTES = 4 * 1024 * 1024;
const FILE_RESPONSE_BYTES = 768 * 1024; // 384 KiB after two Base64 encodings + metadata
/** How often a congested subscription re-checks whether it can deliver its gap. */
export const UI_BACKPRESSURE_RETRY_MS = 100;
/** Agents/UIs must send `hello` within this window (close code 4001). */
export const HELLO_TIMEOUT_MS = 10_000;
/** `--store sqlite` is accepted but not implemented yet (see index.ts). */
export const STORE_SQLITE_SUPPORTED = false;

/**
 * Frames an agent may send the hub. `packages/protocol` types agent→hub
 * results as `ResultFrame`, but the v2 agent also replies `sub_ok` and pushes
 * `event`; both are structurally the protocol's ServerFrame equivalents, so we
 * re-use those interfaces here instead of inventing new shapes.
 */
type AgentInboundFrame = ResultFrame | SubOkFrame | EventFrame | ErrorFrame | PingFrame;

/**
 * Frames the hub can write to a socket. ServerFrame covers UI-bound frames; the
 * hub also forwards these client-owned frames down to agents, so widen it.
 */
type OutboundFrame = ServerFrame | SubFrame | UnsubFrame | CancelFrame | { type: 'agent.sync' };

interface Peer {
  info: AgentInfo;
  ws: WebSocket;
  /** Set only after the invited machine has signed its own login challenge. */
  joined?: string;
  fileReads: number;
  /** Temporary outbound-only share worker for a pre-upgrade Agent. */
  bridge?: WebSocket;
  /** topic → replay window, keyed by hub seq. Excludes AI transcripts. */
  rings: Map<string, EventRing<unknown>>;
  /** topic → last hub-assigned seq (0 = nothing assigned yet). */
  seqCounter: Map<string, number>;
}

interface Room {
  /** sha256(room \0 token), also the map key. */
  key: string;
  room: string;
  agents: Map<string, Peer>;
  /** socket → hub-generated UI id. */
  uis: Map<WebSocket, string>;
}

interface Guest {
  id: string;
  ws: WebSocket;
  permission: Link['permission'];
  timer?: NodeJS.Timeout;
  allowance: number;
  last: number;
  files: { allowance: number; last: number; pending: number };
}
interface InFlight {
  guest?: Guest;
  filePeer?: Peer;
  shareSocket?: WebSocket;
  writing?: boolean;
  timeout?: NodeJS.Timeout;
  roomKey: string;
  agentId: string;
  ui: WebSocket;
  /** The id the UI chose; the agent only ever sees the hub's routing id. */
  uiId: string;
}

interface SubRoute {
  /** Hub-generated routing id; this is what the agent/UI see as subId. */
  rid: string;
  roomKey: string;
  agentId: string;
  ui: WebSocket;
  uiId: string;
  topic: string;
  /** Last hub seq the UI already saw; replay sends only events with seq > since. */
  since: number | null;
  /** Whether the hub has forwarded sub_ok (live events are held until then). */
  acked: boolean;
  /** Highest hub seq delivered on this route (used for the loss gap). */
  lastSeq: number;
  /** Events that arrived before sub_ok; flushed after replay. */
  pending: EventFrame[];
  /** Backpressure: first/last seq dropped while the UI socket was congested. */
  droppedFrom: number | null;
  droppedTo: number | null;
  /** Pending check that flushes the dropped range once the UI socket drains. */
  gapTimer: NodeJS.Timeout | null;
}

/** What a UI should be sent right after sub_ok: an optional gap, then replay. */
interface ReplayPlan {
  gap: { from: number; to: number } | null;
  items: RingItem<unknown>[];
  /** Hub seq of the first event the UI will receive; null = next live one. */
  firstSeq: number | null;
}

export interface HubStats {
  rooms: number;
  agents: number;
  uis: number;
  subscriptions: number;
  inFlight: number;
}

export interface MetricsResult {
  agent: AgentInfo;
  room: string;
  topic: 'metrics';
  /** Newest buffered seq, or null when nothing is buffered yet. */
  seq: number | null;
  buffered: number;
  events: { seq: number; ts: number; data: unknown }[];
}

export interface MetricsScope {
  /** Room name for room-scoped lookup (the token then selects the room). */
  room?: string;
  token?: string;
}

export interface HubOptions {
  linkFile?: string;
  token: string;
  allowedRooms?: Set<string> | null;
  log?: (message: string) => void;
}

export class Hub {
  readonly startedAt = Date.now();
  private readonly rooms = new Map<string, Room>();
  private readonly inFlight = new Map<string, InFlight>();
  private readonly subs = new Map<string, SubRoute>();
  private readonly token: string;
  private readonly allowedRooms: Set<string> | null;
  private readonly log: (message: string) => void;

  private readonly links: LinkStore;
  private readonly guests = new Map<string, Guest>();
  private readonly paired = new Map<WebSocket, Device>();

  constructor(opts: HubOptions) {
    this.links = new LinkStore(opts.linkFile);
    this.token = opts.token;
    this.allowedRooms = opts.allowedRooms ?? null;
    this.log = opts.log ?? ((message) => console.log(message));
  }

  /* ------------------------------------------------------------- lifecycle */

  onConnection(ws: WebSocket, browser = false): void {
    let challenge: { id: string; nonce: string; role: 'agent' | 'ui' } | undefined;
    let guest: Guest | undefined;
    let bridge: Peer | undefined;
    let room: Room | null = null;
    let role: 'agent' | 'ui' | null = null;
    let selfId = '';

    const helloTimer = setTimeout(() => ws.close(4001, 'hello timeout'), HELLO_TIMEOUT_MS);
    ws.on('error', (err: Error) => this.log(`socket error: ${err.message}`));

    ws.on('message', (raw: WebSocket.RawData) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (!role && !guest && !bridge && Buffer.byteLength(String(raw)) > 32768) return ws.close(4002, 'handshake too large');
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(raw));
      } catch {
        this.send(ws, this.errorFrame('BAD_REQUEST', 'invalid json'));
        return;
      }
      if (!parsed || typeof parsed !== 'object' || typeof (parsed as { type?: unknown }).type !== 'string') {
        this.send(ws, this.errorFrame('BAD_REQUEST', 'frame must be a JSON object with a "type"'));
        return;
      }
      const fields = parsed as Record<string, unknown>;
      if (ws.readyState !== WebSocket.OPEN) return;
      if (guest) return this.onGuest(guest, fields);
      if (challenge) {
        const { id, nonce, role: expected } = challenge;
        challenge = undefined;
        if (expected === 'agent') {
          const joined = this.validAgent(id);
          const info = fields.agent as Partial<AgentInfo> | undefined;
          if (!joined || fields.type !== 'agent.auth' || !verifyDevice(joined, nonce, fields.signature) ||
              !isCapsObject(info?.caps) || info.caps.e2e !== 1 || info.caps['device.pair'] !== 1)
            return ws.close(4003, 'agent authorization invalid');
          clearTimeout(helloTimer);
          room = this.getRoom(joined.room, this.token);
          role = 'agent';
          selfId = this.acceptAgent(ws, room, info, joined);
          return;
        }
        const device = this.validDevice(id);
        if (!device || fields.type !== 'device.auth' || !verifyDevice(device, nonce, fields.signature))
          return ws.close(4003, 'device authorization invalid');
        clearTimeout(helloTimer);
        room = this.getRoom(device.room, this.token);
        role = 'ui';
        this.paired.set(ws, device);
        selfId = this.acceptUi(ws, room);
        return;
      }
      if (bridge) {
        if (room && bridge.bridge === ws && fields.type === 'result' &&
            typeof fields.id === 'string' && this.inFlight.get(fields.id)?.shareSocket === ws)
          this.onAgentResult(bridge, room, fields as unknown as ResultFrame, ws);
        return;
      }
      // A WebUI socket can neither claim a machine invitation nor present
      // native credentials. A challenge fixes this socket's role for auth.
      if (browser && (fields.type === 'share.bridge' || fields.type === 'hello' ||
          fields.type === 'agent.hello' || fields.type === 'agent.claim'))
        return ws.close(4003, 'pair this browser in the desktop app');
      if (!role && (fields.type === 'device.hello' || fields.type === 'agent.hello')) {
        if (typeof fields.id !== 'string' || !/^[\w-]{22}$/.test(fields.id))
          return ws.close(4003, 'device authorization invalid');
        const agent = fields.type === 'agent.hello';
        challenge = { id: fields.id, nonce: randomBytes(32).toString('base64url'), role: agent ? 'agent' : 'ui' };
        ws.send(JSON.stringify({ type: agent ? 'agent.challenge' : 'device.challenge', nonce: challenge.nonce }));
        return;
      }
      if (!role && fields.type === 'agent.claim') {
        clearTimeout(helloTimer);
        try {
          const invited = this.validAgent(fields.id);
          if (!invited) throw new Error();
          ws.send(JSON.stringify(this.links.bindAgent(invited, fields)));
          ws.close(1000);
        } catch { ws.close(4100, 'invalid or used invitation'); }
        return;
      }
      if (!role && fields.type === 'share.bridge') {
        clearTimeout(helloTimer);
        if (fields.token !== this.token || typeof fields.room !== 'string' || typeof fields.agentId !== 'string')
          return ws.close(4003, 'not authorized');
        const owner = this.findRoom(fields.room, this.token);
        const peer = owner?.agents.get(fields.agentId);
        if (!owner || !peer || peer.joined || !peer.info.caps.e2e || !peer.info.caps.ai) return ws.close(4004, 'offline');
        if (peer.info.caps['ai.sessionShare']) return ws.close(4110, 'native');
        if (peer.bridge) return ws.close(4005, 'already connected');
        room = owner;
        bridge = peer;
        bridge.bridge = ws;
        ws.send(JSON.stringify({ type: 'bridge.ready' }));
        return;
      }
      if (!role && fields.type === 'link.open') {
        clearTimeout(helloTimer);
        try {
          if (fields.kind === 'pair') {
            const device = this.validDevice(fields.id);
            if (!device) throw new Error();
            const ready = this.links.bindDevice(device, fields);
            ws.send(JSON.stringify(ready));
            ws.close(1000);
            return;
          }
          const ownerId = typeof fields.id === 'string' && this.links.get(fields.id)?.deviceId;
          if (ownerId && !this.validDevice(ownerId)?.pairedAt) throw new Error();
          const { link, box, ticket } = this.links.claim(fields);
          const { id, kind, expiresAt } = link;
          const permission = this.guestPermission(link);
          if (linkState(link) !== 'online') {
            ws.close(4101, 'expired');
            return;
          }
          const prev = this.guests.get(id);
          if (prev) this.endGuest(prev, 'replaced');
          const now = Date.now();
          guest = { id, ws, permission, allowance: 8, last: now, files: { allowance: FILE_BURST, last: now, pending: 0 } };
          this.guests.set(id, guest);
          this.scheduleExpiry(guest, link);
          ws.send(JSON.stringify({ type: 'link.ready', id, kind, permission, expiresAt, box, ticket,
            attachmentsRevision: link.attachmentsRevision }));
        } catch { ws.close(4100, 'invalid or used link'); }
        return;
      }
      const frame = parsed as ClientFrame | AgentInboundFrame;

      // ------------------------------------------------------------- hello
      if (frame.type === 'hello') {
        clearTimeout(helloTimer);
        if (role) {
          this.send(ws, this.errorFrame('BAD_REQUEST', 'already greeted'));
          return;
        }
        if (typeof frame.room !== 'string' || !frame.room || frame.room.length > 256) {
          ws.close(4002, 'room required');
          return;
        }
        if (frame.token !== this.token || (frame.role !== 'agent' && frame.role !== 'ui')) {
          ws.close(4003, 'bad token');
          return;
        }
        if (this.allowedRooms && !this.allowedRooms.has(frame.room)) {
          ws.close(4004, 'room not allowed');
          return;
        }
        room = this.getRoom(frame.room, frame.token);
        if (frame.role === 'agent') {
          // docs/PROTOCOL.md: v2 agents must send caps as capability → version.
          const helloAgent = (frame.agent ?? {}) as Partial<AgentInfo>;
          if (typeof helloAgent.id === 'string' && helloAgent.id.startsWith('joined-'))
            return ws.close(4003, 'reserved agent id');
          if (!isCapsObject(helloAgent.caps)) {
            this.send(ws, this.errorFrame('BAD_REQUEST', 'protocol v2 requires agent.caps to be an object of capability → version (v1 array caps is rejected)'));
            ws.close(4005, 'v2 caps object required');
            return;
          }
          role = 'agent';
          selfId = this.acceptAgent(ws, room, helloAgent);
        } else {
          role = 'ui';
          selfId = this.acceptUi(ws, room, frame.client);
        }
        return;
      }

      // -------------------------------------------------------- post-hello
      if (!room || !role) {
        this.send(ws, this.errorFrame('BAD_REQUEST', 'say hello first'));
        return;
      }
      if (frame.type === 'ping') {
        this.send(ws, { type: 'pong', at: Date.now() });
        return;
      }
      if (role === 'ui') this.onUiFrame(ws, room, frame as ClientFrame);
      else if (fields.type === 'device.manage') this.onDeviceManage(ws, room, selfId, fields);
      else this.onAgentFrame(ws, room, selfId, frame as ClientFrame | AgentInboundFrame);
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (guest) this.endGuest(guest);
      if (bridge?.bridge === ws) {
        delete bridge.bridge;
        for (const [rid, entry] of this.inFlight) {
          if (entry.shareSocket !== ws) continue;
          this.finishRequest(rid);
          this.send(entry.ui, this.resultError(entry.uiId, 'UNKNOWN_AGENT', '分享服务暂时离线'));
        }
      }
      if (!room) return;
      if (role === 'agent' && selfId) this.cleanupAgent(ws, room, selfId);
      else if (role === 'ui') this.cleanupUi(ws, room);
      this.dropRoomIfEmpty(room);
    });
  }

  private validDevice(id: unknown): Device | undefined {
    const device = this.links.device(id);
    if (!device || (this.allowedRooms && !this.allowedRooms.has(device.room)) ||
        device.roomKey !== this.roomKey(device.room, this.token)) return;
    return device;
  }

  private validAgent(id: unknown): JoinedAgent | undefined {
    const agent = this.links.agent(id);
    if (!agent || (this.allowedRooms && !this.allowedRooms.has(agent.room)) ||
        agent.roomKey !== this.roomKey(agent.room, this.token)) return;
    return agent;
  }

  /** A missing machine-specific grant closes the route, including legacy UIs. */
  private routeGrant(peer: Peer, device?: Device): DeviceGrant | undefined {
    if (!device || !supportsDevices(peer.info)) return;
    const grant = peer.joined ? this.links.agentGrant(peer.joined, device) : device.grant;
    if (grant) return { id: device.id, mode: device.mode, grant };
  }

  private onDeviceManage(ws: WebSocket, room: Room, selfId: string, fields: Record<string, unknown>): void {
    const peer = this.peerFor(room, selfId, ws);
    const { requestId, action, id } = fields;
    if (!peer || typeof requestId !== 'string' || !requestId || requestId.length > 80) return;
    const response = { type: 'device.result', requestId };
    try {
      if (peer.joined) throw new Error('受邀电脑不能管理设备。');
      if (!supportsDevices(peer.info)) throw new Error('请在本地客户端开启端到端加密。');
      if (typeof action === 'string' && action.startsWith('agent.') && peer.info.caps['agent.invite'] !== 1)
        throw new Error('请使用支持电脑邀请的客户端。');
      const online = new Set([...this.paired.values()].map(d => d.id));
      const data = this.links.manageDevice(room.key, room.room, fields, key => online.has(key),
        key => room.agents.get(joinedId(key))?.ws.readyState === WebSocket.OPEN);
      if (action === 'revoke' || action === 'update') {
        // Stop routes synchronously. Do not wait for the WebSocket close
        // handshake, which can take seconds and can race queued events.
        for (const [ui, device] of this.paired) {
          if (device.id !== id || device.roomKey !== room.key) continue;
          this.cleanupUi(ui, room, true);
          if (action === 'revoke') ui.close(4003, 'device revoked');
          else ui.close(4102, 'permissions changed');
        }
        for (const guest of this.guests.values()) {
          if (this.links.get(guest.id)?.deviceId === id) this.notifyGuest(guest.id);
        }
      } else if (action === 'agent.revoke' && typeof id === 'string') {
        const agentId = joinedId(id);
        for (const guest of this.guests.values()) {
          const link = this.links.get(guest.id);
          if (link?.agentId === agentId && link.roomKey === room.key) this.notifyGuest(guest.id);
        }
        const target = room.agents.get(agentId);
        if (target?.joined === id) {
          this.cleanupAgent(target.ws, room, agentId);
          target.ws.close(4003, 'agent revoked');
        }
      } else if (action === 'agent.grant' && typeof id === 'string' && room.agents.has(joinedId(id))) {
        this.broadcastPeers(room);
        this.refreshAgentGuests(room.key, joinedId(id));
      }
      ws.send(JSON.stringify({ ...response, ok: true, ...data }));
      if (action === 'create' || action === 'update') {
        for (const owner of room.agents.values()) {
          if (!owner.joined && owner.info.caps['agent.invite'] === 1 && supportsDevices(owner.info))
            this.send(owner.ws, { type: 'agent.sync' });
        }
      }
    } catch (e) {
      ws.send(JSON.stringify({ ...response, ok: false, devices: [], agents: [], error: e instanceof Error ? e.message : '设备操作失败。' }));
    }
  }

  private mayWriteShare(link: Link): boolean {
    const agent = this.peerById(link.roomKey, link.agentId);
    if (!link.deviceId) return !agent?.joined && agent?.info.mode !== 'plan';
    const owner = this.validDevice(link.deviceId);
    return !!(owner?.pairedAt && owner.roomKey === link.roomKey && agent && this.routeGrant(agent, owner) &&
      agent.info.caps['ai.sessionShare'] && effectiveMode(agent.info.mode, owner.mode) !== 'plan');
  }

  private guestPermission(link: Link) {
    return this.mayWriteShare(link) ? link.permission : 'read';
  }

  private refreshAgentGuests(roomKey: string, agentId: string): void {
    for (const guest of this.guests.values()) {
      const link = this.links.get(guest.id);
      if (link?.roomKey === roomKey && link.agentId === agentId && guest.permission !== this.guestPermission(link))
        this.notifyGuest(guest.id);
    }
  }

  private scheduleExpiry(guest: Guest, link: Link): void {
    clearTimeout(guest.timer);
    guest.timer = setTimeout(() => this.notifyGuest(guest.id), Math.max(1, link.expiresAt - Date.now()));
    guest.timer.unref();
  }

  /** Return file slots on every exit, including expiry, replacement and disconnect. */
  private finishRequest(rid: string): boolean {
    const entry = this.inFlight.get(rid);
    if (!entry) return false;
    this.inFlight.delete(rid);
    clearTimeout(entry.timeout);
    if (entry.filePeer && entry.guest) {
      entry.guest.files.pending--;
      entry.filePeer.fileReads--;
    }
    return true;
  }

  private cancelGuest(guest: Guest, only?: 'writes' | 'files'): void {
    for (const [rid, entry] of this.inFlight) {
      if (entry.guest !== guest || (only === 'writes' && !entry.writing) || (only === 'files' && !entry.filePeer)) continue;
      this.finishRequest(rid);
      if (entry.shareSocket) this.send(entry.shareSocket, { type: 'cancel', id: rid });
      if (only) this.send(guest.ws, this.resultError(entry.uiId, 'BAD_REQUEST',
        only === 'writes' ? '已改为只读' : '附件授权已更新，请重新打开。'));
    }
  }

  private endGuest(guest: Guest, reason?: string): void {
    clearTimeout(guest.timer);
    if (this.guests.get(guest.id) === guest) this.guests.delete(guest.id);
    this.cancelGuest(guest);
    if (reason && guest.ws.readyState === WebSocket.OPEN) {
      guest.ws.send(JSON.stringify({ type: 'link.status', state: reason }));
      guest.ws.close(reason === 'expired' ? 4101 : 4100, reason);
    }
  }

  private notifyGuest(id: string, attachmentsChanged = false): void {
    const guest = this.guests.get(id);
    if (!guest) return;
    const link = this.links.get(id);
    if (!link || linkState(link) !== 'online') return this.endGuest(guest, link ? linkState(link) : 'revoked');
    this.scheduleExpiry(guest, link);
    const { expiresAt } = link;
    const permission = this.guestPermission(link);
    guest.permission = permission;
    if (permission === 'read') this.cancelGuest(guest, 'writes');
    // Grants are opaque. Stop in-flight chunks on selection changes, while
    // preserving message reads and downloads during ordinary time edits.
    if (attachmentsChanged) this.cancelGuest(guest, 'files');
    if (guest.ws.readyState === WebSocket.OPEN)
      guest.ws.send(JSON.stringify({ type: 'link.status', state: 'online', permission, expiresAt,
        attachmentsRevision: link.attachmentsRevision }));
  }

  // Guest sockets never join the authenticated room or the subscription router.
  private onGuest(guest: Guest, fields: Record<string, unknown>): void {
    const link = this.links.get(guest.id);
    if (!link || linkState(link) !== 'online' || this.guests.get(guest.id) !== guest)
      return this.endGuest(guest, link ? linkState(link) : 'revoked');
    const { ws } = guest;
    const { op, id } = fields;
    if (fields.type !== 'cmd' || typeof id !== 'string' || !id || id.length > 64 ||
        (op !== 'share.read' && op !== 'share.send' && op !== 'share.file')) {
      this.send(ws, this.errorFrame('BAD_REQUEST', '仅支持当前分享会话'));
      return;
    }
    const bad = (error: string) => this.send(ws, this.resultError(id, 'BAD_REQUEST', error));
    const { permission, expiresAt, roomKey, agentId, grant } = link;
    const owner = link.deviceId ? this.validDevice(link.deviceId) : undefined;
    if (link.deviceId && (!owner?.pairedAt || owner.roomKey !== roomKey)) return this.endGuest(guest, 'revoked');
    if (op === 'share.send' && this.guestPermission(link) !== 'write') return bad('会话为只读');
    const agent = agentId && this.peerById(roomKey, agentId);
    const shareSocket = agent && (agent.info.caps['ai.sessionShare'] ? agent.ws : agent.bridge);
    const device = agent ? this.routeGrant(agent, owner) : undefined;
    if (!agentId || !agent || !shareSocket || shareSocket.readyState !== WebSocket.OPEN || !agent.info.caps.e2e ||
        ((owner || agent.joined) && (!device || shareSocket !== agent.ws)))
      return bad('分享者的电脑暂时离线，请稍后重试。');
    if (op === 'share.send' && agent.info.mode === 'plan') return bad('此电脑为只读');
    const now = Date.now();
    const file = op === 'share.file';
    if (file && shareSocket !== agent.ws) return bad('分享者的电脑暂不支持附件。');
    const bucket = file ? guest.files : guest;
    bucket.allowance = Math.min(file ? FILE_BURST : 8,
      bucket.allowance + Math.max(0, now - bucket.last) * (file ? FILE_REQUESTS_PER_SECOND : 1) / 1000);
    bucket.last = now;
    if (bucket.allowance < 1 || ws.bufferedAmount > UI_BACKPRESSURE_BYTES) return bad('请求频繁，请稍后重试。');
    bucket.allowance--;
    if (file && (guest.files.pending >= 4 || agent.fileReads >= 8 ||
        ws.bufferedAmount > FILE_BACKPRESSURE_BYTES || shareSocket.bufferedAmount > FILE_BACKPRESSURE_BYTES))
      return bad('附件传输繁忙，请稍后重试。');
    let body;
    try { body = envelope(fields.body, file ? 2048 : 144 * 1024); } catch { return bad('无效的加密请求'); }
    const rid = randomUUID();
    const timeout = setTimeout(() => {
      if (!this.finishRequest(rid)) return;
      this.send(shareSocket, { type: 'cancel', id: rid });
      bad('等待超时，请检查会话。');
    }, 45000);
    timeout.unref();
    if (file) {
      guest.files.pending++;
      agent.fileReads++;
    }
    this.inFlight.set(rid, { guest, shareSocket, writing: op === 'share.send', filePeer: file ? agent : undefined,
      ui: ws, uiId: id, roomKey, agentId, timeout });
    this.send(shareSocket, { type: 'cmd', id: rid, to: agentId, op, device,
      args: { linkId: guest.id, permission, expiresAt, grant, body } });
  }

  /* ---------------------------------------------------------- room helpers */

  private roomKey(room: string, token: string): string {
    return createHash('sha256').update(`${room}\u0000${token}`).digest('hex');
  }

  /** Existing room for room+token, or undefined. Reads never create a room. */
  private findRoom(room: string, token: string): Room | undefined {
    return this.rooms.get(this.roomKey(room, token));
  }

  private getRoom(room: string, token: string): Room {
    const key = this.roomKey(room, token);
    let existing = this.rooms.get(key);
    if (!existing) {
      existing = { key, room, agents: new Map(), uis: new Map() };
      this.rooms.set(key, existing);
    }
    return existing;
  }

  private peerById(roomKey: string, agentId: string): Peer | undefined {
    return this.rooms.get(roomKey)?.agents.get(agentId);
  }

  private peerFor(room: Room, selfId: string, ws: WebSocket): Peer | undefined {
    const peer = room.agents.get(selfId);
    return peer && peer.ws === ws ? peer : undefined;
  }

  private peerList(room: Room, ui?: WebSocket): AgentInfo[] {
    const device = ui && this.paired.get(ui);
    const peers: AgentInfo[] = [];
    for (const peer of room.agents.values()) {
      if (device && !this.routeGrant(peer, device)) continue;
      const { info } = peer;
      const view = cloneAgentInfo(info);
      if (device) view.mode = effectiveMode(info.mode, device.mode);
      peers.push(view);
    }
    return peers;
  }

  private dropRoomIfEmpty(room: Room): void {
    if (this.rooms.get(room.key) === room && room.agents.size === 0 && room.uis.size === 0) this.rooms.delete(room.key);
  }

  /* -------------------------------------------------------------- handshake */

  private acceptAgent(ws: WebSocket, room: Room, supplied: Partial<AgentInfo>, joined?: JoinedAgent): string {
    const info: AgentInfo = {
      id: typeof supplied.id === 'string' && supplied.id ? supplied.id : randomUUID(),
      name: typeof supplied.name === 'string' && supplied.name ? supplied.name : 'agent',
      os: typeof supplied.os === 'string' ? supplied.os : 'unknown',
      arch: typeof supplied.arch === 'string' ? supplied.arch : 'unknown',
      tags: Array.isArray(supplied.tags) ? supplied.tags.filter((tag): tag is string => typeof tag === 'string') : [],
      version: typeof supplied.version === 'string' ? supplied.version : '0.0.0',
      caps: normalizeCaps(supplied.caps),
      connectedAt: Date.now(),
      connections: 1,
    };
    if (joined) {
      info.id = joinedId(joined.id);
      info.name = joined.name || 'agent';
      delete info.caps['agent.invite'];
    }
    if (supplied.mode === 'plan' || supplied.mode === 'edit' || supplied.mode === 'bypass') info.mode = supplied.mode;
    if (supportsDevices(info) && typeof supplied.deviceChannel === 'string' && /^[\w-]{22}$/.test(supplied.deviceChannel))
      info.deviceChannel = supplied.deviceChannel;

    const peer: Peer = { info, ws, joined: joined?.id, fileReads: 0, rings: new Map(), seqCounter: new Map() };
    if (room.agents.has(info.id)) this.log(`agent reconnected: ${info.id.slice(0, 8)} room=${room.room}`);
    const previous = room.agents.get(info.id);
    if (joined && previous) {
      this.cleanupAgent(previous.ws, room, info.id);
      previous.ws.close(4005, 'agent reconnected');
    }
    room.agents.get(info.id)?.bridge?.close(info.caps['ai.sessionShare'] ? 4110 : 4004);
    room.agents.set(info.id, peer);
    this.send(ws, { type: 'hello_ok', protocolVersion: PROTOCOL_VERSION, self: info.id,
      peers: joined ? [cloneAgentInfo(info)] : this.peerList(room) });
    if (!joined && info.caps['agent.invite'] === 1 && supportsDevices(info) && this.links.needsAgentSync(room.key))
      this.send(ws, { type: 'agent.sync' });
    this.broadcastPeers(room);
    this.refreshAgentGuests(room.key, info.id);
    this.log(`agent online: ${info.name} (${info.id.slice(0, 8)}) caps=[${Object.keys(info.caps).join(',')}] room=${room.room}`);
    return info.id;
  }

  private acceptUi(ws: WebSocket, room: Room, client?: string): string {
    const id = randomUUID();
    room.uis.set(ws, id);
    this.send(ws, { type: 'hello_ok', protocolVersion: PROTOCOL_VERSION, self: id, peers: this.peerList(room, ws) });
    this.log(`ui online: ${client || id.slice(0, 8)} room=${room.room} agents=${room.agents.size}`);
    return id;
  }

  private broadcastPeers(room: Room): void {
    for (const ui of room.uis.keys()) this.send(ui, { type: 'peers', peers: this.peerList(room, ui) });
  }

/* ------------------------------------------------------------ frame utils */

  private send(ws: WebSocket, frame: OutboundFrame): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
  }

  private errorFrame(code: ErrorCode, message: string, retriable = false): ErrorFrame {
    return { type: 'error', error: message, code };
  }

  private resultError(id: string, code: ErrorCode, message: string, retriable = false): ResultFrame {
    return { type: 'result', id, ok: false, error: message, err: { code, message, retriable } };
  }

  private hubInfo(room: Room): Record<string, unknown> {
    return {
      version: HUB_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      rooms: this.rooms.size,
      agents: room.agents.size,
      uis: room.uis.size,
    };
  }

  /* ---------------------------------------------------------------- ui side */

  private onUiFrame(ui: WebSocket, room: Room, frame: ClientFrame): void {
    switch (frame.type) {
      case 'cmd':
        return this.onUiCmd(ui, room, frame);
      case 'sub':
        return this.onUiSub(ui, room, frame);
      case 'unsub':
        return this.onUiUnsub(ui, frame);
      case 'cancel':
        return this.onUiCancel(ui, frame);
      case 'result':
        return void this.send(ui, this.errorFrame('BAD_REQUEST', 'ui clients cannot send result frames'));
      case 'ping':
        return void this.send(ui, { type: 'pong', at: Date.now() });
      case 'hello':
        return void this.send(ui, this.errorFrame('BAD_REQUEST', 'already greeted'));
      default:
        return void this.send(ui, this.errorFrame('BAD_REQUEST', `unexpected frame from ui: ${String((frame as { type?: string }).type)}`));
    }
  }

  private onUiCmd(ui: WebSocket, room: Room, cmd: CmdFrame): void {
    const id = typeof cmd.id === 'string' ? cmd.id : '';
    const to = typeof cmd.to === 'string' ? cmd.to : '';
    const op = typeof cmd.op === 'string' ? cmd.op : '';
    if (!id || !to || !op) {
      this.send(ui, id ? this.resultError(id, 'BAD_REQUEST', 'cmd requires id, to and op') : this.errorFrame('BAD_REQUEST', 'cmd requires id, to and op'));
      return;
    }
    if (to === 'hub') return this.onHubOp(ui, room, cmd);
    if (op.startsWith('share.')) return void this.send(ui, this.resultError(id, 'BAD_REQUEST', 'guest only'));
    const target = room.agents.get(to);
    const device = this.paired.get(ui);
    const grant = target && this.routeGrant(target, device);
    if (!target || ((device || target.joined) && !grant))
      return void this.send(ui, this.resultError(id, 'UNKNOWN_AGENT', 'agent unavailable'));
    const mode = device ? effectiveMode(target.info.mode, device.mode) : target.info.mode;
    // Operation names and the machine's declared mode are visible even with E2E.
    if (mode !== 'bypass' && opNeedsFullAccess(op)) {
      return void this.send(ui, this.resultError(id, 'MODE_DENIED', `${op} requires full access (bypass) on this agent`));
    }
    if (mode === 'plan' && opNeedsWrite(op))
      return void this.send(ui, this.resultError(id, 'MODE_DENIED', 'read-only access'));
    if (device && !sealedRequest(cmd.args))
      return void this.send(ui, this.resultError(id, 'MODE_DENIED', 'encrypted request required'));
    // Hub-scoped routing id so two UIs can both use "r1".
    const rid = randomUUID();
    this.inFlight.set(rid, { roomKey: room.key, agentId: target.info.id, ui, uiId: id });
    this.send(target.ws, { type: 'cmd', id: rid, to: target.info.id, op, args: cmd.args ?? {}, device: grant });
  }

  private onHubOp(ui: WebSocket, room: Room, cmd: CmdFrame): void {
    const id = typeof cmd.id === 'string' ? cmd.id : '';
    if (cmd.op.startsWith('hub.link.')) {
      const args = (cmd.args ?? {}) as Record<string, unknown>;
      const device = this.paired.get(ui);
      const agentId = cmd.op === 'hub.link.create' ? args.agentId :
        typeof args.id === 'string' ? this.links.get(args.id)?.agentId : undefined;
      const peer = typeof agentId === 'string' ? room.agents.get(agentId) : undefined;
      const agent = device || peer?.joined ? (peer && this.routeGrant(peer, device) ? peer.info : undefined)
        : peer?.bridge?.readyState === WebSocket.OPEN
        ? { ...peer.info, caps: { ...peer.info.caps, 'ai.sessionShare': 1 } } : peer?.info;
      try {
        const data = this.links.manage(room.key, cmd.op, args, agent, device, link => this.mayWriteShare(link));
        if (typeof args.id === 'string' && cmd.op !== 'hub.link.list')
          this.notifyGuest(args.id, cmd.op === 'hub.link.update' && args.attachmentsChanged === true);
        this.send(ui, { type: 'result', id, ok: true, data });
      } catch (e) {
        this.send(ui, this.resultError(id, 'BAD_REQUEST', e instanceof Error ? e.message : '链接操作失败'));
      }
      return;
    }
    if (cmd.op === 'hub.peers') return void this.send(ui, { type: 'result', id, ok: true, data: this.peerList(room, ui) });
    if (cmd.op === 'hub.ping') return void this.send(ui, { type: 'result', id, ok: true, data: { at: Date.now() } });
    if (cmd.op === 'hub.info') return void this.send(ui, { type: 'result', id, ok: true, data: this.hubInfo(room) });
    this.send(ui, this.resultError(id, 'UNKNOWN_OP', `unknown hub op ${cmd.op}`));
  }

  private onUiSub(ui: WebSocket, room: Room, frame: SubFrame): void {
    const uiId = typeof frame.id === 'string' ? frame.id : '';
    const to = typeof frame.to === 'string' ? frame.to : '';
    const topic = typeof frame.topic === 'string' ? frame.topic : '';
    if (!uiId || !to || !topic) {
      this.send(ui, this.errorFrame('BAD_REQUEST', 'sub requires id, to and topic'));
      return;
    }
    if (to === 'hub') {
      this.send(ui, this.errorFrame('UNSUPPORTED', 'the hub has no stream topics — subscribe to an agent'));
      return;
    }
    const target = room.agents.get(to);
    const device = this.paired.get(ui);
    const grant = target && this.routeGrant(target, device);
    if (!target || ((device || target.joined) && !grant)) {
      this.send(ui, this.errorFrame('UNKNOWN_AGENT', 'agent unavailable'));
      return;
    }
    if (device && !sealedRequest(frame.args)) {
      this.send(ui, this.errorFrame('MODE_DENIED', 'encrypted subscription required'));
      return;
    }
    const mode = device ? effectiveMode(target.info.mode, device.mode) : target.info.mode;
    if (topic.startsWith('pty.') && mode !== 'bypass') {
      this.send(ui, this.errorFrame('MODE_DENIED', 'terminal output requires full access'));
      return;
    }
    const rid = randomUUID();
    const rawSince = typeof frame.since === 'number' && Number.isFinite(frame.since) ? Math.floor(frame.since) : null;
    const since = rawSince === null ? null : Math.max(0, rawSince);
    // For ai.session, since is the provider's per-conversation transcript
    // cursor. Only the agent can interpret it (the arguments may be sealed).
    // Never compare it to hub transport sequences, even for pre-ack events.
    // Each device has a unique encryption key. Its subscriptions use the
    // source's own cursor and never consume room-wide ciphertext.
    const replaySince = device || topic === 'ai.session' ? null : since;
    const route: SubRoute = {
      rid,
      roomKey: room.key,
      agentId: target.info.id,
      ui,
      uiId,
      topic,
      since: replaySince,
      acked: false,
      lastSeq: replaySince ?? 0,
      pending: [],
      droppedFrom: null,
      droppedTo: null,
      gapTimer: null,
    };
    this.subs.set(rid, route);
    const forwarded: SubFrame = { type: 'sub', id: rid, to: target.info.id, topic, device: grant };
    if (frame.args && typeof frame.args === 'object') forwarded.args = frame.args;
    if (since !== null) forwarded.since = since;
    this.send(target.ws, forwarded);
  }

  private onUiUnsub(ui: WebSocket, frame: UnsubFrame): void {
    const subId = typeof frame.subId === 'string' ? frame.subId : '';
    const route = this.subs.get(subId);
    if (!route || route.ui !== ui) return; // unknown, or another UI's subscription
    this.removeSub(subId);
    const peer = this.peerById(route.roomKey, route.agentId);
    if (peer) this.send(peer.ws, { type: 'unsub', subId });
  }

  private onUiCancel(ui: WebSocket, frame: { id: string }): void {
    const uiId = typeof frame.id === 'string' ? frame.id : '';
    for (const [rid, entry] of this.inFlight) {
      if (entry.ui !== ui || entry.uiId !== uiId) continue;
      const peer = this.peerById(entry.roomKey, entry.agentId);
      // Keep the in-flight slot: if the agent still answers we forward the result.
      if (peer) this.send(peer.ws, { type: 'cancel', id: rid });
      return;
    }
  }

  /* ------------------------------------------------------------- agent side */

  private onAgentFrame(ws: WebSocket, room: Room, selfId: string, frame: ClientFrame | AgentInboundFrame): void {
    const peer = this.peerFor(room, selfId, ws);
    if (!peer) return;
    switch (frame.type) {
      case 'result':
        return this.onAgentResult(peer, room, frame);
      case 'sub_ok':
        return this.onAgentSubOk(peer, room, frame);
      case 'event':
        return this.onAgentEvent(peer, room, frame);
      case 'error':
        return void this.log(`agent error frame: ${typeof frame.error === 'string' ? frame.error : 'unknown error'}`);
      case 'hello':
        return void this.send(ws, this.errorFrame('BAD_REQUEST', 'already greeted'));
      default:
        return void this.send(ws, this.errorFrame('BAD_REQUEST', `agents cannot send "${String((frame as { type?: string }).type)}" frames`));
    }
  }

  private onAgentResult(peer: Peer, room: Room, frame: ResultFrame, source = peer.ws): void {
    const entry = this.inFlight.get(frame.id);
    if (!entry) return; // UI went away, or the request was cancelled
    if (entry.roomKey !== room.key || entry.agentId !== peer.info.id) return;
    if ((entry.shareSocket ?? peer.ws) !== source || room.agents.get(entry.agentId) !== peer) return;
    this.finishRequest(frame.id);
    if (entry.guest) {
      const link = this.links.get(entry.guest.id);
      if (!link || this.guests.get(entry.guest.id) !== entry.guest || linkState(link) !== 'online')
        return this.notifyGuest(entry.guest.id);
      if (entry.filePeer && entry.ui.bufferedAmount > FILE_BACKPRESSURE_BYTES)
        return void this.send(entry.ui, this.resultError(entry.uiId, 'BAD_REQUEST', '附件传输繁忙，请稍后重试。'));
      if (frame.ok && (!entry.writing || this.guestPermission(link) === 'write')) {
        try {
          const data = envelope(frame.data, entry.filePeer ? FILE_RESPONSE_BYTES : 2 * 1024 * 1024);
          this.send(entry.ui, { type: 'result', id: entry.uiId, ok: true, data });
          return;
        } catch { /* never pass through unverified data or internal errors */ }
      }
      return void this.send(entry.ui, this.resultError(entry.uiId, 'BAD_REQUEST', '会话暂不可用或权限已改变，请刷新查看。'));
    }
    this.send(entry.ui, { type: 'result', id: entry.uiId, ok: frame.ok === true, data: frame.data, error: frame.error, err: frame.err });
  }

  private onAgentSubOk(peer: Peer, room: Room, frame: SubOkFrame): void {
    const route = this.subs.get(typeof frame.id === 'string' ? frame.id : '');
    if (!route) return; // subscription gone (UI unsubscribed/disconnected)
    if (route.roomKey !== room.key || route.agentId !== peer.info.id) return;
    // The agent's own seq is irrelevant: the hub owns the sequence of a topic.
    const plan = this.buildReplay(route, peer);
    const counter = peer.seqCounter.get(route.topic) ?? 0;
    const firstPending = route.pending[0];
    const firstSeq = plan.firstSeq ?? firstPending?.seq ?? counter + 1;
    route.acked = true;
    this.send(route.ui, { type: 'sub_ok', id: route.uiId, subId: route.rid, seq: firstSeq });
    if (plan.gap) this.sendGap(route, plan.gap.from, plan.gap.to);
    for (const item of plan.items) {
      this.deliverEvent(route, { type: 'event', subId: route.rid, topic: route.topic, seq: item.seq, data: item.data });
    }
    const pending = route.pending;
    route.pending = [];
    for (const event of pending) if (event.seq > route.lastSeq) this.deliverEvent(route, event);
  }

  /**
   * Assign the hub-owned seq for an agent event and buffer it. The agent's own
   * `seq` is deliberately ignored: agents restart their counter per
   * subscription, while the hub keeps one monotonic sequence per (agent, topic).
   */
  private onAgentEvent(peer: Peer, room: Room, frame: EventFrame): void {
    const topic = typeof frame.topic === 'string' ? frame.topic : '';
    if (!topic) return;
    const route = this.subs.get(frame.subId);
    if (!route || route.topic !== topic || route.roomKey !== room.key || route.agentId !== peer.info.id) return;
    const seq = (peer.seqCounter.get(topic) ?? 0) + 1;
    peer.seqCounter.set(topic, seq);
    // All conversations share the ai.session topic. Replaying that ring
    // would deliver another conversation's events to a new subscriber.
    if (topic !== 'ai.session' && !this.paired.has(route.ui)) {
      let ring = peer.rings.get(topic);
      if (!ring) {
        ring = new EventRing<unknown>(MAX_EVENTS_PER_TOPIC, RING_TTL_MS);
        peer.rings.set(topic, ring);
      }
      ring.push(seq, frame.data);
    }

    const event: EventFrame = { type: 'event', subId: route.rid, topic, seq, data: frame.data };
    if (!route.acked) route.pending.push(event);
    else this.deliverEvent(route, event);
  }

  /* ------------------------------------------------------- replay + delivery */

  /**
   * Work out what a fresh subscription must receive right after sub_ok.
   * `since` is the last hub seq the UI has seen, so only events with seq > since
   * are replayed. If `since` is older than the ring's first-1 the range is lost:
   * the UI gets a gap for [since, first-1] and then the replay from `first`.
   */
  private buildReplay(route: SubRoute, peer: Peer): ReplayPlan {
    const empty: ReplayPlan = { gap: null, items: [], firstSeq: null };
    const since = route.since;
    if (since === null) return empty;
    const counter = peer.seqCounter.get(route.topic) ?? 0;
    const ring = peer.rings.get(route.topic);
    const oldest = ring?.oldestSeq() ?? null;
    if (!ring || oldest === null) {
      // Nothing left in the buffer but the topic did advance: the range is gone.
      if (counter > since) return { gap: { from: since, to: counter }, items: [], firstSeq: null };
      return empty;
    }
    if (since < oldest - 1) {
      const items = ring.since(oldest);
      return { gap: { from: since, to: oldest - 1 }, items, firstSeq: items[0]?.seq ?? null };
    }
    const items = ring.since(since + 1);
    return { gap: null, items, firstSeq: items[0]?.seq ?? null };
  }

  /** Forward one event to the UI, dropping it with a gap if the socket is congested. */
  private deliverEvent(route: SubRoute, event: EventFrame): void {
    const ui = route.ui;
    if (ui.readyState !== WebSocket.OPEN) return;
    if (ui.bufferedAmount > UI_BACKPRESSURE_BYTES) {
      if (route.droppedFrom === null) route.droppedFrom = event.seq;
      route.droppedTo = event.seq;
      this.scheduleGapFlush(route);
      return;
    }
    this.flushDroppedGap(route);
    if (event.seq > route.lastSeq) route.lastSeq = event.seq;
    this.send(ui, event);
  }

  /** If events were dropped while congested, tell the UI once it can receive again. */
  private flushDroppedGap(route: SubRoute): void {
    if (this.subs.get(route.rid) !== route) return; // unsubscribed meanwhile
    if (route.droppedFrom === null || route.droppedTo === null) return;
    if (route.ui.readyState !== WebSocket.OPEN) return;
    if (route.ui.bufferedAmount > UI_BACKPRESSURE_BYTES) {
      this.scheduleGapFlush(route);
      return;
    }
    this.sendGap(route, route.droppedFrom, route.droppedTo);
    route.droppedFrom = null;
    route.droppedTo = null;
  }

  private scheduleGapFlush(route: SubRoute): void {
    if (route.gapTimer) return;
    route.gapTimer = setTimeout(() => {
      route.gapTimer = null;
      this.flushDroppedGap(route);
    }, UI_BACKPRESSURE_RETRY_MS);
    route.gapTimer.unref();
  }

  private sendGap(route: SubRoute, from: number, to: number): void {
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return;
    this.send(route.ui, { type: 'gap', subId: route.rid, from, to });
  }

  /** Remove a subscription route, cancelling any pending backpressure timer. */
  private removeSub(rid: string): SubRoute | undefined {
    const route = this.subs.get(rid);
    if (!route) return undefined;
    if (route.gapTimer) {
      clearTimeout(route.gapTimer);
      route.gapTimer = null;
    }
    this.subs.delete(rid);
    return route;
  }

  /* --------------------------------------------------------------- cleanup */

  private cleanupUi(ws: WebSocket, room: Room, cancel = false): void {
    room.uis.delete(ws);
    this.paired.delete(ws);
    for (const [rid, route] of this.subs) {
      if (route.ui !== ws) continue;
      this.removeSub(rid);
      const peer = this.peerById(route.roomKey, route.agentId);
      if (peer) this.send(peer.ws, { type: 'unsub', subId: rid });
    }
    for (const [rid, entry] of this.inFlight) {
      if (entry.ui !== ws) continue;
      this.finishRequest(rid);
      const peer = cancel && this.peerById(entry.roomKey, entry.agentId);
      if (peer) this.send(peer.ws, { type: 'cancel', id: rid });
    }
  }

  private cleanupAgent(ws: WebSocket, room: Room, agentId: string): void {
    const peer = room.agents.get(agentId);
    if (!peer || peer.ws !== ws) return; // a newer connection for this id owns the roster slot
    peer.bridge?.close(4004, 'agent offline');
    room.agents.delete(agentId);
    // Fail every subscription that was fed by this agent: the stream is lost.
    for (const [rid, route] of this.subs) {
      if (route.roomKey !== room.key || route.agentId !== agentId) continue;
      this.removeSub(rid);
      const last = route.lastSeq;
      this.send(route.ui, { type: 'gap', subId: rid, from: last + 1, to: last + 1 });
    }
    // Fail in-flight requests to this agent instead of leaving UIs hanging.
    for (const [rid, entry] of this.inFlight) {
      if (entry.roomKey !== room.key || entry.agentId !== agentId) continue;
      this.finishRequest(rid);
      if (entry.guest) {
        this.send(entry.ui, this.resultError(entry.uiId, 'UNKNOWN_AGENT', '分享者的电脑已离线'));
        continue;
      }
      this.send(entry.ui, this.resultError(entry.uiId, 'UNKNOWN_AGENT', `agent ${agentId} disconnected`));
    }
    this.broadcastPeers(room);
    this.refreshAgentGuests(room.key, agentId);
    this.log(`agent offline: ${agentId.slice(0, 8)} room=${room.room}`);
  }

  /* --------------------------------------------- read-only access for the REST */

  stats(): HubStats {
    let agents = 0;
    let uis = 0;
    for (const room of this.rooms.values()) {
      agents += room.agents.size;
      uis += room.uis.size;
    }
    return { rooms: this.rooms.size, agents, uis, subscriptions: this.subs.size, inFlight: this.inFlight.size };
  }

  /** Agents in a room, selected by room name + token exactly like /api/peers. */
  listAgents(roomName: string, token: string): AgentInfo[] {
    const room = this.findRoom(roomName, token);
    return room ? this.peerList(room) : [];
  }

  /**
   * Buffered `metrics` events for an online agent, newest last.
   * Room-scoped when `scope.room` is set; otherwise all rooms are searched
   * (the HTTP layer requires the hub token for that).
   */
  metricsFor(agentId: string, limit: number, scope: MetricsScope = {}): MetricsResult | null {
    const max = Number.isFinite(limit) ? Math.max(1, Math.min(MAX_EVENTS_PER_TOPIC, Math.floor(limit))) : MAX_EVENTS_PER_TOPIC;
    let peer: Peer | undefined;
    let roomName = '';
    if (scope.room) {
      const room = this.findRoom(scope.room, scope.token ?? '');
      peer = room?.agents.get(agentId);
      roomName = room?.room ?? scope.room;
    } else {
      for (const room of this.rooms.values()) {
        const found = room.agents.get(agentId);
        if (!found) continue;
        peer = found;
        roomName = room.room;
        break;
      }
    }
    if (!peer) return null;
    const ring = peer.rings.get('metrics');
    const events = ring ? ring.tail(max).map((item) => ({ seq: item.seq, ts: item.at, data: item.data })) : [];
    return {
      agent: cloneAgentInfo(peer.info),
      room: roomName,
      topic: 'metrics',
      seq: ring?.newestSeq() ?? null,
      buffered: ring?.size ?? 0,
      events,
    };
  }
}

/* ---------------------------------------------------------------- helpers */

function supportsDevices(info: AgentInfo) {
  return info.caps.e2e === 1 && info.caps['device.pair'] === 1;
}

function sealedRequest(value: unknown) {
  try { envelope(value, 64 * 1024 * 1024); return true; } catch { return false; }
}

function cloneAgentInfo(info: AgentInfo): AgentInfo {
  return { ...info, tags: [...info.tags], caps: { ...info.caps } };
}

/** v2 requires `caps` to be a capability → version object (not the v1 array). */
function isCapsObject(raw: unknown): raw is Capabilities {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw);
}

/** Coerce a required caps object into `Record<string, number>` (non-numbers → 1). */
function normalizeCaps(raw: unknown): Capabilities {
  const caps: Capabilities = {};
  if (!isCapsObject(raw)) return caps;
  for (const [name, value] of Object.entries(raw)) {
    if (!name) continue;
    caps[name] = typeof value === 'number' && Number.isFinite(value) ? value : 1;
  }
  return caps;
}
