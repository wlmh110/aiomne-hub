/**
 * Normalized AI-session model — shared by the agent (which reads local provider
 * transcripts) and any client (web UI, desktop app).
 *
 * The agent owns provider-specific parsing; this file is the *contract*: one
 * stable taxonomy (`AiEventKind`) that every provider's records are classified
 * into, so a UI never needs to know whether an event came from codex, claude or
 * dsh. Provider adapters must be lossless: every source line becomes exactly one
 * `AiEvent`; lines the taxonomy cannot express stay `kind: "raw"` with the
 * original provider object in `raw`.
 *
 * Keep this file dependency-free (browser, Node agent, tests).
 */

/* --------------------------------------------------------------- providers */

/** Stable provider id. Known values today: `codex`, `claude`, `dsh`. */
export type AiProviderId = string;

/** How the agent reaches a provider. */
export type AiProviderKind = 'local-file' | 'process';

export type AiProviderStatus = 'available' | 'unavailable' | 'error';

/**
 * Per-provider control capabilities. `read`/`watch` cover observation; the rest
 * are control actions and are only advertised when actually implemented.
 */
export interface AiProviderCapabilities {
  /** Can list sessions / read classified events. */
  read: boolean;
  /** Can stream newly appended events as an `ai.session` subscription. */
  watch: boolean;
  /** Can start a brand-new session/thread (`ai.new`). */
  create: boolean;
  /** Can rename/archive/delete a session natively (`ai.meta`/`ai.delete`). */
  manage: boolean;
  /** Can fork a session into a new thread (`ai.fork`). */
  fork: boolean;
  /** Can attach files/images to a message (`ai.send`/`ai.new` attachments). */
  attach: boolean;
  /** Can switch model / reasoning effort / permission per turn. */
  modelSwitch: boolean;
  /** Native model selection for a session, independent of per-turn overrides. */
  sessionModelSwitch?: boolean;
  createModelSwitch?: boolean;
  /** Can deliver a new user message to a session (`ai.send`). */
  send: boolean;
  /** Can accept a queued input. Idle Codex sessions may start immediately. */
  queue: boolean;
  /** Explicit opt-in. Older agents silently ignored attachments on ai.queue. */
  queueAttachments?: boolean;
  /** The agent preserves explicit model and effort choices until this message starts. */
  queueModelSwitch?: boolean;
  /** Explicitly continue a paused Codex queue, preserving the native head. */
  resumeCodexQueue?: boolean;
  /** Can steer a running turn. */
  steer: boolean;
  /**
   * How `steer` works when advertised: absent/`native` = the provider has a
   * mid-turn input channel; `interrupt-resume` = AIOmne stops the run and
   * immediately starts a new one with the steering text on the same session.
   */
  steerMode?: 'native' | 'interrupt-resume';
  /** Can interrupt/cancel a running turn. */
  interrupt: boolean;
  /** Can answer an approval request. */
  approve: boolean;
}

/** Withdraw only the specified agent-held message, never a running turn. */
export interface AiCancelQueuedArgs {
  provider: AiProviderId;
  id: string;
  pendingId: string;
}

export interface AiCancelQueuedData {
  cancelled: boolean;
}

export interface AiProviderDescriptor {
  id: AiProviderId;
  label: string;
  kind: AiProviderKind;
  capabilities: AiProviderCapabilities;
  status: AiProviderStatus;
  /** Number of sessions currently discoverable (best effort, cheap to compute). */
  count?: number;
  /** Local data roots the provider reads (display/debug only). */
  roots?: string[];
  /** Default parent on this machine for a new project directory. */
  projectRoot?: string;
  /** Present when status is `unavailable`/`error`, or for partial support. */
  error?: string;
}

/** Available models on this machine, fetched on demand by the model picker. */
export interface AiModelOption {
  /** Exact value for the provider's model override, separate from its display label. */
  id: string;
  name: string;
  isDefault?: boolean;
  isCurrent?: boolean;
  efforts?: string[];
  effortNames?: Record<string, string>;
  defaultEffort?: string;
}

export interface AiModelsData {
  models: AiModelOption[];
}

/** Change a single thread's settings without submitting a user message. */
export interface AiSetModelArgs {
  provider: AiProviderId;
  id: string;
  model: string;
  effort?: string;
}

export interface AiSetModelData extends AiSetModelArgs {
  appliesFrom: 'nextTurn' | 'nextStep';
  via: string;
}

