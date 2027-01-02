// codex provider adapter.
//
// Data: `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` (one JSONL per thread,
// appended while the thread runs) + `~/.codex/session_index.jsonl` for titles.
//
// Line taxonomy (top-level `type`):
//   session_meta              -> session.meta        (header; subagent spawn info)
//   response_item             -> by payload.type:
//       message               -> developer/system, or legacy user/assistant
//       reasoning             -> reasoning
//       function_call         -> tool.call            (spawn_agent/collab -> subagent.*)
//       function_call_output  -> tool.result / tool.error
//       custom_tool_call      -> tool.call
//       custom_tool_call_output -> tool.result / tool.error
//       web_search_call/tool_search_call -> tool.call; tool_search_output -> tool.result
//       agent_message         -> subagent.progress    (inter-agent message)
//       additional_tools      -> raw
//   event_msg                 -> by payload.type:
//       task_started          -> turn.start
//       task_complete         -> turn.end
//       task_failed           -> turn.end (failed)
//       turn_aborted          -> turn.end (aborted)
//       token_count           -> token.usage
//       thread_settings_applied -> permission.preset (model/approval/sandbox snapshot)
//       item_completed        -> desktop UserMessage/AgentMessage, subagent.progress
//                                (SubAgentActivity/CollabAgentToolCall) or compaction
//   token_usage_record        -> token.usage
//   turn_context              -> session.meta        (per-turn model/permission snapshot)
//   world_state               -> raw
//   compacted                 -> compaction
//   inter_agent_communication_metadata -> raw
//   anything unknown          -> raw (original object preserved on read)
//
// Control (phase 2): the Codex desktop app ships a full CLI
// (`<WindowsApps>/OpenAI.Codex_*/app/resources/codex.exe`). The CLI control path
// (kept as the fallback) is:
//   ai.send      -> `codex exec resume <id> --json <text>`   (stdout is JSONL)
//   ai.queue     -> next-turn FIFO while running, otherwise the normal send path
//   ai.interrupt -> kill the `exec resume` child (whole process tree)
// Each exec JSONL record is classified by `classifyCodexExecRecord()` below and
// forwarded live to the `ai.session` watch topic with a synthetic live seq.
//
// Control (phase 4): the same binary serves Codex's runtime protocol as
// `codex app-server` — a newline-framed JSON-RPC surface (see
// ./codex-appserver.ts). When a probe `initialize` handshake succeeds, the
// adapter holds one long-lived app-server child per agent and drives:
//   ai.send      -> thread/resume + turn/start, or thread/queue/add for another writer
//   ai.steer     -> turn/steer  (expectedTurnId = the live turn)
//   ai.interrupt -> turn/interrupt (taskkill stays the CLI-run fallback)
//   ai.approve   -> answers server->client approval requests
//                   (ExecCommandApproval / ApplyPatchApproval /
//                    item/commandExecution/requestApproval /
//                    item/fileChange/requestApproval / item/permissions/requestApproval)
// Server notifications are classified by `classifyCodexAppServerNotification()`
// and streamed to the same live `ai.session` topic (deltas, items, turns,
// token usage). The adapter's capability probe flips steer/approve on only when
// the handshake + a cheap protocol method succeeds, so unknown/older codex
// binaries degrade to the CLI path instead of lying about capabilities.
import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyQuestionReply, asyncReplyText, codexQuestions, directReply, visibleUserText } from './codex-questions.js';
import { codexApprovalCapabilities, codexApprovalDetails, codexApprovalKind, codexApprovalResponse } from './codex-approvals.js';
import { SummaryCache } from './summary-cache.js';
import { CodexUsageReader, codexUsage } from './codex-usage.js';
import { CodexRateLimits } from './codex-rate-limits.js';
import { CODEX_EFFORTS, CODEX_MODEL_ID, codexModels } from './codex-models.js';
import { renameCodexProject } from './codex-projects.js';
import { desktopApprovals } from './codex-desktop-link.js';
import { CodexSettingsReader, codexSettingsOf, codexSettingsParams, codexSettingsMatch } from './codex-settings.js';
import { plainQueueInput, queuePreviewOf, replaceCaption, type Submission } from './codex-queue.js';
import { applyQueueChange, planQueueChange, queueChanged, queueGroupItems } from './queue-edit.js';
import type {
  AiAnswerArgs,
  AiAnswerData,
  AiPendingQuestion,
  AiApprovalKind,
  AiCodexApprovalSettings,
  AiCodexApprovalAlert,
  AiSetCodexApprovalArgs,
  AiSetCodexApprovalData,
  AiSetModelArgs,
  AiSetModelData,
  AiApproveArgs,
  AiApproveData,
  AiApproveScope,
  AiAttachment,
  AiEvent,
  AiEventKind,
  AiForkArgs,
  AiForkData,
  AiInterruptArgs,
  AiCancelQueuedArgs,
  AiCancelQueuedData,
  AiInterruptData,
  AiLastTurnStatus,
  AiModelOption,
  AiNewArgs,
  AiNewData,
  AiPendingApproval,
  AiProviderCapabilities,
  AiProviderDescriptor,
  AiRateLimitSnapshot,
  AiQueueArgs,
  AiQueueData,
  AiQueuedItem,
  AiUpdateQueueArgs,
  AiUpdateQueueData,
  AiSendArgs,
  AiSendData,
  AiSessionDetail,
  AiSessionStats,
  AiSessionSummary,
  AiSteerArgs,
  AiSteerData,
  AiSubagentNode,
  AiUsage,
} from '@aiomne/protocol';
import { AgentError } from '../errors.js';
import { mapLimit } from '../util.js';
import { FileTail } from './tail.js';
import { CodexTurnTail, codexTurnStatus, decodeRolloutLine, parseRolloutLine, readLocalQueue, readLocalThreads, readQueueCounts, readRolloutRecords,
  rolloutLines, type LocalThread, type QueueSnapshot } from './codex-history.js';
import type { AiFollowHandle, AiFollowHooks, AiLiveEmit, AiNewEmit, AiProviderAdapter, AiSessionQuery } from './types.js';
import { aiControl, CodexCliResolver, nextLiveSeq, spawnCli, type CodexCli } from './control.js';
import { CodexAppServer, CodexAppServerError, type JsonRpcServerRequest, type PendingServerRequest } from './codex-appserver.js';
import {
  HOME,
  addUsage,
  asArray,
  asRecord,
  cleanText,
  compactControl,
  exists,
  firstLine,
  looksLikeToolError,
  makeTool,
  num,
  outputText,
  parseJsonLine,
  readHead,
  sessionStatus,
  statOrNull,
  str,
  textOfBlocks,
  timeOf,
  walkFiles,
} from './util.js';

const PROVIDER = 'codex';
const CODEX_HOME = process.env.CODEX_HOME || path.join(HOME, '.codex');
const SESSIONS_ROOT = path.join(CODEX_HOME, 'sessions');
const ARCHIVED_ROOT = path.join(CODEX_HOME, 'archived_sessions');
const INDEX_FILE = path.join(CODEX_HOME, 'session_index.jsonl');
const FOLLOW_POLL_MS = 700;
const EXEC_LINE_MAX = 4 * 1024 * 1024;
const ACCEPT_JSON = (text: string): boolean => parseJsonLine(text) !== undefined;

interface CodexSpawn {
  id: string;
  name?: string;
  toolCallId?: string;
  depth: number;
  startedAt: number;
}

interface CodexSubagentMeta {
  parentId: string;
  depth: number;
  name?: string;
}

/** Thread hierarchy derived from one `session_meta` payload. */
export interface CodexHierarchy {
  kind: 'main' | 'fork' | 'subagent';
  parentId?: string;
  rootId?: string;
}

/**
 * Classify a Codex thread from its `session_meta` header.
 *
 * Observed shapes (codex 0.17x, "ultra" collab enabled):
 *   main     : thread_source="user",  no parent/fork fields
 *   fork     : thread_source="user",  forked_from_id + parent_thread_id set
 *   subagent : thread_source="subagent",
 *              source.subagent.thread_spawn = { parent_thread_id, depth,
 *              agent_path, agent_nickname, agent_role }
 *              (session_id = root thread id, id = the subagent's thread id)
 */
export function codexThreadHierarchy(meta: {
  id?: string;
  sessionId?: string;
  threadSource?: string;
  parentThreadId?: string;
  forkedFromId?: string;
}): CodexHierarchy {
  const id = meta.id;
  const rootId = meta.sessionId && meta.sessionId !== id ? meta.sessionId : undefined;
  if (meta.threadSource === 'subagent' || meta.threadSource === 'guardian_review') {
    return { kind: 'subagent', ...(meta.parentThreadId ? { parentId: meta.parentThreadId } : {}), ...(rootId ? { rootId } : {}) };
  }
  const parentId = meta.parentThreadId ?? meta.forkedFromId;
  if (parentId) {
    return { kind: 'fork', parentId, ...(rootId ?? parentId ? { rootId: rootId ?? parentId } : {}) };
  }
  return { kind: 'main' };
}


interface CodexState {
  id: string;
  file: string;
  tail: FileTail;
  archiveMtime?: number;
  baseLines: number;
  projectedRoles: Set<string>;
  messageIds: Set<string>;
  parsing: Promise<void> | null;
  meta: Record<string, unknown>;
  metaId: string;
  subagent: CodexSubagentMeta | null;
  /** Root thread id when this rollout is a fork/subagent of another thread. */
  rootId?: string;
  /** `session_meta.thread_source`: user | subagent (older files omit it). */
  threadSource?: string;
  parentThreadId?: string;
  forkedFromId?: string;
  agentPath?: string;
  agentNickname?: string;
  cwd: string;
  createdAt: number;
  updatedAt: number;
  titleFromIndex?: string;
  firstUserText?: string;
  model?: string;
  effort?: string;
  settings: AiCodexApprovalSettings;
  settingsOwner?: string;
  agentPreset?: string;
  events: AiEvent[];
  /** Only the most recent filter is retained. A tail append invalidates it. */
  filtered?: { key: string; events: AiEvent[] };
  /** Bounded cache of archive records to avoid replaying Zstd for raw details. */
  archiveRaw?: Map<number, Buffer>;
  archiveRawBytes?: number;
  /** Byte offsets of raw source lines, so `raw` can be attached lazily. */
  rawOffsets: Map<number, number>;
  toolNames: Map<string, string>;
  turnIds: Map<string, number>;
  questions: Map<string, AiPendingQuestion>;
  nextTurn: number;
  turnsStarted: number;
  openTurn: boolean;
  lastTurnStatus: AiLastTurnStatus;
  lastTurnEndedAt?: number;
  lastMessageAt?: number;
  openTurnId?: string;
  usageSource: 'record' | 'count' | null;
  stats: AiSessionStats;
  spawns: Map<string, CodexSpawn>;
  ledgerSeen: boolean;
}

// A rollout can be touched or recompressed without any conversation activity.
// Keep mtime for heartbeats, but don't promote a settled transcript on a read.
function transcriptActivityAt(state: CodexState): number {
  return state.openTurn ? state.updatedAt : state.lastTurnEndedAt ?? state.lastMessageAt ?? state.updatedAt;
}

interface CodexFileRef {
  file: string;
  id: string;
  updatedAt: number;
  catalog?: LocalThread;
}

/** One app-server server→client approval request waiting for `ai.approve`. */
interface CodexApprovalRequest {
  /** Opaque UI handle. Codex can reuse a wire ID after a reconnect. */
  requestId: string;
  rpc: PendingServerRequest;
  turnId?: string;
  method: string;
  kind: AiApprovalKind;
  sessionId: string;
  params: Record<string, unknown>;
  time: number;
}

/** Control channel kind actually used by one control op (diagnostics). */
const VIA_APP_SERVER = 'codex app-server';

/** Extract the canonical tool text out of a codex tool output value. */
function toolOutputText(output: unknown): string {
  if (typeof output === 'string') return output;
  const parts: string[] = [];
  for (const item of asArray(output)) {
    const rec = asRecord(item);
    if (!rec) continue;
    if (typeof rec.text === 'string') parts.push(rec.text);
    else if (typeof rec.output === 'string') parts.push(rec.output);
    else if (rec.type === 'encrypted_content') parts.push('[encrypted tool output]');
  }
  return parts.join('\n');
}

interface PendingWrite {
  pendingId: string;
  args: AiSendArgs;
  at: number;
  emit: AiLiveEmit;
  /** The linked desktop accepted unsubscribe, not necessarily unloaded yet. */
  handoff?: true;
}

interface QueuedTurn extends Pick<AiQueueArgs, 'text' | 'attachments' | 'model' | 'effort'> {
  id: string;
  time: number;
  emit: AiLiveEmit;
}

interface NativeMessage {
  id: string;
  images?: number;
  text: string;
  time: number;
  emit: AiLiveEmit;
}

function writerConflict(error: unknown): boolean {
  return error instanceof CodexAppServerError && !error.timeout && /already has an active writer/i.test(error.message);
}

function queueMethodMissing(error: unknown): boolean {
  return error instanceof CodexAppServerError && !error.timeout &&
    (error.code === -32601 || (error.code === -32600 && /unknown variant|unknown method|method not found/i.test(error.message)));
}

export class CodexAdapter implements AiProviderAdapter {
  readonly id = PROVIDER;
  readonly label = 'Codex';
  readonly kind = 'local-file' as const;

  private readonly cliResolver = new CodexCliResolver();
  private readonly invalidatedRuntimes = new WeakSet<CodexAppServer>();
  private readonly usageReader = new CodexUsageReader();
  private readonly rateLimits = new CodexRateLimits();
  private readonly turnTail = new CodexTurnTail();
  /** A sidebar scan and a simultaneous open can share a single per-file refresh. */
  private readonly refreshedTurns = new WeakMap<CodexFileRef, Promise<void>>();
  private readonly settingsReader = new CodexSettingsReader();
  private readonly reviewers = new Map<string, { file: string; reviewer: string }>();
  private warmingReviewers?: Promise<void[]>;
  private readonly liveSettings = new Map<string, AiCodexApprovalSettings>();
  private readonly awaitingSettings = new Map<string, (raw?: unknown) => void>();
  private readonly waitingApproval = new Set<string>();
  private states = new Map<string, CodexState>();
  private fileIds = new Map<string, { id: string; mtimeMs: number; updatedAt: number }>();
  private physicalRollouts = new Map<string, string>();
  private hasCatalog = false;
  private discoverCache: { at: number; files: CodexFileRef[] } | null = null;
  private discovering: Promise<CodexFileRef[]> | null = null;
  private indexCache: { at: number; names: Map<string, string> } | null = null;

  /** Long-lived app-server control channel (lazy start, one per adapter/agent). */
  private appServer: CodexAppServer | null = null;
  /** Probe outcome for the app-server handshake (capabilities gate on it). */
  private appServerState: 'unknown' | 'probing' | 'ready' | 'unsupported' = 'unknown';
  private appServerProbe: Promise<CodexAppServer | null> | null = null;
  private modelRead?: Promise<AiModelOption[]>;
  private appServerError: string | undefined;
  /** `thread/resume` cache for the current app-server connection generation. */
  private appServerResumed = new Set<string>();
  private appServerResumedGeneration = -1;
  private readonly writerTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly releasingWriters = new Map<string, Promise<void>>();
  private readonly interruptedWriters = new Set<string>();
  private handoffTimer?: ReturnType<typeof setTimeout>;
  /** Active turn id per session (from `turn/start` responses + `turn/started`). */
  private activeTurns = new Map<string, string>();
  // Only live spawn notifications from this exact runtime establish ownership.
  // A fork, a history row or an arbitrary sibling is never a cancellation target.
  private readonly spawned = new Map<string, { parent: string; parentTurn: string; childTurn?: string }>();
  // Register before the RPC: notification and response can arrive in either order.
  private readonly stopping = new Map<string, {
    turnId: string;
    done?: 'interrupted' | 'completed' | 'failed';
    notify: () => void;
  }>();
  /** Terminal notifications seen while each thread's turn/start request is pending. */
  private endedDuringStart = new Map<string, Set<string>>();
  /** FIFO for turns already running in this agent. */
  private queuedTurns = new Map<string, QueuedTurn[]>();
  private steering = new Set<string>();
  /** Native submissions belong to Codex. Track them for display, never replay them. */
  private nativeQueues = new Map<string, NativeMessage[]>();
  /** Observed desktop submissions are display-only. Never adopt them as writes. */
  private observedQueues = new Map<string, QueueSnapshot>();
  private queueReads = new Map<string, Promise<void>>();
  /** A delivery poll is not a competing send. Only its own thread waits for it. */
  private readonly nativePolls = new Map<string, Promise<void>>();
  /** Keep a single revocable message while a writer is being released. */
  private pendingWrites = new Map<string, PendingWrite>();
  /** Serialize send, retry, cancel and transfer decisions for one thread. */
  private sending = new Set<string>();
  private pendingTimer: NodeJS.Timeout | undefined;
  private drainingPending = false;
  /** Pending retire of the idle control app-server (releases thread writer locks). */
  private appServerRetireTimer: ReturnType<typeof setTimeout> | undefined;
  /** Last successful control request, so a retire never races a fresh op. */
  private lastControlAt = 0;
  /** Earliest time a failed app-server probe may be retried. */
  private appServerRetryAt = 0;
  /** Live `ai.session` sinks registered by control ops, so later notifications
   *  for the same thread (steer output, approvals, turn end) keep streaming. */
  private sessionEmits = new Map<string, AiLiveEmit>();
  /** Pending approval requests keyed by one-use UI handle. */
  private approvalRequests = new Map<string, CodexApprovalRequest>();
  /** Bind the public handle to this exact RPC, even when a new helper reuses raw id 0. */
  private inputs = new Map<string, { id: string; itemId: string; rpc: PendingServerRequest; request: AiPendingQuestion }>();
  private answering = new Set<string>();
  private resolvedInputs = new Set<string>();
  private disposed = false;

  /** Resolved Codex CLI (cached) or null when no control channel exists. */
  cli(): CodexCli | null {
    return this.cliResolver.current();
  }

  async ensureCapabilities(): Promise<void> {
    if (!this.appServerReady() && !this.cli()) await this.cliResolver.resolveAsync();
  }

  /** True when the app-server handshake succeeded and the child is alive. */
  private appServerReady(): boolean {
    return this.appServerState === 'ready' && this.appServer !== null && this.appServer.ready;
  }

  /**
   * Observation is file-based and always available. Control has two channels:
   * - the long-lived `codex app-server` child (turn/start, turn/steer,
   *   turn/interrupt, approval answers) — only once the probe handshake passed;
   * - the CLI fallback (`codex exec resume`) when it did not.
   * steer/approve exist only on the app-server channel, so they are advertised
   * as false until `describe()`/a control op has run the probe.
   */
  get capabilities(): AiProviderCapabilities {
    const hasCli = this.cli() !== null;
    const appServer = this.appServerReady();
    return {
      read: true,
      watch: true,
      create: appServer || hasCli,
      manage: appServer,
      fork: appServer,
      attach: appServer,
      queueAttachments: appServer,
      queueModelSwitch: appServer,
      resumeCodexQueue: appServer,
      modelSwitch: appServer,
      sessionModelSwitch: appServer,
      createModelSwitch: appServer,
      send: appServer || hasCli,
      queue: appServer || hasCli,
      steer: appServer,
      interrupt: appServer || hasCli,
      approve: appServer || desktopApprovals.connected,
    };
  }

  roots(): string[] {
    return [SESSIONS_ROOT, INDEX_FILE];
  }

  /* --------------------------------------------------------------- discovery */

