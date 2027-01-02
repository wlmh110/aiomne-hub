#!/usr/bin/env node
// Fake `codex` binary for AIOmne's app-server tests.
//
// Two modes, selected by argv:
//   * CLI mode (`exec resume`, `queue`) — the phase-2 fallback path, keeps the
//     existing ai-control tests working with the same shim.
//   * app-server mode (`app-server`) — a newline-framed JSON-RPC 2.0 shim of
//     `codex app-server` (JSONL on stdio, exactly like the real binary; verified
//     against codex-cli 0.171.0-alpha.13).
//
// It writes every received request/notification/response as a JSONL line to
// $AIOMNE_FAKE_LOG so the test can assert the exact wire shapes:
//   { kind: 'request'|'notification'|'response'|'notification-out', method, ... }
//
// Behaviour switches (env, read by the app-server mode):
//   AIOMNE_SHIM_LEGACY=1        app-server exits 2 (handshake failure → CLI fallback)
//   AIOMNE_SHIM_LONG=1          turn/start never completes by itself; waits for turn/interrupt
//   AIOMNE_SHIM_APPROVAL=1      turn/start prompts an approval server-request, then completes on answer
//   AIOMNE_SHIM_APPROVAL_LEGACY=1  use legacy `execCommandApproval` instead of the v2 method
//   AIOMNE_SHIM_HANG=<method>   never answer that client request (timeout tests)
//   AIOMNE_SHIM_COMPLETE_MS=<n> delay before the normal turn/completed notification
//   AIOMNE_SHIM_WRITER_LOCK=<file> reject thread/resume while this marker exists
//   AIOMNE_SHIM_ROLLOUT=<file>   append accepted user messages to a test transcript
//   AIOMNE_SHIM_NATIVE_QUEUE=<file> enable shared queue RPCs backed by this fixture
//
// It NEVER touches a real Codex session or the network: it only answers the
// requests the adapter sends to it.
import fs from 'node:fs';

const argv = process.argv.slice(2);
const LOG = process.env.AIOMNE_FAKE_LOG || '';

function log(entry) {
  if (!LOG) return;
  try {
    fs.appendFileSync(LOG, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
  } catch {
    /* logging must never break the shim */
  }
}

/* --------------------------------------------------------------- CLI mode */

function runCli() {
  log({ kind: 'cli', argv });
  if (argv[0] === 'queue') process.exit(0);
  if (argv[0] === 'exec' && argv[1] === 'resume') {
    const id = argv[2] ?? '';
    const prompt = argv[3] === '--json' ? (argv[4] ?? '') : '';
    const write = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
    write({ type: 'thread.started', thread_id: id });
    write({ type: 'turn.started' });
    write({ type: 'item.completed', item: { id: 'msg-cli', type: 'agent_message', text: `cli: ${prompt}` } });
    write({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 } });
    process.exit(0);
  }
  process.exit(2);
}

/* ------------------------------------------------------- app-server mode */