/** A DSH model name alone cannot distinguish providers or accounts. */
export function dshModelRoute(id: unknown): { provider: string; model: string } | undefined {
  if (typeof id !== 'string' || id.length > 512 || !id.startsWith('[')) return;
  let pair: unknown;
  try { pair = JSON.parse(id); } catch { return; }
  if (!Array.isArray(pair) || pair.length !== 2 || JSON.stringify(pair) !== id ||
      !pair.every(s => typeof s === 'string' && s.trim() === s && s.length > 0 && s.length <= 256 && !/[\x00-\x1f\x7f]/.test(s))) return;
  return { provider: pair[0], model: pair[1] };
}

/* ---------------------------------------------------------------- taxonomy */

/**
 * Normalized event taxonomy. These strings are stable: clients may switch on
 * them and persist them. Do not rename an existing kind.
 *
 * Mapping notes (see packages/agent/src/ai/*.ts for the authoritative tables):
 * - codex: response_item/reasoning → reasoning; function/custom tool calls →
 *   tool.call / tool.result / tool.error; message roles → message.*;
 *   event_msg task_started/task_complete → turn.*; token_usage_record +
 *   token_count → token.usage; compacted → compaction; session_meta and
 *   turn_context/thread_settings → session.meta / permission.preset.
 * - claude: assistant text → message.assistant, thinking → reasoning,
 *   tool_use → tool.call (Task → subagent.start); user text → message.user,
 *   tool_result → tool.result/tool.error; system/summary → message.system /
 *   compaction; queue-operation → queue.enqueue/queue.dequeue; progress →
 *   subagent.progress; file-history-snapshot → workspace.changes.
 * - dsh: turn/step → turn.* and step.*; assistant/user/system/developer message →
 *   message.*; tool/call and tool/result → tool.*; agent/inbox/spliced →
 *   queue.enqueue/steer; job/* → job.*; subagent/* → subagent.*; team/task,
 *   goal/change, compaction/*, workspace/changes, permission/preset,
 *   sandbox/mode, approval/policy map to the obvious kinds.
 *
 * Anything a provider emits that has no normalized meaning stays `raw`.
 */
export const AI_EVENT_KINDS = [
  'session.meta',
  'turn.start',
  'turn.end',
  'step.start',
  'step.end',
  'message.user',
  'message.assistant',
  'message.system',
  'message.developer',
  'reasoning',
  'tool.call',
  'tool.result',
  'tool.error',
  'subagent.start',
  'subagent.progress',
  'subagent.result',
  'subagent.catalog',
  'queue.enqueue',
  'queue.dequeue',
  'steer',
  'permission.preset',
  'sandbox.mode',
  'approval.policy',
  'user.input',
  'goal.change',
  'job.registered',
  'job.settled',
  'token.usage',
  'compaction',
  'workspace.changes',
  'error',
  'raw',
] as const;

export type AiEventKind = (typeof AI_EVENT_KINDS)[number];

export type AiEventRole = 'user' | 'assistant' | 'system' | 'developer' | 'tool' | 'reasoning';

export type AiToolStatus = 'ok' | 'error' | 'running' | 'unknown';

export interface AiToolInfo {
  /** Tool name as the provider recorded it (e.g. `shell_command`, `Read`, `pwsh`). */
  name: string;
  /** Provider call id when present. */
  id?: string;
  /** Parsed arguments (object when the provider logged JSON, string otherwise). */
  input?: unknown;
  /** Result text (truncated only when the provider itself truncates). */
  output?: string;
  status?: AiToolStatus;
  durationMs?: number;
}

export interface AiSubagentInfo {
  /** Stable id (child thread id, tool-use id, task id, agent path…). */
  id: string;
  name?: string;
  parentId?: string;
  depth?: number;
  /** Provider-specific lifecycle state (`started`, `completed`, `failed`, …). */
  status?: string;
  /** Short progress text when the provider emits one. */
  progress?: string;
}

/**
 * Token usage for one model call.
 * - `input`: non-cached input tokens actually sent to the model.
 * - `output`: generated tokens.
 * - `cached`: input tokens served from a provider cache (kept separate from
 *   `input` so totals can be aggregated without double counting).
 * - `total`: provider-reported total when it has one (input+output+cached for
 *   providers that report a combined number).
 */
export interface AiUsage {
  input: number;
  output: number;
  cached?: number;
  total?: number;
}

export interface AiEventRawRef {
  /** Absolute path of the source transcript file. */
  file: string;
  /** 0-based line index inside the decompressed transcript. */
  line: number;
}