  private async threadNames(): Promise<Map<string, string>> {
    if (this.indexCache && Date.now() - this.indexCache.at < 5000) return this.indexCache.names;
    const names = new Map<string, string>();
    const st = await statOrNull(INDEX_FILE);
    if (st) {
      const text = await readHead(INDEX_FILE, Math.min(st.size, 16 * 1024 * 1024));
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        const rec = asRecord(parseJsonLine(line));
        const id = str(rec?.id);
        const name = str(rec?.thread_name);
        if (id && name) names.set(id, name);
      }
    }
    this.indexCache = { at: Date.now(), names };
    return names;
  }

  private refreshTurn(ref: CodexFileRef): Promise<void> {
    if (ref.catalog?.projectedBytes === undefined) return Promise.resolve();
    let refresh = this.refreshedTurns.get(ref);
    if (!refresh) {
      refresh = this.turnTail.refresh(ref.file, ref.catalog);
      this.refreshedTurns.set(ref, refresh);
    }
    return refresh;
  }

  private async discover(force = false, filesOnly = false): Promise<CodexFileRef[]> {
    const refs = await this.discoverFiles(force);
    // Conversation reads verify just their own leaf. A cold sidebar refresh
    // may still be checking hundreds of other archives at this point.
    if (!filesOnly) await mapLimit(refs.filter(ref => ref.catalog?.projectedBytes !== undefined), 3,
      ref => this.refreshTurn(ref));
    return refs;
  }

  private async discoverFiles(force: boolean): Promise<CodexFileRef[]> {
    if (!force && this.discoverCache && Date.now() - this.discoverCache.at < 1500) return this.discoverCache.files;
    if (this.discovering) return this.discovering;
    this.discovering = this.scanRollouts().finally(() => { this.discovering = null; });
    return this.discovering;
  }

  private async scanRollouts(): Promise<CodexFileRef[]> {
    const isRollout = (file: string) => /\.jsonl(?:\.zst)?$/.test(file);
    const [files, archivedFiles] = await Promise.all([
      walkFiles(SESSIONS_ROOT, isRollout, 8), walkFiles(ARCHIVED_ROOT, isRollout, 8),
    ]);
    const archives = new Set(archivedFiles);
    files.push(...archives);
    // When Codex resumes an archived file, prefer its newly writable copy.
    files.sort((a, b) => Number(archives.has(a)) - Number(archives.has(b)) ||
      Number(a.endsWith('.zst')) - Number(b.endsWith('.zst')));
    const catalog = readLocalThreads(CODEX_HOME);
    this.hasCatalog = catalog.size > 0;
    const byName = new Map([...catalog.values()].filter((r) => r.basename).map((r) => [r.basename, r]));
    const basenames = new Set(files.map((file) => path.basename(file).replace(/\.zst$/, '')));
    const physical = new Map<string, string>();
    const refs: CodexFileRef[] = [];
    const seen = new Set<string>();
    for (const file of files) {
      const basename = path.basename(file).replace(/\.zst$/, '');
      const fileId = /([0-9a-f-]{36})\.jsonl$/i.exec(basename)?.[1];
      if (fileId && !physical.has(fileId)) physical.set(fileId, file);
      const row = byName.get(basename) ?? (fileId ? catalog.get(fileId) : undefined);
      if (row) {
        // A paginated continuation may also leave its base file on disk.
        // The catalogue chooses the current leaf, even if the file id changed.
        if ((row.basename && row.basename !== basename && basenames.has(row.basename)) || seen.has(row.id)) continue;
        seen.add(row.id);
        refs.push({ file, id: row.id, updatedAt: row.updatedAt || (await statOrNull(file))?.mtimeMs || 0,
          catalog: archives.has(file) ? { ...row, archived: true } : row });
        continue;
      }
      const st = await statOrNull(file);
      if (!st) continue;
      let cached = this.fileIds.get(file);
      if (!cached || Math.round(cached.mtimeMs) !== Math.round(st.mtimeMs)) {
        let firstLine = '';
        if (file.endsWith('.zst')) {
          try {
            for await (const line of rolloutLines(file)) { firstLine = line; break; }
          } catch { continue; }
        } else {
          firstLine = (await readHead(file, 256 * 1024)).split('\n', 1)[0] ?? '';
        }
        const meta = asRecord(parseJsonLine(firstLine));
        const payload = asRecord(meta?.payload);
        let id = str(payload?.id) ?? str(payload?.session_id);
        if (!id) id = /"id"\s*:\s*"([0-9a-f-]{36})"/.exec(firstLine)?.[1];
        if (!id) continue;
        cached = { id, mtimeMs: st.mtimeMs, updatedAt: st.mtimeMs };
        this.fileIds.set(file, cached);
      }
      const preferred = catalog.get(cached.id)?.basename;
      if (preferred && preferred !== basename && basenames.has(preferred)) continue;
      if (seen.has(cached.id)) continue; // one transcript per thread id
      seen.add(cached.id);
      refs.push({ file, id: cached.id, updatedAt: st.mtimeMs, catalog: catalog.get(cached.id) });
    }
    this.physicalRollouts = physical;
    refs.sort((a, b) => b.updatedAt - a.updatedAt);
    this.discoverCache = { at: Date.now(), files: refs };
    return refs;
  }

  async describe(): Promise<AiProviderDescriptor> {
    // Probe the app-server handshake once, so steer/approve are only advertised
    // when Codex's runtime protocol is actually available on this binary.
    const appServer = await this.ensureAppServer();
    const files = await this.discover();
    const available = files.length > 0 || await exists(SESSIONS_ROOT);
    const hasCli = this.cli() !== null;
    const descriptor: AiProviderDescriptor = {
      id: PROVIDER,
      label: this.label,
      kind: this.kind,
      capabilities: this.capabilities,
      status: available ? 'available' : 'unavailable',
      count: files.length,
      roots: this.roots(),
    };
    let error: string | undefined;
    if (!available) error = 'no codex transcripts found (~/.codex/sessions)';
    else if (!appServer && !hasCli) {
      error = 'read-only: Codex CLI not found — set AIOMNE_CODEX_BIN or install the Codex desktop app for send/queue/interrupt';
    } else if (!appServer) {
      error = `steer/approve unavailable (${this.appServerError ?? 'codex app-server handshake failed'}) — control falls back to the CLI for send/queue/interrupt`;
    }
    if (error !== undefined) descriptor.error = error;
    return descriptor;
  }

  /* --------------------------------------------------------------- parsing */

  private async stateFor(ref: CodexFileRef): Promise<CodexState> {
    // Check the map after the stat so concurrent detail/watch requests share
    // one parser even on the very first read of a large compressed rollout.
    const st = await statOrNull(ref.file);
    let state = this.states.get(ref.id);
    if (!state || state.file !== ref.file || (!state.parsing && (
      (state.archiveMtime !== undefined && st?.mtimeMs !== state.archiveMtime) ||
      (state.tail.lastSize > 0 && st?.size === state.tail.lastSize && state.tail.lastMtimeMs !== st.mtimeMs)
    ))) {
      state = {
        id: ref.id,
        file: ref.file,
        tail: new FileTail(ref.file, ACCEPT_JSON, decodeRolloutLine),
        baseLines: 0,
        projectedRoles: new Set(),
        messageIds: new Set(),
        parsing: null,
        meta: {},
        metaId: ref.id,
        settings: {},
        subagent: null,
        cwd: '',
        createdAt: st ? st.birthtimeMs || st.mtimeMs : 0,
        updatedAt: st ? st.mtimeMs : 0,
        titleFromIndex: undefined,
        events: [],
        rawOffsets: new Map(),
        toolNames: new Map(),
        turnIds: new Map(),
        questions: new Map(),
        nextTurn: 0,
        turnsStarted: 0,
        openTurn: false,
        lastTurnStatus: 'unknown',
        usageSource: null,
        stats: { turns: 0, steps: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
        spawns: new Map(),
        ledgerSeen: false,
      };
    }
    // Keep a bounded set of recent detail reads. An existing watcher retains
    // its own reference even when another session takes this cache slot.
    this.states.delete(ref.id);
    this.states.set(ref.id, state);
    if (this.states.size > 8) {
      for (const [id, entry] of this.states) {
        if (!entry.parsing && id !== ref.id) { this.states.delete(id); break; }
      }
    }
    return state;
  }

  private async ensureParsed(state: CodexState): Promise<void> {
    if (state.parsing) return state.parsing;
    state.parsing = this.parse(state).finally(() => {
      state.parsing = null;
    });
    return state.parsing;
  }

  /** A compressed parent may supply the first N events of a paginated
   * continuation. Match by the physical file id, never a path from the log. */
  private async readHistoryBase(state: CodexState, raw: unknown): Promise<void> {
    const payload = asRecord(asRecord(raw)?.payload);
    const base = asRecord(payload?.history_base);
    const count = num(base?.end_ordinal_exclusive);
    const file = this.physicalRollouts.get(str(base?.thread_id) ?? '');
    if (!file || file === state.file || !count || count <= 0 || !Number.isSafeInteger(count)) return;
    let line = 0;
    for await (const text of rolloutLines(file)) {
      const event = this.classify(state, parseRolloutLine(text), line, -1, text);
      event.rawRef = { file, line };
      if (event.kind === 'raw') rememberArchiveLine(state, line, text);
      state.events.push(event);
      if (++line >= count) break;
    }
    state.baseLines = line;
    state.settings = {};
    state.settingsOwner = undefined;
    // Inherited messages are useful history, but a fork cannot answer its parent's tools.
    state.questions.clear();
  }

  private appendLine(state: CodexState, raw: unknown, text: string, line: number, offset: number): void {
    const event = this.classify(state, raw, state.baseLines + line, offset, text);
    if (event.time && (event.kind === 'message.user' || event.kind === 'message.assistant')) {
      state.lastMessageAt = event.time;
    }
    // A continuation can contain a prompt before its first turn marker.
    if (event.kind === 'message.user' && !state.openTurn) {
      state.lastTurnStatus = 'unknown';
      state.lastTurnEndedAt = undefined;
    }
    if (state.baseLines && event.rawRef) event.rawRef.line = line;
    state.filtered = undefined;
    if (offset === -1 && event.kind === 'raw') rememberArchiveLine(state, event.seq, text);
    state.events.push(event);
  }

  private async parse(state: CodexState): Promise<void> {
    if (state.file.endsWith('.zst')) {
      const st = await statOrNull(state.file);
      if (!st || state.archiveMtime === st.mtimeMs) return;
      let line = 0;
      try {
        for await (const text of rolloutLines(state.file)) {
          const raw = parseRolloutLine(text);
          if (line === 0) await this.readHistoryBase(state, raw);
          if (text.trim()) this.appendLine(state, raw, text, line, -1);
          line++;
        }
        state.archiveMtime = state.updatedAt = st.mtimeMs;
      } catch (error) {
        this.states.delete(state.id);
        throw error;
      }
      return;
    }
    for (;;) {
      const read = await state.tail.readNew(4 * 1024 * 1024);
      if (read.reset && state.events.length) {
        // Transcript replaced/truncated: rebuild all derived state from scratch.
        state.events = [];
        state.filtered = undefined;
        state.archiveRaw = undefined;
        state.archiveRawBytes = 0;
        state.projectedRoles.clear();
        state.messageIds.clear();
        state.firstUserText = undefined;
        state.baseLines = 0;
        state.meta = {};
        state.settings = {};
        state.settingsOwner = undefined;
        state.rawOffsets.clear();
        state.toolNames.clear();
        state.turnIds.clear();
        state.questions.clear();
        state.openTurnId = undefined;
        state.nextTurn = 0;
        state.turnsStarted = 0;
        state.openTurn = false;
        state.lastTurnStatus = 'unknown';
        state.lastTurnEndedAt = undefined;
        state.lastMessageAt = undefined;
        state.usageSource = null;
        state.stats = { turns: 0, steps: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
        state.spawns.clear();
      }
      for (const line of read.lines) {
        const obj = parseJsonLine(line.text);
        if (line.line === 0) await this.readHistoryBase(state, obj);
        this.appendLine(state, obj, line.text, line.line, line.offset);
      }
      if (!read.more) break;
    }
    const st = await statOrNull(state.file);
    if (st) state.updatedAt = st.mtimeMs;
  }

  /* ---------------------------------------------------------- classification */

  private turnFor(state: CodexState, turnId: string | undefined): number | undefined {
    if (!turnId) return undefined;
    let n = state.turnIds.get(turnId);
    if (n === undefined) {
      n = ++state.nextTurn;
      state.turnIds.set(turnId, n);
    }
    return n;
  }

  private base(state: CodexState, line: number, time: number): AiEvent {
    return { seq: line, time, kind: 'raw', rawRef: { file: state.file, line } };
  }

  /** Classify exactly one transcript line into exactly one AiEvent. */
  private classify(state: CodexState, raw: unknown, line: number, offset: number, text: string): AiEvent {
    if (raw === undefined) {
      return {
        seq: line,
        time: 0,
        kind: 'error',
        text: `malformed JSONL record: ${text.slice(0, 200)}`,
        raw: text,
        rawRef: { file: state.file, line },
      };
    }
    const obj = asRecord(raw);
    if (!obj) {
      const ev = this.base(state, line, 0);
      ev.raw = raw;
      state.rawOffsets.set(line, offset);
      return ev;
    }
    const type = str(obj.type) ?? 'unknown';
    const payload = asRecord(obj.payload) ?? {};
    if (type === 'session_meta') state.settingsOwner = str(payload.id) ?? state.id;
    if (type === 'session_meta' || type === 'turn_context' || (type === 'event_msg' && payload.type === 'thread_settings_applied')) {
      const owner = str(payload.thread_id) ?? state.settingsOwner ?? state.id;
      if (owner === state.id) Object.assign(state.settings, codexSettingsOf(payload));
    }
    const time = timeOf(obj.timestamp);
    const ev = this.base(state, line, time);
    const markRaw = (event: AiEvent): AiEvent => {
      // `raw` is attached lazily from the source line when a page is served, so
      // the in-memory cache of (potentially hundreds of) transcripts stays small.
      state.rawOffsets.set(line, offset);
      return event;
    };

    switch (type) {
      case 'session_meta':
        return this.classifySessionMeta(state, ev, payload);
      case 'response_item':
        return this.classifyResponseItem(state, ev, payload, markRaw);
      case 'event_msg':
        return this.classifyEventMsg(state, ev, payload, markRaw);
      case 'token_usage_record': {
        const usage = codexUsage(asRecord(payload.usage) ?? {});
        ev.kind = 'token.usage';
        ev.usage = usage;
        ev.turn = this.turnFor(state, str(payload.turn_id));
        ev.control = compactControl({ responseId: str(payload.response_id), rootTurnId: str(payload.root_turn_id) });
        if (state.usageSource !== 'record') {
          // Switch accounting source; older token_count totals must not double count.
          state.stats.inputTokens = 0;
          state.stats.outputTokens = 0;
          state.stats.cachedTokens = 0;
          state.usageSource = 'record';
        }
        addUsage(state.stats, usage);
        return ev;
      }
      case 'turn_context':
        return this.classifyTurnContext(state, ev, payload);
      case 'compacted': {
        ev.kind = 'compaction';
        const message = str(payload.message);
        if (message) ev.text = message;
        ev.control = compactControl({ full: payload.full });
        return ev;
      }
      case 'world_state':
      case 'inter_agent_communication_metadata':
      default:
        return markRaw(ev);
    }
  }

  private classifySessionMeta(state: CodexState, ev: AiEvent, payload: Record<string, unknown>): AiEvent {
    ev.kind = 'session.meta';
    const id = str(payload.id) ?? str(payload.session_id);
    const spawn = asRecord(asRecord(asRecord(payload.source)?.subagent)?.thread_spawn);
    const isSubagent = payload.thread_source === 'subagent' || payload.thread_source === 'guardian_review' || Boolean(spawn);
    // Hierarchy fields: keep the raw header values so summaries can nest threads
    // (codex "ultra" spawns one rollout per collab agent, all pointing at their parent).
    state.threadSource ??= str(payload.thread_source) ?? (spawn ? 'subagent' : undefined);
    state.parentThreadId ??= str(payload.parent_thread_id) ?? str(spawn?.parent_thread_id);
    state.forkedFromId ??= str(payload.forked_from_id);
    state.agentPath ??= str(spawn?.agent_path) ?? str(payload.agent_path);
    state.agentNickname ??= str(spawn?.agent_nickname) ?? str(payload.agent_nickname);
    const sessionId = str(payload.session_id);
    if (sessionId && sessionId !== (id ?? state.id)) state.rootId ??= sessionId;
    if (isSubagent && !state.subagent) {
      const parentId = str(spawn?.parent_thread_id) ?? str(payload.parent_thread_id) ?? str(payload.forked_from_id);
      state.subagent = {
        parentId: parentId ?? '',
        depth: num(spawn?.depth) ?? 1,
        name: state.agentPath ?? state.agentNickname ?? str(payload.thread_name),
      };
    }
    if (!state.metaId || Object.keys(state.meta).length === 0 || payload.history_base) {
      state.meta = payload;
      state.metaId = id ?? state.id;
      state.cwd = str(payload.cwd) ?? state.cwd;
      const created = timeOf(payload.timestamp) || timeOf(payload.created_at);
      if (created) state.createdAt = created;
    }
    ev.control = compactControl({
      id,
      sessionId: str(payload.session_id),
      cwd: str(payload.cwd),
      modelProvider: str(payload.model_provider),
      originator: str(payload.originator),
      cliVersion: str(payload.cli_version),
      source: str(payload.source) ?? (asRecord(payload.source) ? JSON.stringify(payload.source).slice(0, 200) : undefined),
      threadSource: str(payload.thread_source),
      parentThreadId: str(payload.parent_thread_id) ?? str(spawn?.parent_thread_id),
      forkedFromId: str(payload.forked_from_id),
      agentPath: str(payload.agent_path),
      agentNickname: str(payload.agent_nickname),
      delegationDepth: isSubagent ? (num(spawn?.depth) ?? 1) : 0,
      historyMode: str(payload.history_mode),
      contextWindow: num(payload.context_window),
      title: str(payload.thread_name),
    });
    if (state.subagent) {
      ev.subagent = {
        id: state.id,
        name: state.subagent.name,
        parentId: state.subagent.parentId || undefined,
        depth: state.subagent.depth,
        status: 'started',
      };
    }
    return ev;
  }

  private classifyResponseItem(
    state: CodexState,
    ev: AiEvent,
    payload: Record<string, unknown>,
    markRaw: (event: AiEvent) => AiEvent,
  ): AiEvent {
    const ptype = str(payload.type) ?? 'unknown';
    switch (ptype) {
      case 'message': {
        const role = str(payload.role) ?? '';
        // Paginated rollouts contain both model input/output and the desktop
        // message projection. Only the latter distinguishes a real prompt from
        // environment, worktree and instruction blocks injected as "user".
        if ((role === 'user' || role === 'assistant') &&
          (state.meta.history_mode === 'paginated' || state.projectedRoles.has(role))) return markRaw(ev);
        const kindByRole: Record<string, AiEventKind> = {
          user: 'message.user',
          assistant: 'message.assistant',
          developer: 'message.developer',
          system: 'message.system',
        };
        const kind = kindByRole[role];
        if (!kind) return markRaw(ev);
        ev.kind = kind;
        ev.role = role as AiEvent['role'];
        const parts = asArray(payload.content);
        const text = parts
          .map((part) => {
            const rec = asRecord(part);
            if (!rec) return '';
            if (rec.type === 'encrypted_content') return '[encrypted content]';
            if (rec.type === 'input_image') return '[image]';
            return str(rec.text) ?? (typeof rec.text === 'string' ? rec.text : '');
          })
          .filter(Boolean)
          .join('\n');
        if (role === 'user' && injectedContext(text)) {
          ev.kind = 'message.system';
          ev.role = 'system';
        }
        if (ev.kind === 'message.user') applyQuestionReply(state.questions, text);
        if (text) ev.text = ev.kind === 'message.user' ? visibleUserText(text) : text;
        const images = parts.filter((p) => asRecord(p)?.type === 'input_image').length;
        if (images) ev.control = { images };
        if (ev.kind === 'message.user' && !state.firstUserText) {
          const cleaned = cleanText(ev.text ?? '');
          if (cleaned) state.firstUserText = cleaned;
        }
        if (role === 'user' || role === 'assistant') markRaw(ev);
        return ev;
      }
      case 'reasoning': {
        ev.kind = 'reasoning';
        ev.role = 'reasoning';
        const summary = Array.isArray(payload.summary) ? payload.summary : [];
        const content = Array.isArray(payload.content) ? payload.content : [];
        const parts: string[] = [];
        for (const part of [...summary, ...content]) {
          const rec = asRecord(part);
          if (!rec) continue;
          const t = str(rec.text) ?? str(rec.summary_text) ?? str(rec.reasoning_text);
          if (t) parts.push(t);
        }
        if (parts.length) ev.text = parts.join('\n');
        if (!parts.length && payload.encrypted_content) ev.control = { encrypted: true };
        return ev;
      }
      case 'function_call':
      case 'custom_tool_call': {
        const name = str(payload.name) ?? 'unknown';
        const callId = str(payload.call_id) ?? str(payload.id);
        const isCustom = ptype === 'custom_tool_call';
        let input: unknown = payload.arguments ?? payload.input;
        if (!isCustom && typeof payload.arguments === 'string') {
          const parsed = parseJsonLine(payload.arguments);
          if (parsed !== undefined) input = parsed;
        }
        if (name === 'request_user_input' && callId) {
          const questions = codexQuestions(asRecord(input)?.questions);
          if (questions.length) state.questions.set(callId, {
            requestId: 'desktop:' + callId, turnId: state.openTurnId, time: ev.time, mode: 'desktop', questions,
          });
        }
        awaitSpawn(state, name, callId, input, ev.time);
        if (name === 'spawn_agent' || name === 'followup_task' || name === 'send_message') {
          return this.classifyCollabCall(state, ev, name, callId, input);
        }
        ev.kind = 'tool.call';
        ev.tool = makeTool({ name, id: callId, input, status: str(payload.status) });
        if (callId) state.toolNames.set(callId, name);
        state.stats.toolCalls += 1;
        return ev;
      }
      case 'function_call_output':
      case 'custom_tool_call_output': {
        const callId = str(payload.call_id) ?? str(payload.id);
        const prompt = callId ? state.questions.get(callId) : undefined;
        const name = (callId ? state.toolNames.get(callId) : undefined) ?? str(payload.name) ?? 'unknown';
        const sensitive = name === 'request_user_input' && (!prompt || prompt.questions.some((q) => q.isSecret));
        const output = sensitive ? '[已隐藏私密回答]' : toolOutputText(payload.output);
        if (callId && prompt?.mode === 'desktop') {
          state.questions.delete(callId);
          const answers = asRecord(asRecord(parseJsonLine(output))?.answers);
          if (answers || sensitive) {
            const replies = prompt.questions.map((q) => ({
              question: q.question,
              answer: sensitive ? output : asArray(asRecord(answers?.[q.id])?.answers).filter((s) => typeof s === 'string').join('、'),
            })).filter((r) => r.answer);
            if (replies.length) ev.control = { questionReplies: replies };
          }
        }
        ev.kind = looksLikeToolError(output) ? 'tool.error' : 'tool.result';
        const status = ev.kind === 'tool.error' ? 'error' : 'ok';
        ev.tool = makeTool({ name, id: callId, output, status });
        ev.text = output;
        return ev;
      }
      case 'web_search_call': {
        ev.kind = 'tool.call';
        ev.tool = makeTool({ name: 'web_search', id: str(payload.id), input: payload.action, status: str(payload.status) });
        state.stats.toolCalls += 1;
        return ev;
      }
      case 'tool_search_call': {
        ev.kind = 'tool.call';
        ev.tool = makeTool({ name: 'tool_search', id: str(payload.call_id), input: payload.arguments, status: str(payload.status) });
        state.stats.toolCalls += 1;
        return ev;
      }
      case 'tool_search_output': {
        const tools = asArray(payload.tools).map((t) => str(asRecord(t)?.name)).filter(Boolean) as string[];
        ev.kind = 'tool.result';
        ev.tool = makeTool({ name: 'tool_search', id: str(payload.call_id), output: `tools: ${tools.join(', ')}`, status: str(payload.status) });
        ev.text = `tools: ${tools.join(', ')}`;
        return ev;
      }
      case 'agent_message': {
        ev.kind = 'subagent.progress';
        const author = str(payload.author) ?? 'agent';
        const recipient = str(payload.recipient);
        ev.subagent = { id: author, name: author.replace(/^\/root\/?/, '') || author, parentId: recipient, status: 'messaging' };
        const body = asArray(payload.content)
          .map((part) => {
            const rec = asRecord(part);
            if (!rec) return '';
            if (rec.type === 'encrypted_content') return '[encrypted]';
            return str(rec.text) ?? '';
          })
          .filter(Boolean)
          .join('\n');
        const carried = body.replace(/^Message Type:[^\n]*\n(?:Task name:[^\n]*\n)?(?:Sender:[^\n]*\n)?(?:Payload:\n)?/i, '');
        if (carried) ev.text = carried;
        ev.control = compactControl({ author, recipient, messageType: /Message Type:\s*(\S+)/.exec(body)?.[1] });
        return ev;
      }
      default:
        return markRaw(ev);
    }
  }

  private classifyCollabCall(
    state: CodexState,
    ev: AiEvent,
    name: string,
    callId: string | undefined,
    input: unknown,
  ): AiEvent {
    const args = asRecord(typeof input === 'string' ? parseJsonLine(input) : input) ?? {};
    const target = str(args.task_name) ?? str(args.target) ?? str(args.agent_id);
    if (name === 'spawn_agent') {
      ev.kind = 'subagent.start';
      ev.subagent = {
        id: target ?? callId ?? 'agent',
        name: target,
        parentId: state.id,
        depth: (state.subagent?.depth ?? 0) + 1,
        status: 'started',
      };
      ev.control = compactControl({ toolCallId: callId, target });
      return ev;
    }
    ev.kind = 'subagent.progress';
    ev.subagent = { id: target ?? callId ?? 'agent', name: target, parentId: state.id, status: name };
    ev.control = compactControl({ toolCallId: callId, tool: name, target });
    return ev;
  }

  private classifyEventMsg(
    state: CodexState,
    ev: AiEvent,
    payload: Record<string, unknown>,
    markRaw: (event: AiEvent) => AiEvent,
  ): AiEvent {
    const ptype = str(payload.type) ?? 'unknown';
    switch (ptype) {
      case 'task_started':
        if (!state.openTurn || state.openTurnId !== str(payload.turn_id)) state.questions.clear();
        ev.kind = 'turn.start';
        ev.turn = this.turnFor(state, str(payload.turn_id));
        state.turnsStarted += 1;
        state.stats.turns += 1;
        state.openTurn = true;
        state.lastTurnStatus = 'inProgress';
        state.lastTurnEndedAt = undefined;
        state.openTurnId = str(payload.turn_id);
        ev.control = compactControl({
          turnId: str(payload.turn_id),
          collaborationMode: str(payload.collaboration_mode_kind),
          modelContextWindow: num(payload.model_context_window),
        });
        return ev;
      case 'task_complete':
      case 'task_failed':
        for (const [key, q] of state.questions) if (q.mode === 'desktop') state.questions.delete(key);
        ev.kind = 'turn.end';
        ev.turn = this.turnFor(state, str(payload.turn_id));
        state.openTurn = false;
        state.lastTurnStatus = ptype === 'task_failed' ? 'failed'
          : payload.status === undefined ? 'completed' : codexTurnStatus(payload.status);
        state.lastTurnEndedAt = timeOf(payload.completed_at) || ev.time || undefined;
        ev.control = compactControl({
          turnId: str(payload.turn_id),
          status: state.lastTurnStatus,
          completedAt: state.lastTurnEndedAt,
          durationMs: num(payload.duration_ms),
        });
        return ev;
      case 'turn_aborted':
        state.questions.clear();
        ev.kind = 'turn.end';
        ev.turn = this.turnFor(state, str(payload.turn_id));
        state.openTurn = false;
        state.lastTurnStatus = 'interrupted';
        state.lastTurnEndedAt = timeOf(payload.completed_at) || ev.time || undefined;
        ev.control = compactControl({
          turnId: str(payload.turn_id),
          aborted: true,
          completedAt: state.lastTurnEndedAt,
          reason: str(payload.reason),
          durationMs: num(payload.duration_ms),
        });
        return ev;
      case 'token_count': {
        const info = asRecord(payload.info) ?? {};
        const last = asRecord(info.last_token_usage);
        const usage = codexUsage(last ?? {});
        ev.kind = 'token.usage';
        ev.usage = usage;
        ev.control = compactControl({
          modelContextWindow: num(info.model_context_window),
          total: asRecord(info.total_token_usage),
          rateLimits: rateLimitsOf(payload),
        });
        if (state.usageSource !== 'record') {
          state.usageSource = 'count';
          addUsage(state.stats, usage);
        }
        return ev;
      }
      case 'thread_settings_applied': {
        const settings = asRecord(payload.thread_settings) ?? payload;
        ev.kind = 'permission.preset';
        const model = str(settings.model);
        if (model) state.model = model;
        if (model || 'reasoning_effort' in settings || 'effort' in settings) {
          state.effort = str(settings.reasoning_effort ?? settings.effort);
        }
        ev.control = compactControl({
          model,
          modelProviderId: str(settings.model_provider_id),
          serviceTier: str(settings.service_tier),
          ...codexSettingsOf(settings),
          permissionProfile: settings.permission_profile,
          activePermissionProfile: settings.active_permission_profile,
          reasoningEffort: str(settings.reasoning_effort),
          collaborationMode: str(asRecord(settings.collaboration_mode)?.mode),
        });
        return ev;
      }
      case 'item_completed': {
        const item = asRecord(payload.item) ?? {};
        const itemType = str(item.type) ?? 'unknown';
        if (itemType === 'UserMessage' || itemType === 'AgentMessage') {
          const user = itemType === 'UserMessage';
          const role = user ? 'user' : 'assistant';
          const itemId = str(item.id);
          if (itemId && state.messageIds.has(itemId)) return markRaw(ev);
          if (itemId) state.messageIds.add(itemId);
          const content = asArray(item.content);
          const text = str(item.text) ?? userContentText(content);
          if (!state.projectedRoles.has(role)) {
            state.projectedRoles.add(role);
            // Transitional versions omit history_mode. Keep genuine old
            // turns, but demote the duplicate from this turn to a raw event.
            for (let i = state.events.length - 1; i >= 0; i--) {
              const previous = state.events[i]!;
              if (previous.kind === 'turn.start' || previous.kind === 'turn.end') break;
              if (previous.role !== role) continue;
              if (previous.text === text) {
                previous.kind = 'raw';
                delete previous.text;
                delete previous.role;
              }
              break;
            }
          }
          ev.kind = user ? 'message.user' : 'message.assistant';
          ev.role = role;
          if (user) applyQuestionReply(state.questions, text);
          const questions = !user && itemId && item.delivery === 'async' ? codexQuestions(item.questions, itemId) : [];
          if (itemId && questions.length) state.questions.set(itemId, {
            requestId: 'async:' + itemId, turnId: str(payload.turn_id) ?? state.openTurnId,
            time: ev.time, mode: 'queue', questions,
          });
          ev.text = user ? visibleUserText(text) : text;
          ev.turn = this.turnFor(state, str(payload.turn_id));
          const images = content.filter((c) => /^(image|local_image|localImage)$/.test(String(asRecord(c)?.type))).length;
          ev.control = compactControl({ itemId, phase: str(item.phase), turnId: str(payload.turn_id),
            questions: questions.length ? questions : undefined,
            delivery: str(item.delivery), clientId: str(item.client_id), images: images || undefined });
          if (user && !state.firstUserText && ev.text) state.firstUserText = ev.text;
          return ev;
        }
        if (itemType === 'SubAgentActivity') {
          const status = str(item.kind) ?? 'activity';
          ev.kind = status === 'started' ? 'subagent.start' : status === 'completed' || status === 'failed' ? 'subagent.result' : 'subagent.progress';
          const agentId = str(item.agent_thread_id) ?? str(item.id) ?? '';
          ev.subagent = {
            id: agentId,
            name: str(item.agent_path),
            parentId: state.id,
            depth: (state.subagent?.depth ?? 0) + 1,
            status,
          };
          ev.control = compactControl({
            itemId: str(item.id),
            model: str(item.model),
            reasoningEffort: str(item.reasoning_effort),
            agentPath: str(item.agent_path),
            agentThreadId: agentId,
            startedAt: timeOf(payload.started_at_ms),
          });
          return ev;
        }
        if (itemType === 'CollabAgentToolCall') {
          ev.kind = 'subagent.progress';
          const receivers = asArray(item.receiver_thread_ids).map(String);
          ev.subagent = {
            id: receivers[0] ?? str(item.id) ?? 'agent',
            parentId: state.id,
            status: str(item.status),
          };
          ev.control = compactControl({
            tool: str(item.tool),
            status: str(item.status),
            senderThreadId: str(item.sender_thread_id),
            receiverThreadIds: receivers,
            receiverAgents: asArray(item.receiver_agents).map(String),
          });
          return ev;
        }
        if (itemType === 'ContextCompaction') {
          ev.kind = 'compaction';
          ev.control = compactControl({ itemId: str(item.id) });
          return ev;
        }
        // Remaining completed items have already been classified above.
        return markRaw(ev);
      }
      default:
        return markRaw(ev);
    }
  }

  private classifyTurnContext(state: CodexState, ev: AiEvent, payload: Record<string, unknown>): AiEvent {
    ev.kind = 'session.meta';
    ev.turn = this.turnFor(state, str(payload.turn_id));
    const model = str(payload.model);
    if (model) state.model = model;
    state.effort = str(payload.effort ?? payload.reasoning_effort);
    ev.control = compactControl({
      turnId: str(payload.turn_id),
      model,
      ...codexSettingsOf(payload),
      permissionProfile: payload.permission_profile,
      collaborationMode: str(asRecord(payload.collaboration_mode)?.mode),
      cwd: str(payload.cwd),
      currentDate: str(payload.current_date),
      timezone: str(payload.timezone),
    });
    return ev;
  }

  /* -------------------------------------------------------------- summaries */

  private summaryOf(state: CodexState): AiSessionSummary {
    // A run this agent is carrying (CLI child) or an app-server turn in flight is
    // live even before the provider appends the next transcript line.
    const liveRun = this.activeTurns.has(state.id) || Boolean(aiControl.get(PROVIDER, state.id));
    const status = liveRun ? 'active' : sessionStatus(state.openTurn, state.updatedAt, state.lastTurnStatus === 'completed');
    const rawName = state.subagent?.name;
    const subagentLabel = rawName ? rawName.replace(/^\/root\/?/, '').replace(/^\/+/, '') || rawName : undefined;
    const title =
      state.titleFromIndex ??
      (subagentLabel || state.firstUserText ? firstLine(subagentLabel ?? state.firstUserText ?? '') : undefined) ??
      `Untitled · ${state.id.slice(0, 8)}`;
    const hierarchy = codexThreadHierarchy({
      id: state.metaId || state.id,
      sessionId: state.rootId,
      threadSource: state.threadSource,
      parentThreadId: state.parentThreadId,
      forkedFromId: state.forkedFromId,
    });
    const delegationDepth = state.subagent?.depth ?? (hierarchy.kind === 'fork' ? 0 : undefined);
    return {
      id: state.id,
      provider: PROVIDER,
      title,
      cwd: state.cwd,
      createdAt: state.createdAt,
      updatedAt: liveRun ? state.updatedAt : transcriptActivityAt(state),
      model: state.model,
      status,
      lastTurnStatus: liveRun ? 'inProgress' : state.lastTurnStatus,
      lastTurnEndedAt: liveRun ? undefined : state.lastTurnEndedAt,
      turns: state.stats.turns,
      events: state.events.length,
      queued: 0,
      subagents: state.spawns.size,
      ...(state.file.startsWith(ARCHIVED_ROOT + path.sep) ? { archived: true } : {}),
      tokens: {
        input: state.stats.inputTokens,
        output: state.stats.outputTokens,
        cached: state.stats.cachedTokens,
      },
      kind: hierarchy.kind,
      ...(state.threadSource === 'guardian_review' ? { hidden: true } : {}),
      ...(state.meta.source === 'exec' ? { origin: 'headless' as const } :
        this.hasCatalog ? { origin: 'unlisted' as const } : {}),
      ...(hierarchy.parentId ? { parentId: hierarchy.parentId } : {}),
      ...(hierarchy.rootId ? { rootId: hierarchy.rootId } : {}),
      ...(state.agentPath ? { agentPath: state.agentPath } : {}),
      ...(state.agentNickname ? { agentNickname: state.agentNickname } : {}),
      ...(delegationDepth !== undefined ? { delegationDepth } : {}),
      control: compactControl({
        ...state.settings,
        delegationDepth: state.subagent ? state.subagent.depth : 0,
      }) as AiSessionSummary['control'],
    };
  }

  /** Mirror desktop metadata without parsing gigabytes of history to draw the sidebar. */
  private catalogSummary(row: LocalThread, title?: string, parsed?: AiSessionSummary): AiSessionSummary {
    const child = row.threadSource === 'subagent' || row.threadSource === 'guardian_review';
    const updatedAt = row.updatedAt || parsed?.updatedAt || 0;
    // Codex refreshes updated_at while a long turn runs, but keeps recency_at
    // for sidebar order. Only an open turn can use that activity as a heartbeat.
    const activityAt = row.open ? Math.max(row.activityAt, updatedAt) : updatedAt;
    const active = this.activeTurns.has(row.id) || aiControl.get(PROVIDER, row.id);
    const lastTurnEndedAt = active || row.open ? undefined : row.lastTurnEndedAt ??
      (row.lastTurnStatus === undefined || parsed?.lastTurnStatus === row.lastTurnStatus ? parsed?.lastTurnEndedAt : undefined);
    // Desktop reads and settings changes can advance recency_at. For a settled
    // turn prefer its own time, without treating a start time as proof of completion.
    const settledAt = lastTurnEndedAt ?? (!active && row.open === false ? row.lastTurnStartedAt : undefined);
    const fallback = row.title ? firstLine(row.title) : undefined;
    return {
      ...parsed,
      id: row.id,
      provider: PROVIDER,
      title: row.name || title || fallback || row.nickname || row.agentPath || parsed?.title || `Untitled · ${row.id.slice(0, 8)}`,
      cwd: row.cwd ?? parsed?.cwd ?? '',
      model: row.model ?? parsed?.model,
      createdAt: row.createdAt || parsed?.createdAt || 0,
      updatedAt: settledAt ?? updatedAt,
      status: active ? 'active' : row.open === undefined && parsed ? parsed.status :
        sessionStatus(row.open ?? false, activityAt, row.lastTurnStatus === 'completed'),
      lastTurnStatus: active ? 'inProgress' : row.lastTurnStatus ?? parsed?.lastTurnStatus ?? 'unknown',
      lastTurnEndedAt,
      desktopUnread: row.desktopUnread,
      turns: parsed?.turns ?? row.turns ?? 0,
      events: parsed?.events ?? row.events ?? 0,
      queued: 0,
      subagents: parsed?.subagents ?? 0,
      kind: child ? 'subagent' : parsed?.kind ?? 'main',
      origin: row.headless ? 'headless' : 'desktop',
      ...(row.archived ? { archived: true } : {}),
      ...(row.pinned ? { pinned: true } : {}),
      ...(row.threadSource === 'guardian_review' ? { hidden: true } : {}),
      ...(row.parentId ? { parentId: row.parentId } : {}),
      ...(row.nickname ? { agentNickname: row.nickname } : {}),
      ...(row.agentPath ? { agentPath: row.agentPath } : {}),
      ...(row.depth !== undefined ? { delegationDepth: row.depth } : {}),
      control: { delegationDepth: row.depth ?? 0, ...row.settings, ...parsed?.control },
    };
  }

  async modelUsage(ids: readonly string[]) {
    if (!ids.length) return [];
    const wanted = new Set(ids);
    const refs = (await this.discover()).filter(ref => wanted.has(ref.id));
    return this.usageReader.read(refs, this.physicalRollouts);
  }

  async listSessions(): Promise<AiSessionSummary[]> {
    const [names, refs] = await Promise.all([this.threadNames(), this.discover(), desktopApprovals.refresh()]);
    // The SQLite index has the policy but no reviewer. Read only primary
    // on-request threads in the background. Never delay the first list on
    // a large transcript or resume a thread just to determine its reviewer.
    const missing = refs.filter(({ catalog: row }) => row && !row.archived &&
      row.threadSource !== 'subagent' && row.threadSource !== 'guardian_review' &&
      row.settings?.approvalPolicy === 'on-request' && !row.settings.approvalsReviewer).slice(0, 96);
    const visible = new Set(missing.map(r => r.id));
    for (const id of this.reviewers.keys()) if (!visible.has(id)) this.reviewers.delete(id);
    if (missing.length && !this.warmingReviewers && !this.disposed) {
      this.warmingReviewers = mapLimit(missing, 1, async ref => {
        if (this.disposed) return;
        const settings = await this.settingsReader.read(ref.file, ref.id);
        const reviewer = settings.approvalsReviewer;
        if (reviewer && settings.approvalPolicy === 'on-request') this.reviewers.set(ref.id, { file: ref.file, reviewer });
        else this.reviewers.delete(ref.id);
      }).catch(() => []).finally(() => { this.warmingReviewers = undefined; });
    }
    const cache = this.summaryCache();
    await cache.load();
    const summaries: AiSessionSummary[] = [];
    const pending: { ref: CodexFileRef; st: fs.Stats }[] = [];
    for (const ref of refs) {
      if (ref.catalog && (ref.catalog.name || ref.catalog.title || ref.catalog.threadSource === 'subagent')) {
        const summary = this.catalogSummary(ref.catalog, names.get(ref.id));
        const known = this.reviewers.get(ref.id);
        if (known?.file === ref.file && summary.control.approvalPolicy === 'on-request') {
          summary.control.approvalsReviewer = known.reviewer;
        }
        summaries.push(summary);
        continue;
      }
      const st = await statOrNull(ref.file);
      if (!st) continue;
      const hit = cache.get(ref.id, st.size, st.mtimeMs);
      if (!hit) {
        pending.push({ ref, st });
        continue;
      }
      // Unchanged transcript: reuse the parsed summary, but age its status from
      // the stored turn facts (a cached "active" must not stay active forever).
      const summary: AiSessionSummary = { ...hit.summary, title: names.get(ref.id) ?? hit.summary.title };
      if (summary.origin !== 'headless') summary.origin = this.hasCatalog ? 'unlisted' : undefined;
      const live = this.activeTurns.has(ref.id) || aiControl.get(PROVIDER, ref.id);
      summary.status = live ? 'active' : sessionStatus(hit.openTurn ?? false, hit.mtimeMs, hit.summary.lastTurnStatus === 'completed');
      // Older cache entries may still carry mtime instead of the turn end.
      summary.updatedAt = live || hit.openTurn ? hit.mtimeMs : hit.summary.lastTurnEndedAt ?? hit.summary.updatedAt;
      summary.lastTurnStatus = live ? 'inProgress' : hit.summary.lastTurnStatus ?? (hit.openTurn ? 'inProgress' : 'unknown');
      if (live) summary.lastTurnEndedAt = undefined;
      summaries.push(ref.catalog ? this.catalogSummary(ref.catalog, names.get(ref.id), summary) : summary);
    }
    if (pending.length) {
      await mapLimit(pending, 3, async ({ ref, st }) => {
        try {
          const state = await this.stateFor(ref);
          await this.ensureParsed(state);
          state.titleFromIndex = names.get(state.id);
          const summary = this.summaryOf(state);
          summaries.push(ref.catalog ? this.catalogSummary(ref.catalog, state.titleFromIndex, summary) : summary);
          cache.set(ref.id, st.size, st.mtimeMs, {
            ...summary, updatedAt: transcriptActivityAt(state),
            lastTurnStatus: state.lastTurnStatus, lastTurnEndedAt: state.lastTurnEndedAt,
          }, { openTurn: state.openTurn, doneMarked: state.lastTurnStatus === 'completed' });
        } catch (error) {
          if (!ref.file.endsWith('.zst')) throw error;
          // One incomplete archive must not hide other sessions.
        }
      });
    }
    cache.prune(new Set(refs.map((ref) => ref.id)));
    const parents = new Map(summaries.map((summary) => [summary.id, summary]));
    const counts = new Map<string, number>();
    for (const child of summaries) {
      if (child.kind !== 'subagent' || !child.parentId || child.hidden) continue;
      counts.set(child.parentId, (counts.get(child.parentId) ?? 0) + 1);
      let parent = parents.get(child.parentId);
      for (let depth = 0; parent?.parentId && depth < 32; depth++) parent = parents.get(parent.parentId);
      if (parent) child.rootId = parent.id;
    }
    for (const [id, count] of counts) {
      const parent = parents.get(id);
      if (parent) parent.subagents = count;
    }
    // A server request can arrive before the first history flush, including
    // for a new child thread. Keep a real request addressable during that gap.
    const liveRequests = this.approvalIds();
    for (const { id } of this.inputs.values()) liveRequests.add(id);
    for (const { id } of desktopApprovals.questions()) liveRequests.add(id);
    for (const id of liveRequests) {
      if (parents.has(id)) continue;
      const row = this.requestOnlySummary(id);
      if (row) summaries.push(row);
    }
    // Second-resolution end times can tie. Don't inherit the native recency order.
    summaries.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    const queueCounts = readQueueCounts(CODEX_HOME);
    return summaries.map((summary) => this.withQueue(summary, queueCounts ? queueCounts.get(summary.id) ?? 0 : undefined));
  }

  /** Queue state is live and must never be persisted in the transcript cache. */
  private withQueue(summary: AiSessionSummary, nativeCount?: number): AiSessionSummary {
    const id = summary.id;
    const held = this.pendingWrites.get(id);
    const native = nativeCount ?? this.visibleNativeQueue(id).length;
    const pendingQuestions = this.pendingQuestions(id).length;
    const pendingApprovals = this.pendingApprovals(id).length;
    const approvalNotice = !pendingApprovals && this.isWaitingApproval(id);
    const desktop = desktopApprovals.writerState(id);
    const busy = this.activeTurns.has(id) || summary.status === 'active' || !!aiControl.get(PROVIDER, id);
    const owns = this.activeTurns.has(id) || (this.appServerResumed.has(id) && !this.releasingWriters.has(id));
    const codexWriter = held?.handoff && !busy && !desktop && Date.now() - held.at < 90_000
      ? 'releasing' : owns ? 'agent' : desktop ? 'desktop' : undefined;
    const canReleaseDesktop = desktop === 'idle' && !busy && !owns && !held && !native &&
      !pendingQuestions && !pendingApprovals && !approvalNotice && !summary.archived &&
      summary.kind !== 'subagent' && !this.writerBusy(id);
    return {
      ...summary,
      control: { ...summary.control, ...this.liveSettings.get(id), ...desktopApprovals.settings(id) },
      ...(pendingQuestions ? { pendingQuestions } : {}),
      ...(pendingApprovals || approvalNotice ? {
        pendingApprovals: pendingApprovals || 1, status: 'active' as const, lastTurnStatus: 'inProgress' as const,
        lastTurnEndedAt: undefined,
        ...(approvalNotice && { approvalNotice: true }),
      } : {}),
      desktopApprovalsConnected: desktopApprovals.connected,
      ...(codexWriter && { codexWriter }),
      ...(canReleaseDesktop && { canReleaseDesktop: true }),
      queued: native + (held ? 1 : 0) + (this.queuedTurns.get(id)?.length ?? 0),
      ...(held ? { waitingForWriter: true, pendingId: held.pendingId } : {}),
      ...(native ? { nativeQueued: native } : {}),
    };
  }

  private visibleNativeQueue(id: string): AiQueuedItem[] {
    // The latest full snapshot includes desktop submissions AND our own.
    // Never union a consumed item back in from the slower delivery tracker.
    const observed = this.observedQueues.get(id);
    if (observed) return [...observed.items];
    return (this.nativeQueues.get(id) ?? []).map(({ id: key, text, time, images }) =>
      ({ id: key, text, time, ...imageCount(images), target: 'next-turn', status: 'queued' }));
  }

  private rememberQueue(id: string, snapshot: QueueSnapshot): void {
    this.observedQueues.delete(id);
    // Keep an empty snapshot only while a slower writer poll still owns an item.
    if (snapshot.items.length || this.nativeQueues.has(id)) this.observedQueues.set(id, snapshot);
    if (this.observedQueues.size > 128) this.observedQueues.delete(this.observedQueues.keys().next().value!);
  }

  private rememberRpcQueue(id: string, rows: Awaited<ReturnType<CodexAdapter['readNativeQueue']>>): void {
    this.rememberQueue(id, { items: rows.map(queuePreviewOf) });
  }

  /** Observation never resumes the thread or adopts external submissions.
   * A cold read works even if the control helper has not started or retired. */
  private async observeNativeQueue(id: string): Promise<void> {
    const previous = this.observedQueues.get(id);
    const local = readLocalQueue(CODEX_HOME, id, previous);
    if (local) {
      this.rememberQueue(id, local);
      return;
    }
    // Older schemas or a busy database can use the already-running helper.
    // Share concurrent reads. Slow image pages may finish after the first
    // paint, without delaying the transcript or blanking the prior queue.
    const server = this.appServer;
    if (!server?.ready || this.sending.has(id)) return;
    let read = this.queueReads.get(id);
    if (!read) {
      read = this.readNativeQueue(server, id, 4000).then((rows) => {
        if (server === this.appServer && !this.sending.has(id) && this.observedQueues.get(id) === previous) {
          this.rememberRpcQueue(id, rows);
        }
      }).catch(() => {}).finally(() => this.queueReads.delete(id));
      this.queueReads.set(id, read);
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([read, new Promise<void>((resolve) => { timer = setTimeout(resolve, 120); })]);
    } finally {
      clearTimeout(timer);
    }
  }

  private queueItems(id: string): AiQueuedItem[] {
    const items = queueGroupItems('native', this.visibleNativeQueue(id));
    const held = this.pendingWrites.get(id);
    if (held) items.push(...queueGroupItems('waiting', [{
      id: held.pendingId, text: held.args.text, model: held.args.model, effort: held.args.effort,
      ...imageCount(held.args.attachments?.length), time: held.at, target: 'next-turn', status: 'queued',
    }]));
    const local: AiQueuedItem[] = [];
    for (const { id: key, text, time, attachments, model, effort } of this.queuedTurns.get(id) ?? []) {
      local.push({ id: key, canSteer: this.activeTurns.has(id) && !model && !effort, text, time, model, effort,
        ...imageCount(attachments?.length), target: 'next-turn', status: 'queued' });
    }
    items.push(...queueGroupItems('local', local));
    return items.map(item => {
      const text = visibleUserText(item.text);
      return text === item.text ? item : { ...item, text, canEditText: false };
    });
  }

  /** Cached summaries so a cold list does not re-parse every transcript. */
  private summaryCacheRef: SummaryCache | undefined;

  private summaryCache(): SummaryCache {
    return (this.summaryCacheRef ??= new SummaryCache(path.join(os.homedir(), '.aiomne', 'ai-summaries-codex-v3.json')));
  }

  private requestOnlySummary(id: string): AiSessionSummary | undefined {
    const [first] = this.pendingApprovals(id);
    const [input] = this.pendingQuestions(id);
    if (!first && !input && !this.isWaitingApproval(id)) return;
    const time = first?.time ?? input?.time ?? Date.now();
    return {
      id, provider: PROVIDER, title: !first && input ? 'Codex · 等待回答' : 'Codex · 等待审批', cwd: first?.cwd ?? '',
      createdAt: time, updatedAt: time, status: 'active', lastTurnStatus: 'inProgress',
      turns: 0, events: 0, queued: 0, subagents: 0, control: {},
    };
  }

  async getSession(id: string, query: AiSessionQuery = {}): Promise<AiSessionDetail> {
    // Parse only the requested transcript: a detail read must not pay for every
    // other session in the workspace (that made the first click take seconds).
    const refs = await this.discover(false, true);
    const ref = refs.find((candidate) => candidate.id === id);
    if (!ref) {
      await desktopApprovals.refresh();
      const partial = this.requestOnlySummary(id);
      if (!partial) throw new AgentError('NOT_FOUND', `codex session not found: ${id}`);
      return {
        summary: this.withQueue(partial), events: [], total: 0, offset: 0, limit: query.limit ?? 500, hasMore: false,
        stats: { turns: 0, steps: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
        subagents: [], queue: this.queueItems(id), controls: {}, providers: [PROVIDER],
        pendingApprovals: this.pendingApprovals(id),
        pendingQuestions: this.pendingQuestions(id),
      };
    }
    const state = await this.stateFor(ref);
    if (query.acceptPreview && query.tail && query.withRaw === false && ref.catalog &&
        (!state.events.length || state.parsing) && (query.limit ?? 500) > 1 &&
        query.kinds?.includes('message.user') && query.kinds.includes('message.assistant')) {
      const events = await latestCodexMessages(ref.file, id);
      if (events.length && (!state.events.length || state.parsing)) {
        // The regular page shares this parser. Never put preview records in
        // its event array, read cursor, pending questions or approval state.
        void this.ensureParsed(state).catch(() => { if (this.states.get(id) === state) this.states.delete(id); });
        return {
          preview: true, summary: this.catalogSummary(ref.catalog), events,
          offset: 0, total: events.length, limit: events.length, hasMore: false,
          stats: { turns: 0, steps: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
          subagents: [], queue: [], controls: {}, providers: [PROVIDER],
        };
      }
    }
    const [, names] = await Promise.all([
      this.ensureParsed(state), this.threadNames(),
      this.observeNativeQueue(id), this.refreshTurn(ref), desktopApprovals.refresh(),
    ]);
    state.titleFromIndex = names.get(state.id);
    const parsed = this.summaryOf(state);
    const summary = this.withQueue(ref.catalog ? this.catalogSummary(ref.catalog, state.titleFromIndex, parsed) : parsed);
    const owned = this.activeTurns.get(id);
    if (owned || summary.status === 'active') {
      summary.activeTurnId = owned ?? desktopApprovals.activeTurnId(id) ?? (state.openTurn ? state.openTurnId : undefined);
      if (owned) summary.steerTarget = 'agent';
      else if (aiControl.get(PROVIDER, id)) summary.steerTarget = 'cli';
      else if (!this.appServerResumed.has(id) && !this.pendingApprovals(id).some(a => a.source === 'agent')) summary.steerTarget = 'desktop';
    }
    const subagents = this.subagentNodes(state, refs);
    summary.subagents = subagents.length;
    let all = state.events;
    if (query.kinds?.length) {
      const key = query.kinds.join(',');
      if (state.filtered?.key !== key) {
        const kinds = new Set(query.kinds);
        state.filtered = { key, events: state.events.filter((e) => kinds.has(e.kind)) };
      }
      all = state.filtered.events;
    }
    const limit = Math.min(5000, Math.max(1, Math.trunc(query.limit ?? 500)));
    const offset = query.tail ? Math.max(0, all.length - limit) : Math.max(0, Math.trunc(query.offset ?? 0));
    const page = all.slice(offset, offset + limit).map((event) => ({ ...event }));
    // `raw` is attached lazily from the source line so the cache stays small.
    const withRaw = query.withRaw !== false;
    if (withRaw) {
      const snapshots = new Map<string, Map<number, AiEvent>>();
      const records = new Map<number, AiEvent>();
      for (const event of page) {
        if ((event.kind === 'raw' || event.kind === 'error') && event.raw === undefined) {
          const at = state.rawOffsets.get(event.seq);
          if (at === -1 && event.rawRef) {
            const cached = state.archiveRaw?.get(event.seq)?.toString('utf8');
            if (cached !== undefined) {
              event.raw = parseJsonLine(cached) ?? cached;
              continue;
            }
            const { file, line } = event.rawRef;
            const wanted = snapshots.get(file) ?? new Map<number, AiEvent>();
            wanted.set(line, event);
            snapshots.set(file, wanted);
          } else if (at !== undefined) {
            records.set(at, event);
          }
        }
      }
      if (records.size) await readRolloutRecords(state.file, records);
      // Recover only this page, with one streaming pass per compressed file.
      for (const [file, wanted] of snapshots) {
        let line = 0;
        for await (const text of rolloutLines(file)) {
          const event = wanted.get(line++);
          if (!event) continue;
          rememberArchiveLine(state, event.seq, text);
          event.raw = parseJsonLine(text) ?? text;
          wanted.delete(line - 1);
          if (!wanted.size) break;
        }
      }
    }
    const pendingApprovals = this.pendingApprovals(id);
    const pendingQuestions = this.pendingQuestions(id, state);
    summary.pendingApprovals = pendingApprovals.length || (summary.approvalNotice ? 1 : 0);
    summary.pendingQuestions = pendingQuestions.length;
    return {
      summary,
      events: page,
      total: all.length,
      offset,
      limit,
      hasMore: offset + page.length < all.length,
      ...(query.kinds?.length ? { kinds: [...query.kinds] } : {}),
      stats: { ...state.stats },
      subagents,
      queue: this.queueItems(id),
      controls: { ...this.controlsOf(state), ...summary.control, title: summary.title },
      providers: [PROVIDER],
      ...(pendingApprovals.length ? { pendingApprovals } : {}),
      ...(pendingQuestions.length ? { pendingQuestions } : {}),
    };
  }

  private subagentNodes(state: CodexState, refs: CodexFileRef[]): AiSubagentNode[] {
    const nodes = new Map<string, AiSubagentNode>();
    for (const ref of refs) {
      const child = this.states.get(ref.id);
      const row = ref.catalog;
      const parentId = row?.parentId ?? child?.subagent?.parentId;
      if (parentId !== state.id || row?.threadSource === 'guardian_review' || child?.threadSource === 'guardian_review') continue;
      const summary = row ? this.catalogSummary(row) : child ? this.summaryOf(child) : undefined;
      if (!summary || summary.kind !== 'subagent') continue;
      nodes.set(ref.id, {
        id: ref.id,
        name: row?.agentPath ?? child?.subagent?.name ?? summary.title,
        label: summary.title,
        parentId: state.id,
        depth: summary.delegationDepth ?? 1,
        sessionId: ref.id,
        provider: 'local-file',
        model: summary.model,
        status: summary.status,
        startedAt: summary.createdAt,
        endedAt: summary.updatedAt,
        events: summary.events,
      });
    }
    const names = new Set([...nodes.values()].flatMap((n) => [
      (n.name ?? '').replace(/^\/root\/?/, '').replace(/^\/+/, ''), (n.label ?? '').replace(/^\/root\/?/, ''),
    ]));
    for (const spawn of state.spawns.values()) {
      const spawnName = (spawn.name ?? '').replace(/^\/root\/?/, '').replace(/^\/+/, '');
      if (spawnName && names.has(spawnName)) continue;
      names.add(spawnName);
      nodes.set(`spawn:${spawn.id}`, {
        id: spawn.id,
        name: spawn.name,
        label: spawn.name,
        parentId: state.id,
        depth: spawn.depth,
        provider: 'local-file',
        status: 'unknown',
        startedAt: spawn.startedAt,
        control: { toolCallId: spawn.toolCallId, sessionFound: false },
      });
    }
    return [...nodes.values()].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
  }

  private controlsOf(state: CodexState): Record<string, unknown> {
    const spawn = state.subagent;
    return compactControl({
      ...state.settings,
      delegationDepth: spawn ? spawn.depth : 0,
      model: state.model,
      reasoningEffort: state.effort,
      cwd: state.cwd,
      title: state.titleFromIndex ?? state.firstUserText,
      source: str(state.meta.source),
      originator: str(state.meta.originator),
      cliVersion: str(state.meta.cli_version),
      threadSource: str(state.meta.thread_source),
      agentPath: str(state.meta.agent_path),
      agentNickname: str(state.meta.agent_nickname),
      parentThreadId: state.subagent?.parentId || undefined,
      forkedFromId: str(state.meta.forked_from_id),
      historyMode: str(state.meta.history_mode),
      contextWindow: num(state.meta.context_window),
      git: state.meta.git,
    });
  }

  /* --------------------------------------------------------------- control */

  private requireCli(op: string): CodexCli {
    const cli = this.cli();
    if (!cli) {
      throw new AgentError(
        'UNSUPPORTED',
        `${op}: Codex CLI not found (set AIOMNE_CODEX_BIN or install the Codex desktop app)`,
      );
    }
    return cli;
  }

  /** Codex session ids are UUIDs or exact thread names; reject argv-breaking ids. */
  private validateSessionId(value: string, op: string): string {
    const id = String(value ?? '');
    if (!id || id.length > 200 || /[\u0000-\u001f]/.test(id) || id.startsWith('-')) {
      throw new AgentError('BAD_REQUEST', `${op}: invalid session id`);
    }
    return id;
  }

  private validateText(value: string, op: string, max = 256 * 1024): string {
    const text = String(value ?? '');
    if (!text.trim()) throw new AgentError('BAD_REQUEST', `${op}: text must not be empty`);
    if (text.length > max) throw new AgentError('BAD_REQUEST', `${op}: text is too long (max ${max} chars)`);
    return text;
  }

  /** `ai.new` cwd: must be an absolute path to an existing directory. */
  private async validateCwd(value: string | undefined, op: string): Promise<string | undefined> {
    if (value === undefined || !value.trim()) return undefined;
    const cwd = String(value).trim();
    if (!path.isAbsolute(cwd)) throw new AgentError('BAD_REQUEST', `${op}: cwd must be an absolute path`);
    const stat = await statOrNull(cwd);
    if (!stat || !stat.isDirectory()) throw new AgentError('BAD_REQUEST', `${op}: cwd is not a directory: ${cwd}`);
    return cwd;
  }

  /** Query the signed-in account without loading, resuming, or starting a thread. */
  async readRateLimits(refresh = false): Promise<AiRateLimitSnapshot[]> {
    return this.rateLimits.read(() => this.ensureAppServer(), refresh);
  }

  /** Share simultaneous picker opens, but refresh on the next request after a login change. */
  listModels(): Promise<AiModelOption[]> {
    return this.modelRead ??= this.readModels().finally(() => { this.modelRead = undefined; });
  }

  private async readModels(): Promise<AiModelOption[]> {
    const server = await this.ensureAppServer();
    if (!server) throw new AgentError('UNSUPPORTED', '当前设备没有可用的 Codex 模型选择接口。');
    try {
      return await codexModels(server);
    } catch (error) {
      throw this.mapAppServerError(error, 'ai.models');
    }
  }

  /** `ai.new` model: providers take a plain model name, never argv flags. */
  private validateModel(value: string | undefined, op: string): string | undefined {
    if (value === undefined || !value.trim()) return undefined;
    const model = String(value).trim();
    if (!CODEX_MODEL_ID.test(model)) throw new AgentError('BAD_REQUEST', `${op}: invalid model name`);
    return model;
  }

  /** `ai.send`/`ai.new` reasoning effort (codex ReasoningEffort). */
  private validateEffort(value: string | undefined, op: string): string | undefined {
    if (value === undefined || !value.trim()) return undefined;
    const effort = String(value).trim().toLowerCase();
    if (!CODEX_EFFORTS.includes(effort)) {
      throw new AgentError('BAD_REQUEST', `${op}: invalid effort (${CODEX_EFFORTS.join('|')})`);
    }
    return effort;
  }

  /** Validate at enqueue time, before acknowledging a message to the browser.
   * Only the CLI fallback needs files. Never trust client-provided paths. */
  private validateImages(attachments: AiAttachment[], op: string): void {
    if (attachments.length > 8) throw new AgentError('BAD_REQUEST', `${op}: too many attachments (max 8)`);
    let total = 0;
    for (const { dataBase64, name, mime } of attachments) {
      const size = Buffer.byteLength(dataBase64, 'base64');
      if (!size || size > 8 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(dataBase64) || dataBase64.length % 4 === 1) {
        throw new AgentError('BAD_REQUEST', `${op}: invalid image or larger than 8 MiB`);
      }
      total += size;
      if (total > 20 * 1024 * 1024) throw new AgentError('BAD_REQUEST', `${op}: attachments exceed 20 MiB in total`);
      if (!/^image\/[a-z0-9.+-]+$/i.test(mime || mimeFromName(name))) {
        throw new AgentError('UNSUPPORTED', `${op}: codex accepts image attachments only`);
      }
    }
  }

  private messageInputs(text: string, attachments: AiAttachment[] | undefined, op: string): Record<string, unknown>[] {
    if (attachments?.length) this.validateImages(attachments, op);
    // The app-server accepts self-contained images, including in its persistent
    // shared queue. No temporary path is needed when the desktop picks them up.
    const images = (attachments ?? []).map(({ name, mime, dataBase64 }) => ({
      type: 'image', url: `data:${mime || mimeFromName(name)};base64,${dataBase64}`,
    }));
    return text.trim() ? [textInput(text), ...images] : images;
  }

  private attachmentPaths(attachments: AiAttachment[] | undefined, op: string): string[] {
    if (!attachments?.length) return [];
    this.validateImages(attachments, op);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiomne-attach-'));
    return attachments.map((attachment, index) => {
      // Clipboard screenshots often all have the same name.
      const file = path.join(dir, `${index}-${safeAttachmentName(attachment.name)}`);
      fs.writeFileSync(file, Buffer.from(attachment.dataBase64, 'base64'), { mode: 0o600, flag: 'wx' });
      return file;
    });
  }

  /* ------------------------------------------- app-server control channel */

  /**
   * Lazily spawn + handshake the long-lived `codex app-server` child. One probe
   * per adapter: success keeps the child for all later control ops; failure
   * degrades to the CLI path (capabilities flip steer/approve to false). After a
   * crash (`onClose`) the state resets and the next control op reconnects.
   */
  private async ensureAppServer(): Promise<CodexAppServer | null> {
    if (this.disposed) return null;
    const current = this.appServer;
    if (this.appServerState === 'ready' && current?.ready) {
      if (!this.runtimeOutdated(current)) return current;
      // Existing turns, approvals and interrupts still belong to this process.
      // Never reattach or replay them on a different connection.
      if (this.appServerBusy(current) || !this.canReplaceRuntime(current)) {
        this.scheduleAppServerRetire();
        return current;
      }
      this.releaseAppServer(current, 'Codex installation changed');
    }
    if (this.appServerState === 'unsupported') {
      // A failed probe must not latch the channel off for the whole process: a
      // transient failure (an app-server already exiting, a busy port) healed by
      // restarting the agent only — retry on a slow cadence instead.
      if (Date.now() < this.appServerRetryAt) return null;
      this.appServerState = 'unknown';
    }
    return this.probeAppServer();
  }

  private probeAppServer(): Promise<CodexAppServer | null> {
    if (this.appServerProbe) return this.appServerProbe;
    this.appServerState = 'probing';
    // Install the shared promise before resolving the CLI. Synchronous failures
    // (including a missing executable mid-update) must not pin a null probe.
    this.appServerProbe = Promise.resolve().then(async (): Promise<CodexAppServer | null> => {
      if (this.disposed) return null;
      let appServer: CodexAppServer | null = null;
      try {
        await this.ensureCapabilities();
        if (this.disposed) return null;
        if (process.env.AIOMNE_CODEX_APP_SERVER_DISABLE === '1') {
          throw new Error('disabled by AIOMNE_CODEX_APP_SERVER_DISABLE');
        }
        const cli = this.cli();
        if (!cli) throw new Error('Codex CLI not resolved');
        appServer = new CodexAppServer({
          cli,
          clientName: 'aiomne-agent',
          releaseIdleThreads: true,
          clientTitle: 'AIOmne',
          clientVersion: '0.1.0',
          requiredHumanApproval: true,
          onNotification: (method, params) => {
            if (this.appServer === appServer) this.handleAppServerNotification(method, params);
          },
          onServerRequest: (request) => {
            if (this.appServer === appServer) this.handleAppServerServerRequest(request);
            else appServer?.respondError(request.id, -32601, 'Control connection is inactive');
          },
          onClose: (reason, expected) => {
            // A late exit from an idle child must not reset its replacement.
            if (this.appServer === appServer) this.handleAppServerClosed(reason, expected);
          },
          log: (level, message) => this.logControl(level, message),
        });
        // Mandatory human reviews can be replayed in the same stdout chunk
        // as initialize. Route them immediately while capabilities still probe.
        this.appServer = appServer;
        const init = await appServer.start();
        // Protocol probe beyond the handshake: `thread/list` exists on every
        // app-server version that speaks the v2 control surface we drive. A
        // binary that answers initialize but not this is too old/unknown, so
        // capabilities stay on the CLI fallback instead of lying.
        const probe = await appServer.request<Record<string, unknown>>('thread/list', { limit: 1 }, 15_000);
        if (!Array.isArray(probe?.data)) throw new Error('app-server thread/list probe returned no data array');
        if (this.disposed || !appServer.ready || appServer.runtimeChanged) {
          this.cliResolver.invalidate();
          throw new Error('Codex installation or connection changed during startup');
        }
        this.appServerState = 'ready';
        this.appServerRetryAt = 0;
        this.appServerError = undefined;
        this.resetWriterTracking();
        this.appServerResumedGeneration = appServer.generation;
        this.logControl('info', `control channel ready (${init.userAgent})`);
        return appServer;
      } catch (error) {
        // A half-probed child must never leak: `onClose` only fires on exit.
        appServer?.dispose('probe failed');
        if (appServer && this.appServer === appServer) {
          this.closeApprovals();
          this.closeInputs();
          this.activeTurns.clear();
        }
        this.appServer = null;
        this.appServerState = 'unsupported';
        this.appServerRetryAt = Date.now() + (this.cli() ? 60_000 : 5_000);
        this.appServerError = (error as Error).message || String(error);
        this.logControl('warn', `app-server handshake failed (${this.appServerError}); falling back to the CLI control path`);
        return null;
      }
    }).finally(() => { this.appServerProbe = null; });
    return this.appServerProbe;
  }

  private appServerBusy(server: CodexAppServer): boolean {
    // sending and drainingPending are set *before* acquiring a connection.
    // Guard work actually bound to the old child, not callers waiting for it.
    return !!(server.hasPendingWork || this.releasingWriters.size || this.activeTurns.size || this.endedDuringStart.size ||
      this.inputs.size || this.approvalRequests.size || this.waitingApproval.size || this.queueReads.size);
  }

  private runtimeOutdated(server: CodexAppServer): boolean {
    if (server.runtimeChanged) return true;
    // Windows may retain both packages for a while. The resolver periodically
    // consults the registration rather than trusting a process's inherited PATH.
    const executable = server.cli?.path;
    if (!executable || !/\\WindowsApps\\OpenAI\.Codex_/i.test(executable)) return false;
    const current = this.cli();
    return !!current && current.path.toLowerCase() !== executable.toLowerCase();
  }

  private canReplaceRuntime(server: CodexAppServer): boolean {
    // Invalidate once per retired runtime. Repeated checks during the async
    // lookup must not discard the in-flight probe or its result.
    if (server.runtimeChanged && !this.invalidatedRuntimes.has(server)) {
      this.invalidatedRuntimes.add(server);
      this.cliResolver.invalidate();
    }
    const next = this.cli();
    if (!next) return false;
    // Don't turn a partially removed installation into a fresh "healthy"
    // connection just because its codex.exe can still answer thread/list.
    return !server.missingCommandHost || next.path !== server.cli.path;
  }

  private requireCurrentRuntime(server: CodexAppServer): void {
    if (this.runtimeOutdated(server)) {
      this.scheduleAppServerRetire();
      throw new AgentError('BUSY', 'Codex 正在更新。已有任务会保留，请稍后再提交新任务。', true);
    }
  }

  /**
   * `thread/resume` once per connection generation: an app-server only drives
   * threads it has loaded. `excludeTurns` keeps the resume cheap (no history
   * hydration — AIOmne reads history from the transcript files).
   */
  private async resumeAppServerThread(appServer: CodexAppServer, id: string, timeout = 60_000): Promise<boolean> {
    const releasing = this.releasingWriters.get(id);
    if (releasing) {
      await releasing;
      if (appServer !== this.appServer || this.disposed) throw new AgentError('BUSY', 'Codex 连接已变化，请刷新后重试', true);
    }
    this.requireCurrentRuntime(appServer);
    if (this.appServerResumedGeneration !== appServer.generation) {
      this.appServerResumedGeneration = appServer.generation;
      this.resetWriterTracking();
      this.clearRuntimeSettings();
      this.activeTurns.clear();
      this.closeApprovals();
      this.closeInputs();
      this.sessionEmits.clear();
    }
    if (this.appServerResumed.has(id)) return !this.activeTurns.has(id);
    try {
      const result = await appServer.request<{ thread?: { id?: string; status?: { type?: string } } }>(
        'thread/resume', { threadId: id, excludeTurns: true }, timeout);
      if (this.disposed || this.appServer !== appServer || this.appServerResumedGeneration !== appServer.generation ||
          (result?.thread?.id && result.thread.id !== id)) {
        throw new AgentError('BUSY', '未能确认恢复的是原会话，消息未发送。请刷新后重试。', true);
      }
      this.captureSettings(id, result);
      this.lastControlAt = Date.now();
      this.trackWriter(id);
      // Resuming a thread may itself consume an older native submission.
      return result?.thread?.status?.type !== 'active' && !this.activeTurns.has(id);
    } catch (error) {
      // A timed-out resume may still have loaded the thread in this process.
      if (error instanceof CodexAppServerError && error.timeout) this.scheduleAppServerRetire();
      throw error;
    }
  }

  private trackWriter(id: string): void {
    this.interruptedWriters.delete(id);
    this.appServerResumed.add(id);
    // Covers blank threads, failed first turns and settings-only resumes.
    this.scheduleWriterRelease(id);
    this.scheduleAppServerRetire();
  }

  private cancelWriterTimer(id: string): void {
    const timer = this.writerTimers.get(id);
    if (timer !== undefined) clearTimeout(timer);
    this.writerTimers.delete(id);
  }

  private resetWriterTracking(): void {
    clearTimeout(this.handoffTimer);
    this.handoffTimer = undefined;
    this.interruptedWriters.clear();
    this.spawned.clear();
    for (const timer of this.writerTimers.values()) clearTimeout(timer);
    this.writerTimers.clear();
    this.releasingWriters.clear();
    this.appServerResumed.clear();
  }

  /** Scope handoff to one writer. Another turn, including a child of an
   * interrupted turn, may still need the same app-server connection. */
  private scheduleWriterRelease(id: string, delay = 650): void {
    const server = this.appServer;
    if (!server || this.disposed || !this.appServerResumed.has(id) || this.writerTimers.has(id)) return;
    const timer = setTimeout(() => {
      this.writerTimers.delete(id);
      if (server !== this.appServer || this.disposed || this.releasingWriters.has(id) ||
          !this.appServerResumed.has(id) || this.activeTurns.has(id)) return;
      void this.releaseWriter(server, id);
    }, delay);
    timer.unref?.();
    this.writerTimers.set(id, timer);
  }

  private releaseWriter(server: CodexAppServer, id: string): Promise<void> {
    const pending = this.releasingWriters.get(id);
    if (pending) return pending;
    this.cancelWriterTimer(id);
    const release = this.releaseIdleWriter(server, id).finally(() => {
      if (this.releasingWriters.get(id) === release) this.releasingWriters.delete(id);
    });
    this.releasingWriters.set(id, release);
    return release;
  }

  private nativeQueueCount(id: string, missing = 0): number {
    // A successful GROUP BY omits empty queues. A stale snapshot must not
    // keep a writer alive after the final native submission was consumed.
    const counts = readQueueCounts(CODEX_HOME);
    return counts ? counts.get(id) ?? 0 : this.visibleNativeQueue(id).length || missing;
  }

  /** A temporarily unreadable index isn't proof of an empty queue. Ask for a
   * single item only when the normal SQLite fast path cannot answer. */
  private async hasBacklog(server: CodexAppServer | null, id: string): Promise<boolean> {
    const count = this.nativeQueueCount(id, -1);
    if (count >= 0 || !server) return count > 0;
    try {
      return !await this.queueEmpty(server, id);
    } catch (error) {
      if (queueMethodMissing(error)) return false;
      throw new AgentError('BUSY', '暂时无法核对 Codex 的排队顺序，本条未发送。请刷新后再试。', true);
    }
  }

  /** Only a *loaded* writer can start the native queue. A foreign read may
   * project a running turn as interrupted, so this is never a grant to write. */
  private async interruptedQueue(server: CodexAppServer, id: string): Promise<boolean> {
    try {
      const result = await server.request<{ data?: { status?: string }[] }>(
        'thread/turns/list', { threadId: id, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' }, 3500);
      return result.data?.[0]?.status === 'interrupted';
    } catch { return false; }
  }

  private writerBusy(id: string, allowPending = false): boolean {
    return this.activeTurns.has(id) || this.endedDuringStart.has(id) || this.sending.has(id) ||
      this.steering.has(id) || this.awaitingSettings.has(id) || this.waitingApproval.has(id) ||
      (!allowPending && this.pendingWrites.has(id)) || !!this.queuedTurns.get(id)?.length ||
      [...this.inputs.values()].some(input => input.id === id) ||
      [...this.approvalRequests.values()].some(request => request.sessionId === id) ||
      [...this.answering].some(key => key.startsWith(id + ':'));
  }

  private async releaseIdleWriter(server: CodexAppServer, id: string): Promise<void> {
    const generation = server.generation;
    const current = () => server === this.appServer && server.generation === generation &&
      !this.disposed && (this.appServerResumed.has(id) || this.interruptedWriters.has(id));
    if (!current()) return;
    if (this.writerBusy(id, this.pendingWrites.has(id) && this.nativeQueueCount(id) > 0)) return this.scheduleWriterRelease(id);
    try {
      // A turn may already have started from Codex's shared queue. Confirm
      // the server is idle and recheck local control ops after the await.
      const info = await server.request<{ thread?: { status?: { type?: string } } }>(
        'thread/read', { threadId: id, includeTurns: false }, 4000);
      if (!current()) return;
      const status = info.thread?.status?.type;
      // Codex deliberately stops polling after an interrupt. A persisted,
      // paused queue must not make this helper keep the writer indefinitely.
      const queued = status === 'idle' && this.nativeQueueCount(id) > 0;
      const paused = queued && await this.interruptedQueue(server, id);
      if (!current()) return;
      if (this.writerBusy(id, paused) || status === 'active' || (queued && !paused)) {
        this.scheduleWriterRelease(id);
        return;
      }
      if (status !== 'idle' && status !== 'systemError' && status !== 'notLoaded') {
        return this.scheduleWriterRelease(id, 2500);
      }
      if (status !== 'notLoaded') {
        const result = await server.request<{ status?: string }>('thread/unsubscribe', { threadId: id }, 4000);
        if (!['unsubscribed', 'notSubscribed', 'notLoaded'].includes(result.status ?? '')) {
          return this.scheduleWriterRelease(id, 2500);
        }
      }
      if (current() && !this.activeTurns.has(id)) {
        this.appServerResumed.delete(id);
        this.sessionEmits.delete(id);
        this.clearRuntimeSettings(id);
      }
    } catch (error) {
      if (!current()) return;
      // Retry this thread even if a sibling keeps the helper alive. Older
      // runtimes with no unsubscribe support still retire on process idle.
      if (!(error instanceof CodexAppServerError && error.code === -32601)) this.scheduleWriterRelease(id, 2500);
      if (!this.appServerRetireTimer) this.scheduleAppServerRetire();
    }
  }

  /** Only this helper's loaded threads can be released here. History and
   * the files under thread-writer-locks also contain desktop-owned threads. */
  private async loadedThreadIds(server: CodexAppServer): Promise<Set<string> | undefined> {
    const ids = new Set<string>();
    let cursor: string | undefined;
    try {
      for (let page = 0; page < 8; page++) {
        const result: { data?: string[]; nextCursor?: string | null } = await server.request(
          'thread/loaded/list', { limit: 100, cursor }, 2000);
        if (!Array.isArray(result.data) || !result.data.every(id => typeof id === 'string')) return;
        for (const id of result.data) ids.add(id);
        if (!result.nextCursor) return ids;
        cursor = result.nextCursor;
      }
    } catch { /* Older servers: the normal idle-retire path still runs. */ }
    return undefined;
  }

  // A child can message an interrupted parent minutes after thread/closed.
  // Check only this helper's loaded IDs while it is still serving other work.
  // Never take a writer or poll the desktop to perform this cleanup.
  private watchInterruptedWriters(server: CodexAppServer): void {
    if (this.handoffTimer || !this.interruptedWriters.size || this.disposed || server !== this.appServer) return;
    const generation = server.generation;
    this.handoffTimer = setTimeout(async () => {
      const loaded = await this.loadedThreadIds(server);
      if (server !== this.appServer || generation !== server.generation || this.disposed) return;
      this.handoffTimer = undefined;
      for (const id of this.interruptedWriters) {
        if (loaded?.has(id) && !this.writerBusy(id) && !this.writerTimers.has(id)) {
          void this.releaseWriter(server, id);
        }
      }
      this.watchInterruptedWriters(server);
    }, 2000);
    this.handoffTimer.unref?.();
  }

  /** An interrupt acknowledgement can precede both the final idle status
   * and actual removal from the helper. Never resume a thread to check it. */
  private async interruptHandoff(server: CodexAppServer, id: string, owned: boolean): Promise<AiInterruptData['writerStatus']> {
    const generation = server.generation;
    const current = () => server === this.appServer && generation === server.generation && !this.disposed;
    if (!current()) return 'pending';
    if (!this.appServerRetireTimer) this.scheduleAppServerRetire();
    if (!owned) {
      const loaded = await this.loadedThreadIds(server);
      if (!current() || !loaded) return 'pending';
      if (!loaded.has(id)) return 'notOwned';
    }
    if (this.activeTurns.has(id) || this.sending.has(id)) return 'pending';
    this.interruptedWriters.add(id);
    this.watchInterruptedWriters(server);
    await this.releaseWriter(server, id);
    for (const ms of [0, 100, 250, 500]) {
      if (ms) await new Promise(resolve => setTimeout(resolve, ms));
      if (!current() || !this.interruptedWriters.has(id) || this.activeTurns.has(id)) return 'pending';
      const loaded = await this.loadedThreadIds(server);
      if (!current() || !loaded || !this.interruptedWriters.has(id) ||
          this.activeTurns.has(id) || this.sending.has(id)) return 'pending';
      if (!loaded.has(id)) {
        this.cancelWriterTimer(id);
        this.appServerResumed.delete(id);
        this.sessionEmits.delete(id);
        this.clearRuntimeSettings(id);
        return 'released';
      }
      if (this.writerBusy(id) || this.nativeQueueCount(id)) return 'pending';
      if (ms === 250) await this.releaseWriter(server, id);
    }
    return 'pending';
  }

  /** Compatibility fallback and process cleanup after every writer is idle. */
  private scheduleAppServerRetire(): void {
    if (this.appServerRetireTimer !== undefined) clearTimeout(this.appServerRetireTimer);
    const timer = setTimeout(() => {
      this.appServerRetireTimer = undefined;
      this.retireIdleAppServer();
    }, 10_000);
    (timer as unknown as { unref?: () => void }).unref?.();
    this.appServerRetireTimer = timer;
  }

  /** The local FIFO applies to turns already driven by AIOmne. */
  private drainQueuedTurn(id: string): void {
    if (this.sending.has(id) || this.steering.has(id) || this.pendingWrites.has(id) || this.disposed) return;
    const pending = this.queuedTurns.get(id);
    if (pending?.length && this.appServer && this.runtimeOutdated(this.appServer) &&
        (this.appServerBusy(this.appServer) || !this.canReplaceRuntime(this.appServer))) {
      // A different turn is still using the old build. Leave the FIFO intact.
      this.scheduleAppServerRetire();
      return;
    }
    const next = pending?.shift();
    if (!next) {
      this.queuedTurns.delete(id);
      return;
    }
    if (pending && pending.length > 0) this.queuedTurns.set(id, pending);
    else this.queuedTurns.delete(id);
    next.emit({
      seq: nextLiveSeq(),
      time: Date.now(),
      kind: 'queue.dequeue',
      text: next.text,
      control: { source: 'codex queue', live: true, queueId: next.id, ...imageCount(next.attachments?.length) },
    });
    void this.send({
      provider: PROVIDER, id, text: next.text, attachments: next.attachments, model: next.model, effort: next.effort,
    }, next.emit).catch((error: unknown) => {
      next.emit({
        seq: nextLiveSeq(),
        time: Date.now(),
        kind: 'error',
        text: `queued message failed: ${(error as Error).message}`,
        control: { source: 'codex queue', live: true },
      });
    });
  }

  /** Release the writer locks by shutting the idle control channel down. */
  private retireIdleAppServer(): void {
    if (this.disposed || this.appServer === null) return;
    if (this.activeTurns.size > 0 || this.inputs.size > 0 || this.approvalRequests.size) return;
    if (this.appServerBusy(this.appServer) || this.sending.size || this.steering.size || this.answering.size ||
        this.drainingPending || Date.now() - this.lastControlAt < 8000) {
      this.scheduleAppServerRetire();
      return;
    }
    const outdated = this.runtimeOutdated(this.appServer);
    if (outdated && !this.canReplaceRuntime(this.appServer)) {
      this.scheduleAppServerRetire();
      return;
    }
    this.releaseAppServer(this.appServer, outdated ? 'Codex installation changed' : 'idle release');
  }

  private releaseAppServer(appServer: CodexAppServer, reason: string): void {
    if (this.appServerRetireTimer !== undefined) clearTimeout(this.appServerRetireTimer);
    this.appServerRetireTimer = undefined;
    this.appServer = null;
    this.clearRuntimeSettings();
    this.appServerState = 'unknown';
    this.resetWriterTracking();
    this.appServerResumedGeneration = -1;
    this.sessionEmits.clear();
    this.logControl('info', `retiring control app-server (pid ${appServer.pid}): ${reason}`);
    appServer.dispose(reason);
    for (const id of this.queuedTurns.keys()) {
      if (!aiControl.get(PROVIDER, id)) this.drainQueuedTurn(id);
    }
  }

  /** One app-server request with AIOmne error mapping (timeout/unsupported/not-found). */
  private async callAppServer<T>(appServer: CodexAppServer, method: string, params: unknown, op: string): Promise<T> {
    if (method === 'thread/start' || method === 'thread/fork' || method === 'turn/start') {
      this.requireCurrentRuntime(appServer);
    }
    try {
      this.lastControlAt = Date.now();
      return await appServer.request<T>(method, params);
    } catch (error) {
      if (method === 'thread/start' || method === 'thread/fork') this.scheduleAppServerRetire();
      throw this.mapAppServerError(error, op);
    }
  }

  /** Provider/app-server failure → structured `AgentError` (never loses the reason). */
  private mapAppServerError(error: unknown, op: string): AgentError {
    if (error instanceof AgentError) return error;
    const rpc = error instanceof CodexAppServerError ? error : null;
    const message = (error as Error)?.message ?? String(error);
    if (rpc?.timeout) return new AgentError('TIMEOUT', `${op}: ${message}`, true);
    if (rpc?.code === -32601) {
      return new AgentError(
        'UNSUPPORTED',
        `${op}: this codex app-server does not implement ${rpc.method ?? 'the required method'} — update the Codex app (${message})`,
      );
    }
    if (/not found|no such (thread|conversation|turn)|unknown thread|no active turn|not steerable/i.test(message)) {
      return new AgentError('NOT_FOUND', `${op}: ${message}`);
    }
    if (/invalid (params|request)|must be|required/i.test(message)) {
      return new AgentError('BAD_REQUEST', `${op}: ${message}`);
    }
    return new AgentError('INTERNAL', `${op}: ${message}`);
  }

  /** The live turn id for a session (tracked locally, else queried from the server). */
  private async resolveActiveTurn(appServer: CodexAppServer, id: string, loaded = false): Promise<string | undefined> {
    const tracked = this.activeTurns.get(id);
    if (tracked) return tracked;
    // A history query can see a desktop-owned turn. It never grants control
    // of that turn and must not keep our unrelated writers alive.
    if (this.appServer !== appServer || (!loaded && !this.appServerResumed.has(id)) ||
        this.appServerResumedGeneration !== appServer.generation || this.releasingWriters.has(id)) return;
    try {
      const response = await appServer.request<Record<string, unknown>>(
        'thread/turns/list',
        { threadId: id, limit: 5, sortDirection: 'desc', itemsView: 'notLoaded' },
        15_000,
      );
      if (this.appServer !== appServer || (!loaded && !this.appServerResumed.has(id)) ||
          this.appServerResumedGeneration !== appServer.generation) return;
      const turn = asRecord(asArray(response?.data)[0]);
      return this.activeTurns.get(id) ?? (turn?.status === 'inProgress' ? str(turn.id) : undefined);
    } catch {
      /* older servers may not expose the turns list; no active turn then */
    }
    return undefined;
  }

  /** A response and its turn/completed notification can arrive in one stdout
   * chunk. The notification runs before the promise resumes, so only use the
   * response to fill a missing live id if that turn has not already ended. */
  private async startAppServerTurn(
    appServer: CodexAppServer, id: string, input: Record<string, unknown>[],
    opts: { model?: string; effort?: string; approvalPolicy?: string; sandbox?: CodexSandboxMode },
    op: 'ai.send' | 'ai.new',
  ): Promise<string | undefined> {
    const ended = new Set<string>();
    this.endedDuringStart.set(id, ended);
    try {
      const response = await this.callAppServer<Record<string, unknown>>(appServer, 'turn/start', {
        threadId: id, input,
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.effort ? { effort: opts.effort } : {}),
        ...(opts.approvalPolicy ? { approvalPolicy: opts.approvalPolicy } : {}),
        ...(opts.sandbox ? { sandboxPolicy: sandboxPolicyOf(opts.sandbox) } : {}),
      }, op);
      const turn = asRecord(response?.turn);
      const turnId = str(turn?.id);
      if (turnId && this.appServer === appServer && this.endedDuringStart.get(id) === ended &&
          !ended.has(turnId) && !this.activeTurns.has(id) && (turn?.status === undefined || turn.status === 'inProgress')) {
        this.activeTurns.set(id, turnId);
      }
      return turnId;
    } finally {
      if (this.endedDuringStart.get(id) === ended) this.endedDuringStart.delete(id);
    }
  }

  /** Acquire the original thread, even if the queue came from a different
   * client. A resume can start the oldest submission, never skip ahead of it.
   * Only a definite refusal of thread/resume may be retried. */
  private async acquireForSend(server: CodexAppServer, id: string, ref: CodexFileRef | undefined,
    backlog: boolean, emit: AiLiveEmit): Promise<boolean> {
    const generation = server.generation;
    const current = () => !this.disposed && this.appServer === server && server.generation === generation;
    const canRetry = () => ref && !backlog && !ref.catalog?.archived &&
      ref.catalog?.threadSource !== 'subagent' && ref.catalog?.threadSource !== 'guardian_review' &&
      !ref.catalog?.open && !this.states.get(id)?.openTurn && !this.handoffBusy(id) && !desktopApprovals.writerState(id) &&
      !this.nativeQueueCount(id);
    const previous = this.sessionEmits.get(id);
    if (backlog && !previous) this.sessionEmits.set(id, emit);
    try {
      const delays = [300, 700, 1400];
      const deadline = Date.now() + 3200;
      for (let i = 0; ; i++) {
        try {
          const idle = await this.resumeAppServerThread(server, id, i ? 5000 : 60_000);
          return idle && !backlog;
        } catch (error) {
          const delay = delays[i];
          if (!writerConflict(error)) {
            // Once an external writer was confirmed, don't fall through to a
            // second CLI on an unrelated failure in the retry window.
            if (i) throw this.mapAppServerError(error, 'ai.send');
            throw error;
          }
          const refusedId = /\bthread\s+(\S+)\s+already has an active writer\b/i.exec((error as Error).message)?.[1];
          if (refusedId && refusedId !== id) throw queueChanged();
          if (!current()) throw new AgentError('BUSY', 'Codex 连接已变化，消息未发送。请刷新后重试。', true);
          if (delay === undefined || !canRetry()) throw error;
          if (!i && ref) await this.refreshTurn(ref);
          if (Date.now() + delay > deadline || !canRetry()) throw error;
          await new Promise(resolve => setTimeout(resolve, delay));
          if (!current()) throw new AgentError('BUSY', 'Codex 连接已变化，消息未发送。请刷新后重试。', true);
          if (!canRetry() || Date.now() > deadline) throw error;
        }
      }
    } finally {
      if (backlog && !previous && !this.appServerResumed.has(id) && this.sessionEmits.get(id) === emit) {
        this.sessionEmits.delete(id);
      }
    }
  }

  /** `ai.send` over the runtime protocol: resume the thread, then `turn/start`. */
  private async sendViaAppServer(
    appServer: CodexAppServer,
    id: string,
    text: string,
    emit: AiLiveEmit,
    opts: { attachments?: AiAttachment[]; model?: string; effort?: string; approvalPolicy?: string; sandbox?: CodexSandboxMode } = {},
    acquire?: { ref?: CodexFileRef; backlog: boolean },
  ): Promise<AiSendData | undefined> {
    const idle = acquire ? await this.acquireForSend(appServer, id, acquire.ref, acquire.backlog, emit)
      : await this.resumeAppServerThread(appServer, id);
    // A different client can append or start work during resume. Never
    // attribute that turn to our request or race it with another turn/start.
    if (!idle || this.activeTurns.has(id)) return;
    if (await this.hasBacklog(appServer, id) || this.activeTurns.has(id)) return;
    if (this.disposed || appServer !== this.appServer || !this.appServerResumed.has(id) ||
        appServer.generation !== this.appServerResumedGeneration) throw queueChanged();
    const inputs = this.messageInputs(text, opts.attachments, 'ai.send');
    // Register the live sink *before* the request: the first turn/started/item
    // notifications can share one stdout chunk with the turn/start response, so
    // they may be dispatched before the send promise resolves.
    this.sessionEmits.set(id, emit);
    const turnId = await this.startAppServerTurn(appServer, id, inputs, opts, 'ai.send');
    this.logControl('info', `ai.send -> turn/start (thread ${id}${turnId !== undefined ? `, turn ${turnId}` : ''})`);
    return {
      provider: PROVIDER,
      id,
      started: true,
      ...(appServer.pid !== undefined ? { pid: appServer.pid } : {}),
      via: `${VIA_APP_SERVER} turn/start`,
    };
  }

  /**
   * `ai.send`: app-server `turn/start` (thread resumed first) when the runtime
   * protocol is available; otherwise the phase-2 CLI fallback
   * `codex exec resume <id> --json <text>` (stdout JSONL classified live).
   */
  async send(args: AiSendArgs, emit: AiLiveEmit, allowIdleHandoff = false): Promise<AiSendData> {
    const id = this.validateSessionId(args.id, 'ai.send');
    const poll = this.nativePolls.get(id);
    if (poll) await poll.catch(() => {});
    if (this.disposed) throw new AgentError('BUSY', '连接已关闭，消息未发送。');
    if (aiControl.get(PROVIDER, id) || this.activeTurns.has(id) || this.sending.has(id)) {
      throw new AgentError('BUSY', `ai.send: a run is already in flight for session ${id}`, true);
    }
    if (this.pendingWrites.has(id)) {
      throw new AgentError('BUSY', 'ai.send: a message is already waiting for the Codex writer', true);
    }
    this.sending.add(id);
    try {
      return await this.dispatchSend(args, emit, allowIdleHandoff);
    } finally {
      this.sending.delete(id);
      // A fast turn can finish before its transcript confirmation returns.
      if (!this.activeTurns.has(id) && !aiControl.get(PROVIDER, id)) this.drainQueuedTurn(id);
    }
  }

  private turnOptions(args: AiSendArgs) {
    const model = this.validateModel(args.model, 'ai.send');
    const effort = this.validateEffort(args.effort, 'ai.send');
    const approvalPolicy = approvalOf(args.approvalPolicy, 'ai.send');
    const sandbox = sandboxModeOf(args.permissionMode, 'ai.send');
    return { model, effort, approvalPolicy, sandbox, attachments: args.attachments };
  }

  private async dispatchSend(args: AiSendArgs, emit: AiLiveEmit, allowIdleHandoff: boolean): Promise<AiSendData> {
    const id = args.id;
    if (args.attachments?.length) this.validateImages(args.attachments, 'ai.send');
    const text = args.attachments?.length && !args.text ? '' : this.validateText(args.text, 'ai.send');
    const options = this.turnOptions(args);
    const overrides = Boolean(options.model || options.effort || options.approvalPolicy || options.sandbox);
    // Confirm only when the thread has a durable transcript to check (a test shim
    // has none). Discover it rather than relying on a prior listing.
    const ref = (await this.discover(false, true)).find((ref) => ref.id === id);
    const confirmable = !!ref;
    const baseline = this.userMessageBaseline(id);
    // A turn already in flight means the new one is queued behind it and its user
    // message only lands when that turn ends - not a silent loss.
    const hadActiveTurn = this.activeTurns.has(id);
    let appServerFailure = '';
    const appServer = await this.ensureAppServer();
    if (appServer) this.requireCurrentRuntime(appServer);
    // The native index is authoritative, including an empty result. The
    // delivery tracker can lag consumption until its next background poll.
    const backlog = await this.hasBacklog(appServer, id);
    if (this.disposed || (appServer && this.appServer !== appServer)) throw queueChanged();
    if (backlog && !appServer) {
      throw new AgentError('BUSY', 'Codex 还有排队消息。无法确认队列顺序，本条未发送。', true);
    }
    if (appServer) {
      try {
        const result = await this.sendViaAppServer(appServer, id, text, emit, options, { ref, backlog });
        if (!result) return this.queueForWriter(appServer, args, emit, overrides);
        // Check only direct turns. Queued input may wait for a long-running turn.
        if (confirmable && !hadActiveTurn && !(await this.confirmUserMessage(id, text, baseline, 30_000))) {
          throw new AgentError(
            'TIMEOUT',
            'ai.send: Codex accepted the turn but the transcript has not confirmed it. Check the conversation before resending.',
          );
        }
        result.activeTurnId = this.activeTurns.get(id);
        return result;
      } catch (error) {
        if (!(error instanceof CodexAppServerError) || error.timeout) throw this.mapAppServerError(error, 'ai.send');
        // Handshake/thread-resume failed before any turn was started: the
        // phase-2 CLI path still knows how to resume by name.
        appServerFailure = error.message;
        if (writerConflict(error)) {
          // Do not unsubscribe a conversation just because it was opened, read,
          // queued, or viewed via a share. A paired send must first encounter
          // a real writer conflict, then the owner rechecks idle on its wire.
          if (allowIdleHandoff && !backlog && ref && desktopApprovals.writerState(id) === 'idle' &&
              await this.requestIdleHandoff(ref, appServer)) {
            return this.parkPending(args, emit, true);
          }
          // The desktop keeps its writer. Let that same process pick up the
          // submission, preserving its approvals, conversation and context.
          return this.queueForWriter(appServer, args, emit, overrides);
        }
        if (backlog) throw this.mapAppServerError(error, 'ai.send');
        if (!options.model && !options.effort) {
          this.logControl('warn', `app-server send failed before the turn started (${error.message}); using the CLI fallback`);
        }
      }
    } else {
      appServerFailure = this.appServerError ?? 'app-server unavailable';
    }
    if (options.model || options.effort) {
      throw new AgentError('UNSUPPORTED', '当前 Codex 连接无法按指定的模型或推理强度继续会话，消息未发送。请重新连接后重试。');
    }
    if (!text && args.attachments?.length) {
      throw new AgentError('UNSUPPORTED', '仅图片消息需要 Codex 应用服务，请重新连接或添加文字后重试');
    }
    const cli = this.requireCli('ai.send');
    // `codex exec resume -i` carries images, so attachments survive the fallback.
    const imagePaths = this.attachmentPaths(args.attachments, 'ai.send');
    const viaParts = [`codex exec resume ${id} --json`];
    if (imagePaths.length) viaParts.push(`${imagePaths.length} image${imagePaths.length === 1 ? '' : 's'}`);
    if (overrides) viaParts.push(`overrides ignored (app-server unavailable: ${appServerFailure || 'unknown'})`);
    const via = viaParts.join(' · ');
    const argv = ['exec', 'resume', id, '--json'];
    for (const image of imagePaths) argv.push('-i', image);
    // The prompt is normally an argv element (as specified for the wire); `-`
    // means "read stdin", used for prompts that start with '-' (flag collision)
    // and for long prompts that would approach the Windows command-line limit.
    let stdinText: string | undefined;
    if (text.startsWith('-') || text.length > 6000) {
      argv.push('-');
      stdinText = text;
    } else {
      argv.push(text);
    }
    const result = await this.startStreamingRun(cli, argv, { id, emit, via, stdinText });
    // The CLI resolves on spawn; a thread the Codex app holds would look started
    // while nothing is ever written. Fail instead of pretending.
    if (confirmable && !(await this.confirmUserMessage(id, text, baseline, 15_000))) {
      try {
        await this.interrupt({ provider: PROVIDER, id });
      } catch {
        /* best effort */
      }
      throw new AgentError(
        'TIMEOUT',
        `ai.send: Codex CLI delivery unconfirmed. Check the original conversation before resending${appServerFailure ? ` (${appServerFailure})` : ''}`,
        true,
      );
    }
    return result;
  }

  /** Transcript file size of the thread before a send (0 when unknown). */
  private userMessageBaseline(id: string): number {
    try {
      const ref = this.discoverCache?.files.find((candidate) => candidate.id === id);
      return ref && !ref.file.endsWith('.zst') ? fs.statSync(ref.file).size : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Wait until the thread's transcript records the user message we just sent.
   *
   * Reads the rollout file directly instead of the parsed event cache: a fresh
   * state may not have parsed the appended tail yet, and the question is only
   * whether the bytes arrived.
   */
  private async confirmUserMessage(id: string, text: string, baseline: number, timeoutMs: number): Promise<boolean> {
    const needle = text.replace(/\s+/g, ' ').trim();
    if (!needle) return true;
    const escaped = JSON.stringify(text).slice(1, -1);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const ref = (await this.discover(false, true)).find((candidate) => candidate.id === id);
      if (ref && !ref.file.endsWith('.zst')) {
        try {
          const size = fs.statSync(ref.file).size;
          if (size > baseline || baseline === 0) {
            const handle = await fs.promises.open(ref.file, 'r');
            try {
              const length = Math.max(0, size - baseline);
              const buf = Buffer.alloc(length);
              await handle.read(buf, 0, length, baseline);
              const slice = buf.toString('utf8').replace(/\s+/g, ' ');
              if (slice.includes(needle) || slice.includes(escaped)) return true;
            } finally {
              await handle.close();
            }
          }
        } catch {
          /* file may be mid-write; retry */
        }
      }
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }

  /* ------------------------------------------------------------- ai.new */

  /**
   * `ai.new`: start a fresh Codex thread. The app-server channel does it
   * properly (`thread/start` + optional first `turn/start`); the CLI fallback
   * runs `codex exec --json <text>` and takes the thread id from the
   * `thread.started` record, which is why the CLI needs a first message.
   */
  async create(args: AiNewArgs, emit: AiNewEmit): Promise<AiNewData> {
    if (args.text !== undefined && !args.text.trim()) {
      throw new AgentError('BAD_REQUEST', 'ai.new: text must not be empty when provided');
    }
    const text = args.text?.trim() ? this.validateText(args.text, 'ai.new') : undefined;
    const cwd = await this.validateCwd(args.cwd, 'ai.new');
    const model = this.validateModel(args.model, 'ai.new');
    const effort = this.validateEffort(args.effort, 'ai.new');
    const approvalPolicy = approvalOf(args.approvalPolicy, 'ai.new');
    const sandbox = sandboxModeOf(args.permissionMode, 'ai.new');
    const appServer = await this.ensureAppServer();
    if (appServer) {
      try {
        return await this.createViaAppServer(appServer, {
          ...(cwd ? { cwd } : {}),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          ...(approvalPolicy ? { approvalPolicy } : {}),
          ...(sandbox ? { sandbox } : {}),
          ...(args.attachments?.length ? { attachments: args.attachments } : {}),
          ...(text ? { text } : {}),
          emit,
        });
      } catch (error) {
        if (!(error instanceof CodexAppServerError) || error.timeout) throw this.mapAppServerError(error, 'ai.new');
        this.logControl('warn', `app-server thread/start failed (${error.message}); using the CLI fallback`);
      }
    }
    if (effort) {
      throw new AgentError('UNSUPPORTED', '当前 Codex 连接无法指定推理强度，未创建会话。请重新连接后重试。');
    }
    if (args.attachments?.length || approvalPolicy || sandbox) {
      throw new AgentError(
        'UNSUPPORTED',
        'ai.new: attachments and approval/sandbox overrides need the codex app-server control channel (the CLI fallback cannot carry them)',
      );
    }
    const cli = this.requireCli('ai.new');
    if (!text) {
      throw new AgentError(
        'UNSUPPORTED',
        'ai.new: creating an empty Codex thread needs the app-server control channel (the CLI always runs a first turn)',
      );
    }
    const argv = ['exec', '--json', '--skip-git-repo-check'];
    if (cwd) argv.push('-C', cwd);
    if (model) argv.push('-m', model);
    const via = `codex exec --json (new thread)`;
    let stdinText: string | undefined;
    if (text.startsWith('-') || text.length > 6000) {
      argv.push('-');
      stdinText = text;
    } else {
      argv.push(text);
    }
    return this.startNewThreadRun(cli, argv, { emit, via, ...(stdinText !== undefined ? { stdinText } : {}) });
  }

  /** `ai.new` over the runtime protocol: `thread/start`, then `turn/start`. */
  private async createViaAppServer(
    appServer: CodexAppServer,
    opts: {
      cwd?: string;
      model?: string;
      effort?: string;
      approvalPolicy?: string;
      sandbox?: CodexSandboxMode;
      attachments?: AiAttachment[];
      text?: string;
      emit: AiNewEmit;
    },
  ): Promise<AiNewData> {
    const params: Record<string, unknown> = {};
    if (opts.cwd) params.cwd = opts.cwd;
    if (opts.model) params.model = opts.model;
    if (opts.approvalPolicy) params.approvalPolicy = opts.approvalPolicy;
    if (opts.sandbox) params.sandbox = opts.sandbox;
    const response = await this.callAppServer<Record<string, unknown>>(appServer, 'thread/start', params, 'ai.new');
    const thread = asRecord(response?.thread) ?? response;
    const id = str(thread?.id);
    if (!id) throw new AgentError('UNSUPPORTED', 'ai.new: codex thread/start returned no thread id');
    this.captureSettings(id, response);
    this.trackWriter(id);
    const inputs = this.messageInputs(opts.text ?? '', opts.attachments, 'ai.new');
    let started = false;
    if (inputs.length) {
      // Same chunking race as ai.send: register the sink before the request.
      this.sessionEmits.set(id, (event) => opts.emit(id, event));
      try {
        await this.startAppServerTurn(appServer, id, inputs, opts, 'ai.new');
        started = true;
      } catch (error) {
        // The thread exists: report the failed first turn on the session instead
        // of pretending the whole ai.new failed.
        const message = error instanceof Error ? error.message : String(error);
        this.logControl('warn', `ai.new: thread ${id} created but turn/start failed (${message})`);
        opts.emit(id, {
          seq: nextLiveSeq(),
          time: Date.now(),
          kind: 'error',
          text: `ai.new: thread started but the first turn failed: ${message}`,
          control: { source: 'codex.appserver', live: true },
        });
      }
    }
    this.logControl('info', `ai.new -> thread/start (thread ${id}${started ? ', turn started' : ''})`);
    return {
      provider: PROVIDER,
      id,
      started,
      ...(appServer.pid !== undefined ? { pid: appServer.pid } : {}),
      via: `${VIA_APP_SERVER} thread/start`,
    };
  }

  /**
   * CLI fallback for `ai.new`: the new thread id only exists in the first
   * `thread.started` stdout record, so the run is registered under a
   * provisional key and re-keyed as soon as the id is known (interrupt/queue
   * then address the real session).
   */
  private startNewThreadRun(
    cli: CodexCli,
    argv: string[],
    opts: { emit: AiNewEmit; via: string; stdinText?: string },
  ): Promise<AiNewData> {
    return new Promise<AiNewData>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = spawnCli(cli.path, argv);
      } catch (e) {
        reject(new AgentError('UNSUPPORTED', `ai.new: cannot start Codex CLI: ${(e as Error).message}`));
        return;
      }
      let sessionId = '';
      const run = aiControl.startRun({
        provider: PROVIDER,
        id: `pending-${String(child.pid ?? Date.now())}`,
        kind: 'send',
        via: opts.via,
        child,
        emit: (event) => {
          if (sessionId) opts.emit(sessionId, event);
        },
      });
      let settled = false;
      let stdoutBuf = '';
      let stderrBuf = '';
      let terminalSeen = false;
      const emitLine = (line: string): void => {
        if (!line.trim()) return;
        const obj = parseJsonLine(line);
        if (obj === undefined) {
          opts.emit(sessionId, {
            seq: nextLiveSeq(),
            time: Date.now(),
            kind: 'raw',
            text: line.slice(0, 4000),
            control: { source: 'stdout', live: true },
          });
          return;
        }
        const record = asRecord(obj);
        if (!sessionId && str(record?.type) === 'thread.started') {
          const id = str(record?.thread_id);
          if (id) {
            sessionId = id;
            aiControl.rekey(run, id);
            if (!settled) {
              settled = true;
              if (opts.stdinText !== undefined) {
                try {
                  child.stdin?.end(opts.stdinText);
                } catch {
                  /* already closed */
                }
              }
              resolve({
                provider: PROVIDER,
                id,
                started: true,
                ...(child.pid !== undefined ? { pid: child.pid } : {}),
                via: opts.via,
              });
            }
          }
        }
        if (!sessionId) return;
        const event = classifyCodexExecRecord(obj, nextLiveSeq(), Date.now());
        if (event.kind === 'turn.end') terminalSeen = true;
        opts.emit(sessionId, { ...event, control: { ...(event.control ?? {}), source: 'stdout', live: true } });
      };
      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        if (stdoutBuf.length > EXEC_LINE_MAX) {
          if (sessionId) {
            opts.emit(sessionId, {
              seq: nextLiveSeq(),
              time: Date.now(),
              kind: 'raw',
              text: stdoutBuf.slice(0, 4000),
              control: { source: 'stdout', live: true, truncated: true },
            });
          }
          stdoutBuf = '';
        }
        let nl = stdoutBuf.indexOf('\n');
        while (nl >= 0) {
          const line = stdoutBuf.slice(0, nl);
          stdoutBuf = stdoutBuf.slice(nl + 1);
          emitLine(line);
          nl = stdoutBuf.indexOf('\n');
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
        if (stderrBuf.length > 64 * 1024) stderrBuf = stderrBuf.slice(-64 * 1024);
      });
      child.on('error', (error) => {
        if (!settled) {
          settled = true;
          aiControl.finish(run);
          reject(new AgentError('UNSUPPORTED', `ai.new: failed to run Codex CLI: ${error.message}`));
        } else if (sessionId) {
          opts.emit(sessionId, {
            seq: nextLiveSeq(),
            time: Date.now(),
            kind: 'error',
            text: error.message,
            control: { source: 'codex', live: true },
          });
        }
      });
      child.on('close', (code) => {
        if (stdoutBuf.trim()) emitLine(stdoutBuf);
        stdoutBuf = '';
        const tail = stderrBuf.trim();
        if (sessionId) {
          if (code !== 0 && !run.interrupted) {
            opts.emit(sessionId, {
              seq: nextLiveSeq(),
              time: Date.now(),
              kind: 'error',
              text: tail.slice(-4000) || `Codex CLI exited with code ${String(code)}`,
              control: { source: 'stderr', exitCode: code, live: true },
            });
          }
          if (!terminalSeen || code !== 0) {
            opts.emit(sessionId, {
              seq: nextLiveSeq(),
              time: Date.now(),
              kind: 'turn.end',
              control: { source: 'codex.exec', exitCode: code, live: true, via: opts.via },
            });
          }
        }
        aiControl.finish(run);
        if (!settled) {
          settled = true;
          reject(
            new AgentError(
              'UNSUPPORTED',
              `ai.new: Codex CLI exited before reporting a thread id (code ${String(code)})${tail ? `: ${tail.slice(0, 400)}` : ''}`,
            ),
          );
        }
      });
    });
  }

  /* ------------------------------------------------- session management */

  /** A missing method is safe to retry on older app-servers. A timeout is not. */
  private async setThreadName(server: CodexAppServer, threadId: string, name: string, op: 'ai.meta' | 'ai.fork'): Promise<void> {
    const params = { threadId, name };
    this.lastControlAt = Date.now();
    try {
      await server.request('thread/name/set', params);
    } catch (error) {
      if (!(error instanceof CodexAppServerError) || error.code !== -32601 || error.timeout) {
        throw this.mapAppServerError(error, op);
      }
      await this.callAppServer(server, 'thread/setName', params, op);
    }
    this.indexCache = null;
    this.discoverCache = null;
  }

  async rename(id: string, title: string): Promise<void> {
    const threadId = this.validateSessionId(id, 'ai.meta');
    const appServer = await this.ensureAppServer();
    if (!appServer) throw new AgentError('UNSUPPORTED', this.appServerUnavailableMessage('ai.meta'));
    await this.setThreadName(appServer, threadId, title, 'ai.meta');
  }

  async renameProject(cwd: string, name: string): Promise<void> {
    const server = await this.ensureAppServer();
    if (!server) throw new AgentError('UNSUPPORTED', this.appServerUnavailableMessage('ai.meta'));
    const generation = server.generation;
    await renameCodexProject(cwd, name, (method, params) => {
      if (server !== this.appServer || !server.ready || server.generation !== generation) {
        throw new AgentError('BUSY', 'Codex 连接已变化，请刷新后重试');
      }
      return this.callAppServer(server, method, params, 'ai.meta');
    });
  }

  /** Native archive/unarchive via the app-server. */
  async archive(id: string, archived: boolean): Promise<void> {
    const appServer = await this.ensureAppServer();
    if (!appServer) throw new AgentError('UNSUPPORTED', this.appServerUnavailableMessage('ai.meta'));
    const threadId = this.validateSessionId(id, 'ai.meta');
    await this.callAppServer(appServer, archived ? 'thread/archive' : 'thread/unarchive', { threadId }, 'ai.meta');
  }

  /** Native delete via the app-server (`thread/delete`). */
  async deleteSession(id: string): Promise<void> {
    const appServer = await this.ensureAppServer();
    if (!appServer) throw new AgentError('UNSUPPORTED', this.appServerUnavailableMessage('ai.delete'));
    const threadId = this.validateSessionId(id, 'ai.delete');
    await this.callAppServer(appServer, 'thread/delete', { threadId }, 'ai.delete');
  }

  /** `ai.fork`: `thread/fork` (+ optional name and first turn). */
  async fork(args: AiForkArgs, emit: AiNewEmit): Promise<AiForkData> {
    const sourceId = this.validateSessionId(args.id, 'ai.fork');
    if (!args.pendingId) return this.forkThread(args, emit);
    if (args.text !== undefined) throw new AgentError('BAD_REQUEST', 'ai.fork: choose either pendingId or text');
    const pending = this.getPending(sourceId, args.pendingId);
    this.sending.add(sourceId);
    try {
      const result = await this.forkThread(args, emit, pending);
      // Never replay a submission in the source after attempting the new turn.
      this.removePending(sourceId, pending);
      return result;
    } finally {
      this.sending.delete(sourceId);
    }
  }

  private async forkThread(args: AiForkArgs, emit: AiNewEmit, pending?: PendingWrite): Promise<AiForkData> {
    const sourceId = args.id;
    const text = pending?.args.text ?? (args.text?.trim() ? this.validateText(args.text, 'ai.fork') : undefined);
    const appServer = await this.ensureAppServer();
    if (!appServer) throw new AgentError('UNSUPPORTED', this.appServerUnavailableMessage('ai.fork'));
    const response = await this.callAppServer<Record<string, unknown>>(
      appServer,
      'thread/fork',
      { threadId: sourceId, excludeTurns: true },
      'ai.fork',
    );
    const thread = asRecord(response?.thread) ?? response;
    const id = str(thread?.id);
    if (!id) throw new AgentError('UNSUPPORTED', 'ai.fork: thread/fork returned no thread id');
    this.captureSettings(id, response);
    this.trackWriter(id);
    this.discoverCache = null;
    const name = args.name?.trim();
    if (name) {
      try {
        await this.setThreadName(appServer, id, name.slice(0, 200), 'ai.fork');
      } catch {
        /* naming a fork is best effort */
      }
    }
    let started = false;
    if (text || pending?.args.attachments?.length) {
      try {
        const result = await this.sendViaAppServer(appServer, id, text ?? '', (event) => emit(id, event),
          pending ? this.turnOptions(pending.args) : {});
        if (!result) throw new AgentError('BUSY', '分支中已有其他任务，未发送新消息。');
        started = true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        emit(id, {
          seq: nextLiveSeq(),
          time: Date.now(),
          kind: 'error',
          text: `ai.fork: the fork exists but its first turn failed: ${message}`,
          control: { source: 'codex.appserver', live: true },
        });
      }
    }
    if (!started) this.scheduleAppServerRetire();
    this.logControl('info', `ai.fork -> thread/fork (${sourceId} -> ${id}${started ? ', turn started' : ''})`);
    return {
      provider: PROVIDER,
      id,
      sourceId,
      started,
      ...(appServer.pid !== undefined ? { pid: appServer.pid } : {}),
      via: `${VIA_APP_SERVER} thread/fork`,
    };
  }

  /**
   * Only the app-server running a turn can steer it. Resuming here could take
   * an idle writer or start queued input. Never do either for a steer request.
   */
  async steer(args: AiSteerArgs, emit: AiLiveEmit): Promise<AiSteerData> {
    const id = this.validateSessionId(args.id, 'ai.steer');
    const text = args.queueId && args.text === '' ? '' : this.validateText(args.text, 'ai.steer');
    if (this.steering.has(id)) throw new AgentError('BUSY', '上一条引导正在确认，请稍候');
    if (aiControl.get(PROVIDER, id)) throw new AgentError('UNSUPPORTED', '当前命令行任务不支持中途引导，可选择排队');
    this.steering.add(id);
    try {
      const server = await this.ensureAppServer();
      if (!server) throw new AgentError('UNSUPPORTED', this.appServerUnavailableMessage('ai.steer'));
      const expectedTurnId = this.activeTurns.get(id) ??
        (this.appServerResumed.has(id) ? await this.resolveActiveTurn(server, id) : undefined);
      if (!expectedTurnId) {
        const state = this.states.get(id);
        if (!this.appServerResumed.has(id) && (state?.openTurn || args.expectedTurnId || this.nativeQueues.has(id))) {
          throw new AgentError('BUSY', '当前任务由 Codex 桌面端或其他客户端执行，请在原客户端引导，或选择排队到下一轮');
        }
        throw new AgentError('NOT_FOUND', '当前没有可引导的任务，请刷新会话后重试');
      }
      if (args.expectedTurnId !== undefined && args.expectedTurnId !== expectedTurnId) {
        throw new AgentError('BUSY', '当前回合已变更，未提交引导，请确认最新回复后重试');
      }
      const pending = this.queuedTurns.get(id);
      const item = args.queueId !== undefined ? pending?.find((entry) => entry.id === args.queueId) : undefined;
      if (args.queueId !== undefined && (!item || visibleUserText(item.text) !== text)) {
        throw new AgentError('NOT_FOUND', '这条消息已不在本机待发队列中，未重复提交');
      }
      if (item?.model || item?.effort) {
        throw new AgentError('UNSUPPORTED', '引导无法更改当前回合的模型或推理强度，这条消息已保留在队列中。');
      }
      // Block drain until the result arrives. A rejection leaves the original
      // entry in place. On an ambiguous outcome never automatically send twice.
      const takeItem = () => {
        if (!item || !pending || this.queuedTurns.get(id) !== pending) return;
        const at = pending.indexOf(item);
        if (at < 0) return;
        pending.splice(at, 1);
        if (!pending.length) this.queuedTurns.delete(id);
        this.emitQueue(item.emit, 'queue.dequeue', item.text, 'codex queue', item.id, item.attachments?.length);
      };
      this.lastControlAt = Date.now();
      this.sessionEmits.set(id, emit);
      // Preparing images is local. If it fails we still own the queued item.
      const input = this.messageInputs(item?.text ?? text, item?.attachments, 'ai.steer');
      try {
        const response = await server.request<{ turnId?: string }>(
          'turn/steer', { threadId: id, input, expectedTurnId },
        );
        if (response?.turnId !== expectedTurnId) throw new Error('Unexpected turn acknowledgement');
      } catch (error) {
        if (error instanceof CodexAppServerError && error.code !== undefined) throw this.mapAppServerError(error, 'ai.steer');
        takeItem();
        throw new AgentError('TIMEOUT', 'Codex 未确认引导结果，请核对当前对话后再决定是否重发');
      }
      takeItem();
      // Completion can share a transport frame with the response. Never
      // restore the active turn after the completion event removed it.
      emit({
        seq: nextLiveSeq(), time: Date.now(), kind: 'steer', text: visibleUserText(text),
        control: compactControl({ source: 'codex.appserver', method: 'turn/steer',
          turnId: expectedTurnId, queueId: item?.id, ...imageCount(item?.attachments?.length), live: true }),
      });
      return { provider: PROVIDER, id, steered: true, turnId: expectedTurnId, via: VIA_APP_SERVER + ' turn/steer' };
    } finally {
      this.steering.delete(id);
      if (!this.activeTurns.has(id) && !aiControl.get(PROVIDER, id) && this.appServerResumed.has(id)) this.drainQueuedTurn(id);
    }
  }

  /** Async questions are optional notifications, not outstanding server RPCs.
   * A zero-byte local receipt survives reconnects without storing any content. */
  private skipReceipt(id: string, request: AiPendingQuestion): string {
    const key = createHash('sha256').update(JSON.stringify([
      os.hostname(), path.resolve(CODEX_HOME), id, request.turnId, request.requestId,
    ])).digest('hex');
    return path.join(HOME, '.aiomne', 'codex-skipped-questions', key);
  }

  /** Rollout-only questions are observable. A live request on the helper or
   * linked desktop connection is required for a direct tool response. */
  private pendingQuestions(id: string, state = this.states.get(id)): AiPendingQuestion[] {
    const linked = desktopApprovals.questions(id);
    const result = linked.map(row => row.request);
    const owned = this.activeTurns.get(id);
    for (const pending of this.inputs.values()) {
      if (pending.id === id) result.push(pending.request);
    }
    if (!state?.questions.size) return result;
    const projected = new Map(state.questions);
    for (const item of this.visibleNativeQueue(id)) applyQuestionReply(projected, item.text);
    // Taking a reply out of the queue and recording it in history are separate
    // writes. Keep the Web receipt as a duplicate guard during that gap.
    for (const item of this.nativeQueues.get(id) ?? []) applyQuestionReply(projected, item.text);
    for (const request of projected.values()) {
      if (this.resolvedInputs.has(id + ':' + request.requestId)) continue;
      if (owned && request.turnId && owned !== request.turnId) continue;
      if (request.mode === 'desktop') {
        if (linked.some(row => request.requestId === 'desktop:' + row.itemId)) continue;
        if (state.openTurn && !owned && !this.appServerResumed.has(id)) result.push(request);
      } else {
        if (fs.existsSync(this.skipReceipt(id, request))) continue;
        result.push({ ...request, canSkip: true, mode: owned && owned === request.turnId ? 'steer' : 'queue' });
      }
    }
    return result.sort((a, b) => a.time - b.time);
  }

  private signalInput(id: string, pending: boolean, fallback?: AiLiveEmit): void {
    const sink = this.sessionEmits.get(id) ?? fallback;
    sink?.({ seq: nextLiveSeq(), time: Date.now(), kind: 'user.input',
      control: { source: 'codex.appserver', live: true, pending } });
  }

  /** Cover the gap between a response and its matching rollout append. */
  private rememberInput(id: string, requestId: string): void {
    this.resolvedInputs.add(id + ':' + requestId);
    if (this.resolvedInputs.size > 512) this.resolvedInputs.delete(this.resolvedInputs.values().next().value!);
  }

  private closeInputs(id?: string, turnId?: string, rawId?: unknown): void {
    for (const [key, input] of this.inputs) {
      if (id && input.id !== id) continue;
      if (turnId && input.request.turnId !== turnId) continue;
      if (rawId !== undefined && input.rpc.id !== rawId) continue;
      this.inputs.delete(key);
      this.appServer?.forgetServerRequest?.(input.rpc);
      this.rememberInput(input.id, 'desktop:' + input.itemId);
      this.signalInput(input.id, false);
    }
  }

  async answer(args: AiAnswerArgs, emit: AiLiveEmit): Promise<AiAnswerData> {
    const id = this.validateSessionId(args.id, 'ai.answer');
    const { requestId, mode } = args;
    const expired = () => new AgentError('NOT_FOUND', '问题已解决、已过期或不属于本会话，请刷新后确认');
    if (args.provider !== PROVIDER || !Array.isArray(args.answers) ||
        (args.skip !== undefined && typeof args.skip !== 'boolean') ||
        (args.skip ? args.answers.length !== 0 : !args.answers.length)) {
      throw new AgentError('BAD_REQUEST', '请提交完整答案，或明确选择跳过整组问题');
    }
    if (mode === 'direct') {
      if (requestId.startsWith('desktop-input:')) {
        const linked = desktopApprovals.questions(id).find(row => row.request.requestId === requestId);
        if (!linked) throw expired();
        directReply(linked.request, args);
        const result = await desktopApprovals.answer(args);
        this.rememberInput(id, 'desktop:' + linked.itemId);
        this.signalInput(id, false, emit);
        return result;
      }
      const input = this.inputs.get(requestId);
      const server = this.appServer;
      if (!input || input.id !== id || !server?.ready || server.getServerRequest(input.rpc.id) !== input.rpc) throw expired();
      const result = directReply(input.request, args);
      // Synchronous claim and response. No answer values enter the event stream or the agent log.
      const accepted = server.respond(input.rpc.id, result);
      this.closeInputs(id, undefined, input.rpc.id);
      if (!accepted) throw expired();
      return args.skip ? { requestId, answered: false, skipped: true } : { requestId, answered: true };
    }
    if (!requestId.startsWith('async:') || (mode !== 'steer' && mode !== 'queue')) throw expired();
    const key = id + ':' + requestId;
    if (this.answering.has(key)) throw new AgentError('BUSY', '此问题正在提交中');
    this.answering.add(key);
    try {
      const server = args.skip ? null : await this.ensureAppServer();
      const detail = await this.getSession(id, { limit: 1, withRaw: false, tail: true });
      const request = detail.pendingQuestions?.find((q) => q.requestId === requestId);
      if (!request || this.resolvedInputs.has(key)) throw expired();
      if (args.skip) {
        if (!request.canSkip || request.mode !== mode) throw expired();
        const file = this.skipReceipt(id, request);
        try {
          fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
          fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw expired();
          throw new AgentError('INTERNAL', '无法在此电脑保存跳过状态，请重试。', true);
        }
        this.signalInput(id, false, emit);
        return { requestId, answered: false, skipped: true };
      }
      if (!server) throw new AgentError('UNSUPPORTED', this.appServerUnavailableMessage('ai.answer'));
      const text = this.validateText(asyncReplyText(request, args), 'ai.answer');
      if (mode === 'steer') {
        await this.steer({ provider: PROVIDER, id, expectedTurnId: request.turnId, text }, emit);
        this.rememberInput(id, requestId);
      } else {
        // Only the native shared queue can accept an answer for another writer.
        // Never fall back to a new CLI run, or turn a stale reply into a steer.
        if (this.sending.has(id) || this.activeTurns.has(id) || this.pendingWrites.has(id)) {
          throw new AgentError('BUSY', '会话状态已变化，请刷新后再提交');
        }
        this.sending.add(id);
        try {
          // A short display poll can time out. Confirm the shared queue again
          // before writing so an answer from a different client isn't replayed.
          const queued = await this.readNativeQueue(server, id);
          const remaining = new Map([[requestId, request]]);
          for (const row of queued) {
            for (const part of row.input ?? []) if (part.type === 'text' && part.text) applyQuestionReply(remaining, part.text);
          }
          if (remaining.get(requestId) !== request || this.activeTurns.has(id) || server !== this.appServer) throw expired();
          const result = await this.enqueueNative(server, { provider: PROVIDER, id, text }, emit);
          if (!result?.nativeQueued) throw new AgentError('UNSUPPORTED', '此版本 Codex 不支持共享队列，请在原客户端回答');
        } finally {
          this.sending.delete(id);
        }
      }
      this.signalInput(id, false, emit);
      return mode === 'queue' ? { requestId, answered: false, queued: true } : { requestId, answered: true };
    } finally {
      this.answering.delete(key);
    }
  }

  /**
   * `ai.approve` -> answer the pending server→client approval request with the
   * provider's decision shape on the original connection only.
   */
  async approve(args: AiApproveArgs, emit: AiLiveEmit): Promise<AiApproveData> {
    const id = this.validateSessionId(args.id, 'ai.approve');
    const requestId = String(args.requestId ?? '').trim();
    if (!requestId) throw new AgentError('BAD_REQUEST', 'ai.approve: requestId is required');
    if (args.decision !== 'allow' && args.decision !== 'deny') {
      throw new AgentError('BAD_REQUEST', 'ai.approve: decision must be "allow" or "deny"');
    }
    const scope: AiApproveScope = args.scope === 'session' ? 'session' : 'once';
    if (requestId.startsWith('desktop:')) {
      const result = await desktopApprovals.approve({ provider: PROVIDER, id, requestId, scope, decision: args.decision });
      emit({ seq: nextLiveSeq(), time: Date.now(), kind: 'approval.policy',
        control: { source: 'codex.desktop', requestId, pending: false, live: true } });
      return result;
    }
    const appServer = this.appServer;
    if (!appServer && this.appServerState === 'unsupported') {
      throw new AgentError('UNSUPPORTED', this.appServerUnavailableMessage('ai.approve'));
    }
    const pending = this.approvalRequests.get(requestId);
    const expired = () => new AgentError('NOT_FOUND', '审批已解决、已过期或不属于本会话，请刷新后确认。');
    if (!pending || pending.sessionId !== id) throw expired();
    if (appServer && !appServer.ready && this.appServerState === 'probing') {
      throw new AgentError('BUSY', 'Codex 正在连接，请稍后再处理审批。', true);
    }
    if (!appServer?.ready || appServer.getServerRequest(pending.rpc.id) !== pending.rpc) {
      this.closeApproval(pending);
      throw expired();
    }
    const result = codexApprovalResponse(pending.kind, pending.params, args.decision, scope);
    if (!appServer.respond(pending.rpc.id, result)) {
      this.closeApproval(pending);
      throw expired();
    }
    this.approvalRequests.delete(requestId);
    this.waitingApproval.delete(id);
    // Audit trail: requestId + decision (+ scope) always reach the agent log.
    console.info(
      `[agent] codex approval ${requestId} -> ${args.decision}${scope === 'session' ? ' (session)' : ''} (thread ${id}, ${pending.method})`,
    );
    const sink = this.sessionEmits.get(id) ?? emit;
    sink({
      seq: nextLiveSeq(),
      time: Date.now(),
      kind: 'approval.policy',
      text: `${args.decision} ${pending.kind} approval`,
      control: compactControl({
        source: 'codex.appserver',
        method: pending.method,
        requestId,
        decision: args.decision,
        scope,
        approvalKind: pending.kind,
        pending: false,
        live: true,
      }),
    });
    return {
      provider: PROVIDER,
      id,
      requestId,
      decision: args.decision,
      scope,
      answered: true,
      via: `${VIA_APP_SERVER} approval response`,
    };
  }

  private clearRuntimeSettings(id?: string): void {
    if (id) {
      this.waitingApproval.delete(id);
      this.liveSettings.delete(id);
      this.awaitingSettings.get(id)?.();
      this.awaitingSettings.delete(id);
      return;
    }
    this.waitingApproval.clear();
    this.liveSettings.clear();
    for (const resolve of this.awaitingSettings.values()) resolve();
    this.awaitingSettings.clear();
  }

  private captureSettings(id: string, raw: unknown, notification = false): void {
    const settings = codexSettingsOf(raw);
    if (settings.approvalPolicy) this.liveSettings.set(id, settings);
    if (notification) this.awaitingSettings.get(id)?.(raw);
  }

  async setCodexApproval(args: AiSetCodexApprovalArgs): Promise<AiSetCodexApprovalData> {
    const op = 'ai.setCodexApproval';
    const id = this.validateSessionId(args.id, op);
    const { mode } = args;
    if (args.provider !== 'codex' || !['auto', 'manual', 'never', 'full'].includes(mode)) {
      throw new AgentError('BAD_REQUEST', '不支持的 Codex 审批模式。');
    }
    const { settings, via } = await this.applyThreadSettings(id, op,
      ref => desktopApprovals.updateSettings(id, mode, ref?.catalog?.settings ?? {}),
      async ref => {
        const current = this.liveSettings.get(id) ?? (ref && await this.settingsReader.read(ref.file, id));
        return codexSettingsParams(mode, { ...ref?.catalog?.settings, ...current });
      }, raw => {
        const settings = codexSettingsOf(raw);
        if (!codexSettingsMatch(mode, settings)) {
          throw new AgentError('MODE_DENIED', 'Codex 返回了不同的有效权限。请检查当前模型或组织策略。');
        }
        return settings;
      });
    return { provider: 'codex', id, settings, via, appliesFrom: 'nextTurn' };
  }

  async setModel(args: AiSetModelArgs): Promise<AiSetModelData> {
    const op = 'ai.setModel';
    const id = this.validateSessionId(args.id, op);
    const model = this.validateModel(args.model, op);
    const effort = this.validateEffort(args.effort, op);
    if (args.provider !== PROVIDER || !model) throw new AgentError('BAD_REQUEST', '请选择一个 Codex 模型。');
    const { settings, via } = await this.applyThreadSettings(id, op,
      () => desktopApprovals.updateModel(id, model, effort),
      async () => ({ model, ...(effort && { effort }) }),
      raw => {
        const current = asRecord(asRecord(raw)?.threadSettings);
        const actual = str(current?.effort ?? current?.reasoningEffort);
        if (current?.model !== model || (effort && actual !== effort)) {
          throw new AgentError('MODE_DENIED', 'Codex 未采用所选模型或推理强度，请刷新后核对。');
        }
        return { model, ...(actual && { effort: actual }) };
      });
    return { provider: PROVIDER, id, ...settings, via, appliesFrom: 'nextTurn' };
  }

  /** Only the owner may update settings. Require the acknowledgement and
   * the effective settings event, never replay an input or start a turn. */
  private async applyThreadSettings<T>(id: string, op: string,
    desktop: (ref?: CodexFileRef) => Promise<T | undefined>,
    params: (ref?: CodexFileRef) => Promise<Record<string, unknown>>,
    verify: (raw: unknown) => T,
  ): Promise<{ settings: T; via: string }> {
    const deadline = Date.now() + 15_000;
    const remaining = () => {
      const ms = deadline - Date.now();
      if (ms < 1) throw new AgentError('TIMEOUT', '连接 Codex 超时，未提交新设置。请刷新后重试。', true);
      return ms;
    };
    if (this.sending.has(id) || this.steering.has(id) || this.pendingWrites.has(id) || aiControl.get(PROVIDER, id)) {
      throw new AgentError('BUSY', '当前会话正在提交消息，请稍后再试。', true);
    }
    this.sending.add(id);
    let helper: CodexAppServer | null = null;
    const done = (settings: T, via: string) => {
      this.discoverCache = null;
      this.reviewers.delete(id);
      return { settings, via };
    };
    const busy = () => new AgentError('BUSY', '此会话由未连接的 Codex 桌面端占用。请在原窗口调整，或等它释放会话后重试。', true);
    try {
      const refs = await this.discover(true);
      const ref = refs.find(r => r.id === id);
      const owned = this.appServerResumed.has(id) || this.activeTurns.has(id);
      if (!owned) {
        remaining();
        const settings = await desktop(ref);
        if (settings) return done(settings, 'Codex desktop');
        if (!ref) throw new AgentError('NOT_FOUND', '未找到该 Codex 会话，请刷新。');
        if (ref.catalog?.open && this.catalogSummary(ref.catalog).status === 'active') throw busy();
        // Acquiring an idle writer can itself start the first queued input.
        if (this.nativeQueueCount(id)) {
          throw new AgentError('BUSY', '原客户端还有消息在排队。请在原客户端调整，或等队列处理完后再试。', true);
        }
      }
      helper = await this.ensureAppServer();
      if (!helper) throw new AgentError('UNSUPPORTED', this.appServerUnavailableMessage(op));
      this.requireCurrentRuntime(helper);
      if (!this.activeTurns.has(id)) await this.resumeAppServerThread(helper, id, remaining());
      const changes = await params(ref);
      if (helper !== this.appServer) throw busy();
      remaining();
      // The RPC ack is empty. The effective settings can precede the ack on
      // stdout, and a managed policy can select a different reviewer.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const applied = new Promise<unknown>(resolve => {
        this.awaitingSettings.set(id, resolve);
        timer = setTimeout(() => resolve(undefined), 12_000);
      });
      try {
        this.lastControlAt = Date.now();
        await helper.request('thread/settings/update', { threadId: id, ...changes }, 12_000);
        const settings = await applied;
        if (!settings || helper !== this.appServer) {
          throw new AgentError('TIMEOUT', '未收到 Codex 的设置回执，请刷新后核对实际设置。');
        }
        return done(verify(settings), VIA_APP_SERVER);
      } finally {
        clearTimeout(timer);
        this.awaitingSettings.delete(id);
      }
    } catch (error) {
      if (writerConflict(error)) throw busy();
      throw this.mapAppServerError(error, op);
    } finally {
      this.sending.delete(id);
      if (helper) this.scheduleAppServerRetire();
      if (!this.activeTurns.has(id)) this.drainQueuedTurn(id);
    }
  }

  private isWaitingApproval(id: string): boolean {
    return this.waitingApproval.has(id) || desktopApprovals.hasWaitingApproval(id);
  }

  private approvalIds(): Set<string> {
    const ids = new Set([...this.waitingApproval, ...desktopApprovals.waitingIds()]);
    for (const p of this.approvalRequests.values()) ids.add(p.sessionId);
    for (const p of desktopApprovals.list()) ids.add(p.id);
    return ids;
  }

  /** Only explicit requests/status flags trigger a reminder, never an
   * automatic review outcome or a recently executed tool from the history. */
  async codexApprovalAlerts(): Promise<AiCodexApprovalAlert[]> {
    await desktopApprovals.refresh();
    if (!this.approvalIds().size) return [];
    const refs = await this.discover().catch(() => [] as CodexFileRef[]);
    return [...this.approvalIds()].map(id => {
      const pending = this.pendingApprovals(id);
      const row = refs.find(r => r.id === id)?.catalog;
      const title = (row?.name || row?.title || row?.nickname)?.split(/\r?\n/, 1)[0]?.slice(0, 75);
      return { id, title, key: pending[0]?.requestId ?? 'waiting', count: pending.length || 1, notice: !pending.length };
    });
  }

  /** Pending approval requests for one session (merged into `ai.session`). */
  pendingApprovals(id: string): AiPendingApproval[] {
    const out: AiPendingApproval[] = desktopApprovals.list(id);
    for (const pending of this.approvalRequests.values()) {
      if (pending.sessionId !== id) continue;
      out.push(this.publicApproval(pending));
    }
    return out.sort((a, b) => a.time - b.time);
  }

  private publicApproval(pending: CodexApprovalRequest): AiPendingApproval {
    const params = pending.params;
    const request: AiPendingApproval = {
      requestId: pending.requestId,
      provider: PROVIDER,
      id: pending.sessionId,
      kind: pending.kind,
      method: pending.method,
      time: pending.time,
      source: 'agent',
      ...codexApprovalCapabilities(pending.kind, params),
    };
    const details = codexApprovalDetails(pending.kind, params);
    if (details) request.details = details;
    if (pending.turnId) request.turnId = pending.turnId;
    const itemId = str(params.itemId) ?? str(params.callId);
    if (itemId) request.itemId = itemId;
    const command = commandTextOf(params);
    if (command) request.command = command;
    const cwd = str(params.cwd);
    if (cwd) request.cwd = cwd;
    const reason = str(params.reason);
    if (reason) request.reason = reason;
    return request;
  }

  /** Dismiss a withdrawn request without sending an approval decision. */
  private closeApproval(pending: CodexApprovalRequest): void {
    this.approvalRequests.delete(pending.requestId);
    this.waitingApproval.delete(pending.sessionId);
    this.appServer?.forgetServerRequest(pending.rpc);
    this.sessionEmits.get(pending.sessionId)?.({
      seq: nextLiveSeq(), time: Date.now(), kind: 'approval.policy',
      control: { source: 'codex.appserver', method: pending.method, requestId: pending.requestId,
        pending: false, approvalKind: pending.kind, live: true },
    });
  }

  private closeApprovals(id?: string, turnId?: string, rawId?: unknown): void {
    for (const pending of this.approvalRequests.values()) {
      if (id && pending.sessionId !== id) continue;
      // Legacy callbacks can precede turn/started and omit their turn ID.
      // Ignore a late completion for a different, previously active turn.
      const owner = pending.turnId ?? this.activeTurns.get(pending.sessionId);
      if (turnId && owner && owner !== turnId) continue;
      if (rawId !== undefined && pending.rpc.id !== rawId) continue;
      this.closeApproval(pending);
    }
  }

  private appServerUnavailableMessage(op: string): string {
    const reason = this.appServerError !== undefined ? ` (${this.appServerError})` : '';
    return `${op}: Codex app-server control is unavailable${reason} — steer/approve need a codex binary that serves 'codex app-server'; update the Codex app or point AIOMNE_CODEX_BIN at one`;
  }

  private logControl(level: 'info' | 'warn' | 'error', message: string): void {
    const line = `[agent] codex ${message}`;
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.info(line);
  }

  /* ------------------------------------ app-server notification/approval flow */

  /** Route one server notification into live `ai.session` events + turn tracking. */
  private handleAppServerNotification(method: string, params: Record<string, unknown>): void {
    try {
      if ((method === 'account/updated' && params.reason !== 'workspaceRoutingReady') ||
          method === 'account/login/completed') this.rateLimits.invalidate();
      const threadId = str(params.threadId) ?? str(asRecord(params.thread)?.id);
      if (threadId && method === 'thread/settings/updated') this.captureSettings(threadId, params, true);
      if (threadId && method === 'thread/status/changed') {
        const status = asRecord(params.status);
        if (status?.type === 'active' && asArray(status.activeFlags).includes('waitingOnApproval')) {
          this.waitingApproval.add(threadId);
        } else this.waitingApproval.delete(threadId);
      }
      if (method === 'item/completed' && threadId) {
        const item = asRecord(params.item);
        const parentTurn = str(params.turnId);
        if (item?.type === 'collabAgentToolCall' && item.tool === 'spawnAgent' && parentTurn &&
            this.activeTurns.get(threadId) === parentTurn) {
          for (const child of asArray(item.receiverThreadIds)) {
            if (typeof child === 'string' && child && child !== threadId) {
              this.spawned.set(child, { parent: threadId, parentTurn, childTurn: this.activeTurns.get(child) });
            }
          }
        }
      }
      if (method === 'thread/closed' && threadId) {
        this.spawned.delete(threadId);
        this.cancelWriterTimer(threadId);
        this.waitingApproval.delete(threadId);
        this.clearRuntimeSettings(threadId);
        this.closeApprovals(threadId);
        this.closeInputs(threadId);
        this.appServerResumed.delete(threadId);
        this.activeTurns.delete(threadId);
        this.endedDuringStart.delete(threadId);
        this.sessionEmits.delete(threadId);
        this.scheduleAppServerRetire();
      } else if (method === 'turn/started') {
        const turnId = str(asRecord(params.turn)?.id) ?? str(params.turnId);
        if (threadId && turnId) {
          const spawn = this.spawned.get(threadId);
          if (spawn && !spawn.childTurn) spawn.childTurn = turnId;
          else if (spawn && spawn.childTurn !== turnId) this.spawned.delete(threadId);
          this.interruptedWriters.delete(threadId);
          this.cancelWriterTimer(threadId);
          this.activeTurns.set(threadId, turnId);
        }
      } else if (method === 'turn/completed') {
        const status = str(asRecord(params.turn)?.status);
        if (threadId && status !== 'inProgress') {
          const turnId = str(asRecord(params.turn)?.id) ?? str(params.turnId);
          if (turnId && this.spawned.get(threadId)?.childTurn === turnId) this.spawned.delete(threadId);
          const stop = this.stopping.get(threadId);
          if (stop && stop.turnId === turnId && (status === 'interrupted' || status === 'completed' || status === 'failed')) {
            stop.done = status;
            stop.notify();
          }
          if (turnId) this.endedDuringStart.get(threadId)?.add(turnId);
          else this.endedDuringStart.delete(threadId);
          this.closeApprovals(threadId, turnId);
          this.closeInputs(threadId, turnId);
          if (turnId && this.activeTurns.has(threadId) && this.activeTurns.get(threadId) !== turnId) return;
          this.waitingApproval.delete(threadId);
          this.activeTurns.delete(threadId);
          // Do not serve the old open-turn snapshot to the first status poll
          // following an app-server completion.
          this.discoverCache = null;
          // Deliver anything queued for the next turn before the channel is
          // considered idle (the retire below re-checks for active turns).
          if (status === 'interrupted') this.queuedTurns.delete(threadId);
          else this.drainQueuedTurn(threadId);
          this.scheduleWriterRelease(threadId);
          this.scheduleAppServerRetire();
        }
      } else if (method === 'serverRequest/resolved') {
        const resolved = params.requestId;
        if (resolved !== undefined) {
          this.closeApprovals(threadId, undefined, resolved);
          if (threadId) this.waitingApproval.delete(threadId);
          this.closeInputs(threadId, undefined, resolved);
          if (!this.activeTurns.size) this.scheduleAppServerRetire();
        }
      }
      const classified = classifyCodexAppServerNotification(method, params, nextLiveSeq(), Date.now());
      if (!classified) return;
      const emit = classified.id !== undefined ? this.sessionEmits.get(classified.id) : undefined;
      if (emit) emit(classified.event);
    } catch (error) {
      this.logControl('warn', `notification handling failed (${method}): ${(error as Error).message}`);
    }
  }

  /**
   * Route one server→client request. Approval prompts become pending approvals
   * answered by `ai.approve` (never dropped); requests AIOmne cannot answer
   * (MCP elicitation, …) are rejected explicitly so the
   * provider turn cannot hang on our silence.
   */
  private handleAppServerServerRequest(request: JsonRpcServerRequest): void {
    const method = request.method;
    const params =
      request.params && typeof request.params === 'object' && !Array.isArray(request.params)
        ? (request.params as Record<string, unknown>)
        : {};
    if (method === 'item/tool/requestUserInput') {
      const id = str(params.threadId);
      const itemId = str(params.itemId);
      const turnId = str(params.turnId);
      const questions = codexQuestions(params.questions);
      const rpc = this.appServer?.getServerRequest(request.id);
      if (!id || !itemId || !turnId || !questions.length || !rpc) {
        this.appServer?.respondError(request.id, -32602, 'Invalid user input request');
        return;
      }
      const requestId = randomUUID();
      this.inputs.set(requestId, { id, itemId, rpc, request: {
        requestId, mode: 'direct', canSkip: true, questions, turnId, time: rpc.receivedAt,
      } });
      this.signalInput(id, true);
      return;
    }
    const kind = codexApprovalKind(method);
    if (!kind) {
      this.logControl('warn', `app-server request '${method}' is not an approval AIOmne can answer — rejecting it`);
      this.appServer?.respondError(request.id, -32601, `AIOmne cannot answer ${method}`);
      return;
    }
    const sessionId = str(params.threadId) ?? str(params.conversationId) ?? '';
    const rpc = this.appServer?.getServerRequest(request.id);
    if (!sessionId.trim() || !rpc) {
      this.appServer?.respondError(request.id, -32602, 'Invalid approval request');
      return;
    }
    const pending: CodexApprovalRequest = {
      requestId: 'agent:' + randomUUID(),
      rpc,
      turnId: str(params.turnId) ?? this.activeTurns.get(sessionId),
      method,
      kind,
      sessionId,
      params,
      time: rpc.receivedAt,
    };
    this.approvalRequests.set(pending.requestId, pending);
    console.info(`[agent] codex approval request ${pending.requestId} (${method}, thread ${sessionId || '?'})`);
    const emit = this.sessionEmits.get(sessionId);
    if (!emit) return;
    emit({
      seq: nextLiveSeq(),
      time: pending.time,
      kind: 'approval.policy',
      text: approvalSummary(pending),
      control: compactControl({
        source: 'codex.appserver',
        method,
        requestId: pending.requestId,
        pending: true,
        approvalKind: kind,
        turnId: str(params.turnId),
        itemId: str(params.itemId),
        command: commandTextOf(params),
        cwd: str(params.cwd),
        reason: str(params.reason),
        live: true,
      }),
    });
  }

  /**
   * App-server child exited. A crash mid-turn is reported to watchers
   * (error + turn.end) and the next control op reconnects; an expected close
   * (dispose) stays silent. CLI runs live in their own children and are
   * unaffected.
   */
  private handleAppServerClosed(reason: string, expected: boolean): void {
    this.clearRuntimeSettings();
    const wasReady = this.appServerState === 'ready';
    this.appServer = null;
    this.appServerError = `connection closed (${reason})`;
    // A deliberate idle retire must not latch the channel off: the next control
    // op reconnects (state 'unknown' probes again).
    this.appServerState = this.disposed || expected || !wasReady ? 'unsupported' : 'unknown';
    this.resetWriterTracking();
    this.appServerResumedGeneration = -1;
    const active = [...this.activeTurns.keys()];
    this.activeTurns.clear();
    this.closeApprovals();
    this.closeInputs();
    if (expected || this.disposed) {
      this.sessionEmits.clear();
      return;
    }
    for (const id of active) {
      const emit = this.sessionEmits.get(id);
      if (!emit) continue;
      emit({
        seq: nextLiveSeq(),
        time: Date.now(),
        kind: 'error',
        text: `codex app-server exited: ${reason}`,
        control: { source: 'codex.appserver', live: true },
      });
      emit({
        seq: nextLiveSeq(),
        time: Date.now(),
        kind: 'turn.end',
        control: { source: 'codex.appserver', appServerClosed: true, live: true },
      });
    }
    this.sessionEmits.clear();
    this.logControl('warn', `app-server control channel lost (${reason}); the next control op reconnects`);
  }

  /** Kill the long-lived control child (agent shutdown). CLI runs are killed by `AiRegistry.disposeAll`. */
  dispose(): void {
    this.disposed = true;
    this.rateLimits.invalidate();
    this.clearRuntimeSettings();
    this.inputs.clear();
    this.resolvedInputs.clear();
    this.approvalRequests.clear();
    this.activeTurns.clear();
    this.sessionEmits.clear();
    this.resetWriterTracking();
    if (this.appServerRetireTimer !== undefined) clearTimeout(this.appServerRetireTimer);
    this.appServerRetireTimer = undefined;
    if (this.pendingTimer !== undefined) clearInterval(this.pendingTimer);
    this.pendingTimer = undefined;
    this.nativeQueues.clear();
    this.observedQueues.clear();
    this.pendingWrites.clear();
    this.queuedTurns.clear();
    const appServer = this.appServer;
    this.appServer = null;
    this.appServerState = 'unsupported';
    appServer?.dispose('disposed by agent shutdown');
  }

  private async queueForWriter(server: CodexAppServer, args: AiSendArgs, emit: AiLiveEmit, overrides: boolean): Promise<AiSendData> {
    // Native input inherits the loaded conversation's settings. Never silently
    // discard explicit model, effort, permission or approval choices.
    if (!overrides) {
      const native = await this.enqueueNative(server, args, emit);
      if (native) return native;
    }
    return this.parkPending(args, emit);
  }

  /** Codex persists shared submissions. A lost response is not permission to replay an add. */
  private async enqueueNative(server: CodexAppServer, args: AiSendArgs, emit: AiLiveEmit): Promise<AiSendData | null> {
    const { id, text } = args;
    const clientUserMessageId = randomUUID();
    const input = this.messageInputs(text, args.attachments, 'ai.queue');
    let submissionId: string | undefined;
    try {
      const result = await server.request<{ queuedSubmission?: { id?: string; clientUserMessageId?: string } }>('thread/queue/add', {
        threadId: id, input, clientUserMessageId,
      });
      const saved = result?.queuedSubmission;
      if (saved?.clientUserMessageId == null || saved.clientUserMessageId === clientUserMessageId) {
        submissionId = str(saved?.id);
      }
    } catch (error) {
      if (error instanceof CodexAppServerError && !error.timeout && error.code !== undefined) {
        // Old releases reject unknown RPCs as "Invalid request" or "Method not found".
        if (queueMethodMissing(error)) return null;
        if (/queue cannot contain more than|queue is full/i.test(error.message)) {
          throw new AgentError('BUSY', 'Codex 队列已满，本条未发送。请等前面的消息执行后再试。');
        }
        throw this.mapAppServerError(error, 'ai.send');
      }
    }
    if (!submissionId) {
      const queue = await this.readNativeQueue(server, id).catch(() => []);
      submissionId = queue.find((item) => item.clientUserMessageId === clientUserMessageId)?.id;
      if (!submissionId) {
        throw new AgentError('TIMEOUT', '未能确认 Codex 是否已将消息排队。请先核对队列和原会话，避免重复发送。');
      }
    }
    const pending = this.nativeQueues.get(id) ?? [];
    pending.push({ id: submissionId, text, time: Date.now(), emit, ...imageCount(args.attachments?.length) });
    this.nativeQueues.set(id, pending);
    const snapshot = this.observedQueues.get(id);
    if (snapshot && !snapshot.items.some((row) => row.id === submissionId)) {
      const item: AiQueuedItem = { id: submissionId, target: 'next-turn', status: 'queued', time: Date.now(),
        text, ...imageCount(args.attachments?.length) };
      this.rememberQueue(id, { items: [...snapshot.items, item] });
    }
    this.watchPendingWrites();
    this.emitQueue(emit, 'queue.enqueue', text, 'codex.native', submissionId, args.attachments?.length);
    return { provider: PROVIDER, id, started: false, queued: true, nativeQueued: true, via: 'codex thread/queue/add' };
  }

  private async readNativeQueue(server: CodexAppServer, id: string, timeoutMs?: number, editingId?: string) {
    const items: Submission[] = [];
    const ids = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      // Discard image bytes except for the one submission being edited.
      const page: { data: Submission[]; nextCursor?: string | null } =
        await server.request('thread/queue/list', { threadId: id, cursor, limit: 1 }, timeoutMs);
      if (!Array.isArray(page?.data) || (page.nextCursor != null && (!page.data.length ||
          typeof page.nextCursor !== 'string' || !page.nextCursor || cursors.has(page.nextCursor)))) throw queueChanged();
      for (const { id, clientUserMessageId, input } of page.data) {
        if (typeof id !== 'string' || !id || ids.has(id) || !Array.isArray(input)) throw queueChanged();
        ids.add(id);
        items.push({ id, clientUserMessageId, canEditText: plainQueueInput(input),
          input: id === editingId ? input : input.map(({ type, text }) => ({ type, text })) });
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return items;
  }

  private async refreshNativeQueue(server: CodexAppServer, id: string, pending: NativeMessage[]): Promise<void> {
    // Avoid fetching every embedded image over RPC on every timer tick.
    const local = readLocalQueue(CODEX_HOME, id, this.observedQueues.get(id));
    const snapshot = local ?? { items: (await this.readNativeQueue(server, id, 3500)).map(queuePreviewOf) };
    if (this.disposed || this.appServer !== server || this.nativeQueues.get(id) !== pending) return;
    const queued = new Set(snapshot.items.map((item) => item.id));
    const remaining = pending.filter((item) => queued.has(item.id));
    if (remaining.length) this.nativeQueues.set(id, remaining);
    else this.nativeQueues.delete(id);
    this.rememberQueue(id, snapshot);
    for (const item of pending) {
      if (!queued.has(item.id)) this.emitQueue(item.emit, 'queue.dequeue', item.text, 'codex.native', item.id, item.images);
    }
    // If the original owner closed before picking up the message, resuming
    // hands the persisted queue to Codex. Never start the queued text again.
    const first = remaining[0];
    if (!first || this.activeTurns.has(id) || this.appServerResumed.has(id) || this.disposed) return;
    if (await this.interruptedQueue(server, id) || this.disposed || server !== this.appServer ||
        this.activeTurns.has(id) || this.appServerResumed.has(id)) return;
    this.sessionEmits.set(id, first.emit);
    await this.resumeAppServerThread(server, id, 5000);
    this.scheduleAppServerRetire();
  }

  private emitQueue(emit: AiLiveEmit, kind: 'queue.enqueue' | 'queue.dequeue', text: string, source: string, id: string, images?: number): void {
    emit({
      seq: nextLiveSeq(), time: Date.now(), kind, text: visibleUserText(text),
      control: { source, live: true, target: 'next-turn', queueId: id, ...imageCount(images) },
    });
  }

  private async requestIdleHandoff(ref: CodexFileRef, server: CodexAppServer): Promise<boolean> {
    const { id, catalog } = ref;
    const state = this.states.get(id);
    if (catalog?.archived || catalog?.threadSource === 'subagent' || catalog?.threadSource === 'guardian_review' ||
        state?.subagent || state?.threadSource === 'subagent' || state?.threadSource === 'guardian_review' ||
        this.spawned.has(id)) return false;
    await desktopApprovals.refresh();
    if (this.disposed || this.appServer !== server || desktopApprovals.writerState(id) !== 'idle' ||
        this.appServerResumed.has(id) || this.releasingWriters.has(id) || this.steering.has(id) ||
        this.awaitingSettings.has(id) || this.stopping.has(id) || this.pendingWrites.has(id) ||
        this.queuedTurns.get(id)?.length || this.nativeQueues.has(id) || this.nativeQueueCount(id) ||
        this.handoffBusy(id)) return false;
    try {
      return await desktopApprovals.releaseIdle(id);
    } catch {
      // The private RPC never carries a message or starts a turn. Report an
      // uncertain handoff and leave the draft intact, without a second write.
      throw new AgentError('TIMEOUT', '未能确认桌面端是否已释放会话，消息未发送。请刷新后重试。');
    }
  }

  private handoffBusy(id: string): boolean {
    return this.activeTurns.has(id) || !!aiControl.get(PROVIDER, id) || !!desktopApprovals.activeTurnId(id) ||
      this.isWaitingApproval(id) || !!this.pendingApprovals(id).length || !!this.pendingQuestions(id).length ||
      [...this.answering].some(key => key.startsWith(id + ':'));
  }

  private async queueEmpty(server: CodexAppServer, id: string): Promise<boolean> {
    const page = await server.request<{ data?: unknown[]; nextCursor?: string | null }>(
      'thread/queue/list', { threadId: id, limit: 1 }, 4_000);
    return Array.isArray(page?.data) && page.data.length === 0 && page.nextCursor == null;
  }

  /** Unsubscribe is only a receipt. Never skip the writer check, overtake a
   * native submission, or call turn/start for a thread that became active. */
  private async acceptHandoff(server: CodexAppServer, id: string): Promise<boolean> {
    await desktopApprovals.refresh();
    if (this.handoffBusy(id) || this.nativeQueues.has(id) || desktopApprovals.writerState(id) ||
        !await this.queueEmpty(server, id)) return false;
    if (this.disposed || this.appServer !== server || this.handoffBusy(id)) return false;
    await this.resumeAppServerThread(server, id, 5_000);
    if (this.handoffBusy(id) || !await this.queueEmpty(server, id)) return false;
    const check = await server.request<{ thread?: { id?: string; status?: { type?: string; activeFlags?: unknown[] } } }>(
      'thread/read', { threadId: id, includeTurns: false }, 4_000);
    const status = check?.thread?.status;
    return !this.disposed && this.appServer === server && this.appServerResumed.has(id) &&
      this.appServerResumedGeneration === server.generation && check?.thread?.id === id &&
      status?.type === 'idle' && (status.activeFlags === undefined ||
        (Array.isArray(status.activeFlags) && !status.activeFlags.length)) && !this.handoffBusy(id);
  }

  /** One local fallback per thread. Keep the original sink for replies and approvals. */
  private parkPending(args: AiSendArgs, emit: AiLiveEmit, handoff = false): AiSendData {
    const { id, text } = args;
    if (this.disposed) throw new AgentError('BUSY', '连接已关闭，消息未发送。');
    const pendingId = randomUUID();
    this.pendingWrites.set(id, { pendingId, args, emit, at: Date.now(), ...(handoff && { handoff: true as const }) });
    this.watchPendingWrites();
    if (handoff) {
      // The linked runtime can unload immediately. Slower versions are covered
      // by the usual retry loop, which only retries acquisition, never turn/start.
      setTimeout(() => {
        if (this.pendingWrites.get(id)?.pendingId === pendingId && !this.disposed) {
          void this.drainPendingWrites(id).catch(() => this.logControl('warn', 'idle handoff check failed'));
        }
      }, 350).unref();
    }
    this.emitQueue(emit, 'queue.enqueue', text, 'codex.writer', pendingId, args.attachments?.length);
    return { provider: PROVIDER, id, started: false, queued: true, pendingId,
      ...(handoff && { handoffPending: true }), via: 'codex: waiting for thread writer' };
  }

  private getPending(id: string, pendingId: string): PendingWrite {
    const item = this.pendingWrites.get(id);
    if (!item || item.pendingId !== pendingId) throw new AgentError('NOT_FOUND', 'The message is no longer waiting.');
    if (this.sending.has(id)) throw new AgentError('BUSY', 'The message is being processed. Check its status again.', true);
    return item;
  }

  private removePending(id: string, item: PendingWrite, failure?: string): void {
    this.pendingWrites.delete(id);
    this.emitQueue(item.emit, 'queue.dequeue', item.args.text, 'codex.writer', item.pendingId, item.args.attachments?.length);
    if (failure) {
      item.emit({ seq: nextLiveSeq(), time: Date.now(), kind: 'error', text: failure, control: { source: 'codex.writer', live: true } });
    }
  }

  async cancelQueued({ id, pendingId }: AiCancelQueuedArgs): Promise<AiCancelQueuedData> {
    this.removePending(id, this.getPending(id, pendingId));
    return { cancelled: true };
  }

  /** Only a paired, explicit continue operation can restart an interrupted
   * queue. No replay of messages, drawer reads and background polls stay passive. */
  async resumeCodexQueue(id: string, queueId: string, queueVersion: string, emit: AiLiveEmit) {
    id = this.validateSessionId(id, 'ai.resumeCodexQueue');
    await this.nativePolls.get(id)?.catch(() => {});
    if (this.disposed || this.sending.has(id) || this.steering.has(id) || this.stopping.has(id) || this.handoffBusy(id)) {
      throw new AgentError('BUSY', '会话正在处理其他请求，请刷新后再试。');
    }
    this.sending.add(id);
    try {
      const server = await this.ensureAppServer();
      if (!server) throw new AgentError('UNSUPPORTED', '请在原客户端继续 Codex 队列。');
      const generation = server.generation;
      const check = () => {
        if (this.disposed || server !== this.appServer || !server.ready || server.generation !== generation ||
            this.stopping.has(id) || this.handoffBusy(id)) throw queueChanged();
      };
      const checkHead = async () => {
        const local = readLocalQueue(CODEX_HOME, id, this.observedQueues.get(id));
        const items = local?.items ?? (await this.readNativeQueue(server, id, 4000)).map(queuePreviewOf);
        const first = queueGroupItems('native', items)[0];
        if (!first || first.id !== queueId || first.queueVersion !== queueVersion) throw queueChanged();
        check();
      };
      await checkHead();
      if (!await this.interruptedQueue(server, id)) throw queueChanged();
      check();
      try {
        if (!await this.resumeAppServerThread(server, id, 15_000)) throw queueChanged();
      } catch (error) {
        if (writerConflict(error)) {
          throw new AgentError('BUSY', '原客户端仍占用会话，队列保持暂停。可在原客户端继续，或待它释放后再试。');
        }
        throw this.mapAppServerError(error, 'ai.resumeCodexQueue');
      }
      check();
      const info = await server.request<{ thread?: { id?: string; status?: { type?: string } } }>(
        'thread/read', { threadId: id, includeTurns: false }, 4000);
      if (info.thread?.id !== id || info.thread.status?.type !== 'idle' ||
          !await this.interruptedQueue(server, id)) throw queueChanged();
      await checkHead();
      check();
      if (!this.appServerResumed.has(id)) throw queueChanged();
      this.requireCurrentRuntime(server);
      this.sessionEmits.set(id, emit);
      this.lastControlAt = Date.now();
      try {
        // Name the verified head. A racing consumer must not make the next
        // queued message the target of this request.
        const result = await server.request<{ turn?: { id?: string } }>(
          'thread/queue/start', { threadId: id, queuedSubmissionId: queueId }, 15_000);
        const turnId = str(result?.turn?.id);
        if (turnId) return { id, turnId };
      } catch (error) {
        if (queueMethodMissing(error)) throw new AgentError('UNSUPPORTED', '当前 Codex 版本需要在原客户端继续队列。');
        if (error instanceof CodexAppServerError && !error.timeout && error.code !== undefined) {
          throw this.mapAppServerError(error, 'ai.resumeCodexQueue');
        }
      }
      throw new AgentError('TIMEOUT', '未收到启动确认。请核对会话和队列，避免重复发送。');
    } finally {
      this.sending.delete(id);
      if (!this.activeTurns.has(id)) this.scheduleWriterRelease(id);
    }
  }

  async updateQueue(args: AiUpdateQueueArgs): Promise<AiUpdateQueueData> {
    const id = this.validateSessionId(args.id, 'ai.updateQueue');
    if (this.sending.has(id) || this.steering.has(id) || this.disposed) {
      throw new AgentError('BUSY', '正在处理队列，请稍后刷新确认。');
    }
    if (args.queueGroup === 'native') {
      this.sending.add(id);
      try {
        await this.updateNativeQueue(id, args);
      } finally {
        this.sending.delete(id);
        // A locally owned turn can end while the native RPC is in flight.
        if (!this.activeTurns.has(id) && !aiControl.get(PROVIDER, id)) this.drainQueuedTurn(id);
      }
    } else {
      // No awaits between comparing the version and mutating the live entry.
      const group = this.queueItems(id).filter(row => row.queueGroup === args.queueGroup);
      const change = planQueueChange(group, args);
      if (args.queueGroup === 'waiting' && 'text' in change) {
        const held = this.getPending(id, args.queueId);
        held.args = { ...held.args, text: change.text };
      } else if (args.queueGroup === 'local') {
        const fifo = this.queuedTurns.get(id);
        if (!fifo || fifo[change.from]?.id !== args.queueId) throw queueChanged();
        applyQueueChange(fifo, change);
      } else throw queueChanged();
    }
    return { provider: PROVIDER, id, queue: this.queueItems(id) };
  }

  /** The native owner can be a different process. Never resume the thread,
   * withdraw/re-add a submission, or repeat a write after an uncertain result. */
  private async updateNativeQueue(id: string, args: AiUpdateQueueArgs): Promise<void> {
    const start = Date.now();
    const server = await this.ensureAppServer();
    if (!server) throw new AgentError('UNSUPPORTED', '无法连接 Codex，请确认本机版本支持修改排队消息。');
    const generation = server.generation;
    const uncertain = () => new AgentError('TIMEOUT', '未能确认 Codex 的修改结果，请刷新队列后核对。');
    let attempted = false;
    try {
      this.lastControlAt = Date.now();
      const last = this.observedQueues.get(id);
      // Capture the target's complete input only for text edits. Moving rows
      // needs IDs only, for which the local snapshot avoids loading image RPCs.
      const local = args.move ? readLocalQueue(CODEX_HOME, id, last) : undefined;
      const rows = local ? undefined : await this.readNativeQueue(server, id, undefined, args.text !== undefined ? args.queueId : undefined);
      const items = local?.items ?? rows!.map(queuePreviewOf);
      const change = planQueueChange(queueGroupItems('native', items), args);
      const expected = items.map(row => ({ ...row }));
      applyQueueChange(expected, change);
      const original = items[change.from]!;
      if ('text' in change && change.text === original.text) {
        this.rememberQueue(id, { items });
        return;
      }
      // A paginated RPC can overlap a desktop edit. The indexed revision
      // also catches replacements involving only images or rich metadata.
      if (last?.revision !== undefined) {
        const now = local ?? readLocalQueue(CODEX_HOME, id, last);
        if (!now || now.revision !== last.revision) throw queueChanged();
      }
      // Leave time for the acknowledgement within the UI's 60s timeout.
      // A very slow startup or list must not trigger a late edit.
      if (Date.now() - start > 30_000) throw new AgentError('TIMEOUT', '读取队列耗时过长，未提交修改，请刷新后重试。');
      if (server !== this.appServer || server.generation !== generation || !server.ready || this.disposed) throw queueChanged();
      if ('text' in change) {
        const input = replaceCaption(rows![change.from]!.input, change.text);
        attempted = true;
        const ack = await server.request<{ queuedSubmission?: Submission }>('thread/queue/update', {
          threadId: id, queuedSubmissionId: args.queueId, input,
        });
        if (ack?.queuedSubmission?.id !== args.queueId || !Array.isArray(ack.queuedSubmission.input)) throw uncertain();
        const receipt = queuePreviewOf(ack.queuedSubmission);
        if (receipt.text !== change.text || receipt.images !== original.images) throw uncertain();
      } else {
        attempted = true;
        await server.request('thread/queue/reorder', { threadId: id, queuedSubmissionIds: expected.map(row => row.id) });
      }
      const confirmed = readLocalQueue(CODEX_HOME, id) ?? { items: (await this.readNativeQueue(server, id)).map(queuePreviewOf) };
      this.rememberQueue(id, confirmed);
      // Keep the event payload of our original delivery tracker current.
      // Never adopt another client's submission into the delivery tracker.
      const tracked = this.nativeQueues.get(id)?.find(row => row.id === args.queueId);
      const index = confirmed.items.findIndex(row => row.id === args.queueId);
      if (tracked && index >= 0) tracked.text = confirmed.items[index]!.text;
      if (index < 0 || ('text' in change ? confirmed.items[index]!.text !== change.text :
          expected.some((row, i) => confirmed.items[i]?.id !== row.id))) throw uncertain();
    } catch (error) {
      if (error instanceof AgentError) throw error;
      if (error instanceof CodexAppServerError && !error.timeout) {
        if (/queued submission not found|must include every queued submission/i.test(error.message)) throw queueChanged();
        if (error.code === -32601 || /unknown (method|variant)|method not found/i.test(error.message)) {
          throw new AgentError('UNSUPPORTED', '当前 Codex 不支持修改共享队列，请升级 Codex。');
        }
      }
      if (attempted) throw uncertain();
      throw new AgentError('BUSY', '无法读取最新的 Codex 队列，请稍后刷新。');
    }
  }

  private watchPendingWrites(): void {
    if (this.pendingTimer !== undefined) return;
    this.pendingTimer = setInterval(() => {
      void this.drainPendingWrites().catch((error) => this.logControl('warn', `queue poll: ${(error as Error).message}`));
    }, 5_000);
    this.pendingTimer.unref?.();
  }

  private async drainPendingWrites(onlyId?: string): Promise<void> {
    if (this.drainingPending || this.disposed) return;
    this.drainingPending = true;
    try {
      const ids = new Set(onlyId ? [onlyId] : [...this.nativeQueues.keys(), ...this.pendingWrites.keys()]);
      if (!ids.size) return;
      const server = await this.ensureAppServer();
      if (!server || this.disposed) return;
      for (const id of ids) {
        if (this.sending.has(id) || this.disposed) continue;
        this.sending.add(id);
        try {
          const native = this.nativeQueues.get(id);
          if (native) {
            const poll = this.refreshNativeQueue(server, id, native);
            this.nativePolls.set(id, poll);
            try { await poll; } finally { this.nativePolls.delete(id); }
            if (this.nativeQueues.has(id)) continue;
          }
          const item = this.pendingWrites.get(id);
          if (!item || this.activeTurns.has(id)) continue;
          if (Date.now() - item.at > 6 * 60 * 60_000) {
            this.removePending(id, item, 'Codex writer wait expired after 6 hours. The message was not sent.');
            continue;
          }
          // A per-turn model override must stay behind an interrupted native
          // queue, without reacquiring the writer on every timer tick.
          if (this.nativeQueueCount(id) && await this.interruptedQueue(server, id)) continue;
          if (this.disposed || server !== this.appServer || this.pendingWrites.get(id) !== item) continue;
          // A failed resume is safe to retry. Once turn/start is attempted
          // the outcome can be ambiguous, so do not replay a failed request.
          if (item.handoff) {
            if (!await this.acceptHandoff(server, id)) continue;
          } else {
            if (!await this.resumeAppServerThread(server, id, 5000)) continue;
          }
          if (this.disposed || this.activeTurns.has(id) || this.pendingWrites.get(id) !== item) continue;
          try {
            const sent = await this.sendViaAppServer(server, id, item.args.text, item.emit, this.turnOptions(item.args));
            if (!sent) continue;
            this.removePending(id, item);
          } catch (error) {
            this.removePending(id, item, `Codex queued send failed: ${(error as Error).message}`);
          }
        } catch (error) {
          if (!writerConflict(error)) this.logControl('warn', `queue check for ${id}: ${(error as Error).message}`);
        } finally {
          this.sending.delete(id);
          if (!this.activeTurns.has(id) && !aiControl.get(PROVIDER, id)) this.drainQueuedTurn(id);
        }
      }
    } finally {
      this.drainingPending = false;
      if (!this.pendingWrites.size && !this.nativeQueues.size && this.pendingTimer !== undefined) {
        clearInterval(this.pendingTimer);
        this.pendingTimer = undefined;
      }
    }
  }

  /** Spawn one `codex exec ... --json` run and forward its classified stdout. */
  private startStreamingRun(
    cli: CodexCli,
    argv: string[],
    opts: { id: string; emit: AiLiveEmit; via: string; stdinText?: string },
  ): Promise<AiSendData> {
    return new Promise<AiSendData>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = spawnCli(cli.path, argv);
      } catch (e) {
        reject(new AgentError('UNSUPPORTED', `ai.send: cannot start Codex CLI: ${(e as Error).message}`));
        return;
      }
      const run = aiControl.startRun({
        provider: PROVIDER,
        id: opts.id,
        kind: 'send',
        via: opts.via,
        child,
        emit: opts.emit,
      });
      let settled = false;
      let stdoutBuf = '';
      let stderrBuf = '';
      let terminalSeen = false;
      const emitLine = (line: string): void => {
        if (!line.trim()) return;
        const obj = parseJsonLine(line);
        if (obj === undefined) {
          opts.emit({
            seq: nextLiveSeq(),
            time: Date.now(),
            kind: 'raw',
            text: line.slice(0, 4000),
            control: { source: 'stdout', live: true },
          });
          return;
        }
        const event = classifyCodexExecRecord(obj, nextLiveSeq(), Date.now());
        if (event.kind === 'turn.end') terminalSeen = true;
        opts.emit({ ...event, control: { ...(event.control ?? {}), source: 'stdout', live: true } });
      };
      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        if (stdoutBuf.length > EXEC_LINE_MAX) {
          opts.emit({
            seq: nextLiveSeq(),
            time: Date.now(),
            kind: 'raw',
            text: stdoutBuf.slice(0, 4000),
            control: { source: 'stdout', live: true, truncated: true },
          });
          stdoutBuf = '';
        }
        let nl = stdoutBuf.indexOf('\n');
        while (nl >= 0) {
          const line = stdoutBuf.slice(0, nl);
          stdoutBuf = stdoutBuf.slice(nl + 1);
          emitLine(line);
          nl = stdoutBuf.indexOf('\n');
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
        if (stderrBuf.length > 64 * 1024) stderrBuf = stderrBuf.slice(-64 * 1024);
      });
      child.on('error', (error) => {
        if (!settled) {
          settled = true;
          aiControl.finish(run);
          reject(new AgentError('UNSUPPORTED', `ai.send: failed to run Codex CLI: ${error.message}`));
        } else {
          opts.emit({
            seq: nextLiveSeq(),
            time: Date.now(),
            kind: 'error',
            text: error.message,
            control: { source: 'codex', live: true },
          });
        }
      });
      child.on('spawn', () => {
        if (settled) return;
        settled = true;
        if (opts.stdinText !== undefined) {
          try {
            child.stdin?.end(opts.stdinText);
          } catch {
            /* already closed */
          }
        }
        resolve({
          provider: PROVIDER,
          id: opts.id,
          started: true,
          ...(child.pid !== undefined ? { pid: child.pid } : {}),
          via: opts.via,
        });
      });
      child.on('close', (code) => {
        if (stdoutBuf.trim()) emitLine(stdoutBuf);
        stdoutBuf = '';
        const tail = stderrBuf.trim();
        if (code !== 0 && !run.interrupted) {
          opts.emit({
            seq: nextLiveSeq(),
            time: Date.now(),
            kind: 'error',
            text: tail.slice(-4000) || `Codex CLI exited with code ${String(code)}`,
            control: { source: 'stderr', exitCode: code, live: true },
          });
        }
        // A clean run already closed its turn with the provider's turn.completed
        // record; only synthesize turn.end when the child died without one
        // (interrupt/crash) so watchers never see two terminal events.
        if (!terminalSeen || code !== 0 || run.interrupted) {
          opts.emit({
            seq: nextLiveSeq(),
            time: Date.now(),
            kind: 'turn.end',
            control: {
              source: 'codex.exec',
              exitCode: code,
              ...(run.interrupted ? { interrupted: true } : {}),
              live: true,
              via: opts.via,
            },
          });
        }
        aiControl.finish(run);
        // A queued message waits for the next turn: deliver it when the run ended
        // cleanly, and drop it when the user interrupted instead.
        if (run.interrupted) this.queuedTurns.delete(opts.id);
        else this.drainQueuedTurn(opts.id);
        if (!settled) {
          settled = true;
          reject(
            new AgentError(
              'UNSUPPORTED',
              `ai.send: Codex CLI exited before it started (code ${String(code)})${tail ? `: ${tail.slice(0, 400)}` : ''}`,
            ),
          );
        }
      });
    });
  }

  /** Dispatch immediately on idle threads, otherwise append to the local next-turn FIFO. */
  async queue(args: AiQueueArgs, emit: AiLiveEmit): Promise<AiQueueData> {
    const id = this.validateSessionId(args.id, 'ai.queue');
    const poll = this.nativePolls.get(id);
    if (poll) await poll.catch(() => {});
    if (this.disposed) throw new AgentError('BUSY', '连接已关闭，消息未发送。');
    const attachments = args.attachments?.map((image) => ({ ...image }));
    if (attachments?.length) this.validateImages(attachments, 'ai.queue');
    const text = attachments?.length && !args.text ? '' : this.validateText(args.text, 'ai.queue');
    const model = this.validateModel(args.model, 'ai.queue');
    const effort = this.validateEffort(args.effort, 'ai.queue');
    if (!this.activeTurns.has(id) && !aiControl.get(PROVIDER, id)) {
      const result = await this.send({ provider: PROVIDER, id, text, attachments, model, effort }, emit);
      return {
        provider: PROVIDER, id, queued: !result.started, dispatched: result.started, via: result.via, activeTurnId: result.activeTurnId,
        ...(result.nativeQueued ? { nativeQueued: true } : {}),
        ...(result.pendingId ? { waitingForWriter: true, pendingId: result.pendingId } : {}),
      };
    }
    const pending = this.queuedTurns.get(id) ?? [];
    const queueId = randomUUID();
    pending.push({ id: queueId, text, attachments, model, effort, time: Date.now(), emit });
    this.queuedTurns.set(id, pending);
    emit({
      seq: nextLiveSeq(),
      time: Date.now(),
      kind: 'queue.enqueue',
      text,
      control: { source: 'codex queue', target: 'next-turn', live: true, fifo: true, position: pending.length, queueId, ...imageCount(attachments?.length) },
    });
    // A steer reuses the running turn, so it cannot apply a next-turn override.
    const activeTurnId = this.activeTurns.get(id);
    return {
      provider: PROVIDER,
      id,
      queued: true,
      ...(activeTurnId ? { activeTurnId } : {}),
      ...(activeTurnId && !model && !effort ? { queueId } : {}),
      position: pending.length,
      pending: pending.length,
      via: 'codex next-turn fifo',
    };
  }

  /** Codex acknowledges delivery before the task has stopped. Wait for the
   * requested turn's terminal event, or confirm its outcome from the runtime
   * if a notification was lost. Never resume a thread to inspect it. */
  private async stopOwnedTurn(server: CodexAppServer, id: string, turnId: string): Promise<AiInterruptData> {
    if (this.stopping.has(id)) throw new AgentError('BUSY', '已在等待 Codex 确认中断，请稍候。', true);
    const generation = server.generation;
    const current = () => this.appServer === server && server.generation === generation && server.ready;
    const dropped = this.queuedTurns.get(id)?.length ?? 0;
    let notify!: () => void;
    const terminal = new Promise<void>(resolve => { notify = resolve; });
    const stop: { turnId: string; done?: 'interrupted' | 'completed' | 'failed'; notify: () => void } = { turnId, notify };
    this.stopping.set(id, stop);
    try {
      this.lastControlAt = Date.now();
      const request = server.request('turn/interrupt', { threadId: id, turnId }, 5000);
      try {
        await Promise.race([request, terminal]);
      } catch (error) {
        const mapped = this.mapAppServerError(error, 'ai.interrupt');
        // The target can finish while the request is in transit.
        if (!stop.done && mapped.code !== 'NOT_FOUND' && mapped.code !== 'TIMEOUT') throw mapped;
      }
      const deadline = Date.now() + 8000;
      for (let wait = 150; !stop.done && current() && Date.now() < deadline; wait = Math.min(wait * 2, 1200)) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([terminal, new Promise<void>(resolve => { timer = setTimeout(resolve, wait); })]);
        clearTimeout(timer);
        if (stop.done || !current()) break;
        const result = await server.request<{ data?: Array<{ id: string; status: string }> }>(
          'thread/turns/list', { threadId: id, limit: 5, sortDirection: 'desc', itemsView: 'notLoaded' }, 1500,
        ).catch(() => undefined);
        if (stop.done || !current()) break;
        const turn = result?.data?.find(item => item.id === turnId);
        if (turn && (turn.status === 'interrupted' || turn.status === 'completed' || turn.status === 'failed')) {
          // Use the same scoped cleanup as the live event. A newer turn may
          // already be running, in which case the handler leaves it untouched.
          if (this.activeTurns.get(id) === turnId) {
            this.handleAppServerNotification('turn/completed', { threadId: id, turn });
          } else stop.done = turn.status;
        }
      }
      if (!stop.done) {
        this.logControl('warn', 'ai.interrupt: turn termination unconfirmed');
        throw new AgentError('TIMEOUT', '未确认 Codex 已停止，任务可能仍在执行。请查看最新状态后重试中断。', true);
      }
      const interrupted = stop.done === 'interrupted';
      const writerStatus = current() ? await this.interruptHandoff(server, id, true) : 'pending';
      this.logControl('info', 'ai.interrupt: ' + stop.done + ', writer=' + writerStatus);
      return {
        provider: PROVIDER, id, interrupted, active: true, outcome: stop.done, writerStatus,
        ...(server.pid !== undefined ? { pid: server.pid } : {}),
        ...(interrupted && dropped ? { queuedDropped: dropped } : {}),
        via: VIA_APP_SERVER + ' turn/interrupt',
      };
    } finally {
      this.stopping.delete(id);
      if (current()) this.scheduleAppServerRetire();
    }
  }

  async interrupt(args: AiInterruptArgs): Promise<AiInterruptData> {
    const id = this.validateSessionId(args.id, 'ai.interrupt');
    const expected = args.expectedTurnId;
    const changed = () => new AgentError('BUSY', '当前回合已变更，未中断新任务。请刷新会话后重试。', true);
    // Select a running CLI before starting an unrelated app-server. Never
    // fall through from a failed app-server RPC to killing a later CLI run.
    if (aiControl.get(PROVIDER, id)) {
      if (expected) throw changed();
      const result = await aiControl.interrupt(PROVIDER, id);
      return {
        provider: PROVIDER, id, interrupted: result.interrupted, active: result.interrupted,
        outcome: result.interrupted ? 'interrupted' : 'notActive',
        pid: result.pid, via: result.via, exitCode: result.exitCode,
        ...(result.pendingDropped ? { queuedDropped: result.pendingDropped } : {}),
      };
    }
    const atClick = expected ?? this.activeTurns.get(id);
    const server = this.appServerReady() ? this.appServer : await this.ensureAppServer();
    if (server) {
      const generation = server.generation;
      // A native queue can start a turn before turn/started is observed.
      // loaded/list is specific to this helper, unlike shared history.
      const loaded = !this.activeTurns.has(id) && !this.appServerResumed.has(id) &&
        (await this.loadedThreadIds(server))?.has(id) === true;
      const turnId = await this.resolveActiveTurn(server, id, loaded);
      const latest = this.activeTurns.get(id);
      if (server !== this.appServer || generation !== server.generation || (latest && latest !== turnId)) throw changed();
      if (turnId) {
        if (atClick && atClick !== turnId) throw changed();
        if (!args.includeSubagents) return this.stopOwnedTurn(server, id, turnId);
        const descendants = new Map([[id, turnId]]);
        for (const [parent, parentTurn] of descendants) {
          for (const [child, spawn] of this.spawned) {
            if (spawn.parent === parent && spawn.parentTurn === parentTurn && spawn.childTurn &&
                this.activeTurns.get(child) === spawn.childTurn && !descendants.has(child)) {
              descendants.set(child, spawn.childTurn);
            }
          }
        }
        const result = await this.stopOwnedTurn(server, id, turnId);
        if (!result.interrupted || descendants.size === 1) return result;
        descendants.delete(id);
        const stopped = await Promise.allSettled([...descendants].map(async ([child, childTurn]) => {
          if (server !== this.appServer || generation !== server.generation) throw changed();
          if (this.activeTurns.get(child) !== childTurn) return false;
          return (await this.stopOwnedTurn(server, child, childTurn)).interrupted;
        }));
        return { ...result,
          subagentsStopped: stopped.filter(s => s.status === 'fulfilled' && s.value).length,
          subagentsUnconfirmed: stopped.filter(s => s.status === 'rejected').length };
      }
      if (this.sending.has(id) || this.endedDuringStart.has(id)) {
        throw new AgentError('BUSY', 'Codex 正在启动任务，请在出现运行状态后重试中断。', true);
      }
      const owned = loaded || this.appServerResumed.has(id) || this.releasingWriters.has(id);
      if (!owned) {
        const state = this.states.get(id);
        const target = atClick ?? desktopApprovals.activeTurnId(id) ?? (state?.openTurn ? state.openTurnId : undefined);
        if (target) {
          const outcome = await desktopApprovals.interrupt(id, target);
          if (outcome !== 'notActive') {
            this.discoverCache = null;
            return { provider: PROVIDER, id, interrupted: outcome === 'interrupted', active: true, outcome, via: 'Codex desktop' };
          }
          throw new AgentError('UNSUPPORTED', '此回合由原客户端执行，请在该客户端中断。');
        }
        if (this.pendingWrites.has(id) || this.nativeQueues.has(id)) {
          throw new AgentError('BUSY', '消息已交给 Codex 队列。未发出的消息可在队列中取消，已开始的任务请在执行它的客户端停止。');
        }
      }
      const writerStatus = await this.interruptHandoff(server, id, owned);
      return { provider: PROVIDER, id, interrupted: false, active: false, outcome: 'notActive', writerStatus, via: VIA_APP_SERVER };
    }
    if (this.cli() === null) throw new AgentError('UNSUPPORTED', this.appServerUnavailableMessage('ai.interrupt'));
    return { provider: PROVIDER, id, interrupted: false, active: false, outcome: 'notActive' };
  }

  /* ------------------------------------------------------------------ tail */

  follow(id: string, sinceSeq: number, hooks: AiFollowHooks): AiFollowHandle {
    let closed = false;
    let polling = false;
    let timer: NodeJS.Timeout | null = null;
    let state: CodexState | null = null;
    let cursor = Number.isFinite(sinceSeq) ? sinceSeq : -1;
    const poll = async (): Promise<void> => {
      if (closed || polling) return;
      polling = true;
      try {
        if (!state || state.archiveMtime !== undefined || !(await exists(state.file))) {
          const ref = (await this.discover()).find((r) => r.id === id);
          if (!ref) return;
          if (state?.file === ref.file && state.archiveMtime === (await statOrNull(ref.file))?.mtimeMs) return;
          state = await this.stateFor(ref);
        }
        // A concurrent detail read may already have advanced this shared
        // tail. Compare the subscriber's cursor even if the file is unchanged.
        if (!state.events.length || await state.tail.changed()) await this.ensureParsed(state);
        if (closed || (state.events.at(-1)?.seq ?? -1) <= cursor) return;
        const fresh = state.events.filter((e) => e.seq > cursor);
        if (fresh.length) {
          cursor = Math.max(cursor, fresh[fresh.length - 1]?.seq ?? cursor);
          hooks.onEvents(fresh);
        }
      } catch (e) {
        hooks.onError?.(e instanceof Error ? e : new Error(String(e)));
      } finally {
        polling = false;
      }
    };
    const tick = (): void => {
      void poll();
    };
    timer = setInterval(tick, FOLLOW_POLL_MS);
    timer.unref();
    void poll();
    return {
      close: (): void => {
        closed = true;
        if (timer) clearInterval(timer);
        timer = null;
      },
    };
  }
}