function runAppServer() {
  if (process.env.AIOMNE_SHIM_LEGACY === '1') {
    log({ kind: 'app-server', legacy: true });
    process.exit(2);
  }
  const HANG = process.env.AIOMNE_SHIM_HANG || '';
  const LONG = process.env.AIOMNE_SHIM_LONG === '1';
  const APPROVAL = process.env.AIOMNE_SHIM_APPROVAL === '1';
  const APPROVAL_LEGACY = process.env.AIOMNE_SHIM_APPROVAL_LEGACY === '1';
  const COMPLETE_MS = Number(process.env.AIOMNE_SHIM_COMPLETE_MS || '40');
  const queueFile = process.env.AIOMNE_SHIM_NATIVE_QUEUE;

  let buf = '';
  let serverRequestSeq = 9000;
  let turnSeq = 0;
  /** threadId -> { turnId, finish(status) } */
  const turns = new Map();
  const forks = new Set();
  /** server-request id -> { threadId, request: msg } */
  const pendingServer = new Map();

  const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  const respond = (id, result) => send({ id, result });
  const respondError = (id, code, message) => send({ id, error: { code, message } });
  const notify = (method, params) => {
    log({ kind: 'notification-out', method, params });
    send({ method, params, emittedAtMs: Date.now() });
  };
  const textOf = (params) => (Array.isArray(params?.input) ? params.input.map((part) => part?.text ?? '').join('') : '');

  function finishTurn(threadId, status) {
    const state = turns.get(threadId);
    if (!state) return;
    turns.delete(threadId);
    notify('turn/completed', {
      threadId,
      turn: {
        id: state.turnId,
        rootTurnId: null,
        items: [],
        itemsView: 'summary',
        status,
        error: null,
        startedAt: Math.floor(Date.now() / 1000),
        completedAt: Math.floor(Date.now() / 1000),
        durationMs: 10,
      },
    });
  }

  function startTurn(requestId, params) {
    const threadId = params.threadId;
    turnSeq += 1;
    const turnId = `turn-${turnSeq}`;
    const text = textOf(params);
    const rollout = process.env.AIOMNE_SHIM_ROLLOUT;
    if (rollout?.endsWith(`-${threadId}.jsonl`)) {
      const entry = { timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'user_message', message: text } };
      fs.appendFileSync(rollout, JSON.stringify(entry) + '\n');
    }
    turns.set(threadId, { turnId });
    respond(requestId, { turn: { id: turnId, status: 'inProgress', items: [] } });
    notify('turn/started', { threadId, turn: { id: turnId, status: 'inProgress', items: [] } });
    notify('item/started', {
      threadId,
      turnId,
      startedAtMs: Date.now(),
      item: { type: 'userMessage', id: 'item-user', clientId: null, content: Array.isArray(params.input) ? params.input : [] },
    });
    notify('item/agentMessage/delta', { threadId, turnId, itemId: 'item-msg', delta: 'echo: ' });
    notify('item/agentMessage/delta', { threadId, turnId, itemId: 'item-msg', delta: text });
    notify('item/completed', {
      threadId,
      turnId,
      completedAtMs: Date.now(),
      item: {
        type: 'agentMessage',
        id: 'item-msg',
        text: `echo: ${text}`,
        phase: 'final_answer',
        moderation: null,
        memoryCitation: null,
        delivery: null,
        questions: null,
      },
    });
    notify('item/started', {
      threadId,
      turnId,
      startedAtMs: Date.now(),
      item: {
        type: 'commandExecution',
        id: 'item-cmd',
        pluginId: null,
        scriptPath: null,
        command: 'echo hi',
        cwd: 'C:\\work',
        processId: null,
        source: 'agent',
        status: 'inProgress',
        commandActions: [],
        aggregatedOutput: null,
        exitCode: null,
        durationMs: null,
      },
    });
    notify('item/commandExecution/outputDelta', { threadId, turnId, itemId: 'item-cmd', delta: 'hi\n' });
    notify('item/completed', {
      threadId,
      turnId,
      completedAtMs: Date.now(),
      item: {
        type: 'commandExecution',
        id: 'item-cmd',
        pluginId: null,
        scriptPath: null,
        command: 'echo hi',
        cwd: 'C:\\work',
        processId: null,
        source: 'agent',
        status: 'completed',
        commandActions: [],
        aggregatedOutput: 'hi\n',
        exitCode: 0,
        durationMs: 5,
      },
    });
    notify('thread/tokenUsage/updated', {
      threadId,
      turnId,
      tokenUsage: {
        total: { totalTokens: 110, inputTokens: 100, cachedInputTokens: 40, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 0 },
        last: { totalTokens: 110, inputTokens: 100, cachedInputTokens: 40, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 0 },
        modelContextWindow: 200000,
      },
    });
    if (APPROVAL) {
      serverRequestSeq += 1;
      const requestId = serverRequestSeq;
      const method = APPROVAL_LEGACY
        ? 'execCommandApproval'
        : process.env.AIOMNE_SHIM_APPROVAL_KIND === 'file'
          ? 'item/fileChange/requestApproval'
          : 'item/commandExecution/requestApproval';
      const approvalParams = APPROVAL_LEGACY
        ? { conversationId: threadId, callId: 'call-1', approvalId: null, command: ['echo', 'hi'], cwd: 'C:\\work', reason: 'legacy approval', parsedCmd: [] }
        : method === 'item/fileChange/requestApproval'
          ? { threadId, turnId, itemId: 'item-file', startedAtMs: Date.now(), reason: 'file change approval', grantRoot: null }
          : {
              kind: 'command',
              threadId,
              turnId,
              itemId: 'item-cmd',
              startedAtMs: Date.now(),
              approvalId: null,
              environmentId: null,
              reason: 'needs approval',
              command: 'echo hi',
              cwd: 'C:\\work',
              commandActions: null,
            };
      pendingServer.set(requestId, { threadId });
      log({ kind: 'server-request-out', requestId, method, params: approvalParams });
      send({ id: requestId, method, params: approvalParams });
      if (LONG) return; // maybe steered before the answer arrives
      return;
    }
    if (LONG) return;
    setTimeout(() => finishTurn(threadId, 'completed'), COMPLETE_MS);
  }

  function handleRequest(msg) {
    const { method, params = {}, id } = msg;
    if (HANG === method) return;
    switch (method) {
      case 'initialize':
        if (process.env.AIOMNE_SHIM_APPROVAL_KIND === 'strict-legacy' && params.capabilities?.requiredHumanApproval) {
          return respondError(id, -32602, 'unknown field requiredHumanApproval');
        }
        respond(id, {
          userAgent: 'codex/0.171.0-fake.1 (Windows 10.0.26200; x86_64) fake',
          codexHome: 'C:\\fake\\codex',
          platformFamily: 'windows',
          platformOs: 'windows',
        });
        if (process.env.AIOMNE_SHIM_APPROVAL_KIND === 'replay-human' &&
            params.capabilities?.experimentalApi && params.capabilities?.requiredHumanApproval) {
          send({ id: 0, method: 'item/commandExecution/requestApproval', params: {
            threadId: 'human-review', itemId: 'command-1', turnId: 'turn-1',
            kind: 'humanCommand', command: 'echo review', cwd: 'C:\\mock', startedAtMs: Date.now(),
          } });
        }
        // The real app-server emits account/remote-control notifications in the
        // background; emit an unknown one to prove the client tolerates it.
        setTimeout(() => notify('account/updated', { authMode: 'fake', planType: 'test', reason: 'ready' }), 20);
        return;
      case 'thread/loaded/list':
        respond(id, { data: [], nextCursor: null });
        return;
      case 'thread/list': {
        const limit = Number(params.limit ?? 100);
        const data = Array.from({ length: Math.min(limit, 1) }, (_, index) => ({
          id: `thread-${index}`,
          sessionId: `thread-${index}`,
          preview: 'fake thread',
          cwd: 'C:\\work',
          modelProvider: 'fake',
          createdAt: 1700000000,
          updatedAt: 1700000000,
          status: { type: 'notLoaded' },
          turns: [],
        }));
        respond(id, { data, nextCursor: null, backwardsCursor: null });
        return;
      }
      case 'thread/read':
        respond(id, { thread: { id: params.threadId, sessionId: params.threadId, turns: [],
          ...(queueFile && { status: { type: turns.has(params.threadId) ? 'active' : 'idle' } }) } });
        return;
      case 'thread/unsubscribe':
        if (!queueFile) return respondError(id, -32601, `method not found: ${method}`);
        respond(id, { status: 'unsubscribed' });
        return;
      case 'thread/queue/add':
      case 'thread/queue/list': {
        if (!queueFile) return respondError(id, -32601, `method not found: ${method}`);
        const state = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
        if (method === 'thread/queue/list') return respond(id, { data: state.data, nextCursor: null });
        if (state.mode === 'timeout') return;
        const queuedSubmission = {
          id: `submission-${state.data.length + 1}`,
          input: params.input,
          clientUserMessageId: params.clientUserMessageId,
        };
        state.data.push(queuedSubmission);
        fs.writeFileSync(queueFile, JSON.stringify(state));
        if (state.mode !== 'lost-ack') respond(id, { queuedSubmission });
        return;
      }
      case 'thread/resume':
        if (!forks.has(params.threadId) && process.env.AIOMNE_SHIM_WRITER_LOCK && fs.existsSync(process.env.AIOMNE_SHIM_WRITER_LOCK)) {
          respondError(id, -32603, `thread ${params.threadId} already has an active writer`);
          return;
        }
        respond(id, {
          thread: { id: params.threadId, sessionId: params.threadId, turns: [] },
          model: 'fake-model',
          modelProvider: 'fake',
          cwd: 'C:\\work',
        });
        return;
      case 'thread/start':
        respond(id, { thread: { id: 'thread-new', sessionId: 'thread-new', turns: [] } });
        return;
      case 'thread/fork': {
        const forkId = `99999999-9999-4999-8999-${String(forks.size + 1).padStart(12, '0')}`;
        forks.add(forkId);
        respond(id, { thread: { id: forkId, sessionId: forkId, forkedFromId: params.threadId, turns: [] } });
        return;
      }
      case 'turn/start':
        startTurn(id, params);
        return;
      case 'turn/steer': {
        respond(id, { turnId: params.expectedTurnId });
        const threadId = params.threadId;
        const turnId = params.expectedTurnId;
        notify('item/agentMessage/delta', { threadId, turnId, itemId: 'item-msg', delta: `steer: ${textOf(params)}` });
        // A steered turn keeps running until the provider closes it (or an
        // approval answer for an approval-pending turn arrives).
        return;
      }
      case 'turn/interrupt': {
        respond(id, {});
        finishTurn(params.threadId, 'interrupted');
        return;
      }
      case 'thread/turns/list': {
        const state = turns.get(params.threadId);
        respond(id, {
          data: state ? [{ id: state.turnId, status: 'inProgress', items: [], itemsView: 'summary' }] : [],
          nextCursor: null,
          backwardsCursor: null,
        });
        return;
      }
      default:
        respondError(id, -32601, `method not found: ${method}`);
    }
  }

  function handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      log({ kind: 'bad-json', line });
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.method === undefined) {
      // Response to a server request AIOmne sent us (approval answer).
      log({ kind: 'response', id: msg.id, result: msg.result, error: msg.error });
      const pending = pendingServer.get(msg.id);
      if (pending) {
        pendingServer.delete(msg.id);
        setTimeout(() => finishTurn(pending.threadId, 'completed'), 10);
      }
      return;
    }
    if (msg.id === undefined) {
      log({ kind: 'notification', method: msg.method });
      return;
    }
    log({ kind: 'request', method: msg.method, id: msg.id, params: msg.params });
    handleRequest(msg);
  }

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let index = buf.indexOf('\n');
    while (index >= 0) {
      const line = buf.slice(0, index).replace(/\r$/, '');
      buf = buf.slice(index + 1);
      if (line.trim()) handleLine(line);
      index = buf.indexOf('\n');
    }
  });
  process.stdin.on('end', () => process.exit(0));
  process.stdin.resume();
}

/* ------------------------------------------------------------------ main */

if (argv[0] === 'app-server') runAppServer();
else runCli();
