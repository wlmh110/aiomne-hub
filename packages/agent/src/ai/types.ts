// Adapter interface for the normalized AI-session data layer.
//
// One adapter per provider (codex / claude / dsh). Adapters own *all*
// provider-specific parsing: discovery, classification into AiEvent kinds,
// usage/control/queue/subagent extraction, pagination and tailing. The registry
// (./index.ts) adds cross-provider filtering, the `ai.*` op surface and the
// `ai.session` watch bus; it never parses provider data itself.
import type {
  AiApproveArgs,
  AiCodexApprovalAlert,
  AiRateLimitSnapshot,
  AiSetCodexApprovalArgs,
  AiSetCodexApprovalData,
  AiAnswerArgs,
  AiAnswerData,
  AiApproveData,
  AiEvent,
  AiEventKind,
  AiForkArgs,
  AiForkData,
  AiInterruptArgs,
  AiCancelQueuedArgs,
  AiCancelQueuedData,
  AiInterruptData,
  AiModelOption,
  AiSetModelArgs,
  AiSetModelData,
  AiNewArgs,
  AiNewData,
  AiPendingApproval,
  AiProviderCapabilities,
  AiProviderDescriptor,
  AiProviderId,
  AiQueueArgs,
  AiQueueData,
  AiUpdateQueueArgs,
  AiUpdateQueueData,
  AiSendArgs,
  AiSendData,
  AiSessionDetail,
  AiSessionSummary,
  AiSessionUsage,
  AiSteerArgs,
  AiSteerData,
} from '@aiomne/protocol';

/** Publish one live provider event to `ai.session` watchers. */
export type AiLiveEmit = (event: AiEvent) => void;

/**
 * Publish one live event of a *new* session: the id is only known once the
 * provider reports it, so creation events carry it explicitly.
 */
export type AiNewEmit = (id: string, event: AiEvent) => void;

export interface AiSessionQuery {
  acceptPreview?: boolean;
  /** Return the last limit matching events and their actual offset. */
  tail?: boolean;
  /** 0-based event offset (default 0). */
  offset?: number;
  /** Page size (adapter clamps to 1..5000, default 500). */
  limit?: number;
  /** Only return these event kinds. */
  kinds?: readonly AiEventKind[];
  /**
   * Attach the original provider object to `raw`/`error` events (default true).
   * The legacy `sessions.get` path passes false because it only needs messages.
   */
  withRaw?: boolean;
}

export interface AiFollowHooks {
  /** Called with events appended after the requested `sinceSeq` (in order). */
  onEvents(events: AiEvent[]): void;
  /** Called on transient tail errors; the adapter may keep polling. */
  onError?(error: Error): void;
}

export interface AiFollowHandle {
  close(): void;
}

/** Provider adapter contract. Implementations live in codex.ts / claude.ts / dsh.ts. */
export interface AiProviderAdapter {
  readonly id: AiProviderId;
  readonly label: string;
  readonly kind: 'local-file' | 'process';
  readonly capabilities: AiProviderCapabilities;
  /** Wait for cold CLI discovery only when a control action needs it. */
  ensureCapabilities?(): Promise<void>;

  /** Local data roots, for `ai.providers` display/debug. */
  roots(): string[];

  /** Cheap availability + session count probe (no full transcript parse). */
  describe(): Promise<AiProviderDescriptor>;

  /** Optional provider catalog. Keep network calls off session discovery. */
  listModels?(id?: string): Promise<AiModelOption[]>;
  setModel?(args: AiSetModelArgs): Promise<AiSetModelData>;

  /** All sessions, newest first (full classified event counts in each summary). */
  listSessions(): Promise<AiSessionSummary[]>;

  /** Optional on-demand accounting, kept out of the session index hot path. */
  modelUsage?(ids: readonly string[]): Promise<Array<Omit<AiSessionUsage, 'provider'>>>;

