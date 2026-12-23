// This bootstrap and the native IPC bridge always ship with the desktop shell.
// Treat an update from the local Agent as untrusted until its exact bytes verify.
(async function () {
  'use strict';

  const PUBLIC_KEY = 'MCowBQYDK2VwAyEA1EiUg7F4S1bSFO3Ti3HnkZkxTfkJX7fjxQs7Li/U1JA=';
  const BUILTIN_VERSION = '0.1.0';
  const MAX_BYTES = 1024 * 1024;

  function newer(version) {
    // Same stable version syntax as packages/agent/src/update-bundle.ts.
    if (typeof version !== 'string' || !/^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/.test(version)) return false;
    const parts = version.split('.').map(Number);
    const current = BUILTIN_VERSION.split('.').map(Number);
    const first = parts.findIndex((n, i) => n !== current[i]);
    return first !== -1 && parts[first] > current[first];
  }

  function bytes(base64) {
    const raw = atob(base64);
    if (btoa(raw) !== base64) throw new Error('Invalid base64');
    return Uint8Array.from(raw, ch => ch.charCodeAt(0));
  }

  async function verifiedUpdate() {
    const api = window.aiomne;
    const subtle = window.crypto && window.crypto.subtle;
    if (!api || typeof api.desktopUpdate !== 'function' || !subtle ||
        !document.body.replaceChildren || !URL.createObjectURL || !URL.revokeObjectURL) return null;
    const update = await api.desktopUpdate();
    if (!update) return null;
    const { payload, signature } = update;
    if (typeof payload !== 'string' || payload.length > MAX_BYTES ||
        typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) return null;
    const data = new TextEncoder().encode(payload);
    if (data.byteLength > MAX_BYTES) return null;
    const key = await subtle.importKey('spki', bytes(PUBLIC_KEY), 'Ed25519', false, ['verify']);
    if (!await subtle.verify('Ed25519', key, bytes(signature), data)) return null;

    const ui = JSON.parse(payload);
    if (!ui || ui.type !== 'aiomne-desktop-v1' || !newer(ui.version)) return null;
    if (!['html', 'style', 'i18n', 'renderer'].every(k => typeof ui[k] === 'string' && ui[k].trim())) return null;
    return ui;
  }

  function load(element) {
    return new Promise((resolve, reject) => {
      element.onload = resolve;
      element.onerror = reject;
      document.head.appendChild(element);
    });
  }

  async function script(src) {
    const node = document.createElement('script');
    node.src = src;
    try { await load(node); }
    finally { node.remove(); }
  }

  async function activate(ui) {
    const template = document.createElement('template');
    template.innerHTML = ui.html;
    // The signed body supplies markup only. Keep the original head, CSP and bridge.
    if (template.content.querySelector('base, meta, link, style, script, iframe, object, embed')) {
      throw new Error('Invalid desktop markup');
    }
    const original = Array.from(document.body.childNodes);
    const builtin = document.querySelector('link[rel="stylesheet"]');
    const style = document.createElement('link');
    style.rel = 'stylesheet';
    const urls = [];
    function resource(text, type) {
      const url = URL.createObjectURL(new Blob([text], { type }));
      urls.push(url);
      return url;
    }
    try {
      style.href = resource(ui.style, 'text/css');
      await load(style);
      builtin.disabled = true;
      document.body.replaceChildren(template.content);
      await script(resource(ui.i18n, 'text/javascript'));
      await script(resource(ui.renderer, 'text/javascript'));
      document.documentElement.dataset.desktopVersion = ui.version;
    } catch (err) {
      style.remove();
      builtin.disabled = false;
      document.body.replaceChildren(...original);
      throw err;
    } finally {
      for (const url of urls) URL.revokeObjectURL(url);
    }
  }

  let timer;
  try {
    // Only the winner may touch the page. A late IPC response cannot start a second UI.
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), 1500); });
    const ui = await Promise.race([verifiedUpdate(), timeout]);
    if (ui) {
      await activate(ui);
      return;
    }
  } catch {
    // Includes WebViews without Ed25519 support and blocked Blob resources.
  } finally {
    clearTimeout(timer);
  }
  document.documentElement.dataset.desktopVersion = BUILTIN_VERSION;
  await script('i18n.js');
  await script('renderer.js');
})();
