import fs from 'node:fs';
import path from 'node:path';
import type { AiCodexApprovalMode, AiCodexApprovalSettings } from '@aiomne/protocol';
import { rolloutLines } from './codex-history.js';
import { asRecord, parseJsonLine, statOrNull, str } from './util.js';

function sandboxName(value: unknown): string | undefined {
  const name = str(asRecord(value)?.type ?? value)?.trim();
  switch (name?.replace(/[-_]/g, '').toLowerCase()) {
    case 'readonly': return 'read-only';
    case 'workspacewrite': return 'workspace-write';
    case 'dangerfullaccess': return 'danger-full-access';
    case 'externalsandbox': return 'external-sandbox';
    default: return name || undefined;
  }
}

/** Accept both saved rollout records and the result/notification from app-server.
 * Missing fields in older records leave earlier settings intact. An explicit null
 * clears the corresponding field when applying the patch to a previous snapshot. */
export function codexSettingsOf(raw: unknown): AiCodexApprovalSettings {
  const frame = asRecord(raw);
  const payload = asRecord(frame?.result) ?? asRecord(frame?.params) ?? asRecord(frame?.payload) ?? frame;
  const data = asRecord(payload?.threadSettings ?? payload?.thread_settings) ?? payload;
  const out: AiCodexApprovalSettings = {};
  if (!data) return out;
  const policy = data.approvalPolicy ?? data.approval_policy;
  if ('approvalPolicy' in data || 'approval_policy' in data) {
    out.approvalPolicy = asRecord(policy)?.granular ? 'granular' : str(policy)?.trim() || undefined;
  }
  if ('approvalsReviewer' in data || 'approvals_reviewer' in data) {
    out.approvalsReviewer = str(data.approvalsReviewer ?? data.approvals_reviewer)?.trim() || undefined;
  }
  const active = data.activePermissionProfile ?? data.active_permission_profile;
  const profile = data.permissionProfile ?? data.permission_profile;
  const preset = str(asRecord(active)?.id ?? active) ?? str(asRecord(profile)?.id) ?? str(data.permissionPreset);
  const type = str(asRecord(profile)?.type ?? profile);
  // Legacy read-only sandboxes may be recorded as an unnamed, managed
  // profile. Recognize only restricted, read-only lists. Custom write roots
  // must never be presented as the standard workspace preset.
  const fsRules = asRecord(asRecord(profile)?.file_system ?? asRecord(profile)?.fileSystem);
  const entries = fsRules?.entries;
  const readOnly = type === 'managed' && fsRules?.type === 'restricted' &&
    Array.isArray(entries) && entries.length > 0 && entries.every(e => asRecord(e)?.access === 'read');
  const sandbox = sandboxName(data.sandboxPolicy ?? data.sandbox_policy ?? data.sandbox ?? data.sandboxMode);
  const namedMode = preset === ':workspace' ? 'workspace-write'
    : preset === ':read-only' ? 'read-only' : undefined;
  // Native thread_settings_applied can contain a profile *instead* of the
  // legacy sandbox. A managed profile may have arbitrary read/write roots.
  if (sandbox || 'sandboxPolicy' in data || 'sandbox_policy' in data || 'sandbox' in data || 'sandboxMode' in data ||
      'permissionProfile' in data || 'permission_profile' in data || namedMode || preset === 'disabled') {
    out.sandboxMode = sandbox ?? (type === 'disabled' || preset === 'disabled' ? 'danger-full-access'
      : namedMode ?? (readOnly ? 'read-only' : sandboxName(type)));
  }
  if (preset || type || sandbox || 'activePermissionProfile' in data || 'active_permission_profile' in data ||
      'permissionProfile' in data || 'permission_profile' in data || 'permissionPreset' in data) {
    out.permissionPreset = preset?.replace(/^:/, '') || type || sandbox;
  }
  return out;
}

function unrestricted(current: AiCodexApprovalSettings): boolean {
  const mode = sandboxName(current.sandboxMode ?? current.permissionPreset);
  return mode === 'danger-full-access' || mode === 'disabled' || current.sandboxMode === 'full';
}

/** Only send the fields selected by the user. In particular a reviewer change
 * must not replace an existing read-only or custom workspace sandbox. */
export function codexSettingsParams(
  mode: AiCodexApprovalMode, current: AiCodexApprovalSettings,
): Record<string, unknown> {
  // Codex restores the named profile on resume. A bare workspaceWrite
  // sandboxPolicy can silently fall back to :read-only on the next launch.
  const restrict = unrestricted(current) ? { permissions: ':workspace' } : {};
  switch (mode) {
    case 'manual':
    case 'auto':
      return {
        approvalPolicy: 'on-request',
        approvalsReviewer: mode === 'manual' ? 'user' : 'auto_review',
        ...restrict,
      };
    case 'never': return { approvalPolicy: 'never', ...restrict };
    case 'full': return { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } };
    default: throw new Error('Invalid Codex approval mode');
  }
}

