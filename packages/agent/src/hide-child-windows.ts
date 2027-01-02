/**
 * Windows: never let a helper process pop a console window on the user's desktop.
 *
 * `systeminformation` (used by the metrics sampler) calls `node:child_process`
 * directly in some modules — e.g. `lib/network.js` captures `exec` at load time
 * for `netstat -r` / `route print`. Node's `exec`/`execFile` default to
 * `windowsHide: false`, so a daemon without its own console gets a **new visible
 * console window** for every call. The agent samples metrics every couple of
 * seconds while a UI is open, which makes black windows flash continuously.
 *
 * This module must be imported before `systeminformation`; it patches the
 * callback and sync variants to default to `windowsHide: true`.
 */
import cp from 'node:child_process';
import { promisify } from 'node:util';

type AnyFn = (...args: unknown[]) => unknown;

function withHidden<T extends AnyFn>(original: T): T {
  return function patched(this: unknown, ...args: unknown[]): unknown {
    const index = Array.isArray(args[1]) ? 2 : 1;
    const options = args[index];
    // Insert options before a positional callback. Replacing it leaves the
    // caller waiting forever when the optional options object was omitted.
    if (typeof options === 'function') args.splice(index, 0, { windowsHide: true });
    else if (options == null || typeof options === 'object') args[index] = { windowsHide: true, ...options };
    return original.apply(this, args);
  } as T;
}

function hiddenAsync(original: AnyFn): AnyFn {
  const patched = withHidden(original);
  // Node's exec/execFile custom promisifier returns { stdout, stderr } and
  // exposes promise.child. The generic version would return just stdout.
  Object.defineProperty(patched, promisify.custom, { value: withHidden(promisify(original)) });
  return patched;
}

if (process.platform === 'win32') {
  const exec = cp.exec as unknown as AnyFn;
  const execFile = cp.execFile as unknown as AnyFn;
  const execSync = cp.execSync as unknown as AnyFn;
  const execFileSync = cp.execFileSync as unknown as AnyFn;
  (cp as unknown as Record<string, AnyFn>).exec = hiddenAsync(exec);
  (cp as unknown as Record<string, AnyFn>).execFile = hiddenAsync(execFile);
  (cp as unknown as Record<string, AnyFn>).execSync = withHidden(execSync);
  (cp as unknown as Record<string, AnyFn>).execFileSync = withHidden(execFileSync);
}

export const childWindowsHidden = process.platform === 'win32';