/** One classified source record. Exactly one AiEvent per parsed provider line. */
export interface AiEvent {
  /** Provider-stable sequence: source line index for text transcripts, the
   *  provider's own event seq for event-sourced logs (dsh). Used by ai.watch. */
  seq: number;
  /** Unix ms (0 when the provider line has no timestamp). */
  time: number;
  kind: AiEventKind;
  role?: AiEventRole;
  /** 1-based turn number inside the session, when the provider has turns. */
  turn?: number;
  /** 1-based step number inside the turn, when the provider has steps. */
  step?: number;
  /** Normalized text payload (message text, reasoning summary, error text, …). */
  text?: string;
  tool?: AiToolInfo;
  subagent?: AiSubagentInfo;
  /** Kind-specific structured data (queue target, control values, exit codes…). */
  control?: Record<string, unknown>;
  usage?: AiUsage;
  /** The original provider object, preserved for `raw` (and `error`) events. */
  raw?: unknown;
  /** Where the source line lives, so the raw form can always be recovered. */
  rawRef?: AiEventRawRef;
}

/* ---------------------------------------------------------------- sessions */

export type AiSessionStatus = 'active' | 'idle' | 'done';
export type AiLastTurnStatus = 'completed' | 'failed' | 'interrupted' | 'inProgress' | 'unknown';

export type AiCodexApprovalMode = 'manual' | 'auto' | 'never' | 'full';
export interface AiCodexApprovalSettings {
  permissionPreset?: string;
  sandboxMode?: string;
  approvalPolicy?: string;
  approvalsReviewer?: string;
}
export interface AiSetCodexApprovalArgs {
  provider: 'codex';
  id: string;
  mode: AiCodexApprovalMode;
}
export interface AiSetCodexApprovalData {
  provider: 'codex';
  id: string;
  settings: AiCodexApprovalSettings;
  via: string;
  appliesFrom: 'nextTurn';
}
/** A lightweight signal. Decisions still need the original request from ai.session. */
export interface AiCodexApprovalAlert {
  id: string;
  title?: string;
  key: string;
  count: number;
  notice: boolean;
}
export interface AiSessionControl extends AiCodexApprovalSettings {
  delegationDepth?: number;
  agentPreset?: string;
}

/** Normalize a remote working directory without assuming the UI or agent OS.
 * The comparison key excludes the machine. Keep display casing in cwd/name. */
export function normalizeProjectCwd(raw: string): { key: string; cwd: string; name: string } {
  const windows = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(raw);
  let cwd: string;
  if (windows) {
    const path = raw.replaceAll('\\', '/').replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\//, '');
    const prefix = path.startsWith('//') ? '\\\\' : '';
    cwd = prefix + path.split('/').filter(Boolean).join('\\');
    if (/^[a-z]:$/i.test(cwd)) cwd += '\\';
  } else {
    cwd = raw.replace(/\/+/g, '/');
    if (cwd !== '/') cwd = cwd.replace(/\/$/, '');
  }
  const name = cwd.split(windows ? '\\' : '/').at(-1) || cwd;
  return { key: windows ? cwd.toLowerCase() : cwd, cwd, name };
}

