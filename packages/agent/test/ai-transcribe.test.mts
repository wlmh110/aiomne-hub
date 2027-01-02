// node --import tsx --test packages/agent/test/ai-transcribe.test.mts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { opNeedsWrite } from '@aiomne/protocol';
import { initE2e } from '../src/e2e.js';

const home = mkdtempSync(join(tmpdir(), 'aiomne-dictation-test-'));
after(() => rmSync(home, { recursive: true, force: true }));
process.env.CODEX_HOME = home;
process.env.AIOMNE_CODEX_BIN = process.execPath;
process.env.AIOMNE_CODEX_DISABLE = process.env.AIOMNE_CODEX_APP_SERVER_DISABLE = '1';
const { handleOp } = await import('../src/ops.js');
const { transcribe, codexSpeechAvailable, macDictationProxy } = await import('../src/ai/transcribe.js');
process.env.AIOMNE_CODEX_DISABLE = '0';
const login = { auth_mode: 'chatgpt', tokens: { access_token: 'test-login', account_id: 'test-id' } };
function setLogin(data: unknown = login) {
  writeFileSync(join(home, 'auth.json'), JSON.stringify(data));
}
const silence = (bytes = 32000) => ({ pcmBase64: Buffer.alloc(bytes).toString('base64') });
const audio = Buffer.alloc(32000, 13);
const args = { pcmBase64: audio.toString('base64') };
const call = (mode: 'plan' | 'edit', op = 'ai.codexDictation') => handleOp({
  type: 'cmd', to: 'agent', id: 'test', op, args,
}, { mode, metrics: null as never, ptys: null as never, logs: null as never, watchers: null as never });

test('macOS uses only the current loopback HTTPS proxy and honors exclusions for the dictation host', () => {
  const settings = `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
    2 : ignored.example
  }
  HTTPEnable : 1
  HTTPProxy : 192.0.2.1
  HTTPPort : 8888
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
  __SCOPED__ : <dictionary> {
    en0 : <dictionary> {
      HTTPSEnable : 1
      HTTPSPort : 1000
      HTTPSProxy : localhost
    }
  }
}`;
  assert.equal(macDictationProxy(settings), 'http://127.0.0.1:7890');
  assert.equal(macDictationProxy(settings.replace('127.0.0.1', '::1')), 'http://[::1]:7890');
  assert.equal(macDictationProxy(settings.replace('127.0.0.1', 'localhost')), 'http://localhost:7890');
  for (const pattern of ['chatgpt.com', 'ChatGPT.COM', '*.com', '*']) {
    assert.equal(macDictationProxy(settings.replace('ignored.example', pattern)), undefined);
  }
  for (const bad of ['192.0.2.1', 'https://localhost', '127.0.0.1@other.test', 'localhost.example',
    'localhost/redirect', 'user@localhost', '127.0.0.1:8000']) {
    assert.equal(macDictationProxy(settings.replace('127.0.0.1', bad)), undefined);
  }
  for (const bad of ['0', '-1', '65536', '80/text', '1.5']) {
    assert.equal(macDictationProxy(settings.replace('7890', bad)), undefined);
  }
  assert.equal(macDictationProxy(settings.replace('HTTPSEnable : 1', 'HTTPSEnable : 0')), undefined);
  assert.equal(macDictationProxy(settings.replace('HTTPSEnable : 1', 'ProxyAutoConfigEnable : 1')), undefined);
  assert.equal(macDictationProxy(settings.replace('HTTPEnable', 'ProxyAutoDiscoveryEnable')), undefined);
  assert.equal(macDictationProxy(''), undefined);
});

test('dictation requires write permission and encrypted transport, both former operations are gone', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ text: 'unexpected' }));
  assert.ok(opNeedsWrite('ai.codexDictation'));
  for (const op of ['ai.transcribe', 'ai.codexTranscribe']) {
    await assert.rejects(call('edit', op), { code: 'UNKNOWN_OP' });
  }
  await assert.rejects(call('edit'), { code: 'MODE_DENIED' });
  await initE2e('local-dictation-test');
  t.after(() => initE2e());
  await assert.rejects(call('plan'), { code: 'MODE_DENIED' });
  assert.equal(request.mock.callCount(), 0);
});

test('capability is local, requires an enabled Codex with ChatGPT login and respects logout', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ text: 'unexpected' }));
  assert.equal(await codexSpeechAvailable(), false);
  setLogin();
  assert.equal(await codexSpeechAvailable(), true);
  process.env.AIOMNE_CODEX_DISABLE = '1';
  assert.equal(await codexSpeechAvailable(), false);
  await assert.rejects(transcribe(args), { code: 'UNSUPPORTED' });
  process.env.AIOMNE_CODEX_DISABLE = '0';
  for (const bad of [{}, { OPENAI_API_KEY: 'fake' }, { ...login, auth_mode: 'apikey' },
    { tokens: { access_token: 'incomplete' } }, { tokens: { account_id: 'incomplete' } }]) {
    setLogin(bad);
    assert.equal(await codexSpeechAvailable(), false);
    await assert.rejects(transcribe(args), { code: 'UNSUPPORTED' });
  }
  assert.equal(request.mock.callCount(), 0);
});

