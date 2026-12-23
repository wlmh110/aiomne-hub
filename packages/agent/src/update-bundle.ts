// Stable, user-level client packages. Trust only the key compiled into the launcher.
// Neither a Hub, a release redirect nor a writable cache can introduce another key.
import { createPublicKey, verify, type KeyObject, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Only the portable release build supplies the version via esbuild.
declare const __AIOMNE_RELEASE__: string | undefined;
export const CLIENT_VERSION = typeof __AIOMNE_RELEASE__ === 'string' ? __AIOMNE_RELEASE__ : '0.1.0';
export const MAX_PACKAGE = 16 * 1024 * 1024;
export const RELEASE_KEY = createPublicKey({
  key: Buffer.from('MCowBQYDK2VwAyEA1EiUg7F4S1bSFO3Ti3HnkZkxTfkJX7fjxQs7Li/U1JA=', 'base64'),
  format: 'der', type: 'spki',
});

export function stable(value: unknown): value is string {
  return typeof value === 'string' && /^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/.test(value);
}

export function newer(a: string, b: string): boolean {
  const previous = b.split('.');
  for (const [i, n] of a.split('.').entries()) {
    const diff = Number(n) - Number(previous[i]);
    if (diff) return diff > 0;
  }
  return false;
}

interface Signed { payload: string; signature: string }
export interface ClientBundle {
  format: 1;
  version: string;
  agent: string;
  desktop: Signed;
  menu: Signed;
}

function unpack(envelope: Signed, key: KeyObject, limit: number) {
  if (typeof envelope?.payload !== 'string' || Buffer.byteLength(envelope.payload) > limit ||
      typeof envelope.signature !== 'string' || !/^[a-zA-Z0-9+/]{86}==$/.test(envelope.signature) ||
      !verify(null, Buffer.from(envelope.payload), key, Buffer.from(envelope.signature, 'base64'))) {
    throw new Error('Invalid release signature');
  }
  return JSON.parse(envelope.payload);
}

export function verifyBundle(data: Buffer, key = RELEASE_KEY): ClientBundle {
  if (data.length > MAX_PACKAGE) throw new Error('Update too large');
  const bundle = unpack(JSON.parse(data.toString('utf8')), key, MAX_PACKAGE) as ClientBundle;
  if (bundle.format !== 1 || !stable(bundle.version) || typeof bundle.agent !== 'string' || !bundle.agent) {
    throw new Error('Unsupported client package');
  }
  const desktop = unpack(bundle.desktop, key, 1024 * 1024);
  const menu = unpack(bundle.menu, key, 512 * 1024);
  if (desktop.type !== 'aiomne-desktop-v1' || menu.type !== 'aiomne-menu-v1' ||
      desktop.version !== bundle.version || menu.version !== bundle.version ||
      ![desktop.html, desktop.style, desktop.i18n, desktop.renderer, menu.script].every(x => typeof x === 'string' && x.length)) {
    throw new Error('Incompatible client components');
  }
  return bundle;
}

export function readFile(file: string, limit = 4096): Buffer {
  if (!fs.lstatSync(file).isFile()) throw new Error('Invalid update file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.size > limit) throw new Error('Invalid update file');
    const buffer = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const n = fs.readSync(fd, buffer, offset, buffer.length - offset, null);
      if (!n) break;
      offset += n;
    }
    if (offset !== info.size) throw new Error('Update file changed');
    return buffer.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

export function writeAtomic(file: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, data, { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* already renamed or never created */ }
  }
}

export interface Preferences { enabled: boolean; manual?: string }

export function preferences(dir: string): Preferences {
  try {
    const value = JSON.parse(readFile(path.join(dir, 'settings.json')).toString());
    return { enabled: value.enabled === true, manual: stable(value.manual) ? value.manual : undefined };
  } catch (e) {
    // A corrupt or unreadable preference must not turn updates back on.
    return { enabled: (e as NodeJS.ErrnoException).code === 'ENOENT' };
  }
}
