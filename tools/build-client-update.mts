// From a reviewed checkout: node --import tsx tools/build-client-update.mts 0.1.1
// This stage does not need the signing key.
import { buildSync } from 'esbuild';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { stable, RELEASE_KEY } from '../packages/agent/src/update-bundle.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (name: string) => readFileSync(resolve(root, name), 'utf8');
const ui = (name: string) => read('apps/desktop/src/renderer/' + name);

export function buildClient(version: string) {
  if (!stable(version)) throw new Error('Expected stable x.y.z version');
  const menu = read('packaging/macos/menu.js');
  const publicKey = RELEASE_KEY.export({ type: 'spki', format: 'der' }).toString('base64');
  if (![menu, ui('update-loader.js')].every(code => code.includes(publicKey))) throw new Error('Client signing key mismatch');
  const html = ui('index.html').match(/<body>([\s\S]*?)<script\b/i)?.[1]?.trim();
  if (!html || /<(base|meta|link|style|script|iframe|object|embed)\b/i.test(html)) throw new Error('Unsupported desktop markup');

  const result = buildSync({
    absWorkingDir: root, entryPoints: ['packages/agent/src/daemon.ts'], write: false,
    platform: 'node', format: 'cjs', target: 'node22', bundle: true, minify: true, charset: 'utf8',
    external: ['bufferutil', 'utf-8-validate'],
    define: { 'import.meta.url': '__filename', __AIOMNE_RELEASE__: JSON.stringify(version) },
  });
  const agent = result.outputFiles[0]!.text;
  return {
    format: 1, version, agent,
    desktop: { type: 'aiomne-desktop-v1', version, html, style: ui('style.css'), i18n: ui('i18n.js'), renderer: ui('renderer.js') },
    menu: { type: 'aiomne-menu-v1', version, script: menu },
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const version = process.argv[2] ?? '';
  const contents = buildClient(version);
  const dir = resolve(root, 'dist-installer/updates/v' + version);
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, 'client-input.json'), JSON.stringify(contents), { mode: 0o600 });
  console.log('Unsigned input written to dist-installer/updates/v' + version + '/client-input.json');
}
