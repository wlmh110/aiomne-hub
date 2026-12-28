import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { AI_PAGE_ENCODING, AI_PAGE_MAX_BYTES, AI_TOOL_OUTPUT_ENCODING, type AiEvent } from '@aiomne/protocol';

const compress = promisify(gzip);

/** A provider may cache both the page and individual events. Copy only changed entries. */
function referenceToolOutputs(data: unknown): unknown {
  if (!data || typeof data !== 'object' || !('events' in data) || !Array.isArray(data.events)) return data;
  const events = data.events as AiEvent[];
  const refs: number[] = [];
  let copy: AiEvent[] | undefined;
  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    // Small outputs would barely cover the wrapper and index overhead.
    if (!event || typeof event.text !== 'string' || event.text.length < 96 || event.text !== event.tool?.output) continue;
    copy ??= events.slice();
    const { text, ...rest } = event;
    copy[i] = rest;
    refs.push(i);
  }
  return copy ? { encoding: AI_TOOL_OUTPUT_ENCODING, refs, page: { ...data, events: copy } } : data;
}

/** Negotiate each transform before sealing. Either can be used without the other. */
export async function packAiPage(data: unknown, { gzip = true, toolOutputRefs = false } = {}): Promise<unknown> {
  const value = toolOutputRefs ? referenceToolOutputs(data) : data;
  if (!gzip) return value;
  const json = JSON.stringify(value);
  if (!json) return value;
  const size = Buffer.byteLength(json);
  // Deduplication can halve a previously compressible 4 KiB page.
  if (size < (value === data ? 4096 : 2048) || size > AI_PAGE_MAX_BYTES) return value;
  const compressed = await compress(json, { level: 3 });
  if (compressed.length * 1.4 >= size) return value;
  return { encoding: AI_PAGE_ENCODING, size, payload: compressed.toString('base64') };
}