export interface AiSessionSummary {
  id: string;
  provider: AiProviderId;
  title: string;
  cwd: string;
  /** Agent-local display name shared by all providers using this directory. */
  projectName?: string;
  /** Unix ms (0 when unknown). */
  createdAt: number;
  /** Unix ms: transcript mtime / last event time. */
  updatedAt: number;
  model?: string;
  status: AiSessionStatus;
  /** Latest provider turn, independent of the session's time-based activity status. */
  lastTurnStatus?: AiLastTurnStatus;
  /** Timestamp of the latest terminal event, separate from sidebar order (Unix ms). */
  lastTurnEndedAt?: number;
  /** Provider's read receipt when available. Reading in WebUI does not write to the desktop. */
  desktopUnread?: boolean;
  /** Codex live details. A turn ID is a precondition, never a transferable writer. */
  activeTurnId?: string;
  steerTarget?: 'agent' | 'desktop' | 'cli';
  /** Number of known unanswered requests, independent of permission prompts. */
  pendingQuestions?: number;
  /** Live unresolved approval requests. Never infer these from completed commands. */
  pendingApprovals?: number;
  /** Provider explicitly reports waiting for approval but there is no actionable RPC. */
  approvalNotice?: boolean;
  /** True only while the local Codex desktop approval channel is connected. */
  desktopApprovalsConnected?: boolean;
  /** Live writer observation, independent of turn status. Omit when not known. */
  codexWriter?: 'agent' | 'desktop' | 'releasing';
  /** An explicit paired send may ask the linked desktop to yield this idle thread. */
  canReleaseDesktop?: boolean;
  /** Completed/started turn count as reported by the provider. */
  turns: number;
  /** Total classified events in the transcript. */
  events: number;
  /** Messages currently waiting in the provider's queue. */
  queued: number;
  /** Subset of queued messages handed to the Codex shared queue. */
  nativeQueued?: number;
  /** Fallback for clients or settings without native queue support. */
  waitingForWriter?: boolean;
  pendingId?: string;
  /** Subagents spawned by this session (children, not the session itself). */
  subagents: number;
  /**
   * Where this thread sits in the provider's hierarchy:
   * `main` = a thread the user opened, `fork` = a user branch of another thread,
   * `subagent` = a background agent spawned by another thread (e.g. Codex
   * "ultra" collab / DSH subagents). UIs should normally hide `subagent`
   * sessions from the primary list and nest them under `parentId`.
   */
  kind?: 'main' | 'fork' | 'subagent';
  /** Parent session id for `fork` / `subagent` threads. */
  parentId?: string;
  /** Root session id of the thread tree (set when this is not the root). */
  rootId?: string;
  /** Provider-reported agent path, e.g. `/root/ch_ota_reliability`. */
  agentPath?: string;
  /** Provider-reported agent nickname, e.g. `Gauss`. */
  agentNickname?: string;
  /** Delegation depth: 0/undefined for main threads, 1 for direct subagents. */
  delegationDepth?: number;
  /**
   * Where the session file came from, when the provider can tell:
   * - `desktop`: registered in the provider app's own session list (DSH
   *   workspace index, Codex thread index) — what the user sees in that app;
   * - `headless`: created by a headless CLI run (e.g. `dsh --profile headless`);
   *   the desktop app never lists these;
   * - `unlisted`: the transcript exists on disk but the app's list does not
   *   contain it (orphan / another workspace / app never registered it).
   * Absent for providers that cannot distinguish (all sessions are "listed").
   */
  origin?: 'desktop' | 'headless' | 'unlisted';
  /** AIOmne created this session explicitly. Independent of native desktop registration. */
  createdByAiomne?: boolean;
  /** AIOmne-side pin flag (metadata overlay, works for every provider). */
  pinned?: boolean;
  /** AIOmne-side archive flag (metadata overlay). */
  archived?: boolean;
  /** AIOmne-side hidden flag (deleted/hidden from the list, file untouched). */
  hidden?: boolean;
  /** Token totals when the provider exposes them cheaply (usage reports). */
  tokens?: AiUsage;
  control: AiSessionControl;
}

export interface AiSessionStats {
  turns: number;
  steps: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}

export interface AiSubagentNode {
  id: string;
  name?: string;
  label?: string;
  parentId?: string;
  depth?: number;
  /** Child session id when the provider stores subagents as sessions. */
  sessionId?: string;
  provider?: AiProviderKind;
  model?: string;
  status?: string;
  progress?: string;
  startedAt?: number;
  endedAt?: number;
  /** Event count of the child session when known. */
  events?: number;
  /** Free-form provider extras (mode, team id, tool name, …). */
  control?: Record<string, unknown>;
}

export type AiQueueTarget = 'next-turn' | 'next-step' | 'steer';
export type AiQueueStatus = 'queued' | 'delivered' | 'steered';
/** Each queue is independently drained. Only items in the same group can move together. */
export type AiQueueGroup = 'native' | 'local' | 'waiting' | 'acp' | 'cli';

export interface AiQueuedItem {
  id?: string;
  /** Absent on older agents and on read-only views of a provider's inbox. */
  queueGroup?: AiQueueGroup;
  /** Opaque comparison token for this group's content and order. */
  queueVersion?: string;
  /** False for structured input that cannot be replaced by plain text. */
  canEditText?: boolean;
  /** Count only. The queue never returns image bytes or local paths. */
  images?: number;
  /** Explicit next-turn choices, not a prediction of the provider's defaults. */
  model?: string;
  effort?: string;
  /** The owner can move this exact item into its running turn. */
  canSteer?: boolean;
  text: string;
  time?: number;
  target?: AiQueueTarget;
  status: AiQueueStatus;
  /** Source event seq. */
  seq?: number;
}

/** Pagination envelope for `ai.session`. */
export interface AiSessionPagination {
  /** Total events after kind filtering (before paging). */
  total: number;
  offset: number;
  /** Page size used (default 500, max 5000). */
  limit: number;
  hasMore: boolean;
}

export interface AiSessionDetail extends AiSessionPagination {
  /** Read-only first paint. Fetch the same page without acceptPreview for authoritative state and cursors. */
  preview?: true;
  summary: AiSessionSummary;
  /** The requested page of classified events (ALL events are addressable). */
  events: AiEvent[];
  stats: AiSessionStats;
  subagents: AiSubagentNode[];
  queue: AiQueuedItem[];
  controls: Record<string, unknown>;
  /** Provider ids involved in this session (its own provider + subagent providers). */
  providers: AiProviderId[];
  /** Kind filter that was applied, when one was supplied. */
  kinds?: AiEventKind[];
  /**
   * Approval requests the provider is currently blocked on, so a UI can render
   * them and answer with `ai.approve` (empty/omitted when there are none).
   */
  pendingApprovals?: AiPendingApproval[];
  pendingQuestions?: AiPendingQuestion[];
}

