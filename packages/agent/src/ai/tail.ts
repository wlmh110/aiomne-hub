// Incremental JSONL tailer for provider transcripts that append newline-
// delimited records (codex rollouts, claude project logs).
//
// Files grow by appending; ai.watch only needs the bytes that appeared since the
// last poll. A trailing record whose final newline has not been flushed yet is
// kept in `partial` unless the caller proves it is already complete (JSON
// parseable) — that keeps the "one source line = one event" invariant even when
// the provider is writing.
import fs from 'node:fs/promises';
import type { Stats } from 'node:fs';

export interface TailLine {
  /** 0-based line index. */
  line: number;
  /** Byte offset of the first byte of the line. */
  offset: number;
  text: string;
}

export interface TailReadResult {
  lines: TailLine[];
  /** The file shrank/rotated and the tailer restarted from byte 0. */
  reset: boolean;
  /** Bytes remaining that are not yet a complete line (not emitted). */
  partialBytes: number;
  /** The read was bounded and more bytes are already on disk. */
  more?: boolean;
}

export class FileTail {
  private offset = 0;
  private lineNo = 0;
  private partial: Buffer = Buffer.alloc(0);
  private mtimeMs = 0;
  private size = 0;

  constructor(
    readonly file: string,
    /** Read from the head again when the file shrinks (rotation/truncation). */
    private readonly acceptPartial?: (text: string) => boolean,
    /** Optional projection of a complete record. File offsets always refer to the original bytes. */
    private readonly decodeLine?: (line: Buffer) => string,
  ) {}

  get lastMtimeMs(): number {
    return this.mtimeMs;
  }

  get lastSize(): number {
    return this.size;
  }

  get consumedLines(): number {
    return this.lineNo;
  }

  /** True when the file changed since the last read (cheap stat). */
  async changed(): Promise<boolean> {
    const st = await fs.stat(this.file).catch(() => null);
    if (!st) return false;
    return st.size !== this.size || Math.round(st.mtimeMs) !== Math.round(this.mtimeMs) || st.size !== this.offset;
  }

  /**
   * Read appended bytes and return complete lines. `acceptPartial` (constructor)
   * decides whether a newline-less tail record is already complete.
   */
  async readNew(maxBytes = Infinity): Promise<TailReadResult> {
    let st: Stats | null = await fs.stat(this.file).catch(() => null);
    if (!st) return { lines: [], reset: false, partialBytes: 0 };
    let reset = false;
    if (st.size < this.offset) {
      // Truncated or replaced: start over so events are not lost.
      this.offset = 0;
      this.lineNo = 0;
      this.partial = Buffer.alloc(0);
      reset = true;
    }
    this.size = st.size;
    this.mtimeMs = st.mtimeMs;
    if (st.size <= this.offset && !this.partial.length) return { lines: [], reset, partialBytes: 0 };

    const len = Math.min(st.size - this.offset, maxBytes);
    const chunk = Buffer.alloc(len);
    let data: Buffer;
    let fh: fs.FileHandle | null = null;
    try {
      fh = await fs.open(this.file, 'r');
      const { bytesRead } = await fh.read(chunk, 0, len, this.offset);
      this.offset += bytesRead;
      data = chunk.subarray(0, bytesRead);
    } catch {
      return { lines: [], reset: false, partialBytes: this.partial.length };
    } finally {
      await fh?.close().catch(() => {});
    }

    const buf = this.partial.length ? Buffer.concat([this.partial, data]) : data;
    this.partial = Buffer.alloc(0);
    const lines: TailLine[] = [];
    let start = 0;
    let scanFrom = 0;
    for (;;) {
      const nl = buf.indexOf(0x0a, scanFrom);
      if (nl < 0) break;
      const raw = buf.subarray(start, nl);
      // Byte offsets: `start` is relative to the beginning of this combined
      // buffer, which starts at (current offset - combined length).
      const lineOffset = this.offset - buf.length + start;
      const text = this.decodeLine ? this.decodeLine(raw) : raw.toString('utf8');
      if (text.trim()) lines.push({ line: this.lineNo, offset: lineOffset, text });
      // blank lines still advance the line counter so rawRef.line matches the file
      this.lineNo += 1;
      start = nl + 1;
      scanFrom = start;
    }
    const tail = buf.subarray(start);
    if (tail.length) {
      const text = tail.toString('utf8');
      if (this.offset >= st.size && this.acceptPartial && text.trim() && this.acceptPartial(text)) {
        lines.push({ line: this.lineNo, offset: this.offset - tail.length, text });
        this.lineNo += 1;
      } else {
        this.partial = Buffer.from(tail);
      }
    }
    return { lines, reset, partialBytes: this.partial.length, ...(this.offset < st.size ? { more: true } : {}) };
  }
}
