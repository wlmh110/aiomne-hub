/**
 * Optional end-to-end encryption for payloads.
 *
 * The hub routes frames on their plaintext headers (type/to/op/topic/id) but
 * must not be able to read `args` / `data`. Peers derive the same AES-256-GCM
 * key from a shared secret the hub never receives:
 *
 *   key = PBKDF2-SHA256(secret, salt = "fleetkit.e2e.v1", 200_000, 32 bytes)
 *
 * Frame shape: the payload becomes `{ enc: { v: 1, iv, ct } }` (base64). Frames
 * without `enc` stay plaintext, so mixed fleets keep working.
 *
 * Uses WebCrypto only (Node 22+ and every modern browser), no dependencies.
 */

export const E2E_SALT = 'fleetkit.e2e.v1';
export const E2E_ITERATIONS = 200_000;
export const E2E_VERSION = 1;

import type { EncEnvelope, Sealed } from './index.js';
export type { EncEnvelope, Sealed } from './index.js';

// TS 5.6's BufferSource is Buffer-backed; our arrays are plain ArrayBuffers.
const asBuf = (u: Uint8Array): BufferSource => u as unknown as BufferSource;

const enc = new TextEncoder();
const dec = new TextDecoder();

function webcrypto(): Crypto {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (!c?.subtle) throw new Error('WebCrypto unavailable in this runtime');
  return c;
}

function b64(bytes: Uint8Array): string {
  // Avoid building one string node per byte on large encrypted responses.
  const native = (bytes as Uint8Array & { toBase64?(): string }).toBase64;
  if (native) return native.call(bytes);
  // Node 22 has Buffer but not Uint8Array.toBase64. Encode the exact view
  // directly so large conversation replies don't block the agent building strings.
  const buffer = (globalThis as { Buffer?: {
    from(data: ArrayBufferLike, offset: number, length: number): { toString(encoding: 'base64'): string };
  } }).Buffer;
  if (buffer) return buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 16384) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 16384)));
  }
  return btoa(parts.join(''));
}

function unb64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Derive the room-wide E2E key from the shared secret. */
export async function deriveE2eKey(secret: string): Promise<CryptoKey> {
  if (!secret || secret.length < 8) throw new Error('e2e secret must be at least 8 characters');
  const subtle = webcrypto().subtle;
  const base = await subtle.importKey('raw', asBuf(enc.encode(secret)), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', salt: asBuf(enc.encode(E2E_SALT)), iterations: E2E_ITERATIONS, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** Encrypt a JSON payload into the wire envelope. */
export async function seal(key: CryptoKey, value: unknown): Promise<Sealed> {
  const iv = webcrypto().getRandomValues(new Uint8Array(12));
  const plaintext = asBuf(enc.encode(JSON.stringify(value ?? null)));
  const ct = await webcrypto().subtle.encrypt({ name: 'AES-GCM', iv: asBuf(iv) }, key, plaintext);
  return { enc: { v: E2E_VERSION, iv: b64(iv), ct: b64(new Uint8Array(ct)) } };
}

/** True when a frame payload looks like an envelope. */
export function isSealed(value: unknown): value is Sealed {
  if (!value || typeof value !== 'object') return false;
  const e = (value as { enc?: unknown }).enc as Partial<EncEnvelope> | undefined;
  return Boolean(e && typeof e.iv === 'string' && typeof e.ct === 'string');
}

/** Decrypt an envelope back to the original value. Throws on tampering. */
export async function open(key: CryptoKey, sealed: Sealed): Promise<unknown> {
  const iv = unb64(sealed.enc.iv);
  const ct = unb64(sealed.enc.ct);
  const plain = await webcrypto().subtle.decrypt({ name: 'AES-GCM', iv: asBuf(iv) }, key, asBuf(ct));
  return JSON.parse(dec.decode(plain));
}