export interface AiQuestion {
  id: string;
  header?: string;
  question: string;
  options?: { label: string; description?: string }[];
  isOther: boolean;
  isSecret?: boolean;
}

/** A direct reply resolves the original tool. Async replies are new user input. */
export interface AiPendingQuestion {
  requestId: string;
  turnId?: string;
  time: number;
  mode: 'direct' | 'steer' | 'queue' | 'desktop';
  /** Explicit opt-in. Observed-only desktop questions cannot be dismissed remotely. */
  canSkip?: boolean;
  questions: AiQuestion[];
}

export interface AiAnswerArgs {
  provider: AiProviderId;
  id: string;
  requestId: string;
  mode: AiPendingQuestion['mode'];
  /** Skip all outstanding questions in this request. Requires answers: []. */
  skip?: boolean;
  answers: { questionId: string; answer: string }[];
}

export interface AiAnswerData {
  requestId: string;
  answered: boolean;
  skipped?: boolean;
  queued?: boolean;
}

/* ----------------------------------------------------------------- op data */

export interface AiProviderListData {
  providers: AiProviderDescriptor[];
}

/** Opt-in encoding of large list/detail responses, inside the existing E2E envelope. */
export const AI_PAGE_ENCODING = 'gzip-json-v1';
export const AI_PAGE_MAX_BYTES = 32 * 1024 * 1024;
/** A session page plus the event indexes whose text is identical to tool.output. */
export const AI_TOOL_OUTPUT_ENCODING = 'tool-output-refs-v1';

export interface AiSessionsArgs {
  /** Allow an empty providers array while control channels are still starting. */
  deferProviders?: boolean;
  /** Restrict to one provider (all providers when omitted). */
  provider?: AiProviderId;
  /** Case-insensitive substring over id/title/cwd. */
  query?: string;
  /** Max sessions returned (default 200, max 2000). */
  limit?: number;
}

export interface AiSessionsData {
  sessions: AiSessionSummary[];
  providers: AiProviderDescriptor[];
  /** Total sessions matching `provider`/`query` before `limit`. */
  total: number;
}

/** Owner-only selection metadata. The device chooses by id, never by submitting a file path. */
export interface AiShareAttachmentOption {
  id: string;
  name: string;
  path: string;
  group?: string;
}

export interface AiShareAttachmentsData {
  files: AiShareAttachmentOption[];
  limited?: boolean;
}

export interface AiSessionArgs {
  provider: AiProviderId;
  id: string;
  /** Negotiate lossless tool output references independently of gzip. */
  acceptToolOutput?: typeof AI_TOOL_OUTPUT_ENCODING;
  /** Opt in to a short display-only preview of a cold Codex tail. */
  acceptPreview?: boolean;
  /** Return the newest page after filtering, ignoring offset. */
  tail?: boolean;
  /** Skip loading backing payloads for the conversation and status views. */
  withRaw?: boolean;
  /** Event offset (default 0). */
  offset?: number;
  /** Events per page (default 500, max 5000). */
  limit?: number;
  /** Only return these kinds (all kinds when omitted). */
  kinds?: AiEventKind[];
}

/**
 * One file/image attached to a user message. The payload travels inline (base64,
 * no `data:` prefix); the agent validates the size and writes it to a temp file
 * for providers whose CLI/protocol only accepts paths.
 */
export interface AiAttachment {
  /** Display name; also the file-name hint used for the temp file. */
  name: string;
  /** MIME type (e.g. `image/png`); inferred from the name when omitted. */
  mime?: string;
  /** Base64 payload, no `data:` prefix. Agents cap the decoded size. */
  dataBase64: string;
}

export interface AiSendArgs {
  provider: AiProviderId;
  id: string;
  text: string;
  /** Model override for this turn (codex app-server `turn/start`). */
  model?: string;
  /** Reasoning effort override for this turn (codex app-server `turn/start`). */
  effort?: string;
  /** Files/images attached to the message (capability `attach`). */
  attachments?: AiAttachment[];
  /** Provider permission preset for the spawned run (dsh: `--permission-mode`). */
  permissionMode?: string;
  /** Provider approval policy (dsh: `--approval-policy`, `ask`|`never`). */
  approvalPolicy?: string;
}

