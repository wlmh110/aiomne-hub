# AI session integration (data + control)

AIOmne treats every AI coding agent as a **provider**. A provider adapter answers
two questions: *what happened in this session* (data) and *what can I do to it*
(control). This document is the inventory of what each local provider exposes and
the normalized model AIOmne maps it onto.

The Web UI groups provider events by session, pages through large transcripts,
and offers controls based on the capabilities advertised by the local agent.

## Thread hierarchy (main sessions vs. spawned agents)

Providers can create threads the user never opened directly. With Codex "ultra"
collab enabled, one user session spawns one rollout file per collab agent; DSH
does the same for its subagent sessions. The normalized layer classifies every
session and lets UIs nest or hide the children:

| provider | main / fork detection | subagent detection |
|---|---|---|
| codex | `session_meta.thread_source: "user"`; forks carry `forked_from_id` + `parent_thread_id` | `session_meta.thread_source: "subagent"`; `source.subagent.thread_spawn = { parent_thread_id, depth, agent_path, agent_nickname, agent_role }` |
| dsh | `header.parentSession` absent | `header.parentSession` set (plus `delegationDepth`) |
| claude | always main (sidechains stay inside one transcript) | - |

`ai.sessions` summaries expose this as optional fields:

```
kind: 'main' | 'fork' | 'subagent'   // absent => main (older agents)
parentId      // immediate parent session id for forks/subagents
rootId        // root user session id of the thread tree
agentPath     // e.g. "/root/ch_ota_reliability" (codex)
agentNickname // e.g. "Gauss" (codex)
depth         // delegation depth, 1 = direct child
```

## Web project dashboard

Choose **控制台**, **AI 会话** or **机器管理** on the connection
screen, then connect. Switching destinations keeps the form intact. The same
three tabs stay visible after connecting, including on phones. A tab opens its
overview. The back arrow in a conversation restores the project you came from.
Links to another section also work in an already connected tab.

The default landing page, **控制台** (`#projects`), groups sessions by machine
and full working directory. Codex, DSH and Claude sessions in the same directory
share a project. Windows directory keys ignore case and extended path prefixes.
Missing directories form a separate group per machine. Select a project to see
its sessions, then select a session to open its conversation and controls on
the owning machine. The back arrow returns to the filtered project list.

The board initially shows the selected machine's visible client sessions.
**所有机器** includes each online AI machine. **全部来源** also includes
subagents, unlisted threads and background runs. **已归档** shows archives
separately. The board, session list and open conversation refresh status
every 6 seconds while visible and on return to the page.
Each machine returns up to 2,000 summaries per refresh, before local filtering.
The UI reports incomplete results, stale data and older agents' estimates.
It requests conversation history only when a session is opened.

Counts refer to sessions. An active session takes priority over a previous
result. Otherwise `lastTurnStatus` distinguishes a completed final turn from
an interruption or failure. Sessions without a verified result are idle.
For agents predating this field the board falls back to their broad session
status. **待处理** counts a session once if it has a queued message, an open
question or a pending writer handoff. It can overlap the other counts.

Codex can resume a session in a new file before updating its SQLite index.
The agent checks the latest plain or compressed history file for newer
turn markers, including older conversations. The WebUI keeps sidebar order
by recency and shows the turn's end time when available. Live changes in
the open conversation take precedence over earlier requests still in flight.
Desktop read receipts supply the initial unread badges. Opening a conversation
in the WebUI clears that badge in this browser only. It does not write to the
Codex database. Without a native receipt, the browser tracks new results
from the first time it sees the conversation.

**AI 会话** (`#ai`) opens the session explorer directly. Existing
`#ai/<provider>/<id>` links still open the requested conversation.
Use **筛选** to show
archived sessions, include unlisted and headless runs, or nest subagent
threads under their parent. **会话信息** also exposes the subagent tree,
queue, controls and session management actions.

### Creating a project

The WebUI offers a new project or a session in an existing directory.
With machine capability `ai.createProject: 1`, `ai.new` accepts
`createProject: { name, parent? }` in place of `cwd`. The agent creates one
fresh directory and returns its absolute `cwd`. An existing name stops the
operation before any prompt reaches a provider. An explicit parent must
exist. The default parent shown in `ai.providers` as `projectRoot` comes
from an absolute `AIOMNE_PROJECTS_ROOT`, the parent of an agent running
directly under Projects, or the user's Projects folder. On older machines
choose an existing absolute directory. DSH requests over the wire require
an explicit location to avoid opening a session in the agent's directory.

### DSH workspaces

The AIOmne desktop bridge advertises `workspaceApi: 1` when DSH's workspace
and session controllers are ready. For ordinary WebUI creation the agent
uses those controllers to open the working directory, register the session
and use the desktop model selection. Keep the DSH desktop running on that
computer. When creation cannot be confirmed, the agent does not repeat the
request through ACP. If DSH returned an ID but delivery was unconfirmed,
the UI opens that ID and keeps the unsent text in the composer for review.

Machines without workspace integration still support ACP and headless
creation. The agent records `createdByAiomne` in the local metadata overlay.
Both the project board and AI session list include these explicitly created
threads without changing their native `origin` or exposing unrelated
background threads. A missing credential on a DSH turn is a failed task.
The WebUI shows that error even if the live notification was missed.

### Voice input

The WebUI offers **本机听写** in conversation drafts, new tasks and
non-secret free-text answers. It refers to the device displaying the WebUI,
even when a different computer is selected. When the browser explicitly
supports on-device recognition and the language is already available, the
WebUI requests local processing only. It never installs a speech model.
Otherwise it focuses the input for system dictation. On iPhone or iPad tap
the keyboard microphone, on Windows press Win + H, and on macOS use the
configured dictation shortcut. System settings and the keyboard provider
determine whether that keyboard feature works offline. AIOmne does not
send local dictation audio to the selected computer, Hub or Codex.

Selecting **改用本机听写** after a Codex failure lets you speak again.
System keyboards cannot consume the existing recording. Until you start
entering new text, **重新转写** can still retry the original clip through
Codex. Switching discards late results without resending the clip.