test('invalid, ambiguous, unaligned, oversized and user-directed audio is rejected locally', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ text: 'unexpected' }));
  setLogin();
  for (const bad of [{}, { pcmBase64: 7 }, { pcmBase64: '' }, silence(7998), silence(8001), silence(2880002),
    { pcmBase64: ' ' + silence().pcmBase64 }, { pcmBase64: silence().pcmBase64.replace(/=+$/, '') },
    { ...args, path: 'ignored' }, { ...args, model: 'ignored' }, { ...args, url: 'ignored' }]) {
    await assert.rejects(transcribe(bad), { code: 'BAD_REQUEST' });
  }
  for (const bytes of [8000, 2880000]) {
    await assert.rejects(transcribe(silence(bytes), AbortSignal.abort()), { code: 'TIMEOUT' });
    assert.deepEqual(await transcribe(silence(bytes)), { text: '' });
  }
  assert.equal(request.mock.callCount(), 0);
});

test('one native dictation POST with only the WAV file returns draft text, never a model or conversation turn', async t => {
  setLogin();
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ text: '  按照计划。 ', extra: 'private' }));
  await initE2e('local-dictation-test');
  t.after(() => initE2e());
  assert.deepEqual(await call('edit'), { text: '按照计划。' });
  assert.equal(request.mock.callCount(), 1);
  const [url, init] = request.mock.calls[0].arguments;
  assert.equal(url, 'https://chatgpt.com/backend-api/transcribe');
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.Authorization, 'Bearer test-login');
  assert.equal(init.headers['ChatGPT-Account-Id'], 'test-id');
  assert.deepEqual([...init.body.keys()], ['file']);
  const file = init.body.get('file');
  assert.equal(file.name, 'audio.wav');
  assert.equal(file.type, 'audio/wav');
  const wav = Buffer.from(await file.arrayBuffer());
  assert.equal(wav.toString('ascii',0,4), 'RIFF');
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.readUInt32LE(40), audio.length);
  assert.deepEqual(wav.subarray(44), audio);
});

test('only one dictation runs and cancellation suppresses a late result and releases it', async t => {
  setLogin();
  const started = Promise.withResolvers<AbortSignal>();
  const result = Promise.withResolvers<Response>();
  t.mock.method(globalThis, 'fetch', (_url, init) => {
    started.resolve(init.signal);
    return result.promise;
  });
  const controller = new AbortController();
  const first = transcribe(args, controller.signal);
  const stop = await started.promise;
  await assert.rejects(transcribe(args), { code: 'BUSY' });
  controller.abort();
  assert.equal(stop.aborted, true);
  result.resolve(Response.json({ text: 'late' }));
  await assert.rejects(first, { code: 'TIMEOUT' });
  assert.deepEqual(await transcribe(silence()), { text: '' });
});

test('failed, malformed and oversized responses do not leak private details or retry', async t => {
  setLogin();
  const cases = [
    ...[401, 403, 429, 500].map(status => [() => new Response('private', { status }),
      status === 429 ? 'BUSY' : status === 500 ? 'INTERNAL' : 'UNSUPPORTED'] as const),
    [() => { throw Error('private'); }, 'INTERNAL'],
    [() => new Response('private'), 'INTERNAL'],
    [() => Response.json({ text: ['private'] }), 'INTERNAL'],
    [() => Response.json({ text: 'private' }, { headers: { 'content-length': '65537' } }), 'INTERNAL'],
    [() => Response.json({ text: 'private'.repeat(10000) }), 'INTERNAL'],
  ] as const;
  for (const [response, code] of cases) {
    const request = t.mock.method(globalThis, 'fetch', response);
    await assert.rejects(transcribe(args), e => e.code === code && !/private|test-login|test-id/.test(e.message));
    assert.equal(request.mock.callCount(), 1);
    request.mock.restore();
  }
});

test('service errors distinguish transport and account problems without returning private error text', async t => {
  setLogin();
  const failed = (code: string) => () => {
    throw new Error('private request', { cause: Object.assign(new Error('private network'), { code }) });
  };
  for (const [run, code, reason] of [
    [failed('UND_ERR_CONNECT_TIMEOUT'), 'TIMEOUT', /连接.*超时/],
    [failed('ENOTFOUND'), 'INTERNAL', /解析/],
    [failed('ECONNRESET'), 'INTERNAL', /无法连接/],
    [() => new Response('private body', { status: 401 }), 'UNSUPPORTED', /登录/],
    [() => new Response('private body', { status: 403 }), 'UNSUPPORTED', /权限/],
    [() => new Response('private body', { status: 429 }), 'BUSY', /请求过多/],
    [() => new Response('private body', { status: 502 }), 'INTERNAL', /HTTP 502/],
    [() => new Response('private body'), 'INTERNAL', /无法读取/],
  ] as const) {
    const request = t.mock.method(globalThis, 'fetch', run);
    await assert.rejects(transcribe(args), (e: Error & { code?: string }) =>
      e.code === code && reason.test(e.message) && !/private|test-login|test-id/.test(e.message));
    assert.equal(request.mock.callCount(), 1);
    request.mock.restore();
  }
});