export interface AiSendData {
  provider: AiProviderId;
  id: string;
  started: boolean;
  activeTurnId?: string;
  /** OS pid of the provider process that carries the message, when any. */
  pid?: number;
  /** Human-readable description of the control channel used. */
  via?: string;
  /** Accepted for later processing, either by Codex or by the agent. */
  queued?: boolean;
  nativeQueued?: boolean;
  /** Only agent-held messages can be withdrawn or moved. */
  pendingId?: string;
  /** Desktop has acknowledged an unsubscribe request. No new turn has started yet. */
  handoffPending?: boolean;
}

/**
 * Start a brand-new provider session (thread) — write op. Only advertised when
 * the provider reports `create: true`. Providers that cannot start an empty
 * thread require `text` so the new session has a first turn.
 */
export interface AiNewArgs {
  provider: AiProviderId;
  /** Workspace directory the session starts in (provider default when omitted). */
  cwd?: string;
  /** Requires ai.createProject. Create one fresh child instead of reusing a cwd. */
  createProject?: { name: string; parent?: string };
  /** First user message; omit to create an empty thread where supported. */
  text?: string;
  /** Model override for the new session (codex: `thread/start` model / CLI `-m`). */
  model?: string;
  /** Reasoning effort override for the new session (codex app-server). */
  effort?: string;
  /** Files/images attached to the first message (capability `attach`). */
  attachments?: AiAttachment[];
  /** Provider permission preset for the first turn (dsh: `--permission-mode`). */
  permissionMode?: string;
  /** Provider approval policy (dsh: `--approval-policy`, `ask`|`never`). */
  approvalPolicy?: string;
}

export interface AiNewData {
  provider: AiProviderId;
  /** Provider session id of the new thread. */
  id: string;
  /** Actual directory allocated by the agent for createProject. */
  cwd?: string;
  /** True when `text` immediately started the first turn. */
  started: boolean;
  /** A session exists but the first message could not be confirmed. Do not create again. */
  warning?: string;
  /** OS pid of the provider process that carries the first turn, when any. */
  pid?: number;
  /** Human-readable description of the channel that created the session. */
  via?: string;
}

/* ------------------------------------------------------- session search */

export interface AiSearchArgs {
  /** Substring to look for in titles, cwd and classified event text. */
  q: string;
  /** Restrict to one provider. */
  provider?: AiProviderId;
  /** Max hits (default 50, max 200). */
  limit?: number;
}

export interface AiSearchHit {
  provider: AiProviderId;
  id: string;
  title: string;
  cwd: string;
  projectName?: string;
  /** Event kind of the matched event (absent for a title/cwd hit). */
  kind?: AiEventKind;
  /** Event seq inside the transcript (absent for a title/cwd hit). */
  seq?: number;
  /** Unix ms of the matched event, when known. */
  time?: number;
  /** Matched text with `[brackets]` around the query. */
  snippet: string;
  /** Title hits rank 100+, event hits 10+ (more matches rank higher). */
  score: number;
}

export interface AiSearchData {
  hits: AiSearchHit[];
  /** Sessions whose title/text was scanned. */
  scanned: number;
  /** True when the scan stopped at the session/event caps (more may match). */
  truncated: boolean;
}

/* ------------------------------------------------------ session metadata */

/**
 * AIOmne-side session metadata (rename/pin/archive/hide). The overlay works for
 * every provider; codex additionally persists the name/archive natively through
 * the app-server. Write op.
 */
export interface AiMetaArgs {
  provider: AiProviderId;
  id: string;
  /** For project updates supply both cwd and projectName, without session fields. */
  cwd?: string;
  /** Display name only. An explicit empty string restores the directory name. */
  projectName?: string;
  /** Also update the Codex project label. Requires a non-empty projectName. */
  syncCodexProject?: boolean;
  /** New display title (overlay, with Codex thread/name/set when available). */
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  hidden?: boolean;
}

export interface AiMetaData {
  provider: AiProviderId;
  id: string;
  /** Present for a project update, including '' after the alias was cleared. */
  projectName?: string;
  title: string;
  pinned: boolean;
  archived: boolean;
  hidden: boolean;
  /** Channel that persisted it: `codex.appserver` or `aiomne.overlay`. */
  via: string;
}

/**
 * Hide (default) or delete a session. `deleteFiles` also removes the provider
 * transcript file(s) after validating that they live under the provider root.
 * Write op.
 */
export interface AiDeleteArgs {
  provider: AiProviderId;
  id: string;
  /** Also delete the transcript files; default hides only. */
  deleteFiles?: boolean;
}

export interface AiDeleteData {
  provider: AiProviderId;
  id: string;
  deleted: boolean;
  /** Transcript files removed (0 when the session was only hidden). */
  files: number;
  via: string;
}

/* --------------------------------------------------------------- forking */

