// node --import tsx --test packages/agent/test/ai-dsh-bridge.test.mts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

// The plugin resolves its discovery location at import time. No DSH process,
// real discovery file, HTTP server or public network is used in these tests.
const tmp = fs.realpathSync(os.tmpdir());
const home = fs.mkdtempSync(path.join(tmp, 'aiomne-dsh-bridge-'));
process.env.HOME = process.env.USERPROFILE = home;
assert.equal(os.homedir(), home);
const cwd = path.join(home, 'project 甲');
fs.mkdirSync(cwd);
const canonical = await fs.promises.realpath(cwd);
const discovery = () => JSON.parse(fs.readFileSync(path.join(home, '.aiomne', 'dsh-bridge.json'), 'utf8'));
const pluginPath = '../../../packaging/dsh-bridge/index.js';
const bridge = await import(pluginPath);
after(() => {
  assert.equal(path.dirname(fs.realpathSync(home)), tmp);
  assert.match(path.basename(home), /^aiomne-dsh-bridge-/);
  fs.rmSync(home, { recursive: true });
});

type Body = Record<string, unknown>;
type Effect = () => () => void;
type Handler = (request: unknown, response: unknown) => Promise<void>;
const create = { mode: 'create', cwd, text: '第一条消息' };
const attach = { mode: 'attach', cwd, sessionId: 'session-existing' };

function fixture(enforceHostAuth = false) {
  let handler: Handler;
  let onServices: (ctx: unknown) => void;
  let disposeServices: () => void;
  let onModels: (ctx: unknown) => void;
  let disposeModels: () => void;
  const calls: Array<[string, unknown]> = [];
  const agent = {
    followup: async (message: Body) => { calls.push(['followup', message]); },
    steer: async (message: Body) => { calls.push(['steer', message]); },
  };
  const agents = {
    get: (id: string) => { calls.push(['get', id]); return agent; },
    resume: async (args: Body) => { calls.push(['resume', args]); return { agent }; },
  };
  const header: Body = { id: attach.sessionId, cwd };
  const services = {
    agents,
    sessionPersistence: { list: async () => { calls.push(['list', null]); return [{ header }]; } },
    workspaceRegistry: {
      create: async (directory: string) => {
        calls.push(['workspace', directory]);
        return { id: 'workspace-one', attachSession: async (id: string) => { calls.push(['attach', id]); } };
      },
    },
    sessionController: {
      create: async (request: Body) => {
        calls.push(['create', request]);
        return { sessionId: 'session-native' };
      },
    },
  };
  bridge.apply({
    agents,
    webServer: {
      port: 12345,
      register(route: { path: string; handler: Handler; auth?: string | ((req: unknown) => string) }) {
        assert.equal(route.path, '/aiomne/prompt');
        handler = async (request, response) => {
          if (enforceHostAuth) {
            // DSH 0.3 checks admission before invoking a plugin. A local Agent
            // has a bridge token, but no interactive DSH browser session.
            const policy = typeof route.auth === 'function' ? route.auth(request) : route.auth ?? 'required';
            if (policy !== 'anonymous') {
              const res = response as { writeHead(code: number): void; end(body: string): void };
              res.writeHead(policy === 'deny' ? 403 : 401);
              res.end(JSON.stringify({ refusedByHost: true }));
              return;
            }
          }
          return route.handler(request, response);
        };
        return () => {};
      },
    },
    effect(fn: Effect) { fn(); },
    inject(deps: string[], fn: typeof onServices) {
      if (deps.includes('modelController')) {
        assert.ok(deps.includes('llm') && deps.includes('sessionController'));
        onModels = fn;
        return;
      }
      for (const name of ['workspaceRegistry', 'sessionController', 'sessionPersistence']) assert.ok(deps.includes(name));
      onServices = fn;
    },
  });
  const enable = (supplied: Body = services) => onServices({
    ...supplied,
    effect(fn: Effect) { disposeServices = fn(); },
  });
  const enableModels = (supplied: Body) => onModels({
    ...supplied,
    effect(fn: Effect) { disposeModels = fn(); },
  });
  const call = async (body: Body, address = '127.0.0.1', token = discovery().token, method = 'POST') => {
    let status = 0;
    let data = '';
    await handler({
      socket: { remoteAddress: address }, method,
      headers: { 'x-aiomne-token': token, 'x-forwarded-for': '127.0.0.1' },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); },
    }, {
      writeHead(code: number) { status = code; },
      end(json: string) { data = json; },
    });
    return { status, body: JSON.parse(data) };
  };
  return { call, enable, disable: () => disposeServices(), enableModels, disableModels: () => disposeModels(),
    services, agent, calls, header };
}