export function codexSettingsMatch(mode: AiCodexApprovalMode, current: AiCodexApprovalSettings): boolean {
  switch (mode) {
    case 'manual':
    case 'auto': {
      // Codex accepts guardian_subagent as the older spelling of auto_review.
      const reviewer = current.approvalsReviewer === 'guardian_subagent' ? 'auto_review' : current.approvalsReviewer;
      return current.approvalPolicy === 'on-request' && !unrestricted(current) &&
        reviewer === (mode === 'manual' ? 'user' : 'auto_review');
    }
    case 'never': return current.approvalPolicy === 'never' && !unrestricted(current);
    case 'full': return current.approvalPolicy === 'never' && unrestricted(current);
    default: return false;
  }
}

interface Snapshot {
  id?: string;
  own: boolean;
  skip?: boolean;
  settings: AiCodexApprovalSettings;
}

function applyLine(state: Snapshot, line: string) {
  const record = asRecord(parseJsonLine(line));
  const payload = asRecord(record?.payload);
  if (!record || !payload) return;
  const kind = record.type === 'event_msg' ? payload.type : record.type;
  if (kind === 'session_meta') {
    const id = str(payload.id);
    state.id ??= id;
    state.own = !id || id === state.id;
  } else if (kind !== 'thread_settings_applied' && kind !== 'turn_context') return;
  // A fork can contain a copy of its parent's session_meta and turns. Never
  // resolve history_base or import settings from a different thread.
  const thread = str(payload.thread_id ?? payload.threadId);
  if (thread && state.id ? thread !== state.id : !state.own) return;
  Object.assign(state.settings, codexSettingsOf(payload));
}

const accepts = (prefix: string) =>
  /"type"\s*:\s*"(?:session_meta|turn_context|thread_settings_applied)"/.test(prefix);

/** Scan only newly appended bytes. Skip uninteresting long lines (e.g. an
 * image message) before materializing the UTF-8 text. Leave an incomplete
 * final record for the next read. */
async function scan(file: string, state: Snapshot, start: number, end: number): Promise<number> {
  if (end <= start) return start;
  const stream = fs.createReadStream(file, { start, end: end - 1, highWaterMark: 128 * 1024 });
  let offset = start;
  let partial: Buffer = Buffer.alloc(0);
  let skip = state.skip ?? false;
  for await (const chunk of stream) {
    const bytes = chunk as Buffer;
    let from = 0;
    while (from < bytes.length) {
      const nl = bytes.indexOf(10, from);
      const part = bytes.subarray(from, nl < 0 ? bytes.length : nl);
      if (!skip) {
        const line = partial.length ? Buffer.concat([partial, part]) : part;
        const match = accepts(line.toString('latin1', 0, 512));
        if (nl >= 0) {
          if (match) applyLine(state, line.toString('utf8'));
        } else if (match || line.length < 512) partial = line;
        else skip = true;
      }
      if (nl < 0) break;
      from = nl + 1;
      skip = false;
      partial = Buffer.alloc(0);
    }
    offset += bytes.length;
  }
  state.skip = skip;
  if (!skip && partial.length) {
    if (accepts(partial.toString('latin1', 0, 512))) applyLine(state, partial.toString('utf8'));
    offset -= partial.length;
  }
  return offset;
}

/** Read-only, per-adapter cache. No thread/resume, global config fallback or
 * parent rollout reads. Retain only the compact settings and a byte cursor. */
export class CodexSettingsReader {
  private cache = new Map<string, { stat: fs.Stats; offset: number; state: Snapshot }>();
  private pending = new Map<string, Promise<AiCodexApprovalSettings>>();

  async read(file: string, threadId?: string): Promise<AiCodexApprovalSettings> {
    const id = threadId ?? /([0-9a-f-]{36})\.jsonl(?:\.zst)?$/i.exec(path.basename(file))?.[1];
    const key = file + '\0' + (id ?? '');
    let run = this.pending.get(key);
    if (!run) {
      run = this.load(file, key, id).catch(() => ({})).finally(() => this.pending.delete(key));
      this.pending.set(key, run);
    }
    return { ...await run };
  }

  private async load(file: string, key: string, id?: string): Promise<AiCodexApprovalSettings> {
    const stat = await statOrNull(file);
    if (!stat?.isFile()) { this.cache.delete(key); return {}; }
    const entry = this.cache.get(key);
    const prev = entry && entry.stat.ino === stat.ino && entry.stat.birthtimeMs === stat.birthtimeMs ? entry : undefined;
    if (prev && prev.stat.size === stat.size && prev.stat.mtimeMs === stat.mtimeMs) return prev.state.settings;
    const archived = file.endsWith('.zst');
    const append = prev && !archived && prev.stat.size < stat.size ? prev : undefined;
    const state: Snapshot = append
      ? { ...append.state, settings: { ...append.state.settings } }
      : { id, own: true, settings: {} };
    let offset = 0;
    if (archived) {
      for await (const line of rolloutLines(file, accepts)) if (line) applyLine(state, line);
    } else {
      offset = await scan(file, state, append?.offset ?? 0, stat.size);
    }
    this.cache.delete(key);
    this.cache.set(key, { stat, offset, state });
    if (this.cache.size > 128) this.cache.delete(this.cache.keys().next().value!);
    return state.settings;
  }
}
