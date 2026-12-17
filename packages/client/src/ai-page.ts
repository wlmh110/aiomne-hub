import { AI_PAGE_ENCODING, AI_PAGE_MAX_BYTES } from '@aiomne/protocol';

/** Accept normal responses too, including older agents and small pages. */
export async function unpackAiPage(value: unknown): Promise<unknown> {
  if (!value || typeof value !== 'object' || !('encoding' in value) || value.encoding !== AI_PAGE_ENCODING) return value;
  const { size, payload } = value as { encoding: unknown; size: number; payload: string };
  if (!Number.isSafeInteger(size) || size <= 0 || size > AI_PAGE_MAX_BYTES ||
      typeof payload !== 'string' || payload.length > size) throw new Error('Invalid AI page size');
  const binary = atob(payload);
  const input = new Uint8Array(binary.length);
  for (let i = 0; i < input.length; i++) input[i] = binary.charCodeAt(i);
  const reader = new Blob([input]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const bytes = new Uint8Array(size);
  let offset = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    if (offset + chunk.value.length > size) {
      await reader.cancel();
      throw new Error('Oversized AI page');
    }
    bytes.set(chunk.value, offset);
    offset += chunk.value.length;
  }
  if (offset !== size) throw new Error('Incomplete AI page');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}