  /** One session with a real event page; throws `AgentError('NOT_FOUND', …)` when unknown. */
  getSession(id: string, query?: AiSessionQuery): Promise<AiSessionDetail>;

  /**
   * Tail one session. Emits every event whose `seq` is greater than `sinceSeq`
   * (catch-up), then keeps polling for appended records. File-mutation-safe.
   */
  follow?(id: string, sinceSeq: number, hooks: AiFollowHooks): AiFollowHandle;

  /**
   * Start a brand-new provider session (thread). Only implemented when
   * `capabilities.create` is true; `emit` publishes live events of the new
   * session (the id is carried per event because it is unknown up front).
   */
  create?(args: AiNewArgs, emit: AiNewEmit): Promise<AiNewData>;

  /**
   * Deliver a user message (control channel). Only implemented when
   * `capabilities.send` is true; `emit` publishes live provider output to
   * `ai.session` watchers. Resolves once the provider run has started.
   */
  send?(args: AiSendArgs, emit: AiLiveEmit, allowIdleHandoff?: boolean): Promise<AiSendData>;

  /**
   * Enqueue a message for the next run or dispatch on an idle Codex thread.
   * Only implemented when `capabilities.queue` is true. `emit` publishes
   * live queue events to `ai.session` watchers.
   */
  queue?(args: AiQueueArgs, emit: AiLiveEmit): Promise<AiQueueData>;
  resumeCodexQueue?(id: string, queueId: string, queueVersion: string, emit: AiLiveEmit): Promise<{ id: string; turnId: string }>;
  /** Change a specific waiting submission without removing and re-enqueuing it. */
  updateQueue?(args: AiUpdateQueueArgs): Promise<AiUpdateQueueData>;

  /** Cancel the session's active run. Only when `capabilities.interrupt` is true. */
  interrupt?(args: AiInterruptArgs): Promise<AiInterruptData>;

  /**
   * Steer the session's active turn without ending it. Only implemented when
   * `capabilities.steer` is true; `emit` publishes the steering event live.
   */
  steer?(args: AiSteerArgs, emit: AiLiveEmit): Promise<AiSteerData>;

  /**
   * Answer one pending provider approval request. Only implemented when
   * `capabilities.approve` is true; `emit` publishes the decision live.
   */
  approve?(args: AiApproveArgs, emit: AiLiveEmit): Promise<AiApproveData>;
  setCodexApproval?(args: AiSetCodexApprovalArgs): Promise<AiSetCodexApprovalData>;
  codexApprovalAlerts?(): Promise<AiCodexApprovalAlert[]>;
  readRateLimits?(refresh?: boolean): Promise<AiRateLimitSnapshot[]>;

  /** Respond to a user question without granting a tool permission. */
  answer?(args: AiAnswerArgs, emit: AiLiveEmit): Promise<AiAnswerData>;

  /** Pending approval requests for one session (merged into `ai.session` detail). */
  pendingApprovals?(id: string): AiPendingApproval[];

  /** Withdraw a specific unsent message held by the agent. */
  cancelQueued?(args: AiCancelQueuedArgs): Promise<AiCancelQueuedData>;

  /** Native rename (Codex `thread/name/set`). The overlay covers the rest. */
  rename?(id: string, title: string): Promise<void>;

  /** Explicitly update a native project label, leaving the directory unchanged. */
  renameProject?(cwd: string, name: string): Promise<void>;

  /** Native archive/unarchive (codex `thread/archive`); overlay covers the rest. */
  archive?(id: string, archived: boolean): Promise<void>;

  /** Native delete (codex `thread/delete`); transcript file removal is registry-side. */
  deleteSession?(id: string): Promise<void>;

  /** Fork a session into a new thread. Only when `capabilities.fork` is true. */
  fork?(args: AiForkArgs, emit: AiNewEmit): Promise<AiForkData>;

  /** Kill any long-lived control children (agent shutdown). */
  dispose?(): void;
}
