import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ProxyAgent } from 'undici';
import { AgentError } from '../errors.js';
import { CodexCliResolver } from './control.js';

// Codex backend-client's transcribe_audio. Keep the origin fixed, even for
// installations that route model requests through another provider.
const endpoint = 'https://chatgpt.com/backend-api/transcribe';
const maxBytes = 90 * 16000 * 2;
const maxResponse = 64 * 1024;
const cli = new CodexCliResolver();
const failed = () => new AgentError('INTERNAL', 'Codex 听写暂时不可用，请稍后重试。', true);
const unsupported = () => new AgentError('UNSUPPORTED', '请在这台电脑上用 ChatGPT 登录 Codex 后重试听写。');
const cancelled = () => new AgentError('TIMEOUT', 'Codex 听写已取消或超时。');
let busy = false;

function decode(args: Record<string, unknown>): Buffer {
  const raw = args.pcmBase64;
  const invalid = () => new AgentError('BAD_REQUEST', '需要 0.25 到 90 秒的单声道 16 kHz PCM 录音。');
  if (Object.keys(args).length !== 1 || typeof raw !== 'string' || !raw || raw.length > maxBytes / 3 * 4) throw invalid();
  const bytes = Buffer.from(raw, 'base64');
  // Node's base64 decoder also accepts whitespace, invalid padding and URL-safe input.
  if (bytes.length < 8000 || bytes.length > maxBytes || bytes.length % 2 || bytes.toString('base64') !== raw) throw invalid();
  return bytes;
}

function wave(pcm: Buffer): Uint8Array<ArrayBuffer> {
  const wav = Buffer.alloc(44 + pcm.length);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(pcm.length + 36, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(pcm.length, 40);
  pcm.copy(wav, 44);
  return new Uint8Array(wav);
}

// Only read the current Codex file login. Never cache, refresh, log or forward
// credentials to the Hub or client. A key-only login cannot enable dictation.
async function login() {
  if (process.env.AIOMNE_CODEX_DISABLE === '1' || !await cli.resolveAsync()) return;
  const home = process.env.CODEX_HOME || join(homedir(), '.codex');
  const auth = JSON.parse(await readFile(join(home, 'auth.json'), 'utf8'));
  if (auth?.auth_mode != null && auth.auth_mode !== 'chatgpt') return;
  const { access_token: token, account_id: account } = auth?.tokens ?? {};
  if (typeof token !== 'string' || !token.trim() || typeof account !== 'string' || !account.trim()) return;
  return { token, account };
}

export async function codexSpeechAvailable(): Promise<boolean> {
  return Boolean(await login().catch(() => undefined));
}

// Node fetch does not use Windows' system proxy. Allow the local HTTP
// CONNECT proxy when configured, retaining end-to-end TLS to chatgpt.com.
async function systemProxy(signal: AbortSignal) {
  if (process.platform !== 'win32') return;
  const script = "$u=[uri]'" + endpoint + "'; $p=[Net.WebRequest]::GetSystemWebProxy().GetProxy($u); " +
    "if ($p.IsLoopback -and $p.Scheme -eq 'http'){ $p.GetLeftPart([UriPartial]::Authority) }";
  const result = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', windowsHide: true, timeout: 3000, maxBuffer: 1024, signal }).catch(() => undefined);
  const address = result?.stdout.trim();
  if (!address) return;
  const proxy = new URL(address);
  if (proxy.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(proxy.hostname) &&
      !proxy.username && !proxy.password) return new ProxyAgent(proxy.origin);
}

async function readText(response: Response): Promise<string> {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxResponse) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403) throw unsupported();
    if (response.status === 429) throw new AgentError('BUSY', 'Codex 听写请求过多，请稍后重试。', true);
    throw failed();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > maxResponse) {
      await reader.cancel().catch(() => {});
      throw failed();
    }
    chunks.push(value);
  }
  const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (typeof result?.text !== 'string') throw failed();
  return result.text.trim();
}

export async function transcribe(args: Record<string, unknown>, signal?: AbortSignal): Promise<{ text: string }> {
  if (busy) throw new AgentError('BUSY', 'Codex 正在听写另一段语音，请稍后重试。', true);
  const pcm = decode(args);
  if (signal?.aborted) throw cancelled();
  if (!pcm.some(byte => byte !== 0)) return { text: '' };
  const deadline = AbortSignal.timeout(40000);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let dispatcher: ProxyAgent | undefined;
  busy = true;
  try {
    const session = await login().catch(() => undefined);
    if (!session) throw unsupported();
    stop.throwIfAborted();
    dispatcher = await systemProxy(stop);
    stop.throwIfAborted();
    const body = new FormData();
    body.set('file', new Blob([wave(pcm)], { type: 'audio/wav' }), 'audio.wav');
    const init: RequestInit & { dispatcher?: ProxyAgent } = {
      dispatcher, method: 'POST', redirect: 'error', body, signal: stop,
      headers: {
        Authorization: 'Bearer ' + session.token,
        'ChatGPT-Account-Id': session.account,
        'User-Agent': 'aiomne-codex-dictation',
      },
    };
    const text = await readText(await fetch(endpoint, init));
    stop.throwIfAborted();
    return { text };
  } catch (error) {
    if (stop.aborted) throw cancelled();
    if (error instanceof AgentError) throw error;
    throw failed();
  } finally {
    busy = false;
    await dispatcher?.destroy().catch(() => {});
  }
}