/* ------------------------------------------------------------------ helpers */

/** Cache a bounded recent window, with independent buffers so retaining one
 * short line never pins an entire decompression chunk. */
function rememberArchiveLine(state: CodexState, seq: number, text: string): void {
  const budget = 2 * 1024 * 1024;
  if (text.length > budget) return;
  const raw = Buffer.from(text);
  if (raw.length > budget) return;
  const cache = state.archiveRaw ??= new Map<number, Buffer>();
  let size = (state.archiveRawBytes ?? 0) - (cache.get(seq)?.length ?? 0);
  while (cache.size && (size + raw.length > budget || cache.size >= 1000)) {
    const oldest = cache.keys().next().value!;
    size -= cache.get(oldest)!.length;
    cache.delete(oldest);
  }
  cache.set(seq, raw);
  state.archiveRawBytes = size + raw.length;
}

function rateLimitsOf(payload: Record<string, unknown>): Record<string, unknown> | undefined {
  const limits = asRecord(payload.rate_limits);
  if (!limits) return undefined;
  const primary = asRecord(limits.primary);
  return compactControl({
    limitId: str(limits.limit_id),
    primaryUsedPercent: num(primary?.used_percent),
    primaryWindowMinutes: num(primary?.window_minutes),
    planType: str(limits.plan_type),
  });
}

