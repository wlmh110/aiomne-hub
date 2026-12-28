import { createHash, randomBytes } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import type { AiShareAttachmentsData } from '@aiomne/protocol';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkDevicePath } from '../device-path.js';
import type { AiRegistry } from './index.js';
import { aiMeta } from './meta.js';

export const SHARE_CHUNK = 384 * 1024;
const MAX_FILE = 64 * 1024 * 1024;
const MAX_REFS = 2048;
const WINDOWS = process.platform === 'win32';
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const DEVICE = /^(?:con(?:in\$|out\$)?|prn|aux|nul|clock\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i;
const FORMATS = new Set((
  'png jpg jpeg jfif gif webp avif bmp ico svg tif tiff heic heif pdf doc docx xls xlsx ppt pptx odt ods odp rtf ' +
  'html htm md markdown mdx mdown mkd mkdn txt csv tsv json xml tex ipynb ' +
  'zip tar gz tgz bz2 xz 7z rar zst step stp dxf dwg stl obj mtl gltf glb 3mf iges igs scad fcstd svgz ' +
  'kicad_pcb kicad_sch gbr drl gerber psd ai eps blend f3d skp ply ' +
  'mp3 mp4 m4a wav mov avi mkv webm ogg flac aac srt vtt'
).split(' '));

type Scope = { linkId: string; provider: string; sessionId: string; expiresAt: number; extraFiles?: string[] };
export type SharedAttachment = { ref: string; href: string; name: string };
type Entry = Scope & SharedAttachment & {
  identity: string; root: string; target: string; seq: number; position: number; version?: string; selection?: string;
};
type FileQuery = { ref: string; offset: number; len: number; version?: string };
type FileResult = { fileError: 'unavailable' | 'changed' | 'tooLarge' } |
  { file: { ref: string; name: string; size: number; mtimeMs: number; offset: number; data: string; version: string } };

// Extract explicit destinations only. Plain paths, code examples, HTML attributes,
// model tool arguments and visitor text must not grant file access.
function* links(text: string): Generator<string> {
  let fence = '';
  for (const line of text.split(/\r?\n/)) {
    const marker = /^\s*(?:>\s*)*([~\x60]{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = '';
      continue;
    }
    if (fence || !/[\[\uE200\x60]|:codex-file-citation/.test(line)) continue;
    const token = /(\x60+)|!?\[(?:\\.|[^\\[\]])*\]\(|:{1,2}codex-file-citation(?:\[[^\]]*\])?\{([^{}\n]{1,4096})\}|\uE200visualize\uE202([^\uE200\uE201\n]{1,4096})\uE201/g;
    let part: RegExpExecArray | null;
    while ((part = token.exec(line))) {
      if (part[1]) {
        const end = line.indexOf(part[1], token.lastIndex);
        if (end < 0) break;
        token.lastIndex = end + part[1].length;
        continue;
      }
      if (line[part.index - 1] === '\\') continue;
      if (part[3]) {
        try {
          const parsed = JSON.parse(part[3]);
          if (typeof parsed?.path === 'string') yield parsed.path;
        } catch { /* incomplete visualization */ }
        continue;
      }
      if (part[2]) {
        const attrs = /\s*([\w-]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s"'{}=]+))(?=\s|$)\s*/y;
        let href: string | undefined;
        while (attrs.lastIndex < part[2].length) {
          const attr = attrs.exec(part[2]);
          if (!attr || (attr[1] === 'path' && href !== undefined)) { href = undefined; break; }
          if (attr[1] === 'path') href = (attr[2] ?? attr[3] ?? attr[4] ?? '').replace(/\\(["'\\])/g, '$1');
        }
        if (href) yield href;
        continue;
      }
      let start = token.lastIndex;
      while (line[start] === ' ') start++;
      const angle = line[start] === '<' ? line.indexOf('>', start + 1) : -1;
      const win = /^[a-z]:\\/i.test(line.slice(start, start + 3));
      let depth = 1;
      for (let i = angle >= 0 ? angle + 1 : start; i < line.length; i++) {
        const ch = line[i];
        if (!win && ch === '\\' && (line[i + 1] === '(' || line[i + 1] === ')')) { i++; continue; }
        if (ch === '(') depth++;
        if (ch !== ')' || --depth) continue;
        let href = line.slice(start, i).trim().replace(/\s+(?:"[^"]*"|'[^']*')$/, '').trim();
        if (href.startsWith('<') && href.endsWith('>')) href = href.slice(1, -1);
        else if (!win) href = href.replace(/\\([()])/g, '$1');
        token.lastIndex = i + 1;
        if (href) yield href;
        break;
      }
      if (depth) break;
    }
  }
}

function projectRoot(cwd: string): string | undefined {
  if (!cwd || CONTROL.test(cwd)) return;
  const directory = WINDOWS ? cwd.replace(/^\\\\\?\\(?=[a-z]:[\\/])/i, '') : cwd;
  if (WINDOWS ? !/^[a-z]:[\\/]/i.test(directory) : !directory.startsWith('/')) return;
  const root = path.resolve(directory);
  const home = path.relative(root, os.homedir());
  if (root === path.parse(root).root || !home ||
      (!path.isAbsolute(home) && home !== '..' && !home.startsWith('..' + path.sep))) return;
  return root;
}

function attachment(root: string, href: string) {
  if (href.length > 2048 || CONTROL.test(href)) return;
  let value = href.trim();
  if (/^file:/i.test(value)) {
    const local = /^file:(?:\/\/(?:localhost)?)?(\/(?!\/).*)$/i.exec(value);
    if (!local) return;
    value = local[1]!;
  }
  value = value.split('?', 1)[0]!.replace(/(\.[a-z0-9]+)#.*$/i, '$1');
  try { value = decodeURIComponent(value.replace(/%(?![\da-f]{2})/gi, '%25')); } catch { return; }
  if (!value || CONTROL.test(value) || value.startsWith('\\')) return;
  value = value.replace(/\\/g, '/');
  if (WINDOWS && /^\/[a-z]:\//i.test(value)) value = value.slice(1);
  if (value.startsWith('//') || (WINDOWS && value.startsWith('/'))) return;
  const body = WINDOWS ? value.replace(/^[a-z]:\//i, '') : value;
  if (body.includes(':') || body.split('/').some(p => p === '..' || DEVICE.test(p.trimStart()) ||
    (WINDOWS && p !== '.' && /[<>:"|?*]|[. ]$/.test(p)))) return;
  const target = path.resolve(root, value);
  const relative = path.relative(root, target);
  if (!relative) return;
  const outside = path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep);
  if (!outside && relative.split(path.sep).some(p => p.startsWith('.'))) return;
  // Explicit local folder links often omit the final slash. They still
  // require a real directory and individual owner selections below.
  const directory = value.endsWith('/') ||
    (!path.extname(target) && (path.isAbsolute(value) || value.startsWith('./')));
  if (!directory && !FORMATS.has(path.extname(target).slice(1).toLowerCase())) return;
  return { target, directory, extra: outside || directory };
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('base64url');
}

type Session = Pick<Scope, 'provider' | 'sessionId'>;
type External = { id: string; target: string; group?: string };

// The first part identifies which explicit assistant link the owner selected.
// Only that link may need a directory lookup on a guest page. The remainder
// pins one particular regular file including its version, never a directory.
function citationId(scope: Session, root: string, href: string): string {
  // The same delivery can be cited in more than one assistant reply. Offer it
  // once even when providers number events differently on a filtered page.
  return digest([scope.provider, scope.sessionId, root, href]).slice(0, 16);
}

function selectedId(citation: string, target: string, st: BigIntStats): string {
  return citation + digest([citation, target, ...[st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].map(String)]).slice(0, 27);
}

function safeExternalPath(target: string): boolean {
  const parts = target.slice(path.parse(target).root.length).split(path.sep);
  if (parts.some(p => !p || p.startsWith('.') || DEVICE.test(p) || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(p))) return false;
  return !/^(?:windows|programdata|program files(?: \(x86\))?|system volume information|etc|proc|sys|dev)$/i.test(parts[0]!) &&
    !parts.some(p => /^(?:appdata|keychains|node_modules)$/i.test(p));
}

async function exactFile(target: string): Promise<BigIntStats | undefined> {
  if (!safeExternalPath(target) || !FORMATS.has(path.extname(target).slice(1).toLowerCase())) return;
  const st = await fs.lstat(target, { bigint: true });
  if (!st.isFile() || st.nlink !== 1n || st.size > MAX_FILE || path.relative(target, await fs.realpath(target))) return;
  await checkDevicePath(target, false);
  return st;
}

async function externalCandidates(citation: string, location: string, directory: boolean,
  options?: AiShareAttachmentsData): Promise<External[]> {
  const found: External[] = [];
  const consider = async (target: string, group?: string) => {
    const stat = await exactFile(target);
    if (stat) found.push({ target, id: selectedId(citation, target, stat), group });
  };
  try {
    if (!directory) {
      await consider(location);
    } else {
      if (!safeExternalPath(location) || !projectRoot(location)) return [];
      const st = await fs.lstat(location);
      if (!st.isDirectory() || path.relative(location, await fs.realpath(location))) return [];
      await checkDevicePath(location, false);
      // Never recurse or offer an entire directory as a transferable resource.
      const dir = await fs.opendir(location);
      let scanned = 0;
      for await (const child of dir) {
        if (++scanned > 256 || found.length === 64) {
          if (options) options.limited = true;
          break;
        }
        if (!child.isFile() || child.isSymbolicLink()) continue;
        await consider(path.join(location, child.name), path.basename(location)).catch(() => {});
      }
      found.sort((a, b) => a.target.localeCompare(b.target));
    }
  } catch { /* Missing or private links are not offered. */ }
  return found;
}

// Only the paired owner can request this list. All paths originate in durable
// assistant messages. Selection IDs go inside the encrypted per-link grant.
export async function shareAttachmentOptions(registry: Pick<AiRegistry, 'getSession'>, provider: string, id: string):
    Promise<AiShareAttachmentsData> {
  const { summary, events, offset } = await registry.getSession(provider, id, {
    kinds: ['message.assistant'], withRaw: false, tail: true, limit: 500,
  });
  const root = projectRoot(summary.cwd);
  const files: AiShareAttachmentsData['files'] = [];
  if (!root || summary.hidden || summary.provider !== provider || summary.id !== id) return { files };
  const options: AiShareAttachmentsData = { files };
  if (offset > 0) options.limited = true;
  const seen = new Set<string>();
  let probes = 0;
  let directories = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.kind !== 'message.assistant' || (e.role && e.role !== 'assistant') ||
        !Number.isSafeInteger(e.seq) || typeof e.text !== 'string') continue;
    for (const href of links(e.text)) {
      const location = attachment(root, href);
      if (!location?.extra) continue;
      const citation = citationId({ provider, sessionId: id }, root, href);
      if (seen.has(citation)) continue;
      seen.add(citation);
      if (location.directory && ++directories > 8) { options.limited = true; continue; }
      if (++probes > 256) return { files, limited: true };
      for (const item of await externalCandidates(citation, location.target, location.directory, options)) {
        if (files.length === 128) return { files, limited: true };
        files.push({ id: item.id, name: path.basename(item.target), path: item.target, group: item.group });
      }
    }
  }
  return options;
}

// Only the Agent knows where a reference points. A stat request rechecks the
// original message. Chunks are bound to that stat and the same open-file identity.
export class ShareFiles {
  private readonly byRef = new Map<string, Entry>();
  private readonly ids = new Map<string, string>();

  constructor(private readonly registry: Pick<AiRegistry, 'getSession'>) {}

  private forget(entry: Entry) {
    this.byRef.delete(entry.ref);
    this.ids.delete(entry.identity);
  }

  prune(now = Date.now()): void {
    for (const entry of this.byRef.values()) if (entry.expiresAt <= now) this.forget(entry);
  }

  async describe(scope: Scope, cwd: string, seq: number, position: number, text: string, budget: number,
    pageFiles = new Map<string, External[]>()): Promise<SharedAttachment[]> {
    const files: SharedAttachment[] = [];
    const root = projectRoot(cwd);
    if (!root || budget <= 0) return files;
    const seen = new Set<string>();
    for (const href of links(text)) {
      if (seen.has(href)) continue;
      const location = attachment(root, href);
      if (!location) continue;
      seen.add(href);
      let candidates: { target: string; id?: string }[] = [location];
      if (location.extra) {
        if (!scope.extraFiles?.length) continue;
        const citation = citationId(scope, root, href);
        if (!scope.extraFiles.some(id => id.startsWith(citation))) continue;
        let matches = pageFiles.get(citation);
        if (!matches) {
          matches = (await externalCandidates(citation, location.target, location.directory))
            .filter(option => scope.extraFiles!.includes(option.id));
          pageFiles.set(citation, matches);
        }
        candidates = matches;
      }
      for (const { target, id: selection } of candidates) {
        const name = path.basename(target);
        const identity = JSON.stringify([scope.linkId, scope.provider, scope.sessionId, root, seq, position, href, selection]);
        const ref = this.ids.get(identity) ?? randomBytes(16).toString('base64url');
        const item = { ref, href, name };
        budget -= Buffer.byteLength(JSON.stringify(item)) + 1;
        if (budget < 0) return files;
        const prior = this.byRef.get(ref);
        if (prior) this.forget(prior);
        if (this.byRef.size >= MAX_REFS) this.forget(this.byRef.values().next().value!);
        this.byRef.set(ref, { ...scope, extraFiles: undefined, ...item, identity, target, root, seq, position, selection, version: prior?.version });
        this.ids.set(identity, ref);
        files.push(item);
        if (files.length >= 128) return files;
      }
    }
    return files;
  }

  private async stillLinked(entry: Entry): Promise<boolean> {
    const { provider, sessionId, position, root, href, seq } = entry;
    const detail = await this.registry.getSession(provider, sessionId, {
      kinds: ['message.user', 'message.assistant'], withRaw: false, offset: position, limit: 1,
    });
    const { summary, events } = detail;
    const event = events[0];
    if (summary.hidden || summary.provider !== provider || summary.id !== sessionId || projectRoot(summary.cwd) !== root ||
        detail.offset !== position || event?.seq !== seq || event.kind !== 'message.assistant' ||
        (event.role && event.role !== 'assistant') || typeof event.text !== 'string') return false;
    for (const link of links(event.text)) if (link === href) return true;
    return false;
  }

  async read(scope: Scope, query: FileQuery, current: () => void): Promise<FileResult> {
    const unavailable = { fileError: 'unavailable' } as const;
    const entry = this.byRef.get(query.ref);
    if (!entry || entry.linkId !== scope.linkId || entry.provider !== scope.provider || entry.sessionId !== scope.sessionId ||
        (entry.selection && !scope.extraFiles?.includes(entry.selection)) || aiMeta.get(scope.provider, scope.sessionId)?.hidden) return unavailable;
    const { root, target, name, ref } = entry;
    const { offset, len } = query;
    try {
      if (!len && !await this.stillLinked(entry)) return unavailable;
      if (len && entry.version !== query.version) return { fileError: 'changed' };
      current();
      // Reject links, junctions, aliases and non-regular files. Compare the
      // opened handle too, so a file replacement cannot substitute content.
      const base = entry.selection ? path.dirname(target) : root;
      if ((await fs.lstat(base)).isSymbolicLink()) return unavailable;
      let cursor = base;
      for (const component of path.relative(base, target).split(path.sep)) {
        cursor = path.join(cursor, component);
        const st = await fs.lstat(cursor, { bigint: true });
        if (st.isSymbolicLink() || (cursor === target ? !st.isFile() || st.nlink !== 1n : !st.isDirectory())) return unavailable;
      }
      if (path.relative(target, await fs.realpath(target))) return unavailable;
      await checkDevicePath(target, false);
      const before = await fs.lstat(target, { bigint: true });
      if (!before.isFile() || before.nlink !== 1n) return unavailable;
      const handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const stat = await handle.stat({ bigint: true });
        if (entry.selection && selectedId(citationId(scope, root, entry.href), target, stat) !== entry.selection)
          return { fileError: 'changed' };
        if (!stat.isFile() || stat.nlink !== 1n || stat.ino !== before.ino || stat.dev !== before.dev ||
            path.relative(target, await fs.realpath(target))) return unavailable;
        const size = Number(stat.size);
        if (size > MAX_FILE) return { fileError: 'tooLarge' };
        const version = createHash('sha256').update([ref, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/')).digest('base64url');
        if (len && (version !== query.version || offset >= size)) return { fileError: 'changed' };
        const bytes = Buffer.alloc(Math.min(len, size - offset));
        current();
        if (bytes.length) {
          const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset);
          const after = await handle.stat({ bigint: true });
          if (bytesRead !== bytes.length || stat.size !== after.size || stat.mtimeNs !== after.mtimeNs ||
              stat.ctimeNs !== after.ctimeNs || after.nlink !== 1n) return { fileError: 'changed' };
        }
        const live = this.byRef.get(ref);
        if (!live || live.identity !== entry.identity) return unavailable;
        if (!len) live.version = version;
        return { file: { ref, name, offset, size, mtimeMs: Number(stat.mtimeMs), version, data: bytes.toString('base64') } };
      } finally { await handle.close(); }
    } catch {
      // Never echo a host path or the provider's raw filesystem error.
      return unavailable;
    }
  }
}
