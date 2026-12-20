import type { StoredConfig } from './config.js';

type Connection = Pick<StoredConfig, 'hub' | 'room' | 'token' | 'e2e'>;

/** Only called by the authenticated local desktop export, never a Hub operation. */
export function buildConnectionCode({ hub, room, token, e2e }: Connection): string {
  try {
    // A Hub URL must identify just the server and optional reverse-proxy path.
    // Don't merge arbitrary query parameters with the exported credentials.
    if (!/^(?:https?|wss?):\/\/[^/?#\\\s]+/i.test(hub) || /[?#\\\s]/.test(hub) ||
        !room.trim() || !token.trim() || /^\*+$/.test(token)) throw new Error();
    const url = new URL(hub);
    if (url.username || url.password || !url.hostname) throw new Error();
    const scheme = url.protocol === 'wss:' || url.protocol === 'https:' ? 'aiomne' : 'ws';
    const prefix = url.pathname.replace(/\/+$/, '');
    const fields = ['room=' + encodeURIComponent(room), 'token=' + encodeURIComponent(token)];
    if (e2e) fields.push('e2e=' + encodeURIComponent(e2e));
    return scheme + '://' + url.host + prefix + '?' + fields.join('&');
  } catch {
    // URL parse errors can carry the raw input. Never forward or log them.
    throw new Error('Invalid connection settings');
  }
}