const key = JSON.stringify(['route', 'same']);
const setModel = { mode: 'setModel', sessionId: attach.sessionId, model: key, effort: 'custom-level' };
function modelFixture() {
  const base = fixture(true);
  const { calls, agent, enableModels } = base;
  const model = { id: 'same', name: 'Demo', description: 'private', reasoning: {
    defaultEffort: 'custom-level', efforts: [{ id: 'custom-level', name: 'Strong', description: 'private' }],
  } };
  const catalog = {
    default: { provider: 'route', model: 'same' }, failures: [{ message: 'private' }],
    groups: [{ id: 'other', name: 'Other', models: [{ id: 'same', name: 'Demo' }] },
      { id: 'route', name: 'Service', models: [model] }],
  };
  let current: Body | undefined;
  const live = {
    ...agent,
    model: {
      select(choice: Body) { calls.push(['select', choice]); current = choice; },
      current(): Body | undefined { calls.push(['current', null]); return current; },
    },
  };
  const services = {
    modelController: { async catalog() { calls.push(['catalog', null]); return catalog; } },
    llm: { async resolveCallConfig(choice: Body) { calls.push(['resolve', choice]); return { auth: 'private' }; } },
    sessionController: {
      async resolveAgent(id: string): Promise<Body> { calls.push(['resolveAgent', id]); return { agent: live }; },
      selectModel() { calls.push(['global', null]); assert.fail('global preference write'); },
    },
  };
  enableModels(services);
  return { ...base, modelServices: services, catalog, live };
}

test('model discovery follows optional services independently and exports only safe live catalog fields', async () => {
  const { enable, disable, disableModels, enableModels, call, modelServices, calls } = modelFixture();
  assert.equal(discovery().modelApi, 1);
  assert.equal(discovery().workspaceApi, undefined);
  assert.equal((await call({ mode: 'models' }, '::1', 'invalid')).status, 403);
  assert.equal((await call(setModel, '192.0.2.1')).status, 403);
  assert.deepEqual(calls, []);
  assert.deepEqual(await call({ mode: 'models' }), { status: 200, body: { ok: true, models: [
    { id: JSON.stringify(['other', 'same']), name: 'Other · Demo', efforts: [] },
    { id: key, name: 'Service · Demo', efforts: ['custom-level'], effortNames: { 'custom-level': 'Strong' },
      defaultEffort: 'custom-level', isDefault: true },
  ] } });
  assert.deepEqual(calls, [['catalog', null]]);
  enable();
  assert.equal(discovery().modelApi, 1);
  disableModels();
  assert.equal(discovery().modelApi, undefined);
  assert.equal(discovery().workspaceApi, 1);
  assert.equal((await call(setModel)).status, 503);
  assert.equal((await call({ ...create, model: key })).status, 503);
  enableModels({ ...modelServices, llm: {} });
  assert.equal(discovery().modelApi, undefined);
  disableModels();
  enableModels(modelServices);
  disable();
  assert.equal(discovery().modelApi, 1);
  assert.equal(discovery().workspaceApi, undefined);
  assert.deepEqual(calls, [['catalog', null]]);
});

test('DSH model selection uses the target session agent only, verifies the exact route and rechecks stale choices', async () => {
  const { call, calls, catalog, live, modelServices } = modelFixture();
  const choice = { provider: 'route', model: 'same', reasoningEffort: setModel.effort };
  assert.deepEqual(await call(setModel), { status: 200, body: {
    ok: true, sessionId: setModel.sessionId, model: key, effort: setModel.effort,
  } });
  assert.deepEqual(calls, [['catalog', null], ['resolve', choice], ['resolveAgent', attach.sessionId],
    ['select', choice], ['current', null]]);
  calls.length = 0;
  live.model.current = () => ({ ...choice, provider: 'other' });
  assert.equal((await call(setModel)).status, 409);
  modelServices.sessionController.resolveAgent = async () => ({ error: new Error('private') });
  const failure = await call(setModel);
  assert.equal(failure.status, 409);
  assert.doesNotMatch(JSON.stringify(failure), /private/);
  catalog.groups.pop();
  assert.equal((await call(setModel)).status, 400);
  assert.equal(calls.filter(([kind]) => kind === 'select').length, 1);
});

test('invalid or unavailable DSH model choices cannot create workspaces, send messages or change a default', async () => {
  const { enable, call, calls, modelServices } = modelFixture();
  enable();
  for (const request of [
    { mode: 'models', sessionId: 'old' }, { ...setModel, sessionId: '../file' }, { ...setModel, text: 'skip' },
    { ...setModel, effort: 'future' }, { ...setModel, model: JSON.stringify(['other', 'same']) },
    { ...setModel, model: ['route', 'same'] }, { ...setModel, approvalPolicy: 'never' },
    { ...create, effort: 'future' }, { ...create, model: 'missing' }, { ...create, model: key, effort: null },
    { mode: 'queue', model: key, text: 'skip', sessionId: 'old' }, { ...attach, model: key },
  ]) assert.equal((await call(request)).status, 400);
  assert.ok(calls.every(([name]) => name === 'catalog'));
  modelServices.llm.resolveCallConfig = async () => { throw new Error('private'); };
  const rejected = await call({ ...create, model: key });
  assert.equal(rejected.status, 422);
  assert.doesNotMatch(JSON.stringify(rejected), /private/);
  assert.ok(calls.every(([name]) => name === 'catalog'));
});

