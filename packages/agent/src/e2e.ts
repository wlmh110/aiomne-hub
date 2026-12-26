// Optional end-to-end encryption on the agent side.
//
// When `--e2e <secret>` (or AIOMNE_E2E) is set, every payload the agent
// receives must be sealed and every payload it sends is sealed, so the hub only
// ever holds ciphertext. Without a secret the agent behaves exactly as before.
import { deriveE2eKey, isSealed, open, seal } from '@aiomne/protocol/crypto';
import { toFleetError } from './errors.js';

let key: CryptoKey | null = null;

export async function prepareE2e(secret?: string): Promise<() => void> {
  const next = secret ? await deriveE2eKey(secret) : null;
  return () => { key = next; };
}

export async function initE2e(secret?: string): Promise<boolean> {
  const install = await prepareE2e(secret);
  install();
  return key !== null;
}

export function e2eEnabled(): boolean {
  return key !== null;
}

/** Decrypt an inbound payload, refusing plaintext when E2E is required. */
export async function decodePayload(args: unknown): Promise<Record<string, unknown>> {
  if (!key) return (args ?? {}) as Record<string, unknown>;
  if (!isSealed(args)) {
    throw Object.assign(new Error('e2e is enabled on this agent: payload is not encrypted'), { code: 'BAD_REQUEST' });
  }
  try {
    return (await open(key, args)) as Record<string, unknown>;
  } catch {
    throw Object.assign(toFleetError(new Error('cannot decrypt payload (wrong e2e secret?)')), { code: 'BAD_REQUEST' });
  }
}

/** Encrypt an outbound payload (no-op when E2E is off). */
export async function encodePayload(data: unknown): Promise<unknown> {
  if (!key) return data;
  return seal(key, data);
}
