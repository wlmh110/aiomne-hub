import fs from 'node:fs';
import path from 'node:path';
import type { KeyObject } from 'node:crypto';
import { aiomneHome } from './config.js';
import { AgentError } from './errors.js';
import {
  CLIENT_VERSION, MAX_PACKAGE, RELEASE_KEY, newer, preferences, readFile, stable, verifyBundle, writeAtomic,
} from './update-bundle.js';
import { failedTrial } from './update-launcher.js';

export interface UpdateStatus {
  enabled: boolean;
  state: 'idle' | 'checking' | 'current' | 'downloading' | 'ready' | 'failed';
  version?: string;
  checkedAt?: number;
}
export type UpdateRequest = { enabled: boolean } | { check: true };

const REPO = 'wlmh110/aiomne-hub';
const ASSET = 'aiomne-client-v1.json';
const INTERVAL = 6 * 60 * 60 * 1000;

async function readResponse(res: Response, limit: number): Promise<Buffer> {
  if (res.status !== 200 || !res.body || Number(res.headers.get('content-length')) > limit) {
    await res.body?.cancel();
    throw new Error('Unexpected release response');
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks, size);
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error('Release response too large');
    }
    chunks.push(value);
  }
}

export class ClientUpdater {
  private statusValue: UpdateStatus;
  private timer?: NodeJS.Timeout;
  private running?: AbortController;
  private readonly settings: string;

  constructor(
    private readonly dir = path.join(aiomneHome(), 'updates'),
    private readonly get: typeof fetch = fetch,
    private readonly key: KeyObject = RELEASE_KEY,
  ) {
    this.settings = path.join(dir, 'settings.json');
    const { enabled } = preferences(dir);
    const failed = failedTrial(dir);
    this.statusValue = { enabled, state: failed && newer(failed, CLIENT_VERSION) ? 'failed' : 'idle' };
  }

  status(): UpdateStatus { return { ...this.statusValue }; }

  start(): void {
    if (!this.statusValue.enabled || this.timer) return;
    this.schedule(30_000 + Math.random() * 30_000);
  }

  private schedule(ms: number): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.statusValue.enabled) return;
      this.schedule(INTERVAL);
      this.check(false);
    }, ms);
    this.timer.unref();
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.running?.abort();
    this.running = undefined;
  }

  request(input: UpdateRequest): UpdateStatus {
    if ('check' in input) {
      this.check(true);
    } else if (input.enabled !== this.statusValue.enabled) {
      try {
        // Persist before acknowledging. Turning off also revokes pending auto activation.
        writeAtomic(this.settings, JSON.stringify({ enabled: input.enabled }));
      } catch {
        throw new AgentError('INTERNAL', 'Cannot save update preferences');
      }
      this.stop();
      this.statusValue = { enabled: input.enabled, state: 'idle', checkedAt: this.statusValue.checkedAt };
      if (input.enabled) {
        // Disabling auto updates leaves any downloaded package dormant. On
        // re-enable, show exactly what the next launch would activate.
        try {
          const data = readFile(path.join(this.dir, 'pending.json'), MAX_PACKAGE);
          const { version } = verifyBundle(data, this.key);
          if (newer(version, CLIENT_VERSION) && failedTrial(this.dir) !== version) {
            this.statusValue = { ...this.statusValue, state: 'ready', version };
          }
        } catch { /* absent or invalid, check the feed as usual */ }
        this.start();
      }
    }
    return this.status();
  }

  private check(manual: boolean): void {
    if (this.running || (!manual && !this.statusValue.enabled)) return;
    const controller = new AbortController();
    this.running = controller;
    const { enabled, checkedAt } = this.statusValue;
    const prepared = this.statusValue.state === 'ready' ? this.statusValue.version : undefined;
    this.statusValue = { enabled, state: 'checking', checkedAt };
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
    void this.download(signal, manual, prepared).then(latest => {
      if (controller.signal.aborted) return;
      const version = latest ?? prepared;
      this.statusValue = { enabled, state: version ? 'ready' : 'current', version, checkedAt: Date.now() };
    }).catch(() => {
      if (controller.signal.aborted) return;
      this.statusValue = prepared ? { enabled, state: 'ready', version: prepared, checkedAt: Date.now() }
        : { enabled, state: 'failed', checkedAt: Date.now() };
      // Never log redirect URLs, response bodies or signed download tokens.
      console.warn('[updates] could not check or prepare a stable update');
    }).finally(() => {
      if (this.running === controller) this.running = undefined;
    });
  }

  private async download(signal: AbortSignal, manual: boolean, prepared?: string): Promise<string | undefined> {
    const options = { signal, redirect: 'manual' as const, headers: { 'user-agent': 'AIOmne-Client' } };
    const response = await this.get('https://api.github.com/repos/' + REPO + '/releases/latest', options);
    if (response.status === 404) {
      await response.body?.cancel(); // No published stable release yet.
      return;
    }
    const release = JSON.parse((await readResponse(response, 1024 * 1024)).toString());
    const tag = release.tag_name;
    if (release.draft !== false || release.prerelease !== false || typeof tag !== 'string' ||
        !tag.startsWith('v') || !stable(tag.slice(1))) throw new Error('Invalid release metadata');
    const version = tag.slice(1);
    if (!newer(version, prepared ?? CLIENT_VERSION)) return;
    if (!manual && failedTrial(this.dir) === version) throw new Error('Previous trial failed');
    const asset = release.assets?.find((item: { name?: string }) => item.name === ASSET);
    if (!Number.isSafeInteger(asset?.size) || asset.size < 1 || asset.size > MAX_PACKAGE) throw new Error('Missing asset');
    signal.throwIfAborted();
    this.statusValue = { ...this.statusValue, state: 'downloading', version };
    const url = 'https://github.com/' + REPO + '/releases/download/' + tag + '/' + ASSET;
    let file = await this.get(url, options);
    if (file.status === 302 || file.status === 307) {
      await file.body?.cancel();
      const redirect = new URL(file.headers.get('location') || '');
      if (redirect.origin !== 'https://release-assets.githubusercontent.com' || redirect.username || redirect.password) {
        throw new Error('Unexpected release destination');
      }
      file = await this.get(redirect.href, options);
    }
    const bytes = await readResponse(file, MAX_PACKAGE);
    if (bytes.length !== asset.size || verifyBundle(bytes, this.key).version !== version) throw new Error('Release mismatch');
    signal.throwIfAborted();
    writeAtomic(path.join(this.dir, 'pending.json'), bytes);
    if (manual) {
      fs.rmSync(path.join(this.dir, 'trial'), { force: true });
      if (!this.statusValue.enabled) writeAtomic(this.settings, JSON.stringify({ enabled: false, manual: version }));
    }
    return version;
  }
}