/** Record spawn-like collaboration calls for subagent counts/nodes. */
function awaitSpawn(state: CodexState, name: string, callId: string | undefined, input: unknown, at: number): void {
  if (name !== 'spawn_agent') return;
  const args = asRecord(typeof input === 'string' ? parseJsonLine(input) : input) ?? {};
  const target = str(args.task_name) ?? str(args.agent_id) ?? callId ?? 'agent';
  if (state.spawns.has(target)) return;
  state.spawns.set(target, {
    id: target,
    name: str(args.task_name) ?? target,
    toolCallId: callId,
    depth: (state.subagent?.depth ?? 0) + 1,
    startedAt: at || Date.now(),
  });
}

/* -------------------------------------------- live `codex exec --json` stream */

/**
 * Classify one JSONL record printed by `codex exec ... --json` into exactly one
 * normalized AiEvent. The exec stream is event-shaped (not transcript-shaped):
 *
 *   thread.started / turn.started / turn.completed / turn.failed / error
 *   item.started | item.updated | item.completed   with item.type:
 *     agent_message, reasoning, command_execution, file_change, mcp_tool_call,
 *     collab_tool_call, web_search, todo_list, error
 *
 * Shapes the taxonomy cannot express stay `raw` with the original record kept.
 * Live callers overwrite `seq` with `nextLiveSeq()` (see control.ts) and add
 * `control.live`/`control.source` before publishing.
 */
