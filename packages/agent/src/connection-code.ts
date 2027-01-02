import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { WebSocket } from 'ws';
import { deriveE2eKey, isSealed, open, seal } from '@aiomne/protocol/crypto';
import { isHubAddress, sameHubAddress, type JoinedIdentity } from './config.js';
import { encodePayload } from './e2e.js';
import { AgentError } from './errors.js';

// The installed desktop shells require room/token fields. Both are transport
// slots only. Never pass an invitation to the normal hello or save it as a token.
export const JOIN_ROOM = 'aiomne-join-v1';
const ticketPattern = /^join1\.([\w-]{22})\.([\w-]{43})$/;
const invalid = () => new AgentError('BAD_REQUEST', '电脑邀请无效、已用过或已过期。请在已连接的主电脑上重新生成。');
const proof = (id: string, invite: string) =>
  createHash('sha256').update('aiomne.agent.claim.v1/' + id + '/' + invite).digest('base64url');

function server(hub: string) {
  if (!isHubAddress(hub)) throw invalid();
  const url = new URL(hub.replace(/^http/i, 'ws'));
  if (url.protocol !== 'wss:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw invalid();
  return url.href.replace(/\/+$/, '');
}

export function isComputerInvite(room?: string, token?: string) {
  return room === JOIN_ROOM || /^join1\./.test(token ?? '');
}

export async function createComputerInvite(hub: string, room: string) {
  const endpoint = server(hub);
  const id = randomBytes(16).toString('base64url');
  const invite = randomBytes(32).toString('base64url');
  const grantKey = randomBytes(32).toString('base64url');
  const code = endpoint.replace(/^wss:/, 'aiomne:') + '?room=' + JOIN_ROOM + '&token=join1.' + id + '.' + invite;
  if (code.length > 2048) throw invalid();
  const ownerBox = await encodePayload({ kind: 'agent.owner.v1', id, room, grantKey });
  if (!isSealed(ownerBox)) throw invalid();
  const box = await seal(await deriveE2eKey(invite), { kind: 'agent.v1', id, room, endpoint, grantKey });
  return { code, request: { action: 'agent.create', id, proof: proof(id, invite), ownerBox, box } };
}

function redeem(endpoint: string, request: object): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(endpoint + '/ws', { maxPayload: 16384, followRedirects: false });
    const timeout = setTimeout(() => socket.terminate(), 6000);
    socket.once('open', () => socket.send(JSON.stringify(request)));
    socket.once('message', raw => {
      try { resolve(JSON.parse(String(raw))); } catch { reject(invalid()); }
      socket.close();
    });
    socket.on('error', () => reject(invalid()));
    socket.once('close', () => {
      clearTimeout(timeout);
      reject(invalid());
    });
  });
}

export async function claimComputer(hub: string, room: string, token: string, name: string) {
  const ticket = ticketPattern.exec(token);
  if (room !== JOIN_ROOM || !ticket) throw invalid();
  const id = ticket[1]!, invite = ticket[2]!;
  const endpoint = server(hub);
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publicKey = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  try {
    const result = await redeem(endpoint, {
      type: 'agent.claim', id, proof: proof(id, invite), publicKey,
      name: name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 80) || 'AIOmne',
    }) as Record<string, unknown>;
    if (result.type !== 'agent.ready' || result.id !== id || !isSealed(result.box) ||
        result.box.enc.v !== 1 || result.box.enc.iv.length !== 16 || result.box.enc.ct.length > 4096) throw invalid();
    const box = await open(await deriveE2eKey(invite), result.box) as Record<string, unknown>;
    if (box.kind !== 'agent.v1' || box.id !== id || typeof box.room !== 'string' || !box.room ||
        box.room.length > 256 || typeof box.endpoint !== 'string' || !sameHubAddress(endpoint, box.endpoint) ||
        typeof box.grantKey !== 'string' || !/^[\w-]{43}$/.test(box.grantKey)) throw invalid();
    const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url');
    return { hub: endpoint, room: box.room, joined: { id, privateKey, grantKey: box.grantKey } };
  } catch {
    // Do not expose URLs, socket error details or returned data to the local UI.
    throw invalid();
  }
}

export function signComputerChallenge(identity: JoinedIdentity, nonce: unknown) {
  if (typeof nonce !== 'string' || !/^[\w-]{43}$/.test(nonce)) throw invalid();
  return sign('sha256', Buffer.from('aiomne.agent.v1/' + identity.id + '/' + nonce), {
    key: Buffer.from(identity.privateKey, 'base64url'), format: 'der', type: 'pkcs8', dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
}
