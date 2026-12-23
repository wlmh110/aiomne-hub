// Offline signing step. Use only a trusted copy of this file, never run npm,
// load dependencies or execute an unsigned build on the signing machine.
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const PIN = 'MCowBQYDK2VwAyEA1EiUg7F4S1bSFO3Ti3HnkZkxTfkJX7fjxQs7Li/U1JA=';

export function signPackage(input, key) {
  function signed(value) {
    const payload = JSON.stringify(value);
    return { payload, signature: sign(null, Buffer.from(payload), key).toString('base64') };
  }
  const { format, version, agent, menu, desktop } = input;
  if (format !== 1 || !/^(0|[1-9]\d{0,7})(\.(0|[1-9]\d{0,7})){2}$/.test(version) ||
      !agent || desktop.type !== 'aiomne-desktop-v1' || menu.type !== 'aiomne-menu-v1' ||
      version !== desktop.version || version !== menu.version ||
      Buffer.byteLength(JSON.stringify(menu)) > 512 * 1024 ||
      Buffer.byteLength(JSON.stringify(desktop)) > 1024 * 1024) throw new Error('Invalid client package');
  const data = Buffer.from(JSON.stringify(signed({ format, version, agent, desktop: signed(desktop), menu: signed(menu) })));
  if (data.length > 16 * 1024 * 1024) throw new Error('Package too large');
  return data;
}

function privateKey() {
  // PKCS#8 DER on stdin, or a Windows DPAPI blob protected by the current user.
  let bytes;
  if (process.argv[3] === '--dpapi' && process.platform === 'win32') {
    const ps = resolve(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const command = [
      "$ErrorActionPreference = 'Stop'",
      'Add-Type -AssemblyName System.Security',
      "$blob = [IO.File]::ReadAllBytes((Join-Path $env:USERPROFILE '.aiomne-signing/client-v1.dpapi'))",
      '$data = [Security.Cryptography.ProtectedData]::Unprotect($blob,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
      '[Console]::OpenStandardOutput().Write($data,0,$data.Length)',
    ].join('; ');
    bytes = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true });
  } else {
    if (process.stdin.isTTY || process.argv[3]) throw new Error('Supply PKCS#8 DER on stdin or use --dpapi on Windows');
    bytes = readFileSync(0);
  }
  try {
    const key = createPrivateKey({ key: bytes, type: 'pkcs8', format: 'der' });
    if (createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64') !== PIN) throw new Error('Wrong release key');
    return key;
  } finally {
    bytes.fill(0);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const file = resolve(process.argv[2]);
  const input = JSON.parse(readFileSync(file, 'utf8'));
  const signed = signPackage(input, privateKey());
  writeFileSync(resolve(dirname(file), 'aiomne-client-v1.json'), signed, { flag: 'wx' });
  console.log('Signed aiomne-client-v1.json for v' + input.version);
}
