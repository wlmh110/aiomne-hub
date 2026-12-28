// node --import tsx --test packages/agent/test/ai-models.test.mts
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { CAPS, opNeedsWrite } from '@aiomne/protocol';

process.env.AIOMNE_CODEX_DISABLE = '1';
process.env.AIOMNE_CODEX_APP_SERVER_DISABLE = '1';
const { aiRegistry } = await import('../src/ai/index.js');
const { createCodexAdapter } = await import('../src/ai/codex.js');
const { CodexAppServerError } = await import('../src/ai/codex-appserver.js');
const { handleOp } = await import('../src/ops.js');

function request(args: Record<string, unknown> = { provider: 'codex' }) {
  return handleOp({ type: 'cmd', id: 'model-picker', to: 'agent', op: 'ai.models', args }, {
    mode: 'plan', metrics: null as never, logs: null as never, watchers: null as never, ptys: null as never,
  });
}

function fixture(t: TestContext, ...replies: unknown[]) {
  const adapter = createCodexAdapter();
  const calls: [string, unknown][] = [];
  adapter['appServerState'] = 'ready';
  adapter['appServer'] = {
    ready: true, dispose() {},
    async request(method: string, params: unknown) {
      calls.push([method, params]);
      const result = replies.shift();
      if (result instanceof Error) throw result;
      return result;
    },
  } as any;
  t.mock.method(aiRegistry, 'getAdapter', (provider: string) => provider === 'codex' ? adapter : undefined);
  t.after(() => adapter.dispose());
  return { calls, adapter };
}

test('ai.models is read-only and uses only model/list, with hidden rows excluded and real wire ids', async t => {
  assert.equal(CAPS.aiModels, 'ai.models');
  assert.equal(opNeedsWrite('ai.models'), false);
  const { calls, adapter } = fixture(t,
    { data: [
      { model: 'hidden', hidden: true, isDefault: true },
      { id: 'catalog-key', model: 'provider/actual', displayName: ' Display Label ', isDefault: true,
        supportedReasoningEfforts: ['low', { reasoningEffort: 'ultra' }, { reasoningEffort: 'persistent' }, 'low', 'invalid'],
        defaultReasoningEffort: 'low', description: 'omit this' },
      { model: 'not a model' }, null, {},
    ], nextCursor: 'opaque cursor' },
    { data: [{ model: 'provider/actual' }, { id: 'legacy' }], nextCursor: null },
    { data: [{ model: 'after-login' }] });
  const expected = { models: [
    { id: 'provider/actual', name: 'Display Label', isDefault: true, efforts: ['low', 'ultra', 'persistent'], defaultEffort: 'low' },
    { id: 'legacy', name: 'legacy' },
  ] };
  assert.deepEqual(await Promise.all([request(), request()]), [expected, expected]);
  assert.deepEqual(calls, [
    ['model/list', { limit: 100, includeHidden: false }],
    ['model/list', { limit: 100, includeHidden: false, cursor: 'opaque cursor' }],
  ]);
  assert.equal(adapter['appServerResumed'].size, 0);
  for (const effort of expected.models[0]!.efforts!) {
    assert.equal(adapter['validateEffort'](effort, 'ai.send'), effort);
  }
  assert.deepEqual(await request(), { models: [{ id: 'after-login', name: 'after-login' }] });
});

test('rejects malformed requests, unknown providers and unavailable runtimes', async t => {
  t.mock.method(aiRegistry, 'getAdapter', () => undefined);
  for (const args of [{}, { provider: ' ' }, { provider: 3 }, { provider: 'codex', includeHidden: true },
    { provider: 'codex', id: 'irrelevant' }, { provider: 'dsh', id: ' ' }, { provider: 'dsh', model: 'no' }]) {
    await assert.rejects(request(args), { code: 'BAD_REQUEST' });
  }
  for (const provider of ['dsh', 'claude', 'unknown', 'codex']) {
    await assert.rejects(request({ provider }), { code: 'UNSUPPORTED' });
  }
});

test('DSH catalog requests distinguish existing and new sessions without opening them', async t => {
  const rows = [{ id: JSON.stringify(['source', 'route']), name: 'Source · Route', efforts: [] }];
  const reads: unknown[] = [];
  t.mock.method(aiRegistry, 'getAdapter', (provider: string) => provider === 'dsh' ? {
    listModels(id?: string) { reads.push(id); return rows; },
  } : undefined);
  assert.deepEqual(await request({ provider: 'dsh' }), { models: rows });
  assert.deepEqual(await request({ provider: 'dsh', id: 'abc' }), { models: rows });
  assert.deepEqual(reads, [undefined, 'abc']);
});

test('invalid pages, cursor loops and RPC failures are bounded and can be retried', async t => {
  const page = { data: [{ model: 'partial' }], nextCursor: 'loop' };
  const { calls } = fixture(t, page, page, { data: [], nextCursor: 42 }, {},
    new CodexAppServerError('method not found', { code: -32601 }),
    new CodexAppServerError('timeout', { timeout: true }), { data: [] });
  for (const code of ['INTERNAL', 'INTERNAL', 'UNSUPPORTED', 'UNSUPPORTED', 'TIMEOUT']) {
    await assert.rejects(request(), { code });
  }
  assert.deepEqual(await request(), { models: [] });
  assert.equal(calls.length, 7);
  assert.ok(calls.every(([method]) => method === 'model/list'));
});