export function classifyCodexExecRecord(raw: unknown, seq: number, now: number): AiEvent {
  const rec = asRecord(raw);
  if (!rec) return { seq, time: now, kind: 'raw', raw };
  const type = str(rec.type) ?? 'unknown';
  const base: AiEvent = { seq, time: num(rec.timestamp) ?? now, kind: 'raw' };
  switch (type) {
    case 'thread.started':
      return {
        ...base,
        kind: 'session.meta',
        control: compactControl({ threadId: str(rec.thread_id), source: 'codex.exec' }),
      };
    case 'turn.started':
      return { ...base, kind: 'turn.start', control: { source: 'codex.exec' } };
    case 'turn.completed': {
      const usage = asRecord(rec.usage);
      return {
        ...base,
        kind: 'turn.end',
        ...(usage ? { usage: execUsageOf(usage) } : {}),
        control: { source: 'codex.exec' },
      };
    }
    case 'turn.failed':
    case 'error': {
      const error = asRecord(rec.error);
      const text = str(error?.message) ?? str(rec.message) ?? 'codex exec error';
      return {
        ...base,
        kind: 'error',
        text,
        raw,
        control: compactControl({ source: 'codex.exec', ...(type === 'turn.failed' ? { turnFailed: true } : {}) }),
      };
    }
    case 'item.started':
    case 'item.updated':
    case 'item.completed':
      return classifyCodexExecItem(base, type, rec, raw);
    default:
      return { ...base, kind: 'raw', raw };
  }
}

