/**
 * Tauri bridge: implements the same narrow `window.aiomne` surface the
 * renderer already uses under Electron. Every method funnels into the Rust
 * commands in src/main.rs, which talk to 127.0.0.1 (local agent API only).
 */
(function () {
  const tauri = window.__TAURI__;
  const invoke = tauri && tauri.core ? tauri.core.invoke : null;

  const listeners = new Set();
  const logs = [];
  const DEFAULT_PORT = 8791;
  let paused = false;
  let latest = { phase: 'connecting', port: DEFAULT_PORT, status: null, autostart: { enabled: false }, paused: false };

  function log(level, msg) {
    logs.unshift({ ts: Date.now(), level: level, msg: String(msg) });
    if (logs.length > 100) logs.pop();
  }

  function withTimeout(promise, ms) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () { reject(new Error('ipc-timeout')); }, ms);
      promise.then(function (v) { clearTimeout(timer); resolve(v); }, function (e) { clearTimeout(timer); reject(e); });
    });
  }

  async function once(path) {
    if (!invoke) throw new Error('tauri bridge unavailable');
    return withTimeout(invoke('agent_get', { path: path }), 8000);
  }

  // The loopback API can miss a beat (agent restart, GC): retry once before the
  // UI flips to "agent offline".
  async function call(path) {
    try {
      return await once(path);
    } catch (err) {
      await new Promise(function (r) { setTimeout(r, 400); });
      return once(path);
    }
  }

  async function post(path, body) {
    if (!invoke) throw new Error('tauri bridge unavailable');
    return invoke('agent_post', { path: path, body: body || {} });
  }

  function phaseFor(err) {
    const text = String(err || '');
    if (text.indexOf('not_installed') >= 0) return 'not_installed';
    if (text.indexOf('unauthorized') >= 0) return 'unauthorized';
    if (text.indexOf('not_running') >= 0) return 'not_running';
    return 'not_running';
  }

  async function snapshot() {
    let phase = 'connecting';
    let status = null;
    try {
      const res = await call('/status');
      status = res && res.ok === false ? null : res;
      if (status) {
        status.editRestricted = status.caps?.['mode.editRestricted'] === 1;
        status.encrypted = status.caps?.e2e === 1;
      }
      phase = status ? 'connected' : 'unauthorized';
    } catch (err) {
      phase = phaseFor(err);
      log('warn', 'agent: ' + String(err));
    }
    let autostart = { enabled: false, detail: 'not registered' };
    try {
      if (invoke) autostart = await invoke('get_autostart');
    } catch (err) {
      log('warn', 'autostart: ' + String(err));
    }
    let version = '0.1.0';
    try {
      if (invoke) version = await invoke('app_version');
    } catch (err) {
      /* optional */
    }
    latest = {
      phase: phase,
      port: status && status.port ? status.port : DEFAULT_PORT,
      status: status,
      autostart: autostart,
      paused: paused,
      tokenFile: '~/.aiomne/local-token.json',
      versions: { app: version },
    };
    document.title = status && status.name ? 'AIOmne · ' + status.name : 'AIOmne';
    for (const cb of listeners) {
      try {
        cb(latest);
      } catch (err) {
        /* a broken subscriber must not break polling */
      }
    }
    return latest;
  }

  function fail(err) {
    return { ok: false, error: { message: String(err && err.message ? err.message : err) } };
  }

  const api = {
    desktopUpdate: async function () {
      try {
        return invoke ? await invoke('desktop_update') : null;
      } catch (_) {
        return null;
      }
    },
    copyConnectionCode: async function () {
      if (!invoke) return { ok: false, error: { kind: 'unsupported' } };
      try {
        return await invoke('copy_connection_code');
      } catch (_) {
        return { ok: false, error: { kind: 'unavailable' } };
      }
    },
    copyText: async function (text) {
      try {
        return await invoke('copy_text', { text });
      } catch (_) {
        return { ok: false, error: { kind: 'clipboard' } };
      }
    },
    manageDevices: async function (request) {
      try {
        return await post('/devices', request);
      } catch (err) {
        return { ok: false, error: { kind: err === 'unsupported' ? 'unsupported' : 'unavailable' } };
      }
    },
    getLanguage: function () {
      return invoke('get_language', { systemTag: navigator.language });
    },
    setLanguage: function (preference) {
      return invoke('set_language', { preference: preference, systemTag: navigator.language });
    },
    getState: function () {
      return snapshot();
    },
    getStatus: async function () {
      try {
        return await call('/status');
      } catch (err) {
        return fail(err);
      }
    },
    updateClient: async function (request) {
      try {
        return await post('/updates', request);
      } catch (err) {
        return { ok: false, error: { kind: err === 'unsupported' ? 'unsupported' : 'unavailable' } };
      }
    },
    getConfig: async function () {
      try {
        return await call('/config');
      } catch (err) {
        return fail(err);
      }
    },
    saveConfig: async function (cfg) {
      const res = await post('/config', cfg);
      log('info', 'config saved' + (res && res.reconnecting ? ' (reconnecting)' : ''));
      await snapshot();
      return res;
    },
    setMode: async function (mode) {
      const res = await post('/mode', { mode: mode });
      log('info', 'mode -> ' + mode);
      await snapshot();
      return res;
    },
    getMetrics: async function () {
      try {
        const res = await call('/metrics');
        const sample = res ? res.metrics || res.sample || null : null;
        return { ok: true, paused: paused, sample: sample };
      } catch (err) {
        return fail(err);
      }
    },
    getLogs: function () {
      return Promise.resolve({ ok: true, logs: logs.slice() });
    },
    setPause: function (on) {
      paused = Boolean(on);
      log('info', paused ? 'local monitoring paused' : 'local monitoring resumed');
      return Promise.resolve({ ok: true, paused: paused });
    },
    restart: async function () {
      log('info', 'restarting the desktop app');
      if (invoke) await invoke('app_restart');
      return { ok: true };
    },
    setAutostart: async function (on) {
      const res = invoke ? await invoke('set_autostart', { on: Boolean(on) }) : { ok: false };
      log('info', 'autostart -> ' + (on ? 'on' : 'off'));
      await snapshot();
      return res;
    },
    getAutostart: async function () {
      return invoke ? invoke('get_autostart') : { enabled: false };
    },
    onState: function (cb) {
      listeners.add(cb);
      if (latest) {
        try {
          cb(latest);
        } catch (err) {
          /* ignore */
        }
      }
      return function () {
        listeners.delete(cb);
      };
    },
  };

  window.aiomne = api;
  if (invoke) {
    setInterval(function () {
      void snapshot();
    }, 2000);
    void snapshot();
  }
})();
