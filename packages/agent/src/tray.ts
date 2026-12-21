import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * A source checkout started by a script has no macOS app bundle. Only the
 * process serving the local API may start its menu. An installed login item
 * takes precedence and has its own lifecycle.
 */
export function startMacMenu(): void {
  if (process.platform !== 'darwin' || process.env.AIOMNE_TRAY === '0') return;
  try {
    const uid = process.getuid?.();
    if (!uid || uid !== statSync('/dev/console').uid || !process.argv[1]) return;
    const home = homedir();
    if (existsSync(path.join(home, 'Library/LaunchAgents/dev.aiomne.menubar.plist'))) return;
    const menu = path.resolve(path.dirname(process.argv[1]), '../../../packaging/macos/menu.js');
    if (!existsSync(menu)) return;
    const helper = path.join(path.dirname(menu), 'Connect.command');
    const child = spawn('/usr/bin/osascript', ['-l', 'JavaScript', menu, '--agent', String(process.pid), process.execPath, helper], {
      stdio: 'ignore',
      env: { HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
    });
    child.once('error', () => console.warn('[agent] macOS menu could not start'));
    child.once('exit', (code) => {
      if (code) console.warn('[agent] macOS menu exited with code ' + code);
    });
    child.unref();
  } catch {
    // The optional menu must never prevent a headless Agent from connecting.
    console.warn('[agent] macOS menu is unavailable');
  }
}