function classifyCodexExecItem(
  base: AiEvent,
  phase: 'item.started' | 'item.updated' | 'item.completed',
  rec: Record<string, unknown>,
  raw: unknown,
): AiEvent {
  const item = asRecord(rec.item) ?? {};
  const itemType = str(item.type) ?? 'unknown';
  const itemId = str(item.id) ?? str(item.item_id);
  const status = str(item.status);
  const done = phase === 'item.completed';
  const failed = status === 'failed' || status === 'declined';
  const controlBase = compactControl({ itemType, itemId, source: 'codex.exec' });
  if (phase === 'item.updated') {
    // Deltas of an item that was already announced; no normalized delta kind.
    return { ...base, kind: 'raw', raw, control: compactControl({ ...controlBase, phase }) };
  }
  switch (itemType) {
    case 'agent_message': {
      const text = str(item.text) ?? '';
      return { ...base, kind: 'message.assistant', role: 'assistant', ...(text ? { text } : {}), control: controlBase };
    }
    case 'reasoning': {
      const text = str(item.text) ?? '';
      return { ...base, kind: 'reasoning', role: 'reasoning', ...(text ? { text } : {}), control: controlBase };
    }
    case 'command_execution': {
      const command = str(item.command) ?? '';
      if (!done) {
        return {
          ...base,
          kind: 'tool.call',
          tool: makeTool({ name: 'command_execution', id: itemId, input: { command }, status: 'running' }),
          control: compactControl({ ...controlBase, command }),
        };
      }
      const output = str(item.aggregated_output) ?? '';
      const exitCode = num(item.exit_code);
      const isError = failed || (exitCode !== undefined && exitCode !== 0);
      return {
        ...base,
        kind: isError ? 'tool.error' : 'tool.result',
        tool: makeTool({ name: 'command_execution', id: itemId, output, status: isError ? 'error' : 'ok' }),
        ...(output ? { text: output } : {}),
        control: compactControl({ ...controlBase, command, exitCode }),
      };
    }
    case 'file_change': {
      const changes = asArray(item.changes)
        .map((change) => asRecord(change))
        .filter((change): change is Record<string, unknown> => Boolean(change))
        .map((change) => compactControl({ path: str(change.path), kind: str(change.kind) }));
      const summary = changes.map((change) => `${String(change.kind ?? 'update')} ${String(change.path ?? '')}`.trim()).join('; ');
      if (!done) {
        return {
          ...base,
          kind: 'tool.call',
          tool: makeTool({ name: 'file_change', id: itemId, input: { changes }, status: 'running' }),
          control: compactControl({ ...controlBase, changes }),
        };
      }
      return {
        ...base,
        kind: failed ? 'tool.error' : 'tool.result',
        tool: makeTool({ name: 'file_change', id: itemId, output: summary, status: failed ? 'error' : 'ok' }),
        ...(summary ? { text: summary } : {}),
        control: compactControl({ ...controlBase, changes }),
      };
    }
    case 'mcp_tool_call': {
      const server = str(item.server) ?? 'mcp';
      const tool = str(item.tool) ?? 'call';
      const name = `${server}/${tool}`;
      if (!done) {
        return {
          ...base,
          kind: 'tool.call',
          tool: makeTool({ name, id: itemId, input: item.arguments, status: 'running' }),
          control: compactControl({ ...controlBase, server, tool }),
        };
      }
      const result = asRecord(item.result);
      const output = result ? outputText(result.content ?? result) : '';
      const isError = failed || result?.is_error === true;
      return {
        ...base,
        kind: isError ? 'tool.error' : 'tool.result',
        tool: makeTool({ name, id: itemId, output, status: isError ? 'error' : 'ok' }),
        ...(output ? { text: output } : {}),
        control: compactControl({ ...controlBase, server, tool }),
      };
    }
    case 'collab_tool_call': {
      const tool = str(item.tool) ?? 'collab';
      const sender = str(item.sender_thread_id);
      const receivers = asArray(item.receiver_thread_ids).map(String);
      const agentId = receivers[0] ?? itemId ?? 'agent';
      const prompt = str(item.prompt) ?? '';
      const isSpawn = tool === 'spawn_agent';
      return {
        ...base,
        kind: isSpawn ? 'subagent.start' : 'subagent.progress',
        subagent: {
          id: agentId,
          ...(sender ? { parentId: sender } : {}),
          status: status ?? tool,
          ...(prompt && !isSpawn ? { progress: prompt.slice(0, 400) } : {}),
        },
        ...(prompt ? { text: prompt.slice(0, 4000) } : {}),
        control: compactControl({ ...controlBase, tool, senderThreadId: sender, receiverThreadIds: receivers }),
      };
    }
    case 'web_search': {
      const query = str(item.query) ?? str(asRecord(item.action)?.query) ?? '';
      if (!done) {
        return {
          ...base,
          kind: 'tool.call',
          tool: makeTool({ name: 'web_search', id: itemId, input: { query }, status: 'running' }),
          control: compactControl({ ...controlBase, query }),
        };
      }
      const text = query ? `search: ${query}` : '';
      return {
        ...base,
        kind: failed ? 'tool.error' : 'tool.result',
        tool: makeTool({ name: 'web_search', id: itemId, output: text, status: failed ? 'error' : 'ok' }),
        ...(text ? { text } : {}),
        control: compactControl({ ...controlBase, query }),
      };
    }
    case 'error':
      return {
        ...base,
        kind: 'error',
        text: str(item.message) ?? 'codex item error',
        raw,
        control: controlBase,
      };
    default:
      // todo_list has no normalized kind yet; everything unknown stays lossless.
      return { ...base, kind: 'raw', raw, control: controlBase };
  }
}

