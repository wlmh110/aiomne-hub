import { Transform, type TransformCallback, type Readable, type Writable } from 'node:stream';
import { DesktopApprovalBroker } from './codex-desktop-broker.js';
import { listenDesktopApprovals } from './codex-desktop-channel.js';

/** Only the bridged stdio server needs to drop a subscription immediately.
 * Do not change the user's persistent config or unrelated CLI invocations. */
export function desktopServerArgs(argv: string[]): string[] | undefined {
  let server = 0;
  // Global config flags may precede the subcommand. Never mistake the text of
  // an exec prompt, --config value or another CLI subcommand for app-server.
  for (; server < argv.length && argv[server] !== 'app-server'; server++) {
    const arg = argv[server]!;
    if (['-c', '--config', '--enable', '--disable', '-p', '--profile'].includes(arg)) server++;
    else if (!/^(?:-(?:c|p).+|--(?:config|enable|disable|profile)=.+)$/.test(arg)) return;
  }
  if (argv[server] !== 'app-server') return;
  let explicit = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (['--help', '-h', '--version', '-V', '--startup-oauth', '--print-startup-config', 'generate-json-schema',
      'generate-ts', 'daemon', 'proxy', '--'].includes(arg)) return;
    if (arg === '--listen') {
      if (argv[++i] !== 'stdio://') return;
    } else if (arg.startsWith('--listen') && arg !== '--listen=stdio://') return;
    const config = (arg === '-c' || arg === '--config') ? argv[++i] : arg.match(/^(?:-c=?|--config=)(.+)$/)?.[1];
    if (config && /^\s*["']?thread_unload_delay_secs["']?\s*=/.test(config)) explicit = true;
  }
  return explicit ? argv : [...argv, '-c', 'thread_unload_delay_secs=0'];
}

// Preserve original bytes (including CRLF and UTF-8 split across chunks). Only
// complete JSON-RPC frames are eligible for observation. Never log a frame.
class RpcLines extends Transform {
  private parts: Buffer[] = [];
  private length = 0;
  constructor(private readonly observe: (frame: Record<string, unknown>) => boolean,
    private readonly largeResponse?: (line: Buffer) => boolean) { super(); }

  get buffered() { return !!(this.length || this.writableLength || this.readableLength); }

  private deliver(line: Buffer) {
    // Large private replies, approvals and image-bearing desktop turn/start
    // requests are significant. Unrelated large history responses pass through.
    const inspect = line.length > 2 * 1024 * 1024
      ? this.largeResponse?.(line) || line.includes('"method"')
      : line.includes('"id"') || line.includes('"serverRequest/resolved"') ||
        line.includes('"thread/queue/') || line.includes('"thread/started"') ||
        line.includes('"thread/status/changed"') || line.includes('"thread/settings/updated"') ||
        line.includes('"turn/started"') || line.includes('"turn/completed"') || line.includes('"thread/closed"');
    if (inspect) {
      try {
        const frame = JSON.parse(line.toString('utf8'));
        if (frame && typeof frame === 'object' && !Array.isArray(frame) && !this.observe(frame)) return;
      } catch { /* Unknown data belongs to the original peer. */ }
    }
    this.push(line);
  }

  override _transform(buf: Buffer, _encoding: BufferEncoding, next: TransformCallback) {
    let from = 0;
    while (from < buf.length) {
      const end = buf.indexOf(10, from);
      if (end < 0) {
        this.parts.push(buf.subarray(from));
        this.length += buf.length - from;
        break;
      }
      const last = buf.subarray(from, end + 1);
      const line = this.parts.length ? Buffer.concat([...this.parts, last], this.length + last.length) : last;
      this.parts = [];
      this.length = 0;
      from = end + 1;
      this.deliver(line);
    }
    next();
  }

  override _flush(next: TransformCallback) {
    if (this.length) this.deliver(Buffer.concat(this.parts, this.length));
    this.parts = [];
    this.length = 0;
    next();
  }
}

type Streams = { fromDesktop: Readable; toDesktop: Writable; fromServer: Readable; toServer: Writable };

export function linkDesktopStreams(streams: Streams, dir?: string) {
  const { fromDesktop, toDesktop, fromServer, toServer } = streams;
  let closed = false;
  let init: string | number | undefined;
  let listening: Promise<{ close(): void } | undefined> | undefined;
  const write = (response: object) => new Promise<void>((resolve, reject) => {
    if (closed || !toServer.writable) return reject(new Error('Desktop unavailable'));
    toServer.write(JSON.stringify(response) + '\n', err => err ? reject(err) : resolve());
  });
  const clearWire = (): boolean => !closed && !upstream.buffered && !downstream.buffered &&
    !fromDesktop.readableLength && !fromServer.readableLength;
  const broker = new DesktopApprovalBroker(write, write, 5000, clearWire);
  const dismiss = () => {
    if (closed) return;
    closed = true;
    // One direction may close while the other is draining private replies.
    broker.clear(true);
    void listening?.then(service => service?.close());
  };
  const upstream = new RpcLines(frame => {
    if (closed) return true;
    if (frame.method === 'initialize' && (typeof frame.id === 'number' || typeof frame.id === 'string')) init = frame.id;
    return broker.desktop(frame);
  });
  const downstream = new RpcLines(frame => {
    if (!closed && init !== undefined && frame.id === init && !frame.method && frame.result && !listening) {
      // A local IPC failure must leave ordinary desktop approval working.
      listening = listenDesktopApprovals(broker, dir).catch(() => undefined);
    }
    return (closed && 'method' in frame) || broker.server(frame);
  }, line => broker.shouldInspectLargeResponse(line));
  for (const stream of [fromDesktop, toDesktop, fromServer, toServer, upstream, downstream]) {
    stream.once('error', dismiss);
    stream.once('close', dismiss);
  }
  fromDesktop.pipe(upstream).pipe(toServer);
  fromServer.pipe(downstream).pipe(toDesktop);
  return dismiss;
}