export interface AiForkArgs {
  provider: AiProviderId;
  id: string;
  /** Move this agent-held message to the new fork. Mutually exclusive with text. */
  pendingId?: string;
  /** First message for the fork (optional: forks may stay empty). */
  text?: string;
  /** Display name for the forked session, when the provider supports naming. */
  name?: string;
}

export interface AiForkData {
  provider: AiProviderId;
  /** New forked session id. */
  id: string;
  /** Session the fork was created from. */
  sourceId: string;
  started: boolean;
  pid?: number;
  via?: string;
}

/* -------------------------------------------------------------- exporting */

export type AiExportFormat = 'markdown' | 'jsonl';

export interface AiExportArgs {
  provider: AiProviderId;
  id: string;
  /** Default `markdown`. */
  format?: AiExportFormat;
  /** Max events to include (default 20000, max 50000). */
  limit?: number;
}

export interface AiExportData {
  provider: AiProviderId;
  id: string;
  format: AiExportFormat;
  text: string;
  bytes: number;
  events: number;
  /** True when the transcript was longer than `limit`. */
  truncated: boolean;
}

/* ---------------------------------------------------------------- usage */

export interface AiUsageArgs {
  /** Restrict to one provider. */
  provider?: AiProviderId;
  /** Opt in to a model breakdown for these visible sessions only. */
  sessionIds?: Array<{ provider: AiProviderId; id: string }>;
}

export interface AiModelUsage {
  /** Absent when the provider cannot identify the model for these tokens. */
  model?: string;
  tokens: AiUsage;
  /** Attribution uses a session-level hint instead of a recorded model. */
  estimated?: boolean;
}

/** A provider quota observed in a transcript or read from the account. Both timestamps use Unix ms. */
export interface AiRateLimitSnapshot {
  limitId: string;
  updatedAt: number;
  windows: Array<{ usedPercent: number; windowMinutes: number; resetsAt: number }>;
}

export interface AiSessionUsage {
  provider: AiProviderId;
  id: string;
  models: AiModelUsage[];
  limits?: AiRateLimitSnapshot[];
  /** At least one usage record could not be recovered. */
  partial?: boolean;
}

export interface AiUsageProvider {
  provider: AiProviderId;
  sessions: number;
  tokens: AiUsage;
}

export interface AiUsageData {
  providers: AiUsageProvider[];
  sessions: number;
  tokens: AiUsage;
  /** Included for sessionIds requests. Empty models means usage is unavailable. */
  modelsBySession?: AiSessionUsage[];
  /** Providers whose usage failed, distinct from successful but empty reads. */
  failedProviders?: AiProviderId[];
}

/**
 * Enqueue for a later turn, or dispatch immediately on an idle Codex thread.
 * Write op — only advertised when the provider reports `queue: true`.
 */
export interface AiQueueArgs {
  provider: AiProviderId;
  id: string;
  text: string;
  /** Requires queueModelSwitch. Fixed when enqueued, including while waiting for a writer. */
  model?: string;
  effort?: string;
  /** May accompany text or be the entire message when queueAttachments is set. */
  attachments?: AiAttachment[];
}

export type AiUpdateQueueArgs = {
  provider: AiProviderId;
  id: string;
  queueGroup: AiQueueGroup;
  queueVersion: string;
  queueId: string;
} & ({ text: string; move?: never } | { move: 'up' | 'down' | 'top' | 'bottom'; text?: never });

export interface AiUpdateQueueData {
  provider: AiProviderId;
  id: string;
  queue: AiQueuedItem[];
}

export interface AiQueueData {
  provider: AiProviderId;
  id: string;
  activeTurnId?: string;
  /** Handle for moving one local FIFO entry into the current turn. */
  queueId?: string;
  /** True when the provider accepted the message into its queue. */
  queued: boolean;
  nativeQueued?: boolean;
  waitingForWriter?: boolean;
  pendingId?: string;
  /** 1-based position in the provider queue (1 = next to run), when known. */
  position?: number;
  /** Messages still waiting behind this one after the call, when known. */
  pending?: number;
  /**
   * True when an in-process FIFO immediately dispatched the message as a new
   * provider run (queue drained by the previous run finishing).
   */
  dispatched?: boolean;
  /** Human-readable description of the control channel used. */
  via?: string;
  /** OS pid of the helper process that accepted the queue operation, when any. */
  pid?: number;
}

/** Interrupt/cancel the active provider run of one session. Write op. */
export interface AiInterruptArgs {
  provider: AiProviderId;
  id: string;
  /** Also stop live subagent turns spawned by the selected turn. */
  includeSubagents?: boolean;
  /** Do not stop a successor turn when the displayed snapshot is stale. */
  expectedTurnId?: string;
}