/** `exec --json` usage → normalized AiUsage (cached/cache-write kept separate). */
function execUsageOf(usage: Record<string, unknown>): AiUsage {
  const input = num(usage.input_tokens) ?? 0;
  const cachedRead = num(usage.cached_input_tokens) ?? 0;
  const cachedWrite = num(usage.cache_write_input_tokens) ?? 0;
  const output = num(usage.output_tokens) ?? 0;
  return {
    input: Math.max(0, input - cachedRead),
    output,
    cached: cachedRead + cachedWrite,
    total: input + output,
  };
}

/* ---------------------------------- live `codex app-server` notifications */

/** One classified app-server notification (already normalized to an AiEvent). */
export interface ClassifiedAppServerEvent {
  /** Session (thread) id the event belongs to, when the notification carries one. */
  id?: string;
  event: AiEvent;
}

/** `ThreadTokenUsage` → normalized AiUsage (per-turn `last` when present). */
function threadTokenUsageOf(value: Record<string, unknown> | undefined): AiUsage | undefined {
  const usage = asRecord(value);
  if (!usage) return undefined;
  const last = asRecord(usage.last) ?? usage;
  const input = num(last.inputTokens) ?? 0;
  const cached = (num(last.cachedInputTokens) ?? 0) + (num(last.cacheWriteInputTokens) ?? 0);
  const output = num(last.outputTokens) ?? 0;
  const total = num(last.totalTokens);
  return {
    input: Math.max(0, input - cached),
    output,
    cached,
    ...(total !== undefined ? { total } : {}),
  };
}

