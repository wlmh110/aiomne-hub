import { Transform, type TransformCallback, type Readable, type Writable } from 'node:stream';
import { DesktopApprovalBroker } from './codex-desktop-broker.js';
import { listenDesktopApprovals } from './codex-desktop-channel.js';

// Preserve original bytes (including CRLF and UTF-8 split across chunks). Only
// complete JSON-RPC frames are eligible for observation. Never log a frame.
class RpcLines extends Transform {
  private parts: Buffer[] = [];
  private length = 0;
  constructor(private readonly observe: (frame: Record<string, unknown>) => boolean,
    private readonly privateResponse?: (line: Buffer) => boolean) { super(); }

  private deliver(line: Buffer) {
    // Skip large history pages and images. The only exception is a private
    // settings reply whose error data exceeds the normal observation limit.
    const inspect = line.length > 2 * 1024 * 1024
      ? this.privateResponse?.(line)
      : line.includes('"id"') || line.includes('"serverRequest/resolved"') ||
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
  const broker = new DesktopApprovalBroker(write, write);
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
  }, line => broker.mayContainPrivateResponse(line));
  for (const stream of [fromDesktop, toDesktop, fromServer, toServer, upstream, downstream]) {
    stream.once('error', dismiss);
    stream.once('close', dismiss);
  }
  fromDesktop.pipe(upstream).pipe(toServer);
  fromServer.pipe(downstream).pipe(toDesktop);
  return dismiss;
}