**Codex 听写** is available across Codex, DSH, Claude and other clients in
conversation drafts, new tasks and non-secret free-text answers. It requires
microphone access over HTTPS or localhost, an end-to-end encrypted connection
and a writable Agent advertising
`ai.codexDictation`. The selected computer must have a current ChatGPT
sign-in stored in Codex's local credentials file. Without this capability
only system input is offered.

Only the recording goes to Codex, even in another client's composer. The
request contains no draft or conversation history and starts no model turn.
The [official pricing guide](https://learn.chatgpt.com/docs/pricing) does
not specify whether dictation separately consumes credits or quota. Submitted
text counts as ordinary model input.

Select **Codex 听写**, grant microphone access and speak. The recording stays
in browser memory until you select **完成**. Reaching 90 seconds or pressing
Send while recording stops capture and waits for **完成**. You can cancel
before then to discard the recording without uploading it.

The browser releases the microphone after every recording, before uploading.
On iPhone, opening **每次都要授权？** shows how to
[allow microphone access just for this site in Safari](https://support.apple.com/zh-cn/guide/iphone/iphb01fc3c85/ios).
Home Screen web apps may request their own permission.

On **完成**, the browser sends 16 kHz mono PCM to the selected Agent over
the encrypted connection. Only the Agent posts the in-memory WAV as the
multipart `file` field to the fixed HTTPS destination
`https://chatgpt.com/backend-api/transcribe`. Neither the browser nor the
Hub receives the Codex credentials. This follows the built-in
[`transcribe_audio` implementation in Codex rust-v0.177.3](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/backend-client/src/client.rs#L513).
The endpoint is internal and may change without SDK compatibility guarantees.
On Windows and macOS the Agent can use a local HTTP CONNECT proxy configured
in the system for HTTPS. On macOS it reads the effective HTTPS setting with
`scutil --proxy`, respects host exclusions, and skips automatic proxy
configuration. TLS verification stays enabled. The WebUI cannot choose
the proxy, destination or account. Service failures are reported by category
without exposing response bodies or credentials.

The transcript fills the draft. Review or edit it, then explicitly send,
queue, steer or submit the answer. Cancelling after upload discards the
result but cannot recall the recording. After a timeout, empty response or
other failure, **重新转写** resubmits the same clip without reopening the
microphone. A temporary socket disconnect stops capture. Reconnecting to
the same computer and input restores the button, with **完成** still required
if the clip was never submitted. Reconnecting alone never uploads audio.
The clip stays in page memory only. **丢弃**, Escape, hiding or reloading
the page, logging out or changing computers, sessions or prompts clears it.

### Model usage

Expand **模型用量** below the status counts on **控制台** or inside a project.
The shortcut in **AI 会话** and old `#usage` links open this dashboard panel.
Each client starts collapsed and shows its share
of recorded tokens for the current machine, source, search and status filters.
Expand one or more clients to compare models. Refreshing the report preserves
the open groups. Model percentages use the client subtotal as the denominator.
The headline counts distinct model names across clients.

Selecting a model filters the projects or sessions to that client and model,
including conversations that later switched models. A session may contribute
to multiple rows but counts once in the coverage figure. In a conversation,
**会话信息** shows its own breakdown directly. Cached reads, other input and
generated output are disjoint.

The Web UI sends `ai.usage` with up to 24 `sessionIds` per batch per machine,
each a `{provider, id}` pair. The agent returns `modelsBySession` for the
requested, discovered, visible sessions only. Missing data, partial reads and
estimated model attribution have separate indicators. Older agents only
return machine totals, which cannot be safely attributed to a selection.
The original summary-only request remains available without `sessionIds`.

Codex uses per-response records where available and falls back to historical
token counters. The local agent caches compact results keyed by file identity
in `~/.aiomne/ai-model-usage-codex.json`. Expand Codex to see **共享额度**
alongside its model breakdown. Each machine and limit ID keeps its latest
snapshot and displays only unexpired windows. Quota percentages and reset
times are separate from the token total. A quota is shared across models and can
lag the account's live balance. DSH follows the desktop projection and
excludes compaction summaries. Claude message fragments with the same
response ID count once. The report measures local usage and does not calculate charges.

### Files in conversation replies

The Web UI resolves local Markdown links and Codex `:codex-file-citation`
references on the selected session's machine. Citations become clickable
attachments, including in existing replies. They never trigger an automatic
file read. Citations in code examples remain literal text.
Relative paths use the session working directory, including extended Windows
drive prefixes recorded by Codex. Opening a file uses the existing `fs.read`
capability and the `fs.stat` and `fs.read` operations. There is no public file
endpoint. The reader checks the agent identity and file size between chunks,
then verifies the modification time for multi-chunk transfers.

Phones and touch screens fetch files on demand. Desktop browsers can load
visible images from assistant replies when the Markdown explicitly embeds a
raster image under the working directory. Automatic previews are limited to
4 MiB per image, two concurrent reads and a session-scoped image cache of
12 entries or 16 MiB. External URLs remain links. The working-directory
check is lexical. The agent's file API follows filesystem links.

Images, text, HTML and PDFs have preview limits of 16, 2, 12 and 24 MiB
respectively. PDFs depend on browser support. Other formats such as PSD offer
a download. Downloads from the agent are capped at 64 MiB.

HTML file links, complete HTML code fences and standalone HTML documents open
in a scriptless preview. Choose **运行网页** only for trusted output. The viewer
runs the page in nested opaque sandboxed frames. It supports inline scripts,
canvas and controls, with temporary storage scoped to a single run. Stopping,
restarting or closing discards that state. The viewer blocks external scripts,
API calls and external page navigation. It exposes no agent operations to the
page. The download button saves the original document.

Codex `visualize` references to local HTML files show a **运行交互图** button.
Clicking it reads the file and launches the same isolated viewer in interactive
mode, since the script often draws the whole diagram. Opening a conversation
alone never loads or runs a visualization. Choose this action only for trusted
output.

For file previews the host can inline sibling raster images, plus JS, MJS and
CSS files referenced directly in the HTML when running. Each mode reads up to
32 sibling files, with a 4 MiB per-file limit and a 16 MiB data URL budget.
Path checks are lexical and the agent follows filesystem links. Code from chat
has no file access. Bundle subdirectories, nested CSS URLs, relative module
imports and third-party libraries into the HTML for a self-contained preview.

## 1. Where the data lives

| provider | data source | transcripts |
|---|---|---|
| **codex** | Codex CLI from the desktop installation or a configured binary | `~/.codex/sessions/**/rollout-*.jsonl[.zst]` and `archived_sessions`, plus local SQLite and JSONL indexes |
| **claude** | local transcripts | `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl` |
| **dsh** | DeepSeek Harness desktop, CLI `dsh.cmd` (profiles: desktop/web/headless) | `~/.dsh/sessions/**/session.v4.jsonl.zstd` (zstd) |

For active logs, watch file size and modification time to parse appended
events. Immutable compressed Codex rollouts are read as snapshots.

## 2. Normalized classification (`AiEventKind`)

Every provider line maps to exactly one event; anything unmapped is preserved as
`raw` with the original object, so no data is lost.

| kind | meaning | codex source | claude source | dsh source |
|---|---|---|---|---|
| `session.meta` | session header (cwd, model, preset) | `session_meta` | first line | `session` |
| `turn.start` / `turn.end` | one user→assistant cycle | `event_msg task_started/task_complete` | user→assistant groups | `turn/start`, `turn/end` |
| `step.*` | a model step inside a turn | `response_item` groups | assistant blocks | `step/start`, `step/end` |
| `message.user` / `message.assistant` / `message.system` / `message.developer` | conversation text | `response_item message` by role | `user`/`assistant`/`system` lines | `user/message`, `assistant/message`, `system/message` |
| `reasoning` | thinking / chain of thought | `response_item reasoning` | `thinking` block | `assistant/message` reasoning parts |
| `tool.call` / `tool.result` / `tool.error` | tool invocation + result | `function_call`, `custom_tool_call` (+`_output`) | `tool_use` / `tool_result` blocks | `tool/call`, `tool/result` |
| `subagent.start` / `.progress` / `.result` / `.catalog` | sub-agent tree | `collaboration_mode_kind`, spawn tool calls | `Task` tool_use + `progress` lines | `subagent/*`, `job/registered`, `job/settled` |
| `queue.enqueue` / `queue.dequeue` / `steer` | queued input / steering | (pending via queue) | `queue-operation` | `agent/inbox/spliced` (`target: next-turn` vs steer) |
| `permission.preset` / `sandbox.mode` / `approval.policy` | control info | `thread_settings_applied`, `turn_context` | — | `permission/preset`, `sandbox/mode`, `approval/policy` |
| `goal.change` | goal updates | — | — | `goal/change` |
| `team.task` | shared team task board | — | — | `team/task` |
| `token.usage` | token accounting | `token_usage_record`, `token_count` | `message.usage` | `assistant/message` usage |
| `compaction` / `workspace.changes` / `error` | housekeeping | `compacted` | `summary` | `compaction/prune`, `workspace/changes` |

Stats derived from events: turns, steps, tool calls, input/output/cached tokens.

## 3. Control matrix (what "same as local" means per provider)

`queue` = hand a message to a running session without interrupting it;
`steer` = change the direction of the work *while it runs*.

| provider | read | live watch | new session (`ai.new`) | send (new turn) | queue | steer | interrupt | approve |
|---|---|---|---|---|---|---|---|---|
| codex | ✅ | ✅ tail | ✅ app-server `thread/start` (empty thread OK); CLI `codex exec --json` (needs a first message) | ✅ app-server `turn/start` (CLI `exec resume` fallback) | ✅ `thread/queue/add` for a desktop-held thread, local FIFO for AIOmne turns | ✅ **`turn/steer`** (app-server) | ✅ `turn/interrupt` | ✅ **app-server approval requests → allow / deny** |
| dsh | ✅ | ✅ tail | ✅ `session/new` (ACP; headless without `--session-id` as fallback) | ✅ `session/prompt` (ACP; headless `--session-id … --json` as fallback) | 🟡 FIFO drained when the running prompt ends | 🟡 **interrupt + resume**: `session/cancel` then `session/prompt` with the steering text (`capabilities.steerMode: "interrupt-resume"`) — not a mid-turn injection | ✅ `session/cancel` (headless: kill child) | ✅ **`session/request_permission` → allow / deny via `ai.approve`** |
| claude | ✅ | ✅ tail | ✖ (no CLI installed) | ✖ (no CLI installed) | ✖ | ✖ | ✖ | ✖ |

Anything the provider cannot do is reported honestly in `ai.providers`
(`capabilities {read, watch, create, manage, fork, attach, modelSwitch, sessionModelSwitch?, createModelSwitch?, queueModelSwitch?, send, queue, steer, steerMode?, interrupt, approve}`) and
the UI disables that control instead of pretending.

### Codex desktop updates on Windows

The Agent checks the executable and the accompanying command host before
reusing its Codex control process. After a Store upgrade it resolves the
registered installation and replaces its own idle process. Active turns,
pending approvals and questions keep their original connection. During
that interval new turns may report `BUSY`. The desktop remains running.
Already submitted turns are never replayed during the switch.

### Codex desktop link on Windows

Sending and queueing work with the normal Codex launcher. For optional
desktop approvals and interrupts on an encrypted connection, expand the status
line by the composer. Under **可选 · 桌面审批与中断**, **连接 Codex 桌面端** starts the registered Windows Store app with
the bundled approval bridge for that launch. If Codex is already running
without the bridge, finish outstanding reviews in its window and exit normally
before connecting. Starting Codex from the original shortcut still works, with
approvals handled in that window. The Agent never restarts the desktop.

The Agent advertises `ai.codexDesktopApprovals: 1` when the Windows helper
is installed and encryption is enabled. `ai.connectCodexDesktop` is an
explicit write operation with no launch arguments. The CLI override is scoped
to the child environment. The desktop continues using its own CLI, turn
settings and approval policies. An authenticated local named pipe exposes
pending approvals, decisions, and narrowly scoped controls for each loaded
thread, including an idle release request. Per-process discovery files under
`~/.aiomne/codex-approvals` are private and must not be shared. The Agent can
reconnect to a live bridge without taking the thread writer.

`ai.session` reports `desktopApprovalsConnected` on the Codex summary.
`pendingApprovals` is a live count on each summary and an array on detail
pages. An approval belongs to one connection, one thread and one outstanding
request. A human-only command accepts at most a single grant. Desktop forms,
identity verification and unsupported policy choices stay in the original
client. Never send an approval as chat text or re-run a command to approve it.

### Codex approval settings and reminders

Open a conversation and select the approval mode next to its project name.
The project dashboard shows the policy from the local index. While the reviewer
is loading, **按需审批** means the reviewer is still unknown. Opening a conversation
does not resume the thread. The settings dialog shows the saved or live policy,
reviewer and sandbox. The encrypted Agent advertises `ai.codexApprovalSettings`.
Changes require edit access and a confirmed `thread/settings/update` on the
owning connection. An unlinked desktop writer must release the thread before
the Agent can update it. Changes take effect from the next turn and leave
outstanding approvals alone.

* **人工审批** uses the native user reviewer. Open the alert to review the request.
* **自动审批** uses Codex auto review. An explicit human request still triggers
  an alert. An automatic refusal or timeout by itself does not.
* **不请求审批** retains sandbox restrictions. Operations outside them may fail.
* **完全访问** disables the sandbox and ordinary approval requests. Leaving it
  restores the workspace profile. Both modes that disable requests require
  separate confirmation in WebUI.

The connected WebUI checks all encrypted machines for pending approvals every
four seconds. A status-only alert directs the user to the original client.
When a hidden tab already has notification permission, supported browsers can
show a generic notification. Closing the site stops these checks.

### Continuing a thread open in Codex

Codex allows one writer per thread. The executing process keeps the writer
through the turn so it can receive steering, respond to approvals and record
the result. When a turn completes or is interrupted, AIOmne checks for
pending work on that thread and asks its own helper to unsubscribe once
idle. The Agent helper and the linked desktop stdio helper use
`thread_unload_delay_secs=0` for prompt unloading after the last unsubscribe.
The bridge preserves explicit CLI overrides and leaves user files alone. The desktop can
then reopen the parent even while its subagents or other sessions continue.
Older helpers that lack this API release writers on process-wide idle.

On interrupt, the agent checks `thread/loaded/list` on its own connection
before reporting that the writer has been released. The optional
`writerStatus` is `released`, `pending` or `notOwned`. An interrupt on an
already idle session can release a leftover writer without starting a turn.
While the same helper stays alive, it checks for interrupted parents loaded
again by child activity and unsubscribes them when idle. This check never
resumes a thread, cancels a child's work or removes a lock file.

Both **Send** and **Queue** try to resume the original thread when AIOmne
does not already have a running turn. An existing native queue takes
priority over the new message. A definite writer conflict on an otherwise
idle ordinary thread allows up to three short retries. Activity, pending
human input or an existing queue suppress those retries. A native queue receipt confirms acceptance. The running client
normally checks the queue on completion or every ten seconds while idle.

On a writer conflict during **Send**, an encrypted, paired device with
write access can request an idle handoff if a link already exists. Only the linked
Windows process that observed this thread idle can unsubscribe it. The bridge
checks for a unique owner, a fresh idle status, an empty queue and no pending
human requests or competing operations. Reading the conversation, sending
through a share and choosing **Queue** cannot request a handoff.

The Agent keeps the accepted message in memory while `handoffPending` is true.
The desktop unsubscribe reply alone cannot establish ownership. The Agent
retries acquisition, checks the same thread and queue again, and attempts
`turn/start` once. During this wait the original `pendingId` supports editing,
cancelling or moving the message to a branch. After startup the new turn
supports WebUI steering. A running desktop turn stays with the desktop.

`codexWriter` describes the observed writer (`agent`, `desktop`) or the
handoff in progress (`releasing`). An omitted value means unknown. The optional
`canReleaseDesktop` is a hint that will be checked again at send time.
The Windows launcher and its sibling `bridge.cjs` must be updated alongside the
Agent to support release. An older bridge can still serve approvals.

If a handoff is unavailable, AIOmne normally submits the input through
`thread/queue/add`. Codex processes it in the original conversation with
that conversation's settings. Desktop approvals also appear in WebUI while
the desktop approval connection is active.

A queue acknowledgement means Codex accepted the input. AIOmne tracks the
submission ID in the read-only queue index, with `thread/queue/list` as a fallback.
If the owner exits before pickup, AIOmne attempts to resume the thread so
Codex can drain its persistent queue unless it was interrupted. AIOmne
never resends that submission via `turn/start`. After a lost acknowledgement
it checks the client message ID. If the result is still uncertain, check the
conversation before resending.

- **Queue** appends to a local FIFO during an AIOmne turn. When idle it
  can send directly or use Codex's shared queue without requesting release.
- **继续队列** lets a paired editor explicitly continue an interrupted
  native queue when the Codex provider advertises `resumeCodexQueue`.
  The Agent checks the head and queue version before and after acquisition.
  A foreign owner or stale snapshot leaves the queue untouched.
- The native queue cannot carry a per-turn model, effort, sandbox or approval
  override. With such settings or an older app-server, the agent can hold
  one message per locked thread in memory for up to six hours and retry
  every five seconds. An agent restart loses this local wait.
- **取消等待** withdraws a waiting message. **在分支继续** moves the message
  and its settings into a new conversation with the original history. The
  old thread receives no copy. Both actions check the exact `pendingId`
  and refuse to act if delivery has already begun.
- The session list and detail expose `queued` (total), `nativeQueued`
  (Codex-owned count), and `waitingForWriter` for a local wait.
- The composer and side panel show all pending messages in delivery order.
  Click a caption to expand it. Only a local FIFO entry with `canSteer`
  offers the control for moving it into the running turn.
- The agent reads Codex's native queue index in read-only mode. The sidebar
  uses counts, and every conversation page includes the current queue. A
  per-thread revision lets repeated reads skip unchanged image payloads.
  An existing helper can supply `thread/queue/list` if the index is unavailable.
  Viewing someone else's submission never registers a retry or takes the writer.
- DSH includes both the desktop inbox and live ACP or CLI follow-ups. Live
  entries stay out of the on-disk transcript summary cache.

### Answering questions in Codex

Open a conversation to see pending questions above the composer. Switch
between requests, pick an option or enter a custom answer when offered.
The form keeps the message draft separate and requires an explicit submit.
Read-only clients can view questions. Permission approvals stay separate.

The agent includes `pendingQuestions` on `ai.session` regardless of page
or event filters. The list count is available for known requests without
opening every rollout. `user.input` tells watchers to refresh the detail.

| Mode | Delivery |
|---|---|
| `direct` | An AIOmne-owned `item/tool/requestUserInput` receives a result on its original RPC connection. |
| `steer` | The asynchronous reply enters the same AIOmne-owned turn via `turn/steer` with its expected turn ID. |
| `queue` | A desktop or completed turn's asynchronous reply enters the native shared queue for the next turn. `queued: true` confirms acceptance only. |
| `desktop` | Only the original Codex client can resolve this tool request. Web tracks its result and closes the card. |

The agent validates the expected delivery mode, session, question IDs
and allowed choices. It reconstructs asynchronous replies from the saved
Codex question metadata. A mode change requires a fresh confirmation.

### Session management, attachments, per-turn overrides

`manage`/`fork`/`attach`/`modelSwitch` describe provider-*native* support. Rename /
pin / archive / hide always work through the AIOmne metadata overlay
(`~/.aiomne/ai-meta.json`), so those UI actions are never disabled.

| provider | rename / archive / delete | fork | attachments | per-turn model / effort / permissions |
|---|---|---|---|---|
| codex (app-server) | ✅ native `thread/name/set` / `thread/archive` / `thread/delete` | ✅ `thread/fork` | ✅ images (`image` data URLs, ≤8 MiB each, ≤8 files, ≤20 MiB total) | ✅ `turn/start` `model` + `effort` + `approvalPolicy` (`ask`→`on-request`, `never`, `untrusted`) + `sandboxPolicy` (from `permissionMode`: `read-only` / `workspace-write` / `danger-full-access`) |
| codex (CLI fallback) | 🟡 overlay only | ✖ | ✖ (needs app-server) | ✖ |
| dsh | 🟡 overlay only | ✖ | ✅ images via the desktop bridge | ✖ (headless has no flag) |
| claude | 🟡 overlay only | ✖ | ✖ | ✖ |

Use the pencil next to a project or conversation in the console or AI session
list. The open conversation also offers rename actions in its details. Edits
require write access to the machine that owns the selected session.

* `ai.meta {provider, id, title}` updates one conversation. Codex tries
  `thread/name/set` and falls back to `thread/setName` only on method-not-found.
  The response reports `via: "aiomne.overlay"` when only AIOmne saved the title,
  including DSH and Claude conversations.
* `ai.meta {provider, id, cwd, projectName}` checks the directory against a
  visible session and saves a label for that normalized directory on this
  machine. All providers share the label. The directory and transcripts stay
  in place. Set `projectName` to `""` to restore the directory label in AIOmne.
* The optional `syncCodexProject: true` requires a nonempty name. The agent
  checks all pages of `project/list` for a unique single-directory match and
  verifies it with `project/read` before sending just its ID and the new name
  to `project/update`. Failed or unconfirmed sync leaves the overlay unchanged.

`queueAttachments: true` enables images for `ai.queue`. Check this capability
before sending attachments to older agents. Pass `text: ""` for image-only
messages. When a Codex turn is running in AIOmne, the local FIFO keeps the
images until the next turn or an explicit promotion via `ai.steer` with its
`queueId`. A desktop-held session uses the Codex shared queue. Queue rows
include an optional `images` count and omit the actual bytes. DSH requires
the desktop bridge for images. Failed submissions leave the draft intact.

### Editing waiting messages

Both queue views offer **编辑** and position controls (first, up, down, last).
Opening the editor does not pause delivery. A change to the group while editing
invalidates the selection and keeps the draft available for copying.

Use the `id`, `queueGroup` and `queueVersion` from a current `ai.session` queue
row. The write operation `ai.updateQueue` takes `{provider, id, queueId,
queueGroup, queueVersion}` with exactly one additional field, either `text`
or `move` (`top`, `up`, `down` or `bottom`). The response contains `{provider,
id, queue}`. Reuse the returned version for the next change. Refresh on
conflict or timeout and check the outcome before submitting again.

* Codex shared messages use `thread/queue/update` and `thread/queue/reorder`.
  The agent checks the current queue, preserves images on caption changes and
  sends the complete ID order for moves. It never re-enqueues a message.
* The Codex local FIFO, a single held writer submission and DSH ACP/CLI
  queues keep their original attachments, settings and delivery callbacks.
  Each group drains independently. Moves cannot transfer between groups.
* Rows without a group/version are read-only, including the DSH desktop inbox
  and older agents. `canEditText: false` protects structured prompts and
  question responses. A message with images can have an empty caption.

`ai.delete` hides by default. Explicit `deleteFiles: true` for Codex requires
the native `thread/delete` API. A failed request leaves shared history files
untouched. Other adapters limit file removal to their declared roots.
`ai.search` scans titles/cwd plus a bounded page of event
text per session (30 sessions × 2000 events), and reports `truncated`. `ai.export`
renders markdown or JSONL. `ai.usage` sums the token totals the providers expose in
their session summaries.

### Recipes

```bash
# codex: read-only stream of one turn
codex exec resume <session-id> --json "<prompt>"

# Codex CLI equivalent for plain text. Queueing schedules a later turn.
codex queue --thread <session-id> --message "<text>"

# codex: streaming machine-readable events
codex app-server            # JSON-RPC control surface (experimental)
codex remote-control        # app-server daemon with remote control

# dsh: adopt an existing session and run one task, emitting run events as JSONL
dsh --profile headless --session-id <session-id> --json "<prompt>"
dsh --profile headless --session-id <session-id> --permission-mode <preset> --approval-policy ask "<prompt>"
```

A provider whose CLI can also be attached interactively (codex CLI, claude CLI,
any TUI) can additionally be driven through a AIOmne PTY: then queue/steer is
literally typing into its prompt, which is the strongest form of parity.

## 4. Capability matrix

| provider | read | watch | create | send | queue | interrupt | steer | approve |
|---|---|---|---|---|---|---|---|---|
| codex (app-server available) | ✅ | ✅ | ✅ `thread/start` (probed: thread id returned) | ✅ `turn/start` (CLI `exec resume` fallback) | ✅ agent FIFO during an AIOmne turn | ✅ `turn/interrupt` | ✅ **`turn/steer`** | ✅ **approval requests → allow / allow-for-session / deny** |
| codex (app-server handshake fails) | ✅ | ✅ | ✅ `codex exec --json` (needs a first message) | ✅ `codex exec resume <id> --json` | ✅ agent FIFO | ✅ `taskkill` | ✖ | ✖ |
| dsh (`dsh --profile acp`, headless fallback) | ✅ | ✅ | ✅ `session/new` (ACP) | ✅ `session/prompt` (ACP) | ✅ FIFO drained after the prompt | ✅ `session/cancel` | ✅ cancel + prompt (`steerMode: interrupt-resume`) | ✅ `session/request_permission` → allow_once/allow_always/reject_once/reject_always |
| claude (read-only) | ✅ | ✅ | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ |

`ai.new` is the control op behind "new session": it starts a provider thread and
streams its first turn into the same `ai.session` watch topic. Both shipped CLI
providers need a first message (their one-shot CLIs cannot open an empty thread);
Codex alone can create an empty thread, and only over `thread/start`.

On Windows, `resolveCodexCli()` checks both the desktop installation under
`%LOCALAPPDATA%\OpenAI\Codex\bin` and the WindowsApps package when
neither `AIOMNE_CODEX_BIN` nor PATH selects a binary. The most recently
updated executable wins, including for agents launched by Task Scheduler.

Codex uses native `turn/steer` on the app-server that owns the live turn.
The one-shot CLI has no mid-turn input channel. DSH uses cancellation followed
by a new prompt (`steerMode: "interrupt-resume"`). Both Codex app-server and
DSH ACP support live approvals. DSH headless reports `approve: false`.

### Steering a Codex turn

The session detail reports `summary.steerTarget` and, when known,
`summary.activeTurnId`. The browser sends this ID as `expectedTurnId` to
prevent stale input from landing in the next turn. AIOmne accepts a steer
only when Codex acknowledges the same turn. Failure preserves the draft.

- `agent` supports immediate input. A local queue entry with `canSteer: true`
  can be moved to the current turn using its `queueId` and exact text.
  Successful promotion removes only that entry. An explicit rejection keeps
  its place. If the acknowledgment is lost, the agent withdraws the item from
  automatic delivery to prevent a duplicate. Check the transcript before retrying.
- `desktop` means another client holds the turn. Codex 0.177.3 rejects
  cross-process steering even with a matching ID. Use the owning client for
  immediate guidance. The Web UI can submit a separate message to the native
  queue for a later turn. A steer request never resumes a thread, stops the
  desktop process, or silently submits a next-turn message.
- `cli` indicates a one-shot process. Wait for completion or use the queue.

Control ops are write ops: refused in `plan` mode (`MODE_DENIED`), `UNSUPPORTED` when a
provider has no control channel, `BUSY` when a session already has a run.

### Why steer / approve need a runtime channel

A one-shot CLI can start a turn but cannot inject into a turn that is already running,
and it cannot answer an approval prompt. Both need a **live channel to the running
agent runtime**, so AIOmne only advertises them per provider when such a channel
exists:

- **codex** — `codex app-server` (JSONL JSON-RPC over stdio): `turn/start`,
  `turn/steer` (with `expectedTurnId`), `turn/interrupt`, plus server→client approval
  requests (`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
  `item/permissions/requestApproval`,
  legacy `execCommandApproval`/`applyPatchApproval`) answered with
  `accept` / `acceptForSession` / `decline`. AIOmne keeps one app-server child,
  streams its notifications into the `ai.session` watch topic and exposes pending
  approvals on the session (`pendingApprovals`). When the handshake probe fails it
  falls back to `codex exec resume` with a local FIFO and disables steer/approve.
- **dsh** — control runs through the standard **Agent Client Protocol**:
  `dsh --profile acp` serve ACP v1 over stdio (`initialize` reports
  `sessionCapabilities {close, list, resume}`; `session/list` returns the sessions
  from the same persistence root). AIOmne spawns one long-lived ACP child per agent
  and speaks it with the public `@agentclientprotocol/sdk`:
  `session/new` (create), `session/resume` + `session/prompt` (send), `session/cancel`
  (interrupt), `session/close` (release), and the client-side
  `session/request_permission` handler that `ai.approve` answers
  (`allow_once` / `allow_always` / `reject_once` / `reject_always`). Pending requests
  are exposed on `ai.session.pendingApprovals`; unanswered ones are answered
  `cancelled` after `AIOMNE_DSH_APPROVAL_TIMEOUT_MS` (default 10 min).
  `stopReason` from `session/prompt` becomes the live `turn.end`.
  Steering stays cancel + prompt (`steerMode: "interrupt-resume"`), and `ai.queue`
  is an in-process FIFO drained when the running prompt ends.
  `AIOMNE_DSH_CONTROL=headless` forces the old one-shot
  `dsh --profile headless --session-id … --json` channel (no approvals); without it,
  a failed ACP handshake falls back per-send and `ai.providers` reports why.
  The internal **Gateway Remote** (`@deepseek-ai/dsh-api-gateway`, Typert/Cordis,
  browser-`window` client) was the alternative and is not used: its client packages
  are Cordis plugins, so a Node client would pin DSH internals.
- **claude** — no CLI/runtime installed, so there is nothing to attach to.

## 5. Architecture

```
packages/protocol/src/ai.ts        normalized model + op map (client-visible)
packages/agent/src/ai/
  types.ts     AiProviderAdapter { listSessions, getSession, follow?, create?, send?, queue? }
  index.ts     registry: register(adapter); providers are independent modules
  codex.ts     JSONL -> AiEvent[] (+ app-server/CLI control, thread/start)
  claude.ts    JSONL -> AiEvent[]
  dsh.ts       zstd JSONL -> AiEvent[] (+ headless send/create control)
  dsh-acp.ts   `dsh --profile acp` control child: session/new|resume|prompt|cancel,
               permission queue, session/update -> AiEvent
```

Ops (all read ops are mode-agnostic; control ops are gated as write ops):

| op | args | notes |
|---|---|---|
| `ai.providers` | `{}` | adapter list, status, capabilities |
| `ai.sessions` | `{provider?, query?, limit?, deferProviders?}` | summaries and provider capabilities |
| `ai.session` | `{provider, id, offset?, limit?, tail?, kinds?, withRaw?}` | paged, classified events + controls + subagents + queue |
| `ai.watch` | sub topic `ai.session` `{provider, id, since?}` | live tail |
| `ai.new` | `{provider, text?, cwd?, model?, effort?, attachments?, permissionMode?, approvalPolicy?}` | write op, starts a new session/thread |
| `ai.search` | `{q, provider?, limit?}` | full-text search (titles/cwd + bounded event scan) |
| `ai.meta` | `{provider, id, title?, pinned?, archived?, hidden?}` | write op; overlay, codex also native |
| `ai.delete` | `{provider, id, deleteFiles?}` | write op; hide by default, files only under adapter roots |
| `ai.fork` | `{provider, id, text?, name?, pendingId?}` | Codex fork with optional text or transfer of a waiting message |
| `ai.export` | `{provider, id, format?, limit?}` | markdown / JSONL transcript export |
| `ai.usage` | `{provider?}` | token totals per provider |
| `ai.send` | `{provider, id, text, model?, effort?, attachments?, permissionMode?, approvalPolicy?}` | write op |
| `ai.models` | `{provider, id?}` | read the selected machine’s visible models and reasoning levels. Include the session ID only for an existing DSH conversation |
| `ai.setModel` | `{provider, id, model, effort?}` | encrypted write. Codex confirms the next turn (`nextTurn`), DSH confirms the next model call (`nextStep`) |
| `ai.queue` | `{provider, id, text, attachments?, model?, effort?}` | check `queueAttachments` for images and `queueModelSwitch` for explicit model choices |
| `ai.resumeCodexQueue` | `{id, queueId, queueVersion}` | Paired encrypted write to continue a paused native Codex queue |
| `ai.cancelQueued` | `{provider, id, pendingId}` | Withdraw an agent-held writer wait |
| `ai.steer` | `{provider, id, text, expectedTurnId?, queueId?}` | write op, Codex turn/steer or DSH interrupt + resume |
| `ai.answer` | `{provider, id, requestId, mode, answers: [{questionId, answer}], skip?}` | respond to a pending Codex question or explicitly skip its remaining group |
| `ai.approve` | `{provider, id, requestId, decision, scope?}` | write op, answers a provider approval |
| `ai.setCodexApproval` | `{provider: "codex", id, mode}` | encrypted write op, sets manual, auto, never or full for subsequent turns |
| `ai.codexApprovalAlerts` | `{}` | encrypted read op, returns pending thread IDs, short titles, counts and request keys |
| `ai.connectCodexDesktop` | `{}` | encrypted write op, start Codex with desktop approval support when closed |
| `ai.interrupt` | `{provider, id}` | write op, kills the AIOmne-driven run |

### Choosing a model

The conversation header lets writers change the model without sending a message.
Only show the reasoning levels reported by the client. Check
`createModelSwitch` for new sessions and `sessionModelSwitch` for existing
ones. Check `modelSwitch` separately for a per-message override, and
`queueModelSwitch` for preserving a selection in the queue. Steering an
active Codex turn keeps its current model.

DSH uses the session-specific `controls.sessionModelSwitch` flag and treats
each catalog ID as an opaque provider/model pair. Use `controls.modelId`
to match that ID, and the catalog label for display. The desktop bridge
must advertise `modelApi: 1` and also `workspaceApi: 1` for creation.
An already connected ACP session can offer its own catalog. Reading a
catalog never starts or resumes a conversation. Some ACP clients only
report reasoning levels for the active model, so reopen the picker after
switching to see its levels. DSH changes stay in the selected session.
Claude history is read-only.

### Skipping a Codex question

Show Skip only for a writer whose machine reports `ai.skipQuestion` and
whose request has `canSkip: true`. Send `skip: true` with an empty
`answers` array and the original request ID and mode. Check the returned
ID and `skipped: true` before removing the question. Normal answers must
still cover the outstanding questions.

A direct request receives an empty answer map through the connection that
owns it. A question observed only in a desktop log requires the original
client. For asynchronous questions, AIOmne remembers dismissal locally and
does not inject text, steer or queue a turn. Approvals are handled separately.

### Opening history

The Web UI sets `deferProviders: true` so the index can arrive while local control
channels start. If the response has no descriptors, it requests `ai.providers`
separately. A complete index supports local filtering by provider, title, path and
ID. A truncated index still uses remote searches.

`tail: true` selects the last page after kind filtering. The response includes
its actual offset and total. When an older agent returns the first page with
`hasMore`, the UI requests the last offset explicitly. For tool-heavy turns the
UI displays the answer first and fetches up to three earlier pages in the
background to locate the prompt. All earlier history remains pageable.

For a cold Codex conversation, a client can request `acceptPreview: true`
with a filtered, non-raw tail from a machine advertising `ai.sessionPreview`.
Large paginated JSONL transcripts can return a display-only `preview: true`
from the most recent complete desktop messages. Immediately request the same
tail without that option. Only the full reply supplies authoritative cursors,
watch subscriptions, unread state, questions and controls. A warm session,
older client or unsupported transcript uses ordinary paging.

The phone conversation view opens with the most recent 80 events. After five
seconds a reader can request a fresh 40-event tail. The loading screen shows
elapsed time and the last confirmed step (sending, waiting for the reply,
decrypting or decoding). Retrying only reads history. It never repeats a send
or session creation. A disconnect invalidates pending page reads. Reconnecting
opens the selected page again. Background catch-up is scoped to the selection
that scheduled it and only appends after the first page has loaded.

The Web UI follows the selected conversation by default after the newest page
loads. A manual pause survives a reconnect for that selection. Opening a search
hit pauses live updates until the reader returns to the conversation. Periodic
status checks continue even when live updates are off or unavailable.
For `ai.session`, the subscription frame's `since` is the last durable event
sequence within that conversation. Only the agent replays its history. The hub
does not cache or replay AI events across conversations.

Clients with streaming gzip support request `acceptEncoding: "gzip-json-v1"`
on these two operations. The agent compresses beneficial responses from 4 KiB
to 32 MiB before end-to-end encryption. The client checks the uncompressed
byte count, decodes UTF-8 strictly and also accepts ordinary JSON responses.

The current tab can reuse up to four recent idle pages for 45 seconds. Keys
include machine, provider and conversation. Queue, approval and pending-send
states bypass reuse. A cache hit triggers a fresh status check. When the
Codex helper is available, an open thread can also show native submissions
persisted before an agent restart. Observing them never starts a turn.

Adding a new AI = one file implementing the adapter + a registry line. Nothing in
the hub, the protocol or the UI is provider-specific.

## 6. Security

- Reading transcripts is a **read** op — works in `plan` mode.
- Sending/queueing/interrupting are **write** ops — refused in `plan`, allowed in
  `edit`/`bypass`, and recorded in the agent log. The same holds for `ai.new`,
  `ai.meta`, `ai.delete` and `ai.fork`.
- `ai.delete` removes files only when the path resolves under the adapter's
  `roots()`; the default is metadata-only hide (nothing on disk is touched).
- Metadata (titles, pins, archives, hidden flags) lives in
  `~/.aiomne/ai-meta.json` on the agent machine and is never uploaded to the hub.
- Transcripts are never uploaded anywhere; the hub only sees events requested by a
  UI client.
- E2E payload encryption applies unchanged (`--e2e`), so a remote hub cannot read
  what the agent sends.

## 7. Roadmap

1. ✅ data layer + classification + ai.* read ops and ai.watch live tail (phase 1)
2. ✅ codex exec resume/queue/interrupt + dsh headless send/FIFO/interrupt, live events
   back into `ai.watch` (phase 2)
3. ✅ UI: session explorer with classified timeline, kind filters, sub-agent tree, queue
   drawer and control bar (phase 3)
4. ✅ `ai.new`: start a session from the UI — Codex `thread/start` (CLI `codex exec
   --json` fallback) and DSH headless without `--session-id`, capability `create`,
   surfaced as the "＋ 新建会话" panel
5. ✅ session management: `ai.meta` (rename/pin/archive/hide), `ai.delete` (hide or
   files under the provider roots), cross-session `ai.search`, `ai.export`
   (markdown/JSONL), `ai.usage`, `ai.fork` (Codex `thread/fork`), Codex image
   attachments and per-turn `model`/`effort`, all-machines merged session list
6. ✅ DSH control over ACP: `session/new|resume|prompt|cancel|close`, live
   `session/update` mapping, and **approve** through `session/request_permission`
   (allow_once/allow_always/reject_once/reject_always); steer stays cancel + prompt.
   Headless remains the `AIOMNE_DSH_CONTROL=headless` fallback.
7. Next: claude CLI when installed; gemini-cli, aider and a generic "JSONL + PTY"
   adapter (phase 4)

## 8. Local conversation lists and messages

**Codex** uses the local `state_*.sqlite` thread catalogue in read-only mode.
When available, `thread_history_*.sqlite` provides per-thread statistics. The
adapter falls back to the file index and rollout parsing when the databases
are missing, locked or incompatible. It follows shared history segments,
reads Zstandard snapshots without creating writable siblings, and keeps
review threads out of the main list. Image attachments appear as placeholders.

The chat view requests selected event kinds with `withRaw: false`, keeps
message boundaries and groups intermediate output with adjacent tool calls.
During a running Codex turn, `commentary` appears inline in chronological
order. Tool records stay grouped. When the turn ends, select **查看过程**
to open the progress messages and tool records together. Older turns stay
collapsed unless opened by the reader. Every `final_answer` and asynchronous
question stays visible. For unmarked messages, folding requires
tool activity and a later reply in the same turn and user segment. Searching
opens matches temporarily. The event view retains the unfiltered history and
raw payloads.
Each view uses independent page offsets. Explicit AIOmne metadata overrides
take precedence over the local client's defaults.

**DeepSeek Harness** reads the active workspaces, pins and archives from
`storages/workspace.json` and the current title from the session projection.
This metadata is applied on both list and detail reads, including cache hits.
Headless runs, unlisted files and delegated sessions remain available for
inspection. An unreadable workspace index leaves desktop visibility unknown.
The web list uses transcript modification time for `updatedAt`, so its order
can differ from a client that sorts by the last prompt.

DSH records runtime context, tool notifications and actual prompts under the
same `user/message` type. The conversation shows inputs from `source.kind=user`
and accepts legacy inputs without a source. Injected context and tool-only
assistant records remain in the detailed timeline. The queue reflects pending
user input after inbox insertions and removals.

**Claude Code** reads local project JSONL files, uses custom or generated
titles when available, and identifies sidechains and nested agent files as
subagents. Separate IDE context blocks are excluded from prompt text while
the user's formatting is preserved. Claude integration is read-only. Both
adapters show image placeholders and can only list sessions present on disk.