/** Text of a `UserInput[]` content block list (user message items). */
/** Only read the native desktop's projected chat messages. A cold multi-year
 * history can take seconds to index. Raw model input may include instructions,
 * tool payloads and images, so it must never serve as a preview fallback. */
export async function latestCodexMessages(file: string, id: string): Promise<AiEvent[]> {
  if (!file.endsWith('.jsonl')) return [];
  const handle = await fs.promises.open(file, 'r').catch(() => undefined);
  if (!handle) return [];
  try {
    const { size } = await handle.stat();
    if (size < 4 * 1024 * 1024) return [];
    const head = Buffer.allocUnsafe(128 * 1024);
    const headerBytes = (await handle.read(head, 0, head.length, 0)).bytesRead;
    const nl = head.subarray(0, headerBytes).indexOf(10);
    if (nl < 0) return [];
    const meta = asRecord(parseJsonLine(head.toString('utf8', 0, nl)));
    const payload = asRecord(meta?.payload);
    if (meta?.type !== 'session_meta' || payload?.id !== id || payload.history_mode !== 'paginated') return [];
    // Work backwards from the last complete line. Bound both disk IO and
    // serialization even when the tail is mostly screenshots or tool logs.
    const tail = Buffer.allocUnsafe(2 * 1024 * 1024);
    if ((await handle.read(tail, 0, tail.length, size - tail.length)).bytesRead !== tail.length) return [];
    const events: AiEvent[] = [];
    for (let end = tail.lastIndexOf(10); end > 0 && events.length < 2;) {
      const start = tail.lastIndexOf(10, end - 1) + 1;
      if (!start) break;
      const line = tail.subarray(start, end);
      end = start - 1;
      if (!line.subarray(0, 512).includes('"item_completed"')) continue;
      const entry = asRecord(parseJsonLine(line.toString('utf8')));
      const event = asRecord(entry?.payload);
      const item = asRecord(event?.item);
      if (entry?.type !== 'event_msg' || event?.type !== 'item_completed' || event.thread_id !== id ||
          !item || (item.type !== 'AgentMessage' && item.type !== 'UserMessage')) continue;
      const user = item.type === 'UserMessage';
      if (!user && events.length) continue;
      const seq = num(entry.ordinal);
      if (seq === undefined || !Number.isSafeInteger(seq) || seq < 0) return [];
      const body = str(item.text) ?? userContentText(item.content);
      const text = user ? visibleUserText(body) : body;
      if (!text.trim() || (user && injectedContext(text))) continue;
      events.unshift({
        seq, time: timeOf(entry.timestamp), role: user ? 'user' : 'assistant',
        kind: user ? 'message.user' : 'message.assistant',
        text: text.length > 16_384 ? text.slice(0, 16_384) + '…' : text,
        ...(!user && item.phase === 'commentary' && { control: { phase: 'commentary' } }),
      });
      if (user) break;
    }
    return events;
  } catch {
    // Rotation or a partial projection can always fall back to normal paging.
    return [];
  } finally {
    await handle.close().catch(() => {});
  }
}

function userContentText(content: unknown): string {
  return asArray(content).map((part) => {
    const type = str(asRecord(part)?.type);
    if (type === 'image' || type === 'local_image' || type === 'localImage') return '[image]';
    return textOfBlocks([part]);
  }).filter(Boolean).join('\n');
}

function injectedContext(text: string): boolean {
  return /^\s*(?:# AGENTS\.md instructions for |Time sampled while preparing |<(?:environment_context|user_instructions|system-reminder|turn_aborted|turn_interrupted|subagent_notification|permissions|command_sessions|ide_opened_file|collaboration_mode)(?:\s|>))/i.test(text);
}

/**
 * Classify one `codex app-server` server notification into exactly one
 * normalized AiEvent (or `null` for pure transport bookkeeping). Notification
 * shapes come from the generated bindings (ServerNotification.ts): turn/*,
 * item/* (ThreadItem variants), thread/*, error, warning.
 *
 * Deltas are surfaced as the matching normalized kind with
 * `control.delta: true` (+ itemId), so a UI can append streaming text while
 * `item/completed` carries the final item.
 */
export function classifyCodexAppServerNotification(
  method: string,
  params: Record<string, unknown>,
  seq: number,
  now: number,
): ClassifiedAppServerEvent | null {
  const thread = asRecord(params.thread);
  const turn = asRecord(params.turn);
  const threadId = str(params.threadId) ?? str(thread?.id);
  const turnId = str(params.turnId) ?? str(turn?.id);
  const itemId = str(params.itemId);
  const time = num(params.startedAtMs) ?? num(params.completedAtMs) ?? now;
  const base: AiEvent = { seq, time, kind: 'raw' };
  const controlBase = compactControl({ source: 'codex.appserver', method, threadId, turnId, itemId, live: true });
  const finish = (event: AiEvent): ClassifiedAppServerEvent => ({ ...(threadId !== undefined ? { id: threadId } : {}), event });

  switch (method) {
    case 'turn/started':
      return finish({ ...base, kind: 'turn.start', control: compactControl({ ...controlBase, status: str(turn?.status) }) });
    case 'turn/completed': {
      const status = str(turn?.status) ?? 'completed';
      const failed = status === 'failed';
      const error = asRecord(turn?.error);
      return finish({
        ...base,
        kind: failed ? 'error' : 'turn.end',
        ...(failed ? { text: str(error?.message) ?? 'codex turn failed' } : {}),
        control: compactControl({
          ...controlBase,
          status,
          ...(status === 'interrupted' ? { interrupted: true } : {}),
          completedAt: timeOf(turn?.completedAt) || timeOf(params.completedAtMs) || undefined,
          durationMs: num(turn?.durationMs),
        }),
      });
    }
    case 'thread/started':
      return finish({ ...base, kind: 'session.meta', control: compactControl({ ...controlBase, source: 'codex.appserver' }) });
    case 'thread/tokenUsage/updated': {
      const usage = threadTokenUsageOf(asRecord(params.tokenUsage));
      return finish({
        ...base,
        kind: 'token.usage',
        ...(usage !== undefined ? { usage } : {}),
        control: compactControl({ ...controlBase, modelContextWindow: num(asRecord(params.tokenUsage)?.modelContextWindow) }),
      });
    }
    case 'thread/settings/updated': {
      const settings = asRecord(params.threadSettings) ?? {};
      return finish({
        ...base,
        kind: 'permission.preset',
        control: compactControl({
          ...controlBase,
          ...codexSettingsOf(settings),
          sandboxPolicy: settings.sandboxPolicy,
          model: str(settings.model),
          effort: settings.effort,
        }),
      });
    }
    case 'thread/queue/changed':
      return finish({ ...base, kind: 'raw', control: compactControl({ ...controlBase, queueChanged: true }) });
    case 'thread/status/changed':
      return finish({ ...base, kind: 'raw', control: compactControl({ ...controlBase, status: asRecord(params.status)?.type }) });
    case 'thread/compacted':
      return finish({ ...base, kind: 'compaction', control: controlBase });
    case 'error': {
      const error = asRecord(params.error);
      return finish({
        ...base,
        kind: 'error',
        text: str(error?.message) ?? 'codex app-server error',
        raw: params,
        control: compactControl({ ...controlBase, willRetry: params.willRetry }),
      });
    }
    case 'warning':
      return finish({
        ...base,
        kind: 'raw',
        ...(str(params.message) !== undefined ? { text: str(params.message) } : {}),
        control: compactControl({ ...controlBase, warning: true }),
      });
    case 'turn/plan/updated':
      return finish({
        ...base,
        kind: 'raw',
        raw: params,
        control: compactControl({ ...controlBase, plan: asArray(params.plan), explanation: str(params.explanation) }),
      });
    case 'turn/diff/updated':
      return finish({
        ...base,
        kind: 'workspace.changes',
        text: str(params.diff) ?? '',
        control: compactControl({ ...controlBase, diff: true }),
      });
    case 'item/started':
    case 'item/completed':
      return finish(classifyAppServerItem(method === 'item/completed' ? 'completed' : 'started', params, base, controlBase));
    /* ------------------------------------------------------------- deltas */
    case 'item/agentMessage/delta':
      return finish({
        ...base,
        kind: 'message.assistant',
        role: 'assistant',
        text: str(params.delta) ?? '',
        control: compactControl({ ...controlBase, delta: true }),
      });
    case 'item/plan/delta':
      return finish({
        ...base,
        kind: 'raw',
        text: str(params.delta) ?? '',
        control: compactControl({ ...controlBase, plan: true, delta: true }),
      });
    case 'item/reasoning/textDelta':
    case 'item/reasoning/summaryTextDelta':
    case 'item/reasoning/summaryPartAdded':
      return finish({
        ...base,
        kind: 'reasoning',
        role: 'reasoning',
        ...(str(params.delta) !== undefined ? { text: str(params.delta) } : {}),
        control: compactControl({ ...controlBase, delta: method !== 'item/reasoning/summaryPartAdded' }),
      });
    case 'item/commandExecution/outputDelta':
      return finish({
        ...base,
        kind: 'tool.result',
        text: str(params.delta) ?? '',
        tool: makeTool({ name: 'command_execution', id: itemId, status: 'running' }),
        control: compactControl({ ...controlBase, delta: true, itemType: 'commandExecution' }),
      });
    case 'item/fileChange/outputDelta':
      return finish({
        ...base,
        kind: 'tool.result',
        text: str(params.delta) ?? '',
        tool: makeTool({ name: 'file_change', id: itemId, status: 'running' }),
        control: compactControl({ ...controlBase, delta: true, itemType: 'fileChange' }),
      });
    case 'item/commandExecution/terminalInteraction':
      return finish({
        ...base,
        kind: 'raw',
        text: str(params.stdin) ?? '',
        raw: params,
        control: compactControl({ ...controlBase, terminalInteraction: true }),
      });
    case 'serverRequest/resolved':
      // Bookkeeping only: the pending approval is dropped by the adapter.
      return null;
    default:
      return finish({ ...base, kind: 'raw', raw: params, control: controlBase });
  }
}

/** Classify `item/started` / `item/completed` over the `ThreadItem` union. */
function classifyAppServerItem(
  phase: 'started' | 'completed',
  params: Record<string, unknown>,
  base: AiEvent,
  controlBase: Record<string, unknown>,
): AiEvent {
  const item = asRecord(params.item) ?? {};
  const itemType = str(item.type) ?? 'unknown';
  const itemId = str(item.id);
  const ctl = (extra: Record<string, unknown> = {}): Record<string, unknown> =>
    compactControl({ ...controlBase, itemType, itemId, phase, ...extra });
  const done = phase === 'completed';
  switch (itemType) {
    case 'userMessage': {
      const text = visibleUserText(userContentText(item.content));
      return { ...base, kind: 'message.user', role: 'user', ...(text ? { text } : {}), control: ctl() };
    }
    case 'agentMessage': {
      const text = str(item.text) ?? '';
      const questions = itemId && item.delivery === 'async' ? codexQuestions(item.questions, itemId) : [];
      return { ...base, kind: 'message.assistant', role: 'assistant', ...(text ? { text } : {}),
        control: ctl({ questions: questions.length ? questions : undefined }) };
    }
    case 'reasoning': {
      const text = [...asArray(item.summary).map(String), ...asArray(item.content).map(String)].filter(Boolean).join('\n');
      return { ...base, kind: 'reasoning', role: 'reasoning', ...(text ? { text } : {}), control: ctl() };
    }
    case 'plan': {
      const text = str(item.text) ?? '';
      return { ...base, kind: 'raw', ...(text ? { text } : {}), raw: item, control: ctl({ plan: true }) };
    }
    case 'commandExecution': {
      const command = str(item.command) ?? '';
      const status = str(item.status);
      if (!done || status === 'inProgress') {
        return {
          ...base,
          kind: 'tool.call',
          tool: makeTool({ name: 'command_execution', id: itemId, input: compactControl({ command, cwd: str(item.cwd) }), status: 'running' }),
          control: ctl({ command, status }),
        };
      }
      const output = str(item.aggregatedOutput) ?? '';
      const exitCode = num(item.exitCode);
      const failed = status === 'failed' || status === 'declined' || (exitCode !== undefined && exitCode !== 0);
      return {
        ...base,
        kind: failed ? 'tool.error' : 'tool.result',
        tool: makeTool({ name: 'command_execution', id: itemId, output, status: failed ? 'error' : 'ok' }),
        ...(output ? { text: output } : {}),
        control: ctl({ command, exitCode, status, durationMs: num(item.durationMs) }),
      };
    }
    case 'fileChange': {
      const changes = asArray(item.changes)
        .map((change) => asRecord(change))
        .filter((change): change is Record<string, unknown> => change !== undefined)
        .map((change) => compactControl({ path: str(change.path), kind: asRecord(change.kind)?.type ?? str(change.kind) }));
      const summary = changes.map((change) => `${String(change.kind ?? 'update')} ${String(change.path ?? '')}`.trim()).join('; ');
      const status = str(item.status);
      if (!done || status === 'inProgress') {
        return {
          ...base,
          kind: 'tool.call',
          tool: makeTool({ name: 'file_change', id: itemId, input: { changes }, status: 'running' }),
          control: ctl({ changes, status }),
        };
      }
      const failed = status === 'failed' || status === 'declined';
      return {
        ...base,
        kind: failed ? 'tool.error' : 'tool.result',
        tool: makeTool({ name: 'file_change', id: itemId, output: summary, status: failed ? 'error' : 'ok' }),
        ...(summary ? { text: summary } : {}),
        control: ctl({ changes, status }),
      };
    }
    case 'mcpToolCall': {
      const server = str(item.server) ?? 'mcp';
      const tool = str(item.tool) ?? 'call';
      const name = `${server}/${tool}`;
      const status = str(item.status);
      if (!done || status === 'inProgress') {
        return {
          ...base,
          kind: 'tool.call',
          tool: makeTool({ name, id: itemId, input: item.arguments, status: 'running' }),
          control: ctl({ server, tool }),
        };
      }
      const result = asRecord(item.result);
      const output = result ? outputText(result.content ?? result) : '';
      const error = asRecord(item.error);
      const failed = status === 'failed' || result?.isError === true || error !== undefined;
      return {
        ...base,
        kind: failed ? 'tool.error' : 'tool.result',
        tool: makeTool({ name, id: itemId, output, status: failed ? 'error' : 'ok' }),
        ...(output ? { text: output } : {}),
        control: ctl({ server, tool, error: str(error?.message) }),
      };
    }
    case 'dynamicToolCall': {
      const tool = str(item.tool) ?? 'dynamic';
      const namespace = str(item.namespace);
      const name = namespace ? `${namespace}/${tool}` : tool;
      const status = str(item.status);
      if (!done || status === 'inProgress') {
        return {
          ...base,
          kind: 'tool.call',
          tool: makeTool({ name, id: itemId, input: item.arguments, status: 'running' }),
          control: ctl({ tool }),
        };
      }
      const output = outputText(item.contentItems);
      const failed = status === 'failed' || item.success === false;
      return {
        ...base,
        kind: failed ? 'tool.error' : 'tool.result',
        tool: makeTool({ name, id: itemId, output, status: failed ? 'error' : 'ok' }),
        ...(output ? { text: output } : {}),
        control: ctl({ tool }),
      };
    }
    case 'functionCallOutput': {
      const name = str(item.name) ?? 'tool';
      const output = outputText(item.output);
      return {
        ...base,
        kind: 'tool.result',
        tool: makeTool({ name, id: itemId, output, status: 'ok' }),
        ...(output ? { text: output } : {}),
        control: ctl({ namespace: str(item.namespace) }),
      };
    }
    case 'collabAgentToolCall': {
      const tool = str(item.tool) ?? 'collab';
      const sender = str(item.senderThreadId);
      const receivers = asArray(item.receiverThreadIds).map(String);
      const agentId = receivers[0] ?? itemId ?? 'agent';
      const prompt = str(item.prompt) ?? '';
      const isSpawn = tool === 'spawn_agent';
      return {
        ...base,
        kind: isSpawn ? 'subagent.start' : 'subagent.progress',
        subagent: {
          id: agentId,
          ...(sender !== undefined ? { parentId: sender } : {}),
          status: str(item.status) ?? tool,
          ...(prompt && !isSpawn ? { progress: prompt.slice(0, 400) } : {}),
        },
        ...(prompt ? { text: prompt.slice(0, 4000) } : {}),
        control: ctl({ tool, senderThreadId: sender, receiverThreadIds: receivers }),
      };
    }
    case 'subAgentActivity':
      return {
        ...base,
        kind: 'subagent.progress',
        subagent: {
          id: str(item.agentThreadId) ?? itemId ?? 'agent',
          ...(str(item.agentPath) !== undefined ? { name: str(item.agentPath) } : {}),
          status: str(item.kind),
        },
        control: ctl({ activity: str(item.kind) }),
      };
    case 'contextCompaction':
      return { ...base, kind: 'compaction', control: ctl() };
    case 'webSearch': {
      const query = str(item.query) ?? str(asRecord(item.action)?.query) ?? '';
      return {
        ...base,
        kind: done ? 'tool.result' : 'tool.call',
        text: query,
        tool: makeTool({ name: 'web_search', id: itemId, input: { query }, output: query, status: done ? 'ok' : 'running' }),
        control: ctl({ query }),
      };
    }
    default:
      // imageView / sleep / imageGeneration / hookPrompt / enteredReviewMode /
      // exitedReviewMode have no normalized kind yet; stay lossless.
      return { ...base, kind: 'raw', raw: item, control: ctl() };
  }
}

/* ------------------------------------------------------------- approvals */

/** Command line of a command approval (v2: string; legacy: argv array). */
function commandTextOf(params: Record<string, unknown>): string | undefined {
  const command = params.command;
  if (typeof command === 'string') return command;
  if (Array.isArray(command)) return command.map(String).join(' ');
  return undefined;
}

function approvalSummary(pending: CodexApprovalRequest): string {
  const command = commandTextOf(pending.params);
  if (command) return `approval required: ${command}`;
  if (pending.kind === 'file-change' || pending.kind === 'apply-patch') return 'approval required: file changes';
  return `approval required (${pending.kind})`;
}

function imageCount(images?: number): { images?: number } {
  return images ? { images } : {};
}

/** `UserInput` text element for turn/start and turn/steer. */
function textInput(text: string): Record<string, unknown> {
  return { type: 'text', text, text_elements: [] };
}

/** One safe temp-file name for an attachment (no separators, no dots-only). */
function safeAttachmentName(name: string): string {
  const base = path
    .basename(String(name || 'attachment'))
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .slice(0, 80);
  return base && base !== '.' && base !== '..' ? base : 'attachment';
}

/** MIME type from the attachment file name (images first; codex rejects the rest). */
function mimeFromName(name: string): string {
  const map: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.bmp': 'image/bmp',
  };
  return map[path.extname(name).toLowerCase()] ?? 'application/octet-stream';
}

/** codex sandbox modes (app-server `SandboxMode`). */
type CodexSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

/** `ai.send`/`ai.new` `permissionMode` -> codex sandbox mode (or undefined). */
function sandboxModeOf(value: string | undefined, op: string): CodexSandboxMode | undefined {
  if (value === undefined || !value.trim()) return undefined;
  const mode = value.trim().toLowerCase();
  if (mode === 'read-only' || mode === 'workspace-write' || mode === 'danger-full-access') return mode;
  throw new AgentError('BAD_REQUEST', `${op}: invalid permissionMode "${value}" (read-only|workspace-write|danger-full-access)`);
}

/** `SandboxMode` -> app-server `SandboxPolicy` (turn/start shape). */
function sandboxPolicyOf(mode: CodexSandboxMode): Record<string, unknown> {
  if (mode === 'read-only') return { type: 'readOnly' };
  if (mode === 'danger-full-access') return { type: 'dangerFullAccess' };
  return { type: 'workspaceWrite' };
}

/** `ai.send`/`ai.new` `approvalPolicy` -> codex `AskForApproval`. */
function approvalOf(value: string | undefined, op: string): string | undefined {
  if (value === undefined || !value.trim()) return undefined;
  const policy = value.trim().toLowerCase();
  if (policy === 'ask' || policy === 'on-request') return 'on-request';
  if (policy === 'never') return 'never';
  if (policy === 'untrusted') return 'untrusted';
  throw new AgentError('BAD_REQUEST', `${op}: invalid approvalPolicy "${value}" (ask|never|untrusted)`);
}

export function createCodexAdapter(): CodexAdapter {
  return new CodexAdapter();
}
