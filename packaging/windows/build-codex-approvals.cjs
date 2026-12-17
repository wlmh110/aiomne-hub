'use strict';

// node packaging/windows/build-codex-approvals.cjs [agent-directory]
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function compileLauncher(directory) {
  if (process.platform !== 'win32') throw new Error('The Codex desktop launcher requires Windows.');
  const compiler = ['Framework64', 'Framework']
    .map(name => path.join(process.env.SystemRoot, 'Microsoft.NET', name, 'v4.0.30319', 'csc.exe'))
    .find(file => fs.existsSync(file));
  if (!compiler) throw new Error('Install the .NET Framework 4.x C# compiler (csc.exe) to build the Codex launcher.');

  fs.mkdirSync(directory, { recursive: true });
  const executable = path.join(directory, 'AIOmne.Codex.exe');
  const result = spawnSync(compiler, [
    '/nologo', '/target:exe', '/optimize+', '/warnaserror+', '/out:' + executable,
    path.join(__dirname, 'CodexLauncher.cs'),
  ], { windowsHide: true, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0 || !fs.existsSync(executable)) throw new Error('Codex launcher compilation failed.');
  return executable;
}

function buildCodexApprovals(agentDirectory = path.join(__dirname, 'stage', 'agent')) {
  const directory = path.resolve(agentDirectory, 'codex-approvals');
  const bundle = require('esbuild').buildSync({
    entryPoints: [path.resolve(__dirname, '../../packages/agent/src/ai/codex-desktop-entry.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    write: false,
    define: { 'import.meta.url': '__filename' },
  });
  compileLauncher(directory);
  fs.writeFileSync(path.join(directory, 'bridge.cjs'), bundle.outputFiles[0].contents);
  console.log('[codex-approvals] Staged launcher and bridge in ' + directory);
}

module.exports = { buildCodexApprovals, compileLauncher };
if (require.main === module) buildCodexApprovals(process.argv[2]);
