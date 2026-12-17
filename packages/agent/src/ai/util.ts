// Shared helpers for AI-session provider adapters (text extraction, time
// parsing, zstd decoding, lazy raw-line recovery, status heuristics).
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Decompress } from 'fzstd';
import type { AiSessionStatus, AiToolInfo, AiUsage } from '@aiomne/protocol';

export const HOME = os.homedir();

/** Max bytes we will read when lazily recovering one raw source line. */
const MAX_RAW_LINE = 8 * 1024 * 1024;

export async function exists(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

export function existsSync(p: string): boolean {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

export async function statOrNull(p: string): Promise<fs.Stats | null> {
  try {
    return await fsp.stat(p);
  } catch {
    return null;
  }
}

export function statOrNullSync(p: string): fs.Stats | null {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

/** Read at most `bytes` from the head of a file (never throws). */
export async function readHead(file: string, bytes: number): Promise<string> {
  const buf = await readHeadBytes(file, bytes);
  return buf ? buf.toString('utf8') : '';
}

/** Read at most `bytes` from the head of a file as raw bytes (never throws). */
export async function readHeadBytes(file: string, bytes: number): Promise<Buffer | null> {
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(file, 'r');
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

/** Recover one source line by byte offset (used to lazily attach `raw`). */
export async function readLineAt(file: string, offset: number): Promise<string | undefined> {
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(file, 'r');
    const buf = Buffer.alloc(MAX_RAW_LINE);
    const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
    if (!bytesRead) return undefined;
    let end = buf.subarray(0, bytesRead).indexOf(0x0a);
    if (end < 0) end = bytesRead;
    return buf.subarray(0, end).toString('utf8');
  } catch {
    return undefined;
  } finally {
    await fh?.close().catch(() => {});
  }
}

/** Parse a JSON line; returns `undefined` on malformed input. */
export function parseJsonLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function num(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

/** ISO timestamp or epoch number → unix ms (0 when unknown). */
export function timeOf(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value > 1e12 ? Math.round(value) : value > 1e9 ? Math.round(value * 1000) : 0;
  if (typeof value === 'string' && value) {
    const t = Date.parse(value);
    if (Number.isFinite(t)) return t;
    const n = Number(value);
    if (Number.isFinite(n) && n > 1e9) return n > 1e12 ? Math.round(n) : Math.round(n * 1000);
  }
  return 0;
}

/** Join text-ish content blocks (`input_text`, `output_text`, `text`, `Text`). */
export function textOfBlocks(blocks: unknown, keys: readonly string[] = ['input_text', 'output_text', 'text', 'Text', 'reasoning_text', 'summary_text']): string {
  const parts: string[] = [];
  for (const raw of asArray(blocks)) {
    const b = asRecord(raw);
    if (!b) {
      if (typeof raw === 'string') parts.push(raw);
      continue;
    }
    if (typeof b.text === 'string' && (keys.includes(String(b.type ?? 'text')) || b.type === undefined)) parts.push(b.text);
    else if (typeof b.thinking === 'string') parts.push(b.thinking);
    else if (typeof b.output_text === 'string') parts.push(b.output_text);
    else if (typeof b.input_text === 'string') parts.push(b.input_text);
    else if (typeof b.content === 'string') parts.push(b.content);
    else if (Array.isArray(b.content)) parts.push(textOfBlocks(b.content, keys));
  }
  return parts.filter(Boolean).join('\n');
}

/** Flatten a provider tool result value (string | content-block array | object). */
export function outputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (Array.isArray(output) || (output && typeof output === 'object')) return textOfBlocks(output as unknown, ['text', 'output_text', 'input_text', 'Text']);
  return output === undefined || output === null ? '' : String(output);
}

/* -------------------------------------------------------------------- text */

/** Strip IDE/environment blocks that providers inject ahead of the real text. */
export function cleanText(raw: string): string {
  let s = String(raw || '');
  s = s.replace(
    /<(ide_opened_file|environment_context|user_instructions|system-reminder|timestamp|command-name|command-message|local-command-stdout)>[\s\S]*?<\/\1>/gi,
    ' ',
  );
  s = s.replace(/<[^>]*>/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

export function firstLine(s: string, max = 120): string {
  const t = cleanText(s);
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/* ------------------------------------------------------------------- zstd */

/** Decode a zstd buffer, tolerating a truncated final frame (live session log). */
export function zstdText(bytes: Uint8Array): string {
  const chunks: Uint8Array[] = [];
  try {
    const d = new Decompress((chunk) => chunks.push(chunk));
    d.push(bytes);
  } catch {
    /* truncated stream: keep what decoded so far */
  }
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.length;
  }
  return new TextDecoder().decode(all);
}

/* -------------------------------------------------------------- usage/tool */

/** Accumulate a token-usage event into summary stats (in place). */
export function addUsage(
  stats: { inputTokens: number; outputTokens: number; cachedTokens: number },
  usage: AiUsage | undefined,
): void {
  if (!usage) return;
  stats.inputTokens += usage.input || 0;
  stats.outputTokens += usage.output || 0;
  stats.cachedTokens += usage.cached || 0;
}

/** Build a normalized `tool` payload, dropping undefined fields. */
export function makeTool(tool: { name: string; id?: string; input?: unknown; output?: string; status?: string }): AiToolInfo {
  const out: AiToolInfo = { name: tool.name };
  if (tool.id !== undefined) out.id = tool.id;
  if (tool.input !== undefined) out.input = tool.input;
  if (tool.output !== undefined) out.output = tool.output;
  const status = tool.status;
  if (status === 'error' || status === 'ok' || status === 'running' || status === 'unknown') out.status = status;
  else if (status === 'completed') out.status = 'ok';
  else if (status === 'in_progress') out.status = 'running';
  else if (status !== undefined) out.status = 'unknown';
  return out;
}

/** Parse an exit code out of a tool output string (codex style). */
export function exitCodeOf(text: string): number | undefined {
  const m = /(?:^|\n)\s*(?:Exit code|Process exited with code|exit code:)\s*(-?\d+)/i.exec(text);
  return m && m[1] !== undefined ? Number(m[1]) : undefined;
}

/** True when a codex/claude tool result text represents a failure. */
export function looksLikeToolError(text: string): boolean {
  const code = exitCodeOf(text);
  if (code !== undefined) return code !== 0;
  if (/^\s*<tool_use_error>/i.test(text)) return true;
  return false;
}

/* ----------------------------------------------------------------- status */

/**
 * Classify a session lifecycle from last-write time + turn state.
 * - active: a turn is open and the transcript changed within ACTIVE_WINDOW_MS
 * - idle:   closed turn (or no turn markers) but recently touched
 * - done:   untouched for DONE_WINDOW_MS (or the provider recorded an end)
 */
export function sessionStatus(openTurn: boolean, updatedAt: number, doneMarked: boolean, now = Date.now()): AiSessionStatus {
  if (doneMarked) return 'done';
  const age = Math.max(0, now - updatedAt);
  if (openTurn && age <= 2 * 60 * 1000) return 'active';
  if (age <= 60 * 60 * 1000) return openTurn ? 'active' : 'idle';
  return 'done';
}

/** Build a summary `control` object, dropping undefined keys. */
export function compactControl(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) if (v !== undefined && v !== null && v !== '') out[k] = v;
  return out;
}

/* ------------------------------------------------------------------- walk */

/** Recursively collect files under `dir` matching `filter` (bounded depth). */
export async function walkFiles(dir: string, filter: (p: string) => boolean, maxDepth = 8): Promise<string[]> {
  const out: string[] = [];
  const visit = async (current: string, depth: number): Promise<void> => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(current, e.name);
      if (e.isDirectory()) await visit(p, depth + 1);
      else if (e.isFile() && filter(p)) out.push(p);
    }
  };
  await visit(dir, 0);
  return out;
}
