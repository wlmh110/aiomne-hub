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

type AnyFn = (...args: unknown[]) => unknown;

function withHidden<T extends AnyFn>(original: T): T {
  return function patched(this: unknown, ...args: unknown[]): unknown {
    // exec(cmd, cb) / exec(cmd, opts, cb)
    if (args.length >= 2 && typeof args[1] === 'function') {
      args[1] = { windowsHide: true };
      return original.apply(this, args);
    }
    // exec(cmd, opts, cb) / execFile(file, args, opts, cb)
    if (typeof args[1] === 'object' && args[1] !== null && !Array.isArray(args[1])) {
      const opts = args[1] as Record<string, unknown>;
      args[1] = { windowsHide: true, ...opts };
      return original.apply(this, args);
    }
    // execFile(file, args, cb) / execFile(file, cb)
    if (Array.isArray(args[1]) && typeof args[2] === 'function') {
      args[2] = { windowsHide: true };
      return original.apply(this, args);
    }
    if (Array.isArray(args[1]) && (typeof args[2] === 'object' || args[2] === undefined)) {
      const opts = (args[2] as Record<string, unknown>) || {};
      args[2] = { windowsHide: true, ...opts };
      return original.apply(this, args);
    }
    return original.apply(this, args);
  } as T;
}

if (process.platform === 'win32') {
  const exec = cp.exec as unknown as AnyFn;
  const execFile = cp.execFile as unknown as AnyFn;
  const execSync = cp.execSync as unknown as AnyFn;
  const execFileSync = cp.execFileSync as unknown as AnyFn;
  (cp as unknown as Record<string, AnyFn>).exec = withHidden(exec);
  (cp as unknown as Record<string, AnyFn>).execFile = withHidden(execFile);
  // Sync variants take options as the last argument; keep them simple: force
  // windowsHide when an options object is present, otherwise inject one.
  const hiddenSync = (original: AnyFn): AnyFn =>
    function patched(this: unknown, ...args: unknown[]): unknown {
      const last = args[args.length - 1];
      if (last && typeof last === 'object' && !Array.isArray(last)) {
        args[args.length - 1] = { windowsHide: true, ...(last as Record<string, unknown>) };
      } else {
        args.push({ windowsHide: true });
      }
      return original.apply(this, args);
    };
  (cp as unknown as Record<string, AnyFn>).execSync = hiddenSync(execSync);
  (cp as unknown as Record<string, AnyFn>).execFileSync = hiddenSync(execFileSync);
}

export const childWindowsHidden = process.platform === 'win32';
