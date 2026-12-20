/*
 * AIOmne desktop renderer.
 *
 * Framework-free, sandboxed (no Node, no network): everything it needs comes
 * from the narrow `window.aiomne` bridge implemented by `src/preload.ts`,
 * which forwards to IPC handlers in the Electron main process. The main
 * process owns the loopback HTTP client and the token file, so the renderer
 * never sees credentials.
 */
(function () {
  'use strict';

  /** Points kept per sparkline (2s cadence => 2 minutes of history). */
  var MAX_POINTS = 60;
  var api = window.aiomne || null;

  function $(id) {
    return document.getElementById(id);
  }

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function fmtClock(ts) {
    var d = new Date(ts);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  function fmtPct(value) {
    if (!Number.isFinite(value)) return '—';
    return Math.round(value) + '%';
  }

  function fmtGB(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '—';
    var gb = bytes / (1024 * 1024 * 1024);
    return (gb >= 10 ? gb.toFixed(1) : gb.toFixed(2)) + ' GB';
  }

  function fmtUptime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '—';
    var s = Math.floor(seconds);
    var d = Math.floor(s / 86400);
    var h = Math.floor((s % 86400) / 3600);
    var m = Math.floor((s % 3600) / 60);
    if (d > 0) return d + 'd ' + h + 'h';
    if (h > 0) return h + 'h ' + m + 'm';
    return m + 'm ' + (s % 60) + 's';
  }

  function fmtBps(v) {
    if (!Number.isFinite(v) || v < 0) return '—';
    if (v >= 1024 * 1024) return (v / (1024 * 1024)).toFixed(1) + ' MB/s';
    if (v >= 1024) return (v / 1024).toFixed(0) + ' KB/s';
    return Math.round(v) + ' B/s';
  }

  function num(value, fallback) {
    var n = typeof value === 'number' ? value : Number.parseFloat(String(value));
    return Number.isFinite(n) ? n : fallback;
  }

  function clampPct(value) {
    var n = num(value, 0);
    return Math.max(0, Math.min(100, n));
  }

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function setText(id, text) {
    var node = $(id);
    if (node) node.textContent = text;
  }

  /* -------------------------------------------------------------- history */

  var cpuHistory = [];
  var memHistory = [];

  function pushHistory(history, value) {
    history.push(value);
    while (history.length > MAX_POINTS) history.shift();
  }

  function drawSpark(canvasId, history, color) {
    var canvas = $(canvasId);
    if (!canvas) return;
    var ctx = canvas.getContext('2d');
    if (!ctx) return;
    var dpr = window.devicePixelRatio || 1;
    var cssW = canvas.clientWidth || 360;
    var cssH = canvas.clientHeight || 64;
    var wantW = Math.round(cssW * dpr);
    var wantH = Math.round(cssH * dpr);
    if (canvas.width !== wantW || canvas.height !== wantH) {
      canvas.width = wantW;
      canvas.height = wantH;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    /* horizontal grid + labels */
    ctx.strokeStyle = 'rgba(255,255,255,0.055)';
    ctx.lineWidth = 1;
    for (var g = 1; g <= 3; g++) {
      var gy = Math.round((cssH / 4) * g) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, gy);
      ctx.lineTo(cssW, gy);
      ctx.stroke();
    }

    if (history.length === 0) {
      ctx.fillStyle = 'rgba(138,151,171,0.75)';
      ctx.font = '11px "Cascadia Code", Consolas, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('no samples yet', cssW / 2, cssH / 2);
      return;
    }

    var padX = 3;
    var padTop = 5;
    var padBottom = 5;
    var usableW = Math.max(1, cssW - padX * 2);
    var usableH = Math.max(1, cssH - padTop - padBottom);
    var step = usableW / Math.max(1, MAX_POINTS - 1);
    var offset = MAX_POINTS - history.length;
    var pts = [];

    for (var i = 0; i < history.length; i++) {
      var v = Math.max(0, Math.min(100, history[i]));
      var x = padX + (offset + i) * step;
      var y = padTop + usableH - (v / 100) * usableH;
      pts.push([x, y]);
    }

    /* area fill */
    var gradient = ctx.createLinearGradient(0, padTop, 0, cssH - padBottom);
    gradient.addColorStop(0, hexToRgba(color, 0.34));
    gradient.addColorStop(1, hexToRgba(color, 0.02));
    ctx.beginPath();
    ctx.moveTo(pts[0][0], cssH - padBottom);
    for (var p = 0; p < pts.length; p++) ctx.lineTo(pts[p][0], pts[p][1]);
    ctx.lineTo(pts[pts.length - 1][0], cssH - padBottom);
    ctx.closePath();
    ctx.fillStyle = gradient;
    ctx.fill();

    /* line */
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (var q = 1; q < pts.length; q++) ctx.lineTo(pts[q][0], pts[q][1]);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.8;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();

    /* last point */
    var last = pts[pts.length - 1];
    ctx.beginPath();
    ctx.arc(last[0], last[1], 2.4, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
  }

  function hexToRgba(hex, alpha) {
    var clean = hex.replace('#', '');
    var r = Number.parseInt(clean.slice(0, 2), 16);
    var g = Number.parseInt(clean.slice(2, 4), 16);
    var b = Number.parseInt(clean.slice(4, 6), 16);
    return 'rgba(' + r + ',' + g + ',' + b + ',' + alpha + ')';
  }

  /* ---------------------------------------------------------- state model */

  var latestState = null;
  var currentPage = 'overview';
  var selectedMode = 'plan';
  var lastKnownMode = 'plan';
  var settingsDirty = false;
  var configLoaded = false;
  var logsCache = [];
  var logsClearedAt = 0;
  var toastTimer = null;
  var modalResolve = null;
  var timers = [];
  var saving = false;
  /* E2E secret state: only sent to POST /config after the user edited the field. */
  var e2eDirty = false;
  /* False when the running agent build predates the e2e/hasE2e config fields. */
  var e2eSupported = false;
  var e2eBusy = false;
  var applyingCode = false;
  var E2E_MIN_LENGTH = 8;
  var E2E_MAX_LENGTH = 512;

  var MODE_CONFIRM = {
    edit: {
      title: 'Enable edit mode?',
      body:
        'Edit mode lets remote UIs run commands, write and delete files, and control processes on this machine. ' +
        'Only enable it if you trust every UI client that knows the hub token and room. ' +
        'The mode is local-only and resets to your startup default when the agent restarts.',
      label: 'Enable edit',
    },
    bypass: {
      title: 'Enable bypass mode?',
      body:
        'Bypass mode removes every write guard: any UI client in this room can run arbitrary commands on this machine ' +
        'without further confirmation. Use it only on a machine you exclusively control, and switch back to plan when done.',
      label: 'Enable bypass',
    },
  };

  function phaseLabel(state) {
    if (!state) return 'connecting';
    if (state.paused) return 'paused';
    if (state.phase === 'connected') return 'connected';
    if (state.phase === 'connecting') return 'connecting';
    return 'offline';
  }

  function modeBlurb(mode) {
    if (mode === 'plan') return 'plan (read-only)';
    if (mode === 'edit') return 'edit (write ops)';
    if (mode === 'bypass') return 'bypass (unrestricted)';
    return '—';
  }

  /* ------------------------------------------------------------- banners */

  function setBanner(bannerId, kind, title, bodyHtml, action) {
    var banner = $(bannerId);
    if (!banner) return;
    banner.hidden = false;
    banner.dataset.kind = kind;
    var titleNode = banner.querySelector('strong');
    var bodyNode = banner.querySelector('p');
    if (titleNode) titleNode.textContent = title;
    if (bodyNode) bodyNode.innerHTML = bodyHtml;
    var actionNode = banner.querySelector('#banner-action');
    if (actionNode) {
      actionNode.hidden = !action;
      actionNode.onclick = null;
      if (action) {
        actionNode.textContent = action.label;
        actionNode.onclick = action.onClick;
      }
    }
  }

  function hideBanner(bannerId) {
    var banner = $(bannerId);
    if (banner) banner.hidden = true;
  }

  function offlineBody(state) {
    var port = state && state.port ? state.port : 8791;
    var tokenFile = state && state.tokenFile ? escapeHtml(state.tokenFile) : '~/.aiomne/local-token.json';
    if (state && state.phase === 'not_installed') {
      return (
        'The agent\'s loopback control API is expected on <code>127.0.0.1:' +
        port +
        '</code>, but the token file <code>' +
        tokenFile +
        '</code> does not exist. Start the agent on this machine with <code>npm run dev:agent</code> ' +
        '(repo root); it writes the token file on first start. The desktop shell works offline, but settings need the agent.'
      );
    }
    if (state && state.phase === 'not_running') {
      return (
        'Nothing answers on <code>127.0.0.1:' +
        port +
        '</code>. Start the local agent with <code>npm run dev:agent</code> (repo root) and reopen this page. ' +
        'Overview and most settings stay disabled until it is reachable.'
      );
    }
    if (state && state.phase === 'unauthorized') {
      return (
        'The agent rejected the token from <code>' +
        tokenFile +
        '</code>. Restart the agent so it re-issues the token file, then press Reload.'
      );
    }
    return 'Unexpected control API error: ' + escapeHtml((state && state.error) || 'unknown error');
  }

  function renderBanners(state) {
    var action = null;
    if (state && state.paused) {
      setBanner(
        'overview-banner',
        'warn',
        'Reporting paused locally',
        'The desktop client stopped polling the local API. This is a client-side pause only: the agent keeps talking to the hub. ' +
          'Resume from here or from the tray menu.',
        {
          label: 'Resume',
          onClick: function () {
            setPaused(false);
          },
        },
      );
    } else if (state && state.phase === 'connected') {
      hideBanner('overview-banner');
    } else if (state && state.phase === 'connecting') {
      setBanner('overview-banner', 'info', 'Connecting to the local agent…', 'Reading <code>' + escapeHtml(state.tokenFile) + '</code> and probing the loopback API.');
    } else {
      setBanner('overview-banner', 'warn', state && state.phase === 'unauthorized' ? 'Local token rejected' : 'Local agent not running', offlineBody(state));
    }

    /* settings page gets the same alert minus the action button */
    if (state && state.paused) {
      setBanner('settings-banner', 'warn', 'Reporting paused locally', 'Saving still talks to the agent directly; resume from the tray or the Overview banner to keep live metrics.');
    } else if (state && state.phase === 'connected') {
      hideBanner('settings-banner');
    } else if (state && state.phase === 'connecting') {
      setBanner('settings-banner', 'info', 'Connecting to the local agent…', 'Settings will load automatically once the loopback API answers.');
    } else {
      var b = $('settings-banner');
      if (b) {
        setBanner('settings-banner', 'warn', 'Editing needs the local agent', offlineBody(state));
        var actionNode = b.querySelector('#banner-action');
        if (actionNode) actionNode.hidden = true;
      }
    }
    void action;
  }

  /* ---------------------------------------------------------- state render */

  function applyState(state) {
    if (!state || typeof state !== 'object') return;
    latestState = state;

    var pill = $('conn-pill');
    var label = phaseLabel(state);
    if (pill) pill.dataset.phase = label;
    setText('conn-label', label);

    renderBanners(state);

    var status = state.status || null;
    setText('agent-name', status && status.name ? status.name : '—');
    setText('agent-id', status && status.id ? status.id : '—');
    setText('mode-text', status ? modeBlurb(status.mode) : '—');
    setText('hub-url', status && status.hub ? status.hub : '—');
    setText('hub-room', status && status.room ? status.room : '—');
    setText('local-api', state.port ? '127.0.0.1:' + state.port : state.phase === 'not_installed' ? 'not available' : '—');

    var badge = $('mode-badge');
    if (badge) {
      badge.dataset.mode = status ? status.mode : 'unknown';
      badge.textContent = status ? status.mode : 'unknown';
    }

    var hubPill = $('hub-pill');
    if (hubPill) {
      if (status) {
        hubPill.dataset.state = status.connected ? 'online' : 'offline';
        hubPill.textContent = status.connected ? 'hub online' : 'hub offline';
      } else {
        hubPill.dataset.state = 'unknown';
        hubPill.textContent = 'unknown';
      }
    }

    var saveBtn = $('save-btn');
    if (saveBtn) saveBtn.disabled = !status || state.phase !== 'connected' || saving;

    var autoBox = $('f-autostart');
    if (autoBox) {
      if (document.activeElement !== autoBox) autoBox.checked = Boolean(state.autostart && state.autostart.enabled);
      autoBox.disabled = !state.autostart || !state.autostart.supported;
    }
    var autoNote = $('autostart-note');
    if (autoNote) {
      autoNote.textContent = state.autostart && state.autostart.detail ? state.autostart.detail : 'launch AIOmne when you sign in';
    }

    var pausedBox = $('f-paused');
    if (pausedBox && document.activeElement !== pausedBox) pausedBox.checked = Boolean(state.paused);

    setText('meta-token-file', state.tokenFile || '—');
    setText('meta-local-api', state.port ? '127.0.0.1:' + state.port : 'unknown (agent offline)');
    setText('meta-app', 'AIOmne ' + (state.appVersion || '?'));
    setText('meta-runtime', 'electron ' + (state.electronVersion || '?') + ' / node ' + (state.nodeVersion || '?'));
    setText('meta-platform', (state.platform || '?') + ' ' + (state.arch || ''));

    setText('status-left', 'local agent: ' + (state.port ? '127.0.0.1:' + state.port : 'unknown') + ' · ' + phaseLabel(state));
    setText('status-right', 'AIOmne ' + (state.appVersion || ''));

    if (state.phase === 'connected' && !status) {
      /* keep the mode button state in sync once the agent answers */
      return;
    }

    if (status && !settingsDirty && !configLoaded && state.phase === 'connected') {
      void loadConfigForm(false);
    }
  }

  function setFormStatus(text, kind) {
    var node = $('form-status');
    if (!node) return;
    node.textContent = text || '';
    if (kind) node.dataset.kind = kind;
    else delete node.dataset.kind;
  }

  /* -------------------------------------------------------- config loading */

  function inputValue(id) {
    var node = $(id);
    return node && typeof node.value === 'string' ? node.value : '';
  }

  function setInputValue(id, value) {
    var node = $(id);
    if (node) node.value = value;
  }

  /* --------------------------------------------------- E2E / connect helpers */

  /** Inline status line under a field (empty text clears it). */
  function setInlineStatus(id, text, kind) {
    var node = $(id);
    if (!node) return;
    node.textContent = text || '';
    if (kind) node.dataset.kind = kind;
    else delete node.dataset.kind;
  }

  function markInvalid(id, invalid) {
    var node = $(id);
    if (node) node.classList.toggle('is-invalid', Boolean(invalid));
  }

  function agentConnected() {
    return Boolean(latestState && latestState.phase === 'connected');
  }

  /** Mask/unmask the E2E input (it is loaded in plaintext, shown as a password). */
  function setE2eVisible(visible) {
    var input = $('f-e2e');
    if (input) input.type = visible ? 'text' : 'password';
    var btn = $('e2e-show-btn');
    if (btn) {
      btn.textContent = visible ? 'Hide' : 'Show';
      btn.setAttribute('aria-pressed', visible ? 'true' : 'false');
    }
  }

  function setE2eBusy(busy) {
    e2eBusy = Boolean(busy);
    var ids = ['e2e-generate-btn', 'e2e-copy-btn', 'e2e-show-btn'];
    for (var i = 0; i < ids.length; i++) {
      var node = $(ids[i]);
      if (node) node.disabled = e2eBusy;
    }
  }

  function setApplyBusy(busy) {
    applyingCode = Boolean(busy);
    var btn = $('apply-code-btn');
    if (btn) {
      btn.disabled = applyingCode;
      btn.textContent = applyingCode ? 'Applying…' : 'Apply';
    }
  }

  function splitTags(text) {
    return String(text || '')
      .split(',')
      .map(function (tag) {
        return tag.trim();
      })
      .filter(function (tag) {
        return tag.length > 0;
      });
  }

  function renderModePicker() {
    var buttons = document.querySelectorAll('#mode-picker .mode');
    for (var i = 0; i < buttons.length; i++) {
      var btn = buttons[i];
      btn.classList.toggle('is-selected', btn.dataset.mode === selectedMode);
      btn.setAttribute('aria-pressed', btn.dataset.mode === selectedMode ? 'true' : 'false');
    }
  }

  async function loadConfigForm(force) {
    if (!api) return;
    if (settingsDirty && !force) return;
    if (!latestState || latestState.phase !== 'connected') {
      setFormStatus('agent not reachable — reconnect to load settings', 'warn');
      return;
    }
    var res = await api.getConfig();
    if (!res || !res.ok) {
      setFormStatus('cannot load config: ' + (res && res.error ? res.error.message : 'unknown error'), 'bad');
      return;
    }
    var cfg = res.config;
    if (!cfg) return;
    setInputValue('f-hub', cfg.hub || '');
    setInputValue('f-room', cfg.room || '');
    setInputValue('f-name', cfg.name || '');
    setInputValue('f-tags', Array.isArray(cfg.tags) ? cfg.tags.join(', ') : '');
    setInputValue('f-token', '');
    /* E2E: plaintext in GET /config ('' when disabled). Older agent builds do
       not return the field at all — stay on '' and say so instead of failing. */
    e2eSupported = typeof cfg.e2e === 'string' || typeof cfg.hasE2e === 'boolean';
    e2eDirty = false;
    setInputValue('f-e2e', typeof cfg.e2e === 'string' ? cfg.e2e : '');
    setE2eVisible(false);
    markInvalid('f-e2e', false);
    if (!e2eSupported) {
      setInlineStatus('e2e-status', 'this agent build does not expose the E2E secret yet — update and restart the local agent', 'warn');
    } else if (!cfg.e2e) {
      setInlineStatus('e2e-status', 'no E2E secret saved — generate one, paste one, or leave empty to keep E2E disabled', '');
    } else {
      setInlineStatus('e2e-status', 'current secret loaded from the local agent (masked — press Show to reveal)', 'ok');
    }
    selectedMode = cfg.mode || 'plan';
    lastKnownMode = selectedMode;
    renderModePicker();
    settingsDirty = false;
    configLoaded = true;
    setFormStatus('loaded from the local agent', 'ok');
  }

  /* --------------------------------------------------------------- actions */

  function showToast(message, kind) {
    var toast = $('toast');
    if (!toast) return;
    toast.textContent = message;
    toast.dataset.kind = kind || 'ok';
    toast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toast.hidden = true;
    }, 3600);
  }

  function openModal(options) {
    var modal = $('modal');
    if (!modal) return Promise.resolve(false);
    setText('modal-title', options.title || 'Confirm');
    var body = $('modal-body');
    if (body) body.innerHTML = options.body || '';
    var confirmBtn = $('modal-confirm');
    if (confirmBtn) {
      confirmBtn.textContent = options.confirmLabel || 'Confirm';
      confirmBtn.classList.toggle('btn--danger', Boolean(options.danger));
      confirmBtn.classList.toggle('btn--primary', !options.danger);
    }
    modal.hidden = false;
    if (!options.danger) {
      /* non-destructive confirmation still needs to read clearly */
      var cancel = $('modal-cancel');
      if (cancel) cancel.textContent = 'Cancel';
    }
    if (modalResolve) modalResolve(false);
    return new Promise(function (resolve) {
      modalResolve = function (value) {
        modalResolve = null;
        modal.hidden = true;
        resolve(value);
      };
    });
  }

  function closeModal(value) {
    if (modalResolve) modalResolve(Boolean(value));
  }

  async function refreshState() {
    if (!api) return;
    var res = await api.getState();
    if (res && res.ok && res.state) applyState(res.state);
  }

  async function setPaused(paused) {
    if (!api) return;
    var res = await api.setPause(Boolean(paused));
    if (!res || !res.ok) {
      showToast('Could not change pause state', 'bad');
      return;
    }
    await refreshState();
    showToast(res.paused ? 'Local reporting paused' : 'Local reporting resumed', 'warn');
  }

  async function pollMetrics() {
    if (!api) return;
    var res = await api.getMetrics();
    if (!res) return;
    if (res.ok === false) {
      setText('cpu-note', 'agent offline');
      setText('mem-note', 'agent offline');
      return;
    }
    if (res.paused) {
      setText('cpu-note', 'paused');
      setText('mem-note', 'paused');
      return;
    }
    var sample = res.sample;
    if (!sample) return;

    var cpu = clampPct(sample.cpu ? sample.cpu.usage : NaN);
    var mem = clampPct(sample.mem ? sample.mem.usage : NaN);
    pushHistory(cpuHistory, cpu);
    pushHistory(memHistory, mem);

    setText('cpu-value', fmtPct(cpu));
    setText('mem-value', fmtPct(mem));
    var cores = sample.cpu && Array.isArray(sample.cpu.perCore) ? sample.cpu.perCore.length : 0;
    setText('cpu-note', cores > 0 ? cores + ' cores' : 'overall usage');
    setText('mem-note', fmtGB(sample.mem && sample.mem.used) + ' / ' + fmtGB(sample.mem && sample.mem.total));
    setText('agent-uptime', fmtUptime(sample.uptimeSec));
    var net = sample.net || {};
    setText('agent-net', '↓ ' + fmtBps(num(net.rxBps, NaN)) + '  ↑ ' + fmtBps(num(net.txBps, NaN)));

    drawSpark('cpu-spark', cpuHistory, '#4f8cff');
    drawSpark('mem-spark', memHistory, '#34d399');
  }

  function renderLogs() {
    var view = $('log-view');
    if (!view) return;
    if (logsCache.length === 0) {
      view.textContent = '(no client events yet — start the local agent, or use the app and watch state transitions show up here)';
      return;
    }
    var fragment = document.createDocumentFragment();
    for (var i = 0; i < logsCache.length; i++) {
      var entry = logsCache[i];
      var line = document.createElement('div');
      var ts = document.createElement('span');
      ts.className = 'ts';
      ts.textContent = fmtClock(entry.ts) + '  ';
      var src = document.createElement('span');
      src.className = 'src';
      src.textContent = '[' + entry.source + '] ';
      var msg = document.createElement('span');
      msg.className = 'lvl-' + (entry.level || 'info');
      msg.textContent = entry.msg;
      line.appendChild(ts);
      line.appendChild(src);
      line.appendChild(msg);
      fragment.appendChild(line);
    }
    view.replaceChildren(fragment);
    view.scrollTop = view.scrollHeight;
  }

  function renderActivity() {
    var list = $('activity-list');
    if (!list) return;
    var recent = logsCache.slice(-6).reverse();
    if (recent.length === 0) {
      list.innerHTML = '<li class="muted">no events yet</li>';
      return;
    }
    var fragment = document.createDocumentFragment();
    for (var i = 0; i < recent.length; i++) {
      var entry = recent[i];
      var li = document.createElement('li');
      var ts = document.createElement('span');
      ts.className = 'ts';
      ts.textContent = fmtClock(entry.ts);
      var msg = document.createElement('span');
      msg.className = 'lvl-' + (entry.level || 'info');
      msg.textContent = entry.msg;
      li.appendChild(ts);
      li.appendChild(msg);
      fragment.appendChild(li);
    }
    list.replaceChildren(fragment);
  }

  async function refreshLogs() {
    if (!api) return;
    var res = await api.getLogs();
    if (!res || !res.ok) return;
    logsCache = (res.logs || []).filter(function (entry) {
      return entry && entry.ts >= logsClearedAt;
    });
    renderLogs();
    renderActivity();
  }

  /* ------------------------------------------------------------- page nav */

  function showPage(name) {
    if (name !== 'overview' && name !== 'settings' && name !== 'logs') return;
    currentPage = name;
    var tabs = document.querySelectorAll('.tab');
    for (var i = 0; i < tabs.length; i++) tabs[i].classList.toggle('is-active', tabs[i].dataset.page === name);
    var pages = document.querySelectorAll('.page');
    for (var p = 0; p < pages.length; p++) pages[p].classList.toggle('is-active', pages[p].id === 'page-' + name);
    if (name === 'settings' && !settingsDirty && !configLoaded) void loadConfigForm(false);
    if (name === 'logs') void refreshLogs();
  }

  function onFieldInput() {
    settingsDirty = true;
    configLoaded = false;
    setFormStatus('unsaved changes');
  }

  async function requestMode(mode) {
    if (!mode || mode === selectedMode) return;
    if (mode === 'plan') {
      selectedMode = mode;
      renderModePicker();
      onFieldInput();
      setFormStatus('save to apply plan mode');
      return;
    }
    var copy = MODE_CONFIRM[mode];
    if (!copy) return;
    var confirmed = await openModal({ title: copy.title, body: copy.body, confirmLabel: copy.label, danger: true });
    if (!confirmed) return;
    selectedMode = mode;
    renderModePicker();
    onFieldInput();
    setFormStatus('save to apply ' + mode + ' mode');
  }

  async function onSave(event) {
    if (event) event.preventDefault();
    if (!api || saving) return;
    if (!latestState || latestState.phase !== 'connected') {
      setFormStatus('agent not reachable — cannot save', 'bad');
      showToast('Local agent is not reachable', 'bad');
      return;
    }
    /* Validate the E2E field before anything is sent: the agent rejects
       non-empty secrets shorter than 8 chars, and '' is how E2E is disabled. */
    var e2eValue = '';
    if (e2eDirty) {
      e2eValue = inputValue('f-e2e').trim();
      if (e2eValue.length > 0 && e2eValue.length < E2E_MIN_LENGTH) {
        markInvalid('f-e2e', true);
        setE2eVisible(true);
        setInlineStatus('e2e-status', 'E2E secret must be at least ' + E2E_MIN_LENGTH + ' characters — or clear the field to disable E2E', 'bad');
        setFormStatus('E2E secret is too short — nothing was saved', 'bad');
        var e2eNode = $('f-e2e');
        if (e2eNode) e2eNode.focus();
        return;
      }
      if (e2eValue.length > E2E_MAX_LENGTH) {
        markInvalid('f-e2e', true);
        setInlineStatus('e2e-status', 'E2E secret is unreasonably long (max ' + E2E_MAX_LENGTH + ' characters)', 'bad');
        setFormStatus('E2E secret is too long — nothing was saved', 'bad');
        return;
      }
    }
    if (selectedMode !== 'plan' && selectedMode !== lastKnownMode) {
      var copy = MODE_CONFIRM[selectedMode];
      if (copy) {
        var ok = await openModal({ title: copy.title, body: copy.body, confirmLabel: copy.label, danger: true });
        if (!ok) return;
      }
    }
    var cfg = {
      hub: inputValue('f-hub'),
      room: inputValue('f-room'),
      name: inputValue('f-name'),
      tags: splitTags(inputValue('f-tags')),
      mode: selectedMode,
    };
    var token = inputValue('f-token');
    if (token.length > 0) cfg.token = token;
    if (e2eDirty) cfg.e2e = e2eValue;

    saving = true;
    var saveBtn = $('save-btn');
    if (saveBtn) saveBtn.disabled = true;
    setFormStatus('saving…', 'warn');
    var res = await api.saveConfig(cfg);
    saving = false;
    if (!res || !res.ok) {
      var message = res && res.error ? res.error.message : 'unknown error';
      setFormStatus('save failed: ' + message, 'bad');
      showToast('Save failed: ' + message, 'bad');
      if (saveBtn) saveBtn.disabled = false;
      return;
    }
    setInputValue('f-token', '');
    settingsDirty = false;
    e2eDirty = false;
    markInvalid('f-e2e', false);
    configLoaded = false;
    var applied = res.modeApplied ? ' and mode set to ' + selectedMode : '';
    setFormStatus('saved' + applied + ' — agent reconnecting', 'ok');
    showToast('Settings saved' + applied, 'ok');
    await refreshState();
    await loadConfigForm(true);
  }

  /* ------------------------------------------------------------- E2E secret */

  function onE2eShowToggle() {
    var input = $('f-e2e');
    setE2eVisible(Boolean(input && input.type === 'password'));
  }

  async function onCopyE2e() {
    if (!api || e2eBusy) return;
    var value = inputValue('f-e2e');
    if (!value) {
      setInlineStatus('e2e-status', 'nothing to copy — no E2E secret is set', 'warn');
      return;
    }
    var res = await api.copyText(value);
    if (!res || !res.ok) {
      var message = res && res.error ? res.error.message : 'unknown error';
      setInlineStatus('e2e-status', 'copy failed: ' + message, 'bad');
      showToast('Could not copy the E2E secret: ' + message, 'bad');
      return;
    }
    setInlineStatus('e2e-status', 'E2E secret copied to the clipboard', 'ok');
    showToast('E2E secret copied', 'ok');
  }

  async function onGenerateE2e() {
    if (!api || e2eBusy) return;
    if (!agentConnected()) {
      setInlineStatus('e2e-status', 'the local agent is not reachable — cannot generate a secret', 'bad');
      showToast('Local agent is not reachable', 'bad');
      return;
    }
    setE2eBusy(true);
    setInlineStatus('e2e-status', 'generating a new E2E secret…', 'warn');
    var res = await api.saveConfig({ generateE2e: true });
    setE2eBusy(false);
    if (!res || !res.ok) {
      var message = res && res.error ? res.error.message : 'unknown error';
      setInlineStatus('e2e-status', 'generate failed: ' + message, 'bad');
      showToast('E2E secret generation failed: ' + message, 'bad');
      return;
    }
    var generated = res.config && typeof res.config.e2e === 'string' ? res.config.e2e : '';
    if (!generated) {
      setInlineStatus('e2e-status', 'the agent returned no secret — its build may predate E2E generation; update and restart it', 'bad');
      showToast('E2E generation failed (agent returned no secret)', 'bad');
      return;
    }
    setInputValue('f-e2e', generated);
    e2eDirty = false;
    e2eSupported = true;
    markInvalid('f-e2e', false);
    setE2eVisible(false);
    configLoaded = true;
    setInlineStatus('e2e-status', 'E2E secret regenerated (' + generated.length + ' chars) and saved on the agent — copy it into every UI that manages this machine', 'ok');
    setFormStatus('E2E secret regenerated — other unsaved changes are kept', 'ok');
    showToast('E2E secret regenerated', 'ok');
    await refreshState();
  }

  /* -------------------------------------------------------- connection code */

  /**
   * Parse a connection code of the form
   *   aiomne://<host>[:port]?room=<room>&token=<token>[&e2e=<secret>]
   * and accept wss:// / ws:// URLs with the same query parameters.
   * Returns { hub, room, token, e2e } or throws an Error with a UI-ready reason.
   */
  function parseConnectionCode(text) {
    var raw = String(text || '').trim();
    if (!raw) throw new Error('paste a connection code first');
    var url;
    try {
      url = new URL(raw);
    } catch (err) {
      throw new Error('not a valid URL');
    }
    var scheme = String(url.protocol || '').toLowerCase();
    var hubScheme;
    if (scheme === 'aiomne:' || scheme === 'aideskhive:' || scheme === 'fleetkit:') hubScheme = 'wss';
    else if (scheme === 'wss:') hubScheme = 'wss';
    else if (scheme === 'ws:') hubScheme = 'ws';
    else throw new Error('must start with aiomne:// (or legacy aideskhive:// / fleetkit://), wss:// or ws://');
    if (url.username || url.password) throw new Error('must not embed credentials');
    var host = url.hostname;
    if (!host) throw new Error('is missing the hub host');
    if (url.pathname && url.pathname !== '/') throw new Error('must not contain a path');
    var room = (url.searchParams.get('room') || '').trim();
    var token = (url.searchParams.get('token') || '').trim();
    var e2e = (url.searchParams.get('e2e') || '').trim();
    if (!room) throw new Error('is missing the "room" parameter');
    if (!token) throw new Error('is missing the "token" parameter');
    if (e2e.length > 0 && e2e.length < E2E_MIN_LENGTH) {
      throw new Error('contains an E2E secret shorter than ' + E2E_MIN_LENGTH + ' characters');
    }
    if (e2e.length > E2E_MAX_LENGTH) throw new Error('contains an E2E secret longer than ' + E2E_MAX_LENGTH + ' characters');
    return {
      hub: hubScheme + '://' + host + (url.port ? ':' + url.port : ''),
      room: room,
      token: token,
      e2e: e2e,
    };
  }

  async function onApplyCode() {
    if (!api || applyingCode) return;
    var statusId = 'connect-code-status';
    if (!agentConnected()) {
      markInvalid('f-connect-code', false);
      setInlineStatus(statusId, 'the local agent is not reachable — cannot apply the code', 'bad');
      showToast('Local agent is not reachable', 'bad');
      return;
    }
    var parsed;
    try {
      parsed = parseConnectionCode(inputValue('f-connect-code'));
    } catch (err) {
      markInvalid('f-connect-code', true);
      setInlineStatus(statusId, 'invalid connection code: ' + err.message, 'bad');
      return;
    }
    markInvalid('f-connect-code', false);
    setInputValue('f-hub', parsed.hub);
    setInputValue('f-room', parsed.room);
    setInputValue('f-token', parsed.token);
    if (parsed.e2e) {
      setInputValue('f-e2e', parsed.e2e);
      e2eDirty = false;
      e2eSupported = true;
      markInvalid('f-e2e', false);
      setE2eVisible(false);
    }
    var patch = { hub: parsed.hub, room: parsed.room, token: parsed.token };
    if (parsed.e2e) patch.e2e = parsed.e2e;
    setApplyBusy(true);
    setInlineStatus(statusId, 'applying — saving hub, room and token on the local agent…', 'warn');
    var res = await api.saveConfig(patch);
    setApplyBusy(false);
    if (!res || !res.ok) {
      var message = res && res.error ? res.error.message : 'unknown error';
      markInvalid('f-connect-code', true);
      setInlineStatus(statusId, 'apply failed: ' + message, 'bad');
      showToast('Connection code could not be applied: ' + message, 'bad');
      return;
    }
    setInputValue('f-token', '');
    settingsDirty = false;
    e2eDirty = false;
    configLoaded = false;
    setInlineStatus(statusId, 'applied — hub ' + parsed.hub + ', room "' + parsed.room + '"; the agent is reconnecting', 'ok');
    showToast('Connection code applied', 'ok');
    await refreshState();
    await loadConfigForm(true);
  }

  async function onAutostartChange() {
    if (!api) return;
    var box = $('f-autostart');
    var wanted = Boolean(box && box.checked);
    var res = await api.setAutostart(wanted);
    if (!res || !res.ok) {
      if (box) box.checked = !wanted;
      showToast('Autostart change failed' + (res && res.error ? ': ' + res.error.message : ''), 'bad');
      return;
    }
    var note = $('autostart-note');
    if (note && res.detail) note.textContent = res.detail;
    showToast(wanted ? 'AIOmne will launch at login' : 'Autostart disabled', 'ok');
  }

  async function onPauseChange() {
    var box = $('f-paused');
    await setPaused(Boolean(box && box.checked));
  }

  async function onRestart() {
    var ok = await openModal({
      title: 'Restart AIOmne?',
      body: 'The desktop window will close and reopen. The local agent is not affected; this only reloads the client.',
      confirmLabel: 'Restart',
      danger: false,
    });
    if (!ok || !api) return;
    await api.restart();
  }

  /* ----------------------------------------------------------------- init */

  function wireEvents() {
    var tabs = document.querySelectorAll('.tab');
    for (var i = 0; i < tabs.length; i++) {
      (function (tab) {
        tab.addEventListener('click', function () {
          showPage(tab.dataset.page);
        });
      })(tabs[i]);
    }

    var goLogs = $('go-logs');
    if (goLogs) goLogs.addEventListener('click', function () {
      showPage('logs');
    });

    var form = $('settings-form');
    if (form) form.addEventListener('submit', onSave);

    var reload = $('reload-btn');
    if (reload) reload.addEventListener('click', function () {
      settingsDirty = false;
      configLoaded = false;
      void loadConfigForm(true);
    });

    var restart = $('restart-btn');
    if (restart) restart.addEventListener('click', onRestart);

    var fields = ['f-hub', 'f-token', 'f-room', 'f-name', 'f-tags'];
    for (var f = 0; f < fields.length; f++) {
      var node = $(fields[f]);
      if (node) node.addEventListener('input', onFieldInput);
    }

    /* E2E secret row: editing marks it dirty; Show/Copy/Generate are explicit. */
    var e2eInput = $('f-e2e');
    if (e2eInput) {
      e2eInput.addEventListener('input', function () {
        e2eDirty = true;
        markInvalid('f-e2e', false);
        setInlineStatus('e2e-status', 'unsaved E2E change — press Save & reconnect to apply', 'warn');
        onFieldInput();
      });
    }
    var e2eShow = $('e2e-show-btn');
    if (e2eShow) e2eShow.addEventListener('click', onE2eShowToggle);
    var e2eCopy = $('e2e-copy-btn');
    if (e2eCopy) {
      e2eCopy.addEventListener('click', function () {
        void onCopyE2e();
      });
    }
    var e2eGenerate = $('e2e-generate-btn');
    if (e2eGenerate) {
      e2eGenerate.addEventListener('click', function () {
        void onGenerateE2e();
      });
    }

    /* Connection code paste box (outside the settings form). */
    var applyCode = $('apply-code-btn');
    if (applyCode) {
      applyCode.addEventListener('click', function () {
        void onApplyCode();
      });
    }
    var codeInput = $('f-connect-code');
    if (codeInput) {
      codeInput.addEventListener('keydown', function (event) {
        if (event.key === 'Enter') {
          event.preventDefault();
          void onApplyCode();
        }
      });
      codeInput.addEventListener('input', function () {
        markInvalid('f-connect-code', false);
        setInlineStatus('connect-code-status', '', '');
      });
    }

    var modeButtons = document.querySelectorAll('#mode-picker .mode');
    for (var m = 0; m < modeButtons.length; m++) {
      (function (button) {
        button.addEventListener('click', function () {
          void requestMode(button.dataset.mode);
        });
      })(modeButtons[m]);
    }

    var autoBox = $('f-autostart');
    if (autoBox) autoBox.addEventListener('change', function () {
      void onAutostartChange();
    });

    var pausedBox = $('f-paused');
    if (pausedBox) pausedBox.addEventListener('change', function () {
      void onPauseChange();
    });

    var logsRefresh = $('logs-refresh');
    if (logsRefresh) logsRefresh.addEventListener('click', function () {
      void refreshLogs();
    });

    var logsClear = $('logs-clear');
    if (logsClear) logsClear.addEventListener('click', function () {
      logsClearedAt = Date.now();
      logsCache = [];
      renderLogs();
      renderActivity();
      showToast('Log view cleared (the agent keeps no log buffer)', 'warn');
    });

    var modalCancel = $('modal-cancel');
    if (modalCancel) modalCancel.addEventListener('click', function () {
      closeModal(false);
    });
    var modalConfirm = $('modal-confirm');
    if (modalConfirm) modalConfirm.addEventListener('click', function () {
      closeModal(true);
    });
    var modal = $('modal');
    if (modal) modal.addEventListener('click', function (event) {
      if (event.target === modal) closeModal(false);
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && modal && !modal.hidden) closeModal(false);
    });

    window.addEventListener('resize', function () {
      drawSpark('cpu-spark', cpuHistory, '#4f8cff');
      drawSpark('mem-spark', memHistory, '#34d399');
    });

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') {
        void refreshState();
        void pollMetrics();
      }
    });

    window.addEventListener('beforeunload', function () {
      for (var t = 0; t < timers.length; t++) clearInterval(timers[t]);
    });
  }

  function fatal(message) {
    var banner = $('overview-banner');
    if (banner) {
      banner.hidden = false;
      banner.dataset.kind = 'bad';
      var title = banner.querySelector('strong');
      var body = banner.querySelector('p');
      if (title) title.textContent = 'Desktop bridge unavailable';
      if (body) body.innerHTML = escapeHtml(message);
    }
    setText('status-left', 'bridge unavailable');
    setText('conn-label', 'offline');
    var pill = $('conn-pill');
    if (pill) pill.dataset.phase = 'offline';
    var btn = $('save-btn');
    if (btn) btn.disabled = true;
  }

  async function boot() {
    wireEvents();
    renderModePicker();
    setText('cpu-note', 'waiting for agent');
    setText('mem-note', 'waiting for agent');
    drawSpark('cpu-spark', cpuHistory, '#4f8cff');
    drawSpark('mem-spark', memHistory, '#34d399');

    var initialPage = (window.location.hash || '').replace(/^#\/?/, '');
    if (initialPage === 'settings' || initialPage === 'logs' || initialPage === 'overview') showPage(initialPage);

    if (!api) {
      fatal('window.aiomne is missing — the preload script did not load. Build the app first: node apps/desktop/build.cjs and launch with npx electron apps/desktop.');
      return;
    }

    api.onState(function (state) {
      applyState(state);
    });

    await refreshState();
    await pollMetrics();
    await refreshLogs();

    timers.push(setInterval(function () {
      void refreshState();
    }, 4000));
    timers.push(setInterval(function () {
      void pollMetrics();
    }, 2000));
    timers.push(setInterval(function () {
      void refreshLogs();
    }, 5000));
  }

  /* exposed for the tray "Open settings"-style navigation via executeJavaScript */
  window.aiomneGoPage = function (page) {
    showPage(page);
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      void boot();
    });
  } else {
    void boot();
  }
})();
