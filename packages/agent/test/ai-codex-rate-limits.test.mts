// node --import tsx --test packages/agent/test/ai-codex-rate-limits.test.mts
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';

process.env.AIOMNE_CODEX_DISABLE = '1';
process.env.AIOMNE_CODEX_APP_SERVER_DISABLE = '1';
const { createCodexAdapter } = await import('../src/ai/codex.js');
const { CodexAppServerError } = await import('../src/ai/codex-appserver.js');
const now = Date.UTC(2026, 11, 31, 1, 22);
const reset = now + 86_400_000;
const primary = { usedPercent: 9, windowDurationMins: 10080, resetsAt: reset / 1000 };
const sample = (usedPercent = 9) => ({ rateLimits: { primary: { ...primary, usedPercent } } });
const method = 'account/rateLimits/read';

function fixture(t: TestContext, ...replies: unknown[]) {
  t.mock.timers.enable({ apis: ['Date'], now });
  const adapter = createCodexAdapter();
  const calls: unknown[][] = [];
  adapter['appServerState'] = 'ready';
  adapter['appServer'] = {
    ready: true, dispose() {},
    async request(name: string, params: unknown, timeout: number) {
      calls.push([name, params, timeout]);
      const result = replies.shift();
      if (result instanceof Error) throw result;
      return result;
    },
  } as any;
  t.after(() => adapter.dispose());
  return { calls, adapter, read: (refresh = false) => adapter.readRateLimits(refresh) };
}

test('quota reads need no session and expose only the current account windows, once per limit', async t => {
  const secondary = { usedPercent: 2.5, windowDurationMins: 300, resetsAt: reset };
  const record = { primary, secondary, limitId: 'codex', planType: 'private', credits: { balance: 'private' } };
  const { calls, read, adapter } = fixture(t, {
    rateLimits: { ...record, primary: { ...primary, usedPercent: 99 } },
    rateLimitsByLimitId: { codex: record, codex_spark: { primary: secondary, limitId: null } },
    accountId: 'private', rateLimitUpsell: { title: 'private' },
  });
  const all = await Promise.all([read(), read(true), read()]);
  const long = { usedPercent: 9, windowMinutes: 10080, resetsAt: reset };
  const short = { usedPercent: 2.5, windowMinutes: 300, resetsAt: reset };
  for (const rows of all) assert.deepEqual(rows, [
    { limitId: 'codex', updatedAt: now, windows: [long, short] },
    { limitId: 'codex_spark', updatedAt: now, windows: [short] },
  ]);
  assert.deepEqual(calls, [[method, { excludeResetCreditDetails: true }, 15_000]]);
  assert.equal(adapter['appServerResumed'].size, 0);
  assert.equal(adapter['states'].size, 0);
});

test('legacy no-param read retries only on invalid parameters and keeps the sample time on cache hits', async t => {
  const { calls, read } = fixture(t, new CodexAppServerError('old client', { code: -32602 }),
    sample(0), sample(9), sample(13));
  assert.equal((await read())[0]?.limitId, 'codex');
  t.mock.timers.tick(4_999);
  assert.equal((await read(true))[0]?.updatedAt, now);
  t.mock.timers.tick(1);
  assert.equal((await read(true))[0]?.windows[0]?.usedPercent, 9);
  t.mock.timers.tick(44_999);
  assert.equal((await read())[0]?.updatedAt, now + 5_000);
  t.mock.timers.tick(1);
  assert.equal((await read())[0]?.windows[0]?.usedPercent, 13);
  assert.deepEqual(calls.map(c => c[1]), [{ excludeResetCreditDetails: true }, undefined, undefined, undefined]);
});

test('invalid, expired, or absent limits cannot turn into 100% remaining', async t => {
  const { read } = fixture(t, {
    rateLimitsByLimitId: {
      invalid: { primary: { ...primary, usedPercent: -1 }, secondary: { ...primary, usedPercent: 110 } },
      empty: { primary: null, secondary: { ...primary, windowDurationMins: 0 } },
      'private@example.com': { primary },
      old: { primary: { ...primary, resetsAt: now / 1000 } },
    },
    rateLimits: { primary: null, secondary: null },
  }, { rateLimits: { primary: { ...primary, resetsAt: now + 10000 } } }, sample(20));
  assert.deepEqual(await read(), []);
  t.mock.timers.tick(8000);
  assert.equal((await read(true))[0]?.windows[0]?.usedPercent, 9);
  t.mock.timers.tick(2000);
  assert.equal((await read())[0]?.windows[0]?.usedPercent, 20);
});

