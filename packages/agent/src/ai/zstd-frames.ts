// Zstandard frame scanning for the append-only session logs.
//
// The provider appends whole frames, so the log is a concatenation of independent
// zstd frames. Decoding one fresh frame at a time is both fast (native zstd) and
// safe: a frame the provider has not finished writing is simply skipped until it
// completes, instead of desynchronising a long-lived streaming decoder.
import zlib from 'node:zlib';
import { decompress as fzstdDecompress } from 'fzstd';

/** One complete frame inside a concatenated zstd stream. */
export interface ZstdFrame {
  offset: number;
  length: number;
}

const ZSTD_MAGIC = 0xfd2fb528;
const SKIPPABLE_MASK = 0xfffffff0;
const SKIPPABLE_MAGIC = 0x184d2a50;

/** End offset of the frame starting at `start`, or -1 when it is incomplete. */
function frameEnd(buf: Buffer, start: number): number {
  let at = start + 4;
  if (at + 1 > buf.length) return -1;
  const fhd = buf[at++]!;
  const fcsFlag = fhd >> 6;
  const singleSegment = (fhd >> 5) & 1;
  const checksum = (fhd >> 2) & 1;
  const dictFlag = fhd & 3;
  if (!singleSegment) {
    if (at + 1 > buf.length) return -1;
    at += 1;
  }
  at += dictFlag === 0 ? 0 : dictFlag === 1 ? 1 : dictFlag === 2 ? 2 : 4;
  at += fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8;
  if (at > buf.length) return -1;
  for (;;) {
    if (at + 3 > buf.length) return -1;
    const header = buf[at]! | (buf[at + 1]! << 8) | (buf[at + 2]! << 16);
    at += 3;
    const last = header & 1;
    const type = (header >> 1) & 3;
    const size = header >>> 3;
    if (type === 0 || type === 2) at += size;
    else if (type === 1) at += 1;
    else return -1;
    if (at > buf.length) return -1;
    if (last) break;
  }
  if (checksum) at += 4;
  return at <= buf.length ? at : -1;
}

/** Every complete frame from `from` on; stops at the first partial one. */
export function scanZstdFrames(buf: Buffer, from = 0): ZstdFrame[] {
  const frames: ZstdFrame[] = [];
  let at = from;
  while (at + 4 <= buf.length) {
    const magic = buf.readUInt32LE(at);
    if (magic === ZSTD_MAGIC) {
      const end = frameEnd(buf, at);
      if (end < 0) break;
      frames.push({ offset: at, length: end - at });
      at = end;
      continue;
    }
    if ((magic & SKIPPABLE_MASK) >>> 0 === SKIPPABLE_MAGIC) {
      if (at + 8 > buf.length) break;
      const end = at + 8 + buf.readUInt32LE(at + 4);
      if (end > buf.length) break;
      at = end;
      continue;
    }
    break;
  }
  return frames;
}

/** Decode one complete frame (native zstd when the runtime has it). */
export function decompressFrame(frame: Buffer): Buffer {
  const native = (zlib as unknown as { zstdDecompressSync?: (input: Buffer) => Buffer }).zstdDecompressSync;
  if (typeof native === 'function') {
    try {
      return native(frame);
    } catch {
      /* fall back to the pure-JS decoder */
    }
  }
  return Buffer.from(fzstdDecompress(frame));
}

/** Decode several complete frames into one UTF-8 string. */
export function decodeFrames(buf: Buffer, frames: ZstdFrame[]): string {
  const parts: string[] = [];
  for (const frame of frames) {
    parts.push(decompressFrame(buf.subarray(frame.offset, frame.offset + frame.length)).toString('utf8'));
  }
  return parts.join('');
}