test('create checks the model first, applies before followup and keeps partial creations without retrying', async () => {
  const { enable, call, calls, live } = modelFixture();
  enable();
  const request = { ...create, model: key };
  assert.deepEqual(await call(request), {
    status: 200, body: { ok: true, model: key, sessionId: 'session-native', delivered: true },
  });
  assert.deepEqual(calls.map(([kind]) => kind), ['catalog', 'resolve', 'workspace', 'create',
    'resolveAgent', 'select', 'current', 'followup']);
  assert.deepEqual(calls[4], ['resolveAgent', 'session-native']);
  assert.deepEqual(calls[5], ['select', { provider: 'route', model: 'same' }]);
  calls.length = 0;
  const blank = await call({ ...request, text: '', effort: setModel.effort });
  assert.equal(blank.body.delivered, false);
  assert.equal(blank.body.effort, setModel.effort);
  assert.equal(calls.at(-1)?.[0], 'current');
  calls.length = 0;
  live.model.current = () => undefined;
  const partial = await call(request);
  assert.equal(partial.status, 502);
  assert.equal(partial.body.sessionId, 'session-native');
  assert.equal(partial.body.delivered, false);
  assert.deepEqual(calls.map(([kind]) => kind), ['catalog', 'resolve', 'workspace', 'create', 'resolveAgent', 'select']);
});

test('the native persistence barrier must confirm the exact session before reading back or delivering', async () => {
  const { enable, call, calls, live, enableModels, disableModels, modelServices } = modelFixture();
  enable();
  disableModels();
  const session = { id: 'session-native' };
  Object.assign(live, { session });
  let result: boolean | undefined = true;
  const sessions = {
    async flush(target: unknown) {
      calls.push(['flush', target]);
      if (result === undefined) throw new Error('private persistence failure');
      return result;
    },
  };
  enableModels({ ...modelServices, get: (name: string) => name === 'sessions' ? sessions : undefined });
  assert.equal((await call({ ...create, model: key })).status, 200);
  assert.deepEqual(calls.slice(-4).map(([name]) => name), ['select', 'flush', 'current', 'followup']);
  assert.equal(calls.at(-3)?.[1], session);
  calls.length = 0;
  result = false;
  const partial = await call({ ...create, model: key });
  assert.equal(partial.status, 502);
  assert.equal(partial.body.sessionId, session.id);
  assert.equal(partial.body.delivered, false);
  assert.deepEqual(calls.map(([name]) => name), ['catalog', 'resolve', 'workspace', 'create', 'resolveAgent', 'select', 'flush']);
  calls.length = 0;
  result = undefined;
  const failed = await call({ ...setModel, sessionId: session.id });
  assert.equal(failed.status, 409);
  assert.doesNotMatch(JSON.stringify(failed), /private/);
  assert.deepEqual(calls.map(([name]) => name), ['catalog', 'resolve', 'resolveAgent', 'select', 'flush']);
  calls.length = 0;
  assert.equal((await call(setModel)).status, 409);
  assert.deepEqual(calls.map(([name]) => name), ['catalog', 'resolve', 'resolveAgent']);
});

test('workspace support follows host services while the original prompt bridge stays available', async () => {
  const { call, enable, disable, services, calls } = fixture();
  assert.equal(discovery().workspaceApi, undefined);
  assert.equal((await call(create)).status, 503);
  assert.equal((await call(attach)).status, 503);
  enable({ ...services, sessionPersistence: undefined });
  assert.equal(discovery().workspaceApi, undefined);
  disable();
  enable();
  assert.equal(discovery().workspaceApi, 1);
  disable();
  assert.equal(discovery().workspaceApi, undefined);
  assert.deepEqual(calls, []);
  for (const mode of [undefined, 'queue', 'steer']) {
    const response = await call({ mode, sessionId: 'old', text: 'ok' });
    assert.equal(response.status, 200);
    assert.equal(response.body.delivered, true);
    assert.equal(calls.at(-1)?.[0], mode === 'steer' ? 'steer' : 'followup');
  }
});

test('only authenticated loopback POSTs can touch the desktop services', async () => {
  const { call, enable, calls } = fixture();
  enable();
  assert.equal((await call(create, '203.0.113.1')).status, 403);
  assert.equal((await call(attach, '::ffff:192.0.2.4')).status, 403);
  assert.equal((await call(create, '::1', 'wrong-token')).status, 401);
  assert.equal((await call(create, '127.0.0.1', discovery().token, 'GET')).status, 405);
  assert.deepEqual(calls, []);
});