test('failed refresh cannot serve the older success or forward upstream diagnostics', async t => {
  const { read, calls } = fixture(t, sample(0), new Error('private@example.com'),
    new CodexAppServerError('private', { timeout: true }),
    new CodexAppServerError('private', { code: -32601 }), sample(7));
  assert.equal((await read())[0]?.windows[0]?.usedPercent, 0);
  t.mock.timers.tick(6000);
  await assert.rejects(read(true), (error: any) => error.code === 'INTERNAL' && !String(error).includes('private'));
  await assert.rejects(read(), { code: 'INTERNAL' });
  t.mock.timers.tick(10_000);
  await assert.rejects(read(), { code: 'TIMEOUT' });
  t.mock.timers.tick(10_000);
  await assert.rejects(read(), { code: 'UNSUPPORTED' });
  t.mock.timers.tick(20_000);
  await assert.rejects(read(true), { code: 'UNSUPPORTED' });
  assert.equal(calls.length, 4);
  t.mock.timers.tick(40_000);
  assert.equal((await read())[0]?.windows[0]?.usedPercent, 7);
});

test('missing runtimes have a negative cache, including across dashboard refreshes', async t => {
  const { adapter, read, calls } = fixture(t);
  let probes = 0;
  adapter['ensureAppServer'] = async () => { probes++; return null; };
  for (const refresh of [false, false, true]) {
    await assert.rejects(read(refresh), { code: 'UNSUPPORTED' });
    t.mock.timers.tick(20_000);
  }
  assert.equal(probes, 1);
  await assert.rejects(read(), { code: 'UNSUPPORTED' });
  assert.equal(probes, 2);
  assert.equal(calls.length, 0);
});

test('a cold-start account notification retries once and caches only the new account', async t => {
  const first = Promise.withResolvers<unknown>();
  const { adapter, read, calls } = fixture(t, first.promise, sample(35));
  const pending = Promise.all([read(), read(true)]);
  await setImmediate();
  adapter['handleAppServerNotification']('account/updated', {});
  first.resolve(sample(99));
  for (const rows of await pending) assert.equal(rows[0]?.windows[0]?.usedPercent, 35);
  assert.equal((await read())[0]?.windows[0]?.usedPercent, 35);
  assert.equal(calls.length, 2);
});

test('a second account change during the retry cannot loop or return the first account', async t => {
  const first = Promise.withResolvers<unknown>(), next = Promise.withResolvers<unknown>();
  const { adapter, read, calls } = fixture(t, first.promise, next.promise);
  const pending = read();
  await setImmediate();
  adapter['handleAppServerNotification']('account/updated', {});
  first.resolve(sample(1));
  await setImmediate();
  adapter['handleAppServerNotification']('account/updated', {});
  next.resolve(sample(2));
  await assert.rejects(pending, { code: 'BUSY' });
  assert.equal(calls.length, 2);
});

test('account changes invalidate cached and in-flight responses', async t => {
  const slow = Promise.withResolvers<unknown>();
  const { adapter, read } = fixture(t, sample(4), slow.promise, sample(18));
  assert.equal((await read())[0]?.windows[0]?.usedPercent, 4);
  adapter['handleAppServerNotification']('account/updated', { reason: 'workspaceRoutingReady' });
  assert.equal((await read())[0]?.windows[0]?.usedPercent, 4);
  adapter['handleAppServerNotification']('account/updated', {});
  const stale = read();
  await setImmediate();
  adapter['handleAppServerNotification']('account/login/completed', {});
  assert.equal((await read())[0]?.windows[0]?.usedPercent, 18);
  slow.resolve(sample(10));
  await assert.rejects(stale, { code: 'BUSY' });
  assert.equal((await read())[0]?.windows[0]?.usedPercent, 18);
});
