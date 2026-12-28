import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AgentError } from './errors.js';
import { expandPath } from './util.js';

// Device pairing does not entitle the browser to the desktop's master keys,
// local API token or update state via the file browser. Check both the path
// supplied and its resolved location (including a parent of a new file).
// This is not an OS sandbox: full access can still run arbitrary commands.
export async function checkDevicePath(input: string, recursive: boolean): Promise<void> {
  const deny = () => { throw new AgentError('MODE_DENIED', '无法通过设备配对访问本机认证或配置文件。'); };
  const check = (target: string) => {
    const parts = target.split(path.sep).map(part => part.split(':')[0]!.replace(/[ .]+$/g, '').toLowerCase());
    if (parts.some(part => /^\.(aiomne|aideskhive|fleetkit|ssh|aws|gnupg|azure|kube)$/.test(part))) deny();
    const file = parts.at(-1) ?? '';
    if (/^(?:\.netrc|\.npmrc|\.git-credentials|\.claude\.json|\.credentials\.json|auth\.json|links-v1\.json(?:\.tmp)?)$/.test(file))
      deny();
    // A custom Hub data directory need not be named "data". Also keep
    // common developer credentials and browser profiles out of file APIs.
    if (/^(?:token\.txt|local-token\.json|e2e-secret\.txt|\.env(?:\..*)?|\.bash_history|\.zsh_history|.*\.(?:pem|key|p12|pfx))$/.test(file) ||
        (file === 'config' && parts.at(-2) === '.git') ||
        (file === 'hosts.yml' && parts.at(-2) === 'gh') ||
        (file === 'config.json' && parts.at(-2) === '.docker')) deny();
    const normalized = parts.join('/');
    if (/\/(?:\.config\/(?:gcloud|google-chrome|chromium|microsoft-edge)|\.mozilla\/firefox|(?:chrome|msedge|edge|brave-browser|chromium)\/user data|mozilla\/firefox\/profiles|library\/(?:safari|keychains|application support\/(?:google\/chrome|firefox|microsoft edge)))(?:\/|$)/.test(normalized))
      deny();
    if (process.platform === 'win32' && target.startsWith('\\\\')) deny();
    if (process.platform !== 'win32' && /^\/(proc|dev\/fd)(\/|$)/.test(target)) deny();
    if (recursive) {
      const relative = path.relative(target, os.homedir());
      if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))) deny();
    }
  };
  const target = expandPath(input);
  check(target);
  let file = target;
  while (true) {
    try {
      const resolved = await fsp.realpath(file);
      check(path.resolve(resolved, path.relative(file, target)));
      if (file === target) {
        const stat = await fsp.stat(resolved, { bigint: true });
        if (stat.isFile() && stat.nlink > 1n) {
          for (const dir of ['.aiomne', '.aideskhive', '.fleetkit']) {
            for (const name of ['agent.json', 'local-token.json', 'e2e-secret.txt']) {
              const secret = await fsp.stat(path.join(os.homedir(), dir, name), { bigint: true }).catch(() => null);
              if (secret?.dev === stat.dev && secret.ino === stat.ino) deny();
            }
          }
        }
      }
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || path.dirname(file) === file) throw e;
      // Do not follow a dangling link into an as-yet nonexistent secret.
      if ((await fsp.lstat(file).catch(() => null))?.isSymbolicLink()) deny();
      file = path.dirname(file);
    }
  }
}