test('DSH 0.3 admits only authenticated local bridge requests without a browser session', async () => {
  const { call, enable, calls } = fixture(true);
  enable();
  const prompt = { sessionId: 'session-existing', text: 'fixture' };
  assert.equal((await call(prompt)).status, 200);
  assert.deepEqual(calls.map(([name]) => name), ['get', 'followup']);
  calls.length = 0;
  for (const rejected of [
    await call(prompt, '203.0.113.1'),
    await call(prompt, '::1', 'invalid'),
    await call(create, '127.0.0.1', ''),
    await call(attach, '::ffff:127.0.0.1', discovery().token, 'GET'),
  ]) assert.deepEqual(rejected, { status: 403, body: { refusedByHost: true } });
  assert.deepEqual(calls, []);
  assert.equal((await call(create, '::1')).status, 200);
  assert.equal((await call(attach, '::ffff:127.0.0.1')).status, 200);
});

test('desktop creation uses the workspace controller placement and delivers exactly one complete user message', async () => {
  const { call, enable, calls } = fixture();
  enable();
  assert.deepEqual(await call(create, '::1'), {
    status: 200, body: { ok: true, sessionId: 'session-native', delivered: true },
  });
  assert.deepEqual(calls.slice(0, 3), [
    ['workspace', canonical], ['create', { workspaceId: 'workspace-one' }], ['get', 'session-native'],
  ]);
  assert.equal(calls.length, 4);
  const [kind, value] = calls[3]!;
  assert.equal(kind, 'followup');
  const message = value as Body;
  assert.match(String(message.id), /^[\da-f-]{36}$/i);
  assert.deepEqual(message, {
    id: message.id, role: 'user', content: [{ type: 'text', text: create.text }], source: { kind: 'user' },
  });
  calls.length = 0;
  assert.deepEqual(await call({ ...create, text: '' }), {
    status: 200, body: { ok: true, sessionId: 'session-native', delivered: false },
  });
  assert.deepEqual(calls.map(([k]) => k), ['workspace', 'create']);
});

test('partial creation errors retain the session id without a second create, resume or delivery attempt', async () => {
  const { call, enable, services, agent, calls } = fixture();
  enable();
  agent.followup = async message => {
    calls.push(['followup', message]);
    throw new Error('private error');
  };
  const result = await call(create);
  assert.equal(result.status, 502);
  assert.equal(result.body.ok, false);
  assert.equal(result.body.sessionId, 'session-native');
  assert.equal(result.body.delivered, false);
  assert.doesNotMatch(result.body.error, /private error/);
  assert.deepEqual(calls.map(([k]) => k), ['workspace', 'create', 'get', 'followup']);
  calls.length = 0;
  services.sessionController.create = async args => {
    calls.push(['create', args]);
    throw Object.assign(new Error('failed to attach'), {
      code: 'session/workspace-attach-failed', details: { sessionId: 'session-partial' },
    });
  };
  const partial = await call(create);
  assert.equal(partial.status, 502);
  assert.equal(partial.body.sessionId, 'session-partial');
  assert.deepEqual(calls.map(([k]) => k), ['workspace', 'create']);
});

test('attaching checks persisted cwd before registering the exact session and never prompts it', async () => {
  const { call, enable, calls, header } = fixture();
  enable();
  assert.equal((await call({ ...attach, sessionId: 'not-found' })).status, 404);
  assert.equal((await call({ ...attach, cwd: home })).status, 409);
  header.origin = 'subagent';
  assert.equal((await call(attach)).status, 409);
  assert.deepEqual(calls.map(([k]) => k), ['list', 'list', 'list']);
  delete header.origin;
  calls.length = 0;
  assert.deepEqual(await call(attach, '::ffff:127.0.0.1'), {
    status: 200, body: { ok: true, sessionId: attach.sessionId, attached: true },
  });
  assert.deepEqual(calls, [['list', null], ['workspace', canonical], ['attach', attach.sessionId]]);
});

test('invalid workspace bodies and unknown modes cannot fall through to ordinary prompt handling', async () => {
  const { call, enable, calls } = fixture();
  enable();
  for (const body of [
    { ...create, cwd: 'relative' }, { ...create, cwd: path.join(home, 'missing') },
    { ...create, cwd: path.join(home, '.aiomne', 'dsh-bridge.json') }, { ...create, text: null },
    { ...create, sessionId: 'old' }, { ...create, attachments: [{}] }, { ...attach, text: 'do not send' },
    { ...attach, sessionId: '' }, { ...attach, mode: 'typo', text: 'do not send' },
  ]) assert.equal((await call(body)).status, 400);
  assert.deepEqual(calls, []);
});
