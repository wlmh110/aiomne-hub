import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { AI_PAGE_ENCODING, AI_PAGE_MAX_BYTES } from '@aiomne/protocol';

const compress = promisify(gzip);

/** Compress before sealing. An older UI receives the original response unchanged. */
export async function packAiPage(data: unknown): Promise<unknown> {
  const json = JSON.stringify(data);
  if (!json) return data;
  const size = Buffer.byteLength(json);
  if (size < 4096 || size > AI_PAGE_MAX_BYTES) return data;
  const compressed = await compress(json, { level: 3 });
  if (compressed.length * 1.4 >= size) return data;
  return { encoding: AI_PAGE_ENCODING, size, payload: compressed.toString('base64') };
}
