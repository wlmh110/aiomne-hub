# AIOmne bridge

The bridge runs inside DeepSeek Harness (DSH) and lets the AIOmne agent use
the desktop app's own workspace, session and message services.

## What it does

The DSH desktop app is the only writer of the sessions it holds. When an
external controller (AIOmne) tries to continue such a session with a second DSH
process, that process is refused: the session records an agent preset the
one-shot/ACP profiles do not compose, and its write lease belongs to the app.

The plugin registers one loopback route and hands the text to the live agent
with `followup()`, the same call the chat UI makes. The value it passes must
be a complete `UserMessage`
(`id`, `role: 'user'`, `content`, `source`): DSH stores it verbatim in the
session log, and a payload without `role` makes every later turn of that session
fail with a 422 `missing field role`.

## Discovery and requests

On activation the plugin writes `~/.aiomne/dsh-bridge.json` with `token`,
`port`, `path` and `since`. Keep the token local. Use the advertised port and
path on the loopback interface. Every mode requires the same token header.

```
POST http://127.0.0.1:<host-port>/aiomne/prompt
x-aiomne-token: <token from ~/.aiomne/dsh-bridge.json>
{"sessionId":"session-…","text":"…"}
```

DSH 0.3 checks route admission before calling the plugin. The bridge checks
the loopback address, POST method and token at admission and again in the
handler for older hosts. Only a request passing all three checks can use this
route without a DSH browser session. Host-level denials return HTTP 403.
Older hosts can also return 401 for an invalid token or 405 for a wrong method.

If sending reports HTTP 401 or 403 after a DSH update, update the installed
AIOmne bridge and restart DeepSeek Harness when its sessions are idle. The
desktop sign-in and model API keys do not need to change. An authenticated
POST of `{}` should return HTTP 400 for missing input without opening a
session or starting a turn. AIOmne will not replay a refused or unconfirmed
message through another channel. Check the conversation before resending.

### Continue a session

Omit `mode` or use `"prompt"` or `"queue"` to deliver the message for the next
turn. Use `"steer"` for input to the active turn. The desktop host can resume
a closed session and returns HTTP 409 if it cannot do so. A successful
response includes `ok: true`, `sessionId`, `delivered: true` and `resumed`.

For image messages, include `attachments` as an array of
`{name, mime, dataBase64}` objects. Use `mode: "queue"` for a follow-up
and `text: ""` for image-only input. Each message accepts up to eight
images of 8 MiB each, up to 20 MiB total. The response includes `images`
with the number of attachments saved by the host.

### Choose a model for one session

When discovery includes `modelApi: 1`, the host provides a live model catalog,
session resolution and model validation. Send this request to the same route.

```json
{"mode":"models"}
```

Each entry in `models` has a display name, an opaque `id` encoding the provider
and model as a JSON pair, and an `efforts` array. An empty array means the
model has no selectable reasoning levels. Optional `effortNames`,
`defaultEffort` and `isDefault` describe the available choices. Copy the exact
ID from the live catalog, even if multiple providers use the same model name.

```json
{"mode":"setModel","sessionId":"session-example","model":"[\"provider\",\"model\"]","effort":"high"}
```

Omit `effort` to let the provider choose its default. The bridge validates
the route and optional effort, resolves the session's own Agent and checks
its current selection after changing it. Success returns `ok`, `sessionId`,
`model` and the selected `effort` when supplied. The operation leaves the
global default and other sessions unchanged and sends no message. A stale
selection returns HTTP 400, an unavailable route returns 422 and an
unconfirmed change returns 409. Refresh before choosing again. Hosts missing
the model services return 503. Prompt, queue, steer and attach requests
cannot change the model.

### Create a session in a desktop workspace

Discovery advertises `workspaceApi: 1` once the native workspace registry,
session controller and persistence services are ready. Check this field
before using `create` or `attach`. If those services are unavailable, these
two modes return HTTP 503. The other modes remain available.

```json
{"mode":"create","cwd":"C:\\Projects\\example","text":"Review the tests"}
```

Use an existing absolute directory. The host creates or reuses its canonical
workspace and calls `sessionController.create({ workspaceId })` with the
desktop model and preset. The bridge sends the first message once. HTTP 200
returns `{ok:true,sessionId,delivered:true}`. An empty or whitespace-only
`text` creates a blank session with `delivered:false`. DSH may hide blank
sessions until their first turn starts.

With both `workspaceApi: 1` and `modelApi: 1`, a create request also accepts
the same `model` and optional `effort`. The bridge checks availability before
creating a workspace and confirms the new session's selection before sending
its first message. A selection failure after creation returns HTTP 502 with
the session ID and `delivered: false`. Open that session to continue.

If creation or delivery is unconfirmed, HTTP 502 includes `ok:false` and
the new `sessionId` when known. Keep that id and check the session before
continuing. A failed delivery acknowledgement does not establish that the
message was rejected. Each create request can make a separate session, so
never retry it automatically or replay the task through ACP or headless
after an ambiguous result.

### Register an existing session

```json
{"mode":"attach","sessionId":"session-example","cwd":"C:\\Projects\\example"}
```

The bridge first checks the persisted session header and compares the two
canonical directories. An unknown session returns HTTP 404. A subagent,
directory mismatch or failed registration returns HTTP 409. A successful
call uses the native workspace's idempotent `attachSession(sessionId)`
method and returns `{ok:true,sessionId,attached:true}`. This operation
does not resume the session, send a message or change its archive state.
Neither workspace mode accepts attachments.

## Verification

Run the synthetic tests from the repository root with
`node --import tsx --test packages/agent/test/ai-dsh-bridge.test.mts packages/agent/test/ai-dsh-delivery.test.mts`.
They use temporary homes and mock services. DSH can remain closed.