export interface AiInterruptData {
  provider: AiProviderId;
  id: string;
  /** New Codex adapters only set this after observing cancellation. */
  interrupted: boolean;
  subagentsStopped?: number;
  subagentsUnconfirmed?: number;
  /** Missing on legacy agents which may only acknowledge the request. */
  outcome?: 'interrupted' | 'completed' | 'failed' | 'notActive';
  /** Whether the provider had an active run for the session at all. */
  active: boolean;
  /** OS pid of the killed provider process, when it was known. */
  pid?: number;
  /** Human-readable description of the control channel that was killed. */
  via?: string;
  /** Exit code the killed child reported (null = killed without a numeric code). */
  exitCode?: number | null;
  /** Messages dropped from an in-process queue because the run was cancelled. */
  queuedDropped?: number;
  /** Acknowledging a Codex interrupt and unloading its local writer are separate operations. */
  writerStatus?: 'released' | 'pending' | 'notOwned';
}

/* ----------------------------------------------------------------- steering */

/**
 * Change the direction of the *running* turn without ending it (write op).
 * Only advertised when the provider reports `steer: true`; providers without a
 * mid-turn input channel must not advertise it.
 */
export interface AiSteerArgs {
  provider: AiProviderId;
  id: string;
  text: string;
  expectedTurnId?: string;
  queueId?: string;
}

export interface AiSteerData {
  provider: AiProviderId;
  id: string;
  /** True when the provider accepted the steering input into the active turn. */
  steered: boolean;
  /** Provider id of the turn the input was added to, when known. */
  turnId?: string;
  /** Human-readable description of the control channel used. */
  via?: string;
}

/* ---------------------------------------------------------------- approvals */

/**
 * What an approval request is asking for. Codex app-server has a v2 pair and a
 * legacy pair of server requests; both are normalized to these kinds.
 */
export type AiApprovalKind = 'command' | 'file-change' | 'exec-command' | 'apply-patch' | 'permissions' | 'other';

/** One provider approval request waiting for a decision from `ai.approve`. */
export interface AiPendingApproval {
  /** Provider request id — pass this back as `ai.approve.requestId`. */
  requestId: string;
  provider: AiProviderId;
  /** Session (thread) the request belongs to. */
  id: string;
  kind: AiApprovalKind;
  /** Owner of the pending request. The reply must return to this same owner. */
  source?: 'agent' | 'desktop';
  /** Explicit false disables the corresponding action on newer clients. */
  canRespond?: boolean;
  canAllowSession?: boolean;
  canAllow?: boolean;
  canDeny?: boolean;
  /** User-visible permission or change details. */
  details?: string;
  /** Provider wire method (audit/debug; e.g. `execCommandApproval`). */
  method: string;
  /** Unix ms when the request reached the agent. */
  time: number;
  turnId?: string;
  itemId?: string;
  /** Command to be executed (command/exec approvals). */
  command?: string;
  /** Working directory the command runs in, when the provider reports it. */
  cwd?: string;
  /** Human-readable reason supplied by the provider. */
  reason?: string;
}

/** `once` answers this request only; `session` approves the rest of the session. */
export type AiApproveScope = 'once' | 'session';

/**
 * Answer a pending provider approval request (write op). Only advertised when
 * the provider reports `approve: true`.
 */
export interface AiApproveArgs {
  provider: AiProviderId;
  id: string;
  /** `AiPendingApproval.requestId` from `ai.session`.`pendingApprovals`. */
  requestId: string;
  decision: 'allow' | 'deny';
  /** `session` = accept-for-session where the provider supports it (default once). */
  scope?: AiApproveScope;
}

export interface AiApproveData {
  provider: AiProviderId;
  id: string;
  requestId: string;
  decision: 'allow' | 'deny';
  scope: AiApproveScope;
  /** True when the decision was delivered to the provider. */
  answered: boolean;
  /** Human-readable description of the control channel used. */
  via?: string;
}

/* ------------------------------------------------------------------ limits */

/** Default `ai.session` page size. */
export const AI_DEFAULT_PAGE = 500;
/** Hard cap for `ai.session` events per page. */
export const AI_MAX_PAGE = 5000;
/** Default `ai.sessions` list size. */
export const AI_DEFAULT_LIST = 200;
/** Hard cap for `ai.sessions`. */
export const AI_MAX_LIST = 2000;

/** Subscription topic streaming newly appended `AiEvent`s of one session. */
export const AI_SESSION_TOPIC = 'ai.session';

export function isAiEventKind(value: unknown): value is AiEventKind {
  return typeof value === 'string' && (AI_EVENT_KINDS as readonly string[]).includes(value);
}
