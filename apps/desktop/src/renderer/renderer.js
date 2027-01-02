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

  var i18n = window.aiomneI18n;
  var t = i18n.t;
  var bind = i18n.bind;
  var fmtClock = i18n.time;

  function explain(error) {
    return function () {
      var detail = error && error.message || '';
      var kind = error && error.kind || '';
      if (/token|unauthorized/i.test(kind)) return t('authError');
      if (/timeout|timed out/i.test(kind + ' ' + detail)) return t('timeout');
      if (/not_running|not_installed|ECONNREFUSED/i.test(kind + ' ' + detail)) return t('agentOffline');
      if (/hub.*(URL|ws:)/i.test(detail)) return t('invalidHub');
      if (kind === 'invalid') return t('invalid');
      return detail || t('unknownError');
    };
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
    if (d > 0) return t('daysHours', d, h);
    if (h > 0) return t('hoursMinutes', h, m);
    return t('minutesSeconds', m, s % 60);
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
      ctx.fillText(t('noSamples'), cssW / 2, cssH / 2);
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
  var managingServer = false;
  var configRequest = 0;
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
  var copyingCode = false;
  var copyResult = '';
  var updateRequest = null;
  var E2E_MIN_LENGTH = 8;
  var E2E_MAX_LENGTH = 512;

  function modeConfirmation(mode) {
    if (mode === 'edit') return {
      title: 'confirmEdit', body: latestState?.status?.editRestricted ? 'editWarning' : 'legacyEditWarning', label: 'enableEdit',
    };
    if (mode === 'bypass') return { title: 'confirmBypass', body: 'bypassWarning', label: 'enableBypass' };
  }

  function phaseLabel(state) {
    if (!state) return 'connecting';
    if (state.paused) return 'paused';
    if (state.phase === 'connected') return 'connected';
    if (state.phase === 'connecting') return 'connecting';
    return 'offline';
  }

  // A reachable local API can accept settings before the first Hub connection.
  // An older agent or a temporary network failure must not trigger setup.
  function needsSetup(state) {
    return state?.phase === 'connected' && state.status?.configured === false;
  }

  function joinedComputer(status) {
    return status?.caps?.['agent.joined'] === 1 || status?.joined === true || /^joined-[\w-]{22}$/.test(status?.id || '');
  }

  function supportsComputerInvites(status) {
    if (status?.caps) return status.caps['agent.invite'] === 1;
    if (typeof status?.canInvite === 'boolean') return status.canInvite;
    // Older Electron shells strip the capabilities, but preserve Agent.version.
    // 0.2.2 is the first signed Agent update that removed reusable code exports.
    if (window.__TAURI__ || !/^\d+\.\d+\.\d+$/.test(status?.version || '')) return false;
    var [major, minor, patch] = status.version.split('.').map(Number);
    return major > 0 || minor > 2 || (minor === 2 && patch >= 2);
  }

  function serverEditorVisible() {
    return managingServer || needsSetup(latestState);
  }

  // Only show the host and path. A URL may contain credentials or a query.
  function serverAddress(hub) {
    try {
      var url = new URL(hub);
      return url.host ? url.host + url.pathname.replace(/\/+$/, '') : '—';
    } catch (_) { return '—'; }
  }

  function updateSaveButton() {
    var button = $('save-btn');
    if (button) button.disabled = !latestState?.status || !agentConnected() || saving ||
      (serverEditorVisible() && !!$('server-fields')?.disabled);
  }

  function setServerFieldsReady(ready) {
    var fields = $('server-fields');
    if (fields) fields.disabled = !ready;
    updateSaveButton();
  }

  function renderServerPanel() {
    var status = latestState?.status;
    var configured = !!status && status.configured !== false;
    var open = serverEditorVisible();
    var manage = $('manage-server-btn');
    if (manage) {
      manage.hidden = !configured && !managingServer;
      manage.setAttribute('aria-expanded', String(open));
      manage.textContent = t(managingServer ? 'cancelServerEdit' : 'manageServer');
    }
    var shortcut = $('go-manage-server');
    if (shortcut) shortcut.hidden = !configured;
    for (var id of ['server-fields', 'code-editor']) {
      if ($(id)) $(id).hidden = !open;
    }
    for (var key of ['server-summary', 'server-status', 'copy-code-btn', 'copy-code-note', 'copy-code-status']) {
      if ($(key)) $(key).hidden = !configured;
    }
    setText('server-title', t(configured ? 'currentServer' : 'connectionCode'));
    var hint = document.querySelector('[data-i18n="settingsHint"]');
    if (hint) hint.textContent = t(needsSetup(latestState) ? 'firstSettingsHint' : open ? 'settingsHint' : 'localSettingsHint');
    var joined = joinedComputer(status);
    var devicesTab = document.querySelector('[data-page="devices"]');
    if (devicesTab) devicesTab.disabled = joined;
    var generate = $('e2e-generate-btn');
    if (generate) generate.disabled = joined || e2eBusy;
    if ($('f-e2e')) $('f-e2e').placeholder = t(joined ? 'joinedTokenHint' : 'e2eHint');
    if ($('copy-code-note')) $('copy-code-note').hidden = !configured || joined;
    if (!configured) return;
    var pill = $('server-status');
    if (pill) {
      pill.dataset.state = status.connected ? 'online' : 'offline';
      pill.textContent = t(status.connected ? 'hubOnline' : 'hubOffline');
    }
    setText('server-summary', t('serverSummary', serverAddress(status.hub), status.room || '—'));
  }

  function openServerEditor() {
    showPage('settings');
    if (!serverEditorVisible()) {
      managingServer = true;
      renderServerPanel();
      void loadConfigForm(true, true);
    }
    $('f-connect-code')?.focus();
  }

  function closeServerEditor() {
    managingServer = false;
    configRequest++;
    setServerFieldsReady(false);
    for (var id of ['f-connect-code', 'f-hub', 'f-room', 'f-name', 'f-tags', 'f-token', 'f-e2e']) setInputValue(id, '');
    setE2eVisible(false);
    markInvalid('f-connect-code', false);
    markInvalid('f-e2e', false);
    setInlineStatus('connect-code-status', '', '');
    setInlineStatus('e2e-status', '', '');
    e2eDirty = false;
    renderServerPanel();
  }

  function modeBlurb(mode, editAccess) {
    var labels = { plan: 'readOnly', edit: editAccess, bypass: 'fullAccess' };
    return labels[mode] ? t(mode) + ' (' + t(labels[mode]) + ')' : '—';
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
    if (state && state.phase === 'not_installed') return t('missingToken', escapeHtml(port), tokenFile);
    if (state && state.phase === 'not_running') return t('noAgent', escapeHtml(port));
    if (state && state.phase === 'unauthorized') return t('rejected', tokenFile);
    return t('controlError', escapeHtml((state && state.error) || t('unknownError')));
  }

  function renderBanners(state) {
    if (state.paused) {
      setBanner('overview-banner', 'warn', t('localPaused'), t('pauseBanner'), {
        label: t('resume'), onClick: function () { setPaused(false); },
      });
      setBanner('settings-banner', 'warn', t('localPaused'), t('pauseSettings'));
    } else if (needsSetup(state)) {
      setBanner('overview-banner', 'info', t('setupTitle'), t('setupHint'), {
        label: t('setupAction'), onClick: function () {
          showPage('settings');
          $('f-connect-code')?.focus();
        },
      });
      hideBanner('settings-banner');
    } else if (state.phase === 'connected') {
      hideBanner('overview-banner');
      hideBanner('settings-banner');
    } else if (state.phase === 'connecting') {
      setBanner('overview-banner', 'info', t('connectingLocal'), t('connectingBody', escapeHtml(state.tokenFile || '~/.aiomne/local-token.json')));
      setBanner('settings-banner', 'info', t('connectingLocal'), t('connectingSettings'));
    } else {
      setBanner('overview-banner', 'warn', t(state.phase === 'unauthorized' ? 'localRejected' : 'localStopped'), offlineBody(state));
      setBanner('settings-banner', 'warn', t('needAgent'), offlineBody(state));
    }
  }

  /* ---------------------------------------------------------- state render */

  function applyState(state, repaintOnly) {
    if (!state || typeof state !== 'object') return;
    if (state.status?.hub !== latestState?.status?.hub || state.status?.room !== latestState?.status?.room ||
        !state.status?.connected || state.paused) copyResult = '';
    latestState = state;
    renderCodeCopy();
    renderServerPanel();
    renderUpdates();
    if (currentPage === 'devices') syncPairing(repaintOnly);

    var pill = $('conn-pill');
    var label = phaseLabel(state);
    var setup = needsSetup(state);
    if (pill) pill.dataset.phase = label;
    setText('conn-label', t(setup && !state.paused ? 'localReady' : label));

    renderBanners(state);

    var status = state.status || null;
    setText('agent-name', status && status.name ? status.name : '—');
    setText('agent-id', status && status.id ? status.id : '—');
    var editAccess = status?.editRestricted ? 'editAccess' : 'legacyEditAccess';
    setText('edit-access', t(editAccess));
    setText('mode-text', status ? modeBlurb(status.mode, editAccess) : '—');
    setText('hub-url', setup ? '—' : serverAddress(status?.hub));
    setText('hub-room', !setup && status && status.room ? status.room : '—');
    setText('local-api', state.port ? '127.0.0.1:' + state.port : state.phase === 'not_installed' ? t('unavailable') : '—');

    var badge = $('mode-badge');
    if (badge) {
      badge.dataset.mode = status ? status.mode : 'unknown';
      badge.textContent = t(badge.dataset.mode);
    }

    var hubPill = $('hub-pill');
    if (hubPill) {
      if (setup) {
        hubPill.dataset.state = 'unknown';
        hubPill.textContent = t('unconfigured');
      } else if (status) {
        hubPill.dataset.state = status.connected ? 'online' : 'offline';
        hubPill.textContent = t(status.connected ? 'hubOnline' : 'hubOffline');
      } else {
        hubPill.dataset.state = 'unknown';
        hubPill.textContent = t('unknown');
      }
    }

    updateSaveButton();
    setText('save-btn', t(setup ? 'saveLocal' : 'save'));
    var tokenInput = $('f-token');
    if (tokenInput) tokenInput.placeholder = t(joinedComputer(status) ? 'joinedTokenHint' : setup ? 'firstTokenHint' : 'tokenHint');
    var codeHint = document.querySelector('[data-i18n="codeHint"]');
    if (codeHint) codeHint.textContent = t(setup ? 'firstCodeHint' : 'codeHint');

    var autoBox = $('f-autostart');
    if (autoBox) {
      if (document.activeElement !== autoBox) autoBox.checked = Boolean(state.autostart && state.autostart.enabled);
      autoBox.disabled = !state.autostart || state.autostart.supported === false;
    }
    var autoNote = $('autostart-note');
    if (autoNote) {
      autoNote.textContent = t(autoBox && autoBox.disabled
        ? (/source mode/i.test(state.autostart?.detail || '') ? 'sourceLogin' : 'unavailableLogin') : 'signedIn');
    }

    var pausedBox = $('f-paused');
    if (pausedBox && document.activeElement !== pausedBox) pausedBox.checked = Boolean(state.paused);

    setText('meta-token-file', state.tokenFile || '—');
    setText('meta-local-api', state.port ? '127.0.0.1:' + state.port : t('agentOffline'));
    var version = state.appVersion || state.versions?.app || '';
    setText('meta-app', 'AIOmne ' + version);
    setText('meta-runtime', window.__TAURI__ ? 'Tauri' : 'Electron ' + (state.electronVersion || '?') + ' / Node.js ' + (state.nodeVersion || '?'));
    setText('meta-platform', (state.platform || navigator.platform || '—') + ' ' + (state.arch || ''));

    setText('status-left', t('localAgent') + ' · ' + (state.port ? '127.0.0.1:' + state.port : t('unknown')) + ' · ' + t(label));
    setText('status-right', 'AIOmne ' + version);
    if (repaintOnly) return;

    if (state.phase === 'connected' && !status) {
      /* keep the mode button state in sync once the agent answers */
      return;
    }

    if (status && !settingsDirty && !configLoaded && state.phase === 'connected') {
      void loadConfigForm(false);
    }
  }

  function setFormStatus(key, kind, ...args) {
    setInlineStatus('form-status', key, kind, ...args);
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
  function setInlineStatus(id, key, kind, ...args) {
    var node = $(id);
    if (!node) return;
    bind(node, key, ...args);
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
      bind(btn, visible ? 'hide' : 'show');
      btn.setAttribute('aria-pressed', visible ? 'true' : 'false');
    }
  }

  function setE2eBusy(busy) {
    e2eBusy = Boolean(busy);
    renderCodeCopy();
    var ids = ['e2e-generate-btn', 'e2e-copy-btn', 'e2e-show-btn'];
    for (var i = 0; i < ids.length; i++) {
      var node = $(ids[i]);
      if (node) node.disabled = e2eBusy;
    }
  }

  function setApplyBusy(busy) {
    applyingCode = Boolean(busy);
    renderCodeCopy();
    var btn = $('apply-code-btn');
    if (btn) {
      btn.disabled = applyingCode;
      bind(btn, applyingCode ? 'applying' : 'apply');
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

  // IPC may reject instead of returning an error object (notably on Tauri).
  async function agentRequest(method, ...args) {
    try {
      return await api[method](...args);
    } catch (error) {
      return { ok: false, error: typeof error === 'string' ? { message: error } : error };
    }
  }

  async function loadConfigForm(force, keepMode) {
    if (!api) return;
    if (settingsDirty && !force) return;
    if (!latestState || latestState.phase !== 'connected') {
      setFormStatus('needConnection', 'warn');
      return;
    }
    // The collapsed view only needs /status. Do not load encryption keys
    // or populate the connection inputs until the user opens the editor.
    if (!serverEditorVisible()) {
      selectedMode = lastKnownMode = latestState.status?.mode || 'plan';
      renderModePicker();
      configLoaded = true;
      setFormStatus('', '');
      return;
    }
    var request = ++configRequest;
    // Keep code import available, but never submit empty or stale fields
    // while the local agent is loading the saved configuration.
    setServerFieldsReady(false);
    var res = await agentRequest('getConfig');
    if (request !== configRequest || !serverEditorVisible()) return;
    if (!res?.ok || !res.config) {
      setFormStatus('loadFailed', 'bad', explain(res?.error));
      return;
    }
    var cfg = res.config;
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
    if (joinedComputer(latestState.status) || joinedComputer(cfg)) {
      setInlineStatus('e2e-status', 'joinedEncryption', 'ok');
    } else if (!e2eSupported) {
      setInlineStatus('e2e-status', 'e2eUpgrade', 'warn');
    } else if (!cfg.e2e) {
      setInlineStatus('e2e-status', 'e2eNone', '');
    } else {
      setInlineStatus('e2e-status', 'e2eLoaded', 'ok');
    }
    if ((!keepMode && !settingsDirty) || selectedMode === lastKnownMode) selectedMode = cfg.mode || 'plan';
    lastKnownMode = cfg.mode || 'plan';
    renderModePicker();
    settingsDirty = selectedMode !== lastKnownMode;
    configLoaded = true;
    setServerFieldsReady(true);
    setFormStatus(settingsDirty ? 'unsaved' : 'loaded', settingsDirty ? '' : 'ok');
  }

  /* --------------------------------------------------------------- actions */

  function showToast(key, kind, ...args) {
    var toast = $('toast');
    if (!toast) return;
    bind(toast, key, ...args);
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
    bind($('modal-title'), options.title || 'confirm', options.subject);
    var body = $('modal-body');
    bind(body, options.body, options.subject);
    var confirmBtn = $('modal-confirm');
    if (confirmBtn) {
      bind(confirmBtn, options.confirmLabel || 'confirm');
      confirmBtn.classList.toggle('btn--danger', Boolean(options.danger));
      confirmBtn.classList.toggle('btn--primary', !options.danger);
    }
    modal.hidden = false;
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
    if (res?.state && res.ok) applyState(res.state);
    else if (res?.phase) applyState(res);
  }

  async function setPaused(paused) {
    if (!api) return;
    var res = await agentRequest('setPause', Boolean(paused));
    if (!res || !res.ok) {
      showToast('pauseFailed', 'bad');
      return;
    }
    await refreshState();
    showToast(res.paused ? 'localPaused' : 'localResumed', 'warn');
  }

  async function pollMetrics() {
    if (!api) return;
    var res = await api.getMetrics();
    if (!res) return;
    latestMetrics = res;
    renderMetrics(res, true);
  }

  var latestMetrics = null;

  function renderMetrics(res, append) {
    if (res.ok === false) {
      setText('cpu-note', t('agentOffline'));
      setText('mem-note', t('agentOffline'));
      return;
    }
    if (res.paused) {
      setText('cpu-note', t('paused'));
      setText('mem-note', t('paused'));
      return;
    }
    var sample = res.sample;
    if (!sample) return;

    var cpu = clampPct(sample.cpu ? sample.cpu.usage : NaN);
    var mem = clampPct(sample.mem ? sample.mem.usage : NaN);
    if (append) {
      pushHistory(cpuHistory, cpu);
      pushHistory(memHistory, mem);
    }

    setText('cpu-value', fmtPct(cpu));
    setText('mem-value', fmtPct(mem));
    var cores = sample.cpu && Array.isArray(sample.cpu.perCore) ? sample.cpu.perCore.length : 0;
    setText('cpu-note', cores > 0 ? t('cores', cores) : t('totalUsage'));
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
      view.textContent = t('noLogs');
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
      list.innerHTML = '<li class="muted">' + t('noEvents') + '</li>';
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
    if (!['overview', 'devices', 'settings', 'logs'].includes(name)) return;
    if (currentPage === 'devices' && name !== 'devices') resetPairing();
    currentPage = name;
    var tabs = document.querySelectorAll('.tab');
    for (var i = 0; i < tabs.length; i++) tabs[i].classList.toggle('is-active', tabs[i].dataset.page === name);
    var pages = document.querySelectorAll('.page');
    for (var p = 0; p < pages.length; p++) pages[p].classList.toggle('is-active', pages[p].id === 'page-' + name);
    if (name === 'settings' && !settingsDirty && !configLoaded) void loadConfigForm(false);
    if (name === 'logs') void refreshLogs();
    if (name === 'devices') syncPairing();
  }

  function onFieldInput() {
    settingsDirty = true;
    configLoaded = false;
    setFormStatus('unsaved');
  }

  async function requestMode(mode) {
    if (!mode || mode === selectedMode) return;
    if (mode === 'plan') {
      selectedMode = mode;
      renderModePicker();
      onFieldInput();
      setFormStatus('saveMode', '', () => t('plan'));
      return;
    }
    var copy = modeConfirmation(mode);
    if (!copy) return;
    var confirmed = await openModal({ title: copy.title, body: copy.body, confirmLabel: copy.label, danger: true });
    if (!confirmed) return;
    selectedMode = mode;
    renderModePicker();
    onFieldInput();
    setFormStatus('saveMode', '', () => t(mode));
  }

  async function onSave(event) {
    if (event) event.preventDefault();
    if (!api || saving || applyingCode || e2eBusy) return;
    if (serverEditorVisible() && $('server-fields')?.disabled) return;
    if (!latestState || latestState.phase !== 'connected') {
      setFormStatus('offlineSave', 'bad');
      showToast('agentOffline', 'bad');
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
        setInlineStatus('e2e-status', 'e2eMinimum', 'bad', E2E_MIN_LENGTH);
        setFormStatus('shortKey', 'bad');
        var e2eNode = $('f-e2e');
        if (e2eNode) e2eNode.focus();
        return;
      }
      if (e2eValue.length > E2E_MAX_LENGTH) {
        markInvalid('f-e2e', true);
        setInlineStatus('e2e-status', 'e2eMaximum', 'bad', E2E_MAX_LENGTH);
        setFormStatus('longKey', 'bad');
        return;
      }
    }
    if (selectedMode !== 'plan' && selectedMode !== lastKnownMode) {
      var copy = modeConfirmation(selectedMode);
      if (copy) {
        var ok = await openModal({ title: copy.title, body: copy.body, confirmLabel: copy.label, danger: true });
        if (!ok) return;
      }
    }
    var cfg = serverEditorVisible() ? {
      hub: inputValue('f-hub'),
      room: inputValue('f-room'),
      name: inputValue('f-name'),
      tags: splitTags(inputValue('f-tags')),
      mode: selectedMode,
    } : { mode: selectedMode };
    var token = serverEditorVisible() ? inputValue('f-token') : '';
    if (token.length > 0) cfg.token = token;
    if (serverEditorVisible() && e2eDirty) cfg.e2e = e2eValue;
    if (serverEditorVisible() && joinedComputer(latestState.status)) {
      // A joined computer has no editable room credentials. Ordinary changes to
      // its local name, tags or mode must not replace its independent identity.
      if (!token && !e2eDirty && cfg.hub === latestState.status.hub && cfg.room === latestState.status.room) {
        delete cfg.hub;
        delete cfg.room;
      } else if (!cfg.hub.trim() || !cfg.room.trim() || !token.trim() || !e2eValue) {
        setFormStatus('joinedManual', 'bad');
        return;
      } else {
        // Do not have the native shell re-apply the previous server's mode.
        delete cfg.mode;
      }
    }

    saving = true;
    renderCodeCopy();
    var saveBtn = $('save-btn');
    if (saveBtn) saveBtn.disabled = true;
    setFormStatus('saving', 'warn');
    var res = await agentRequest('saveConfig', cfg);
    saving = false;
    renderCodeCopy();
    if (!res || !res.ok) {
      var message = explain(res?.error);
      setFormStatus('saveFailed', 'bad', message);
      showToast('saveFailed', 'bad', message);
      updateSaveButton();
      return;
    }
    setInputValue('f-token', '');
    settingsDirty = false;
    e2eDirty = false;
    markInvalid('f-e2e', false);
    configLoaded = false;
    var localOnly = res.config?.hasToken === false || (needsSetup(latestState) && !token.trim());
    if (!localOnly) closeServerEditor();
    setFormStatus(localOnly ? 'savedLocal' : 'reconnecting', 'ok');
    var savedMode = selectedMode;
    showToast(localOnly ? 'savedLocal' : res.modeApplied ? 'savedMode' : 'saved', 'ok', () => t(savedMode));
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
      setInlineStatus('e2e-status', 'nothingToCopy', 'warn');
      return;
    }
    var res = await agentRequest('copyText', value);
    if (!res || !res.ok) {
      var message = explain(res?.error);
      setInlineStatus('e2e-status', 'copyFailed', 'bad', message);
      showToast('copyFailed', 'bad', message);
      return;
    }
    setInlineStatus('e2e-status', 'copied', 'ok');
    showToast('copied', 'ok');
  }

  async function onGenerateE2e() {
    if (!api || e2eBusy || joinedComputer(latestState?.status)) return;
    if (!agentConnected()) {
      setInlineStatus('e2e-status', 'offlineKey', 'bad');
      showToast('agentOffline', 'bad');
      return;
    }
    setE2eBusy(true);
    setInlineStatus('e2e-status', 'generating', 'warn');
    var res = await agentRequest('saveConfig', { generateE2e: true });
    setE2eBusy(false);
    if (!res || !res.ok) {
      var message = explain(res?.error);
      setInlineStatus('e2e-status', 'generateFailed', 'bad', message);
      showToast('generateFailed', 'bad', message);
      return;
    }
    var generated = res.config && typeof res.config.e2e === 'string' ? res.config.e2e : '';
    if (!generated) {
      setInlineStatus('e2e-status', 'missingKey', 'bad');
      showToast('missingKey', 'bad');
      return;
    }
    setInputValue('f-e2e', generated);
    e2eDirty = false;
    e2eSupported = true;
    markInvalid('f-e2e', false);
    setE2eVisible(false);
    configLoaded = true;
    setInlineStatus('e2e-status', 'generatedKey', 'ok', generated.length);
    setFormStatus('keptChanges', 'ok');
    showToast('generated', 'ok');
    await refreshState();
  }

  /* -------------------------------------------------------- connection code */

  function renderCodeCopy() {
    var manage = $('manage-server-btn');
    if (manage) manage.disabled = applyingCode || saving || e2eBusy;
    var button = $('copy-code-btn');
    if (!button) return;
    var status = latestState?.status;
    var blocked = joinedComputer(status) ? 'joinedRestricted'
      : latestState?.paused ? 'copyCodePaused'
      : !agentConnected() || !latestState.status?.connected ? 'copyCodeOffline'
      : !supportsComputerInvites(status) || typeof api?.copyConnectionCode !== 'function' ? 'copyCodeUpgrade'
      : !status.encrypted ? 'copyCodeEncrypt' : '';
    if (applyingCode || saving || e2eBusy) copyResult = '';
    button.disabled = Boolean(blocked || copyingCode || applyingCode || saving || e2eBusy);
    button.textContent = t(copyingCode ? 'copyingCode' : 'copyCode');
    var key = blocked || copyResult;
    setInlineStatus('copy-code-status', key, blocked || !key ? '' : key === 'copiedCode' ? 'ok' : 'bad');
  }

  async function onCopyCode() {
    if ($('copy-code-btn').disabled) return;
    copyingCode = true;
    copyResult = '';
    renderCodeCopy();
    // No arguments, form values or returned credentials cross this bridge.
    var result = await agentRequest('copyConnectionCode');
    copyingCode = false;
    var kind = result?.error?.kind;
    copyResult = result?.ok === true ? 'copiedCode'
      : kind === 'unsupported' ? 'copyCodeUpgrade'
      : kind === 'offline' ? 'copyCodeOffline'
      : kind === 'clipboard' ? 'clipboardFailed' : 'copyCodeFailed';
    renderCodeCopy();
  }

  // The legacy parameter names keep the signed renderer compatible with
  // installed shells. Only the invitation marker and one-time token are valid.
  function parseConnectionCode(text) {
    var raw = String(text || '').trim();
    if (!raw) throw new Error('codeEmpty');
    if (!/^(?:aiomne|wss?):\/\/[^/?#]/.test(raw) || /[\s\\]/.test(raw)) throw new Error('codeInvalid');
    if (raw.includes('#')) throw new Error('codeFragment');
    var url;
    try {
      url = new URL(raw.replace(/^aiomne:\/\//, 'wss://'));
    } catch (err) {
      throw new Error('codeInvalid');
    }
    if (url.username || url.password || /^[^:]+:\/\/[^/?]*@/.test(raw)) throw new Error('codeCredentials');
    if (url.protocol === 'ws:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('codeScheme');
    var match = /^\?room=aiomne-join-v1&token=(join1\.[\w-]{22}\.[\w-]{43})$/.exec(url.search);
    if (!match) throw new Error('codeInvalid');
    return { hub: url.origin + url.pathname.replace(/\/+$/, ''), room: 'aiomne-join-v1', token: match[1] };
  }

  async function onApplyCode() {
    if (!api || applyingCode || copyingCode || saving || e2eBusy) return;
    var statusId = 'connect-code-status';
    if (!agentConnected()) {
      markInvalid('f-connect-code', false);
      setInlineStatus(statusId, 'offlineCode', 'bad');
      showToast('agentOffline', 'bad');
      return;
    }
    if (!supportsComputerInvites(latestState.status)) {
      setInlineStatus(statusId, 'copyCodeUpgrade', 'bad');
      return;
    }
    var parsed;
    try {
      parsed = parseConnectionCode(inputValue('f-connect-code'));
    } catch (err) {
      markInvalid('f-connect-code', true);
      setInlineStatus(statusId, err.message, 'bad', E2E_MIN_LENGTH, E2E_MAX_LENGTH);
      return;
    }
    markInvalid('f-connect-code', false);
    setApplyBusy(true);
    var before = latestState.status;
    var confirmed = await openModal({
      title: 'joinComputer', subject: new URL(parsed.hub).host, body: 'joinAccess', confirmLabel: 'apply',
    });
    var after = latestState?.status;
    if (!confirmed || !agentConnected() || !supportsComputerInvites(after) || before.id !== after.id ||
        before.hub !== after.hub || before.room !== after.room) {
      setApplyBusy(false);
      if (confirmed) setInlineStatus(statusId, 'codeFailed', 'bad');
      return;
    }
    setInlineStatus(statusId, 'codeSaving', 'warn');
    var res = await agentRequest('saveConfig', parsed);
    setApplyBusy(false);
    if (!res || !res.ok) {
      markInvalid('f-connect-code', true);
      setInlineStatus(statusId, 'codeFailed', 'bad');
      showToast('codeFailed', 'bad');
      return;
    }
    setInputValue('f-token', '');
    setInputValue('f-connect-code', '');
    settingsDirty = false;
    e2eDirty = false;
    configLoaded = false;
    closeServerEditor();
    showToast('codeApplied', 'ok');
    await refreshState();
    await loadConfigForm(true);
  }

  /* ---------------------------------------------- desktop device pairing */
  // Only keep the invitation in this view. The list endpoint never returns
  // an old secret, even for a pending device.
  var pairing = null;
  var invitation = null;
  var inviteTimer;

  function hideInvitation() {
    invitation = null;
    clearTimeout(inviteTimer);
    $('pair-invite').hidden = true;
    $('pair-qr').removeAttribute('src');
    setText('pair-expiry', '');
  }

  function resetPairing() {
    pairing = null;
    hideInvitation();
    $('pair-devices').replaceChildren();
    setInputValue('pair-web', '');
    setInputValue('pair-name', '');
    setInputValue('pair-mode', 'plan');
    setInlineStatus('pair-status', '');
  }

  function webAddress(value) {
    try {
      var url = new URL(value);
      var local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
      if (url.username || url.password || /[?#]/.test(url.href) ||
          (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))) return '';
      return url.href;
    } catch (_) { return ''; }
  }

  function syncPairing(repaintOnly) {
    var status = latestState?.status;
    var hub = webAddress((status?.hub || '').replace(/^ws/, 'http'));
    var disabled = joinedComputer(status) ? 'joinedRestricted'
      : !agentConnected() || latestState.paused || !status?.connected ? 'pairOffline'
      : !status.encrypted ? 'pairEncryption' : typeof api?.manageDevices !== 'function' ? 'pairUpgrade' : '';
    var scope = JSON.stringify([status?.hub, status?.room, status?.id]);
    if (pairing && (scope !== pairing.scope || disabled)) resetPairing();
    var defaultWeb = hub ? new URL(hub).origin + '/' : '';
    $('pair-web').placeholder = defaultWeb;
    $('pair-enable').hidden = disabled !== 'pairEncryption' || !api?.manageDevices;
    setText('pair-server', !status?.configured && !status?.connected ? ''
      : t('serverSummary', serverAddress(status.hub), status.room));
    if (disabled) {
      $('pair-fields').disabled = $('pair-refresh').disabled = true;
      setInlineStatus('pair-status', disabled, 'warn');
      return;
    }
    if (!pairing) {
      pairing = { scope, defaultWeb, devices: [], busy: false };
      void deviceAction({ action: 'list' });
    } else if (repaintOnly) {
      renderDevices();
    }
  }

  function deviceTime(ms) {
    return new Date(ms).toLocaleString(document.documentElement.lang, { dateStyle: 'short', timeStyle: 'short' });
  }

  function renderDevices() {
    var list = $('pair-devices');
    list.replaceChildren();
    if (!pairing) return;
    if (invitation) {
      var pending = pairing.devices.find(d => d.id === invitation.id && !d.pairedAt);
      if (!pending || invitation.expiresAt <= Date.now()) hideInvitation();
      else setText('pair-expiry', t('pairExpiry', invitation.web, deviceTime(invitation.expiresAt)));
    }
    if (!pairing.devices.length) list.textContent = t('pairEmpty');
    pairing.devices.forEach(function (device) {
      var row = document.createElement('div');
      row.className = 'pair-row';
      var label = document.createElement('div');
      var title = document.createElement('strong');
      var computer = device.name?.startsWith('[AIOmne-PC] ');
      var labelText = computer ? t('pairComputer', device.name.slice('[AIOmne-PC] '.length)) : device.name || t('pairUnnamed');
      var name = labelText + ' · ' + device.id.slice(0, 6);
      title.textContent = name;
      var detail = document.createElement('small');
      detail.textContent = device.pairedAt
        ? t('pairReady', t(device.online ? 'connected' : 'offline'), deviceTime(device.pairedAt))
        : t('pairPending', deviceTime(device.expiresAt));
      label.append(title, detail);
      row.append(label);
      if (!computer) {
        var mode = $('pair-mode').cloneNode(true);
        mode.removeAttribute('id');
        mode.setAttribute('aria-label', name + ' · ' + t('pairMode'));
        mode.value = device.mode;
        mode.addEventListener('change', function () {
          var selected = mode.value;
          mode.value = device.mode;
          if (selected !== device.mode) void deviceAction({ action: 'update', id: device.id, mode: selected });
        });
        row.append(mode);
      }
      var revoke = document.createElement('button');
      revoke.type = 'button';
      revoke.className = 'btn btn--danger';
      revoke.textContent = t('pairRevoke');
      revoke.addEventListener('click', function () {
        void deviceAction({ action: 'revoke', id: device.id }, name);
      });
      row.append(revoke);
      list.appendChild(row);
    });
  }

  function showInvitation(reply, web) {
    var match = typeof reply.url === 'string' && /^([^#]+)#connect\/([\w-]{22})\.[\w-]{43}(?:\/[\w%!.~*'()-]+)?$/.exec(reply.url);
    if (!match || match[1] !== web || !/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(reply.qr) ||
        !Number.isSafeInteger(reply.expiresAt) || reply.expiresAt <= Date.now() ||
        !pairing.devices.some(d => d.id === match[2] && !d.pairedAt) || document.visibilityState === 'hidden') return false;
    hideInvitation();
    invitation = { id: match[2], url: reply.url, web, expiresAt: reply.expiresAt };
    $('pair-qr').src = reply.qr;
    $('pair-invite').hidden = false;
    inviteTimer = setTimeout(function () {
      hideInvitation();
      setInlineStatus('pair-status', 'pairExpired', 'warn');
      void deviceAction({ action: 'list' }, '', true);
    }, Math.min(600000, reply.expiresAt - Date.now()));
    return true;
  }

  async function deviceAction(request, name, background) {
    var state = pairing;
    if (!state || (state.busy && (!state.polling || background))) return;
    var creating = request.action === 'create';
    var revoking = request.action === 'revoke';
    var web = request.webUrl || state.defaultWeb;
    // A user action always takes priority over a background list refresh.
    state.busy = request;
    state.polling = background;
    if (!background) {
      $('pair-fields').disabled = $('pair-refresh').disabled = true;
      $('pair-devices').inert = true;
    }
    try {
      if (creating && (!web || !state.defaultWeb)) {
        setInlineStatus('pair-status', 'pairInvalid', 'bad');
        return;
      }
      if (creating && web !== state.defaultWeb && !await openModal({
        title: 'pairTrusted', body: 'pairTrustHint', subject: web, danger: true,
      })) return;
      if (pairing !== state) return;
      if (revoking && !await openModal({
        title: 'pairRemove', body: state.devices.some(d => d.id === request.id && d.name?.startsWith('[AIOmne-PC] '))
          ? 'pairRemoveComputer' : 'pairRemoveHint', subject: name, confirmLabel: 'pairRevoke', danger: true,
      })) return;
      if (request.mode && request.mode !== 'plan' && !await openModal({
        title: request.mode === 'bypass' ? 'confirmBypass' : 'confirmEdit',
        body: request.mode === 'bypass' ? 'bypassWarning' : 'editWarning', danger: true,
      })) return;
      if (pairing !== state) return;
      if (creating) hideInvitation();
      if (!background) setInlineStatus('pair-status', 'pairWait');
      var result = await agentRequest('manageDevices', request);
      if (pairing !== state || state.busy !== request) return;
      if (!result?.ok || !Array.isArray(result.devices)) {
        setInlineStatus('pair-status', result?.error?.kind === 'unsupported' ? 'pairUpgrade' : 'pairFailure', 'bad');
        return;
      }
      var changed = JSON.stringify(state.devices) !== JSON.stringify(result.devices);
      state.devices = result.devices;
      if (creating) {
        if (showInvitation(result, web)) {
          setInputValue('pair-name', '');
          setInputValue('pair-mode', 'plan');
          setInlineStatus('pair-status', '');
        } else setInlineStatus('pair-status', 'pairFailure', 'bad');
      } else if (!background) {
        setInlineStatus('pair-status', revoking ? 'pairRevoked' : request.action === 'update' ? 'pairSuccess' : '', 'ok');
      }
      if (!background || changed) renderDevices();
    } finally {
      if (state.busy === request) state.busy = false;
      if (!background && pairing === state) {
        $('pair-fields').disabled = $('pair-refresh').disabled = false;
        $('pair-devices').inert = false;
      }
    }
  }

  function createInvitation() {
    var address = inputValue('pair-web').trim();
    var webUrl = address && webAddress(address);
    if (address && !webUrl) return setInlineStatus('pair-status', 'pairInvalid', 'bad');
    void deviceAction({
      action: 'create', name: inputValue('pair-name').trim(), mode: inputValue('pair-mode'), webUrl,
    });
  }

  async function enablePairingEncryption() {
    var status = latestState?.status;
    if (!status?.connected || joinedComputer(status) || status.encrypted || $('pair-enable').disabled) return;
    if (!await openModal({ title: 'pairEnable', body: 'pairEnableHint', confirmLabel: 'pairEnable' })) return;
    $('pair-enable').disabled = true;
    try {
      var result = await agentRequest('manageDevices', {
        action: 'enableEncryption', hub: status.hub, room: status.room,
      });
      if (!result?.ok) showToast('pairFailure', 'bad');
      else { configLoaded = false; await refreshState(); }
    } finally {
      $('pair-enable').disabled = false;
    }
  }

  async function copyInvitation() {
    if (!invitation || invitation.expiresAt <= Date.now()) return hideInvitation();
    var result = await agentRequest('copyText', invitation.url);
    showToast(result?.ok ? 'pairCopied' : 'clipboardFailed', result?.ok ? 'ok' : 'bad');
  }

  // Updates belong to the local agent. They are independent of the Hub
  // connection and the settings form, including any unsaved server edits.
  var updateLabels = {
    idle: 'updatesIdle', checking: 'updatesChecking', current: 'updatesCurrent',
    downloading: 'updatesDownloading', ready: 'updatesReady', failed: 'updatesFailed',
    unsupported: 'updatesUnsupported',
  };

  function validUpdates(value) {
    return value && typeof value.enabled === 'boolean' && typeof value.state === 'string' &&
      Object.hasOwn(updateLabels, value.state);
  }

  function renderUpdates() {
    var box = $('f-updates'), check = $('updates-check'), message = $('updates-status');
    if (!box || !check || !message) return;
    var status = latestState?.status;
    var updates = status?.updates;
    var supported = agentConnected() && typeof api?.updateClient === 'function' && validUpdates(updates);
    var active = updates?.state === 'checking' || updates?.state === 'downloading';
    box.disabled = !supported || !!updateRequest;
    box.indeterminate = !supported;
    box.checked = updateRequest?.enabled ?? (supported && updates.enabled);
    check.disabled = box.disabled || active || updates.state === 'unsupported';
    var at = updates?.checkedAt;
    var last = Number.isFinite(at) && at > 0 && at <= 8.64e15
      ? new Date(at).toLocaleString(document.documentElement.lang, { dateStyle: 'short', timeStyle: 'short' }) : '—';
    setText('updates-meta', t('updatesMeta', status?.version || '—', last));
    var key = !agentConnected() ? 'agentOffline' : !supported ? 'updatesLegacy'
      : updateRequest?.check ? 'updatesChecking'
      : updates.state === 'idle' && !updates.enabled ? 'updatesOff' : updateLabels[updates.state];
    var version = typeof updates?.version === 'string' && updates.version ? ' ' + updates.version : '';
    var text = t(key, version);
    if (message.textContent !== text) message.textContent = text;
    message.dataset.kind = key === 'updatesFailed' ? 'bad' :
      key === 'updatesCurrent' || key === 'updatesReady' ? 'ok' : '';
    $('updates-note').hidden = !supported || updates.state === 'unsupported';
  }

  async function requestUpdate(request) {
    if (updateRequest || !agentConnected() || !validUpdates(latestState.status?.updates)) return;
    updateRequest = request;
    renderUpdates();
    var result = await agentRequest('updateClient', request);
    updateRequest = null;
    if (result?.ok && validUpdates(result.updates) && latestState.status &&
        (request.check || request.enabled === result.updates.enabled)) {
      latestState = { ...latestState, status: { ...latestState.status, updates: result.updates } };
    } else {
      showToast(result?.error?.kind === 'unsupported' ? 'updatesLegacy'
        : request.check ? 'updatesFailed' : 'updatesSaveFailed', 'bad');
    }
    renderUpdates();
  }

  async function onAutostartChange() {
    if (!api) return;
    var box = $('f-autostart');
    var wanted = Boolean(box && box.checked);
    var res = await agentRequest('setAutostart', wanted);
    if (!res || !res.ok) {
      if (box) box.checked = !wanted;
      showToast('loginFailed', 'bad', explain(res?.error));
      return;
    }
    showToast(wanted ? 'loginEnabled' : 'loginDisabled', 'ok');
  }

  async function onPauseChange() {
    var box = $('f-paused');
    await setPaused(Boolean(box && box.checked));
  }

  async function onRestart() {
    var ok = await openModal({
      title: 'confirmRestart',
      body: 'restartHint',
      confirmLabel: 'restart',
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

    $('pair-create')?.addEventListener('click', createInvitation);
    $('pair-enable')?.addEventListener('click', enablePairingEncryption);
    $('pair-copy')?.addEventListener('click', copyInvitation);
    $('pair-hide')?.addEventListener('click', hideInvitation);
    $('pair-refresh')?.addEventListener('click', function () { void deviceAction({ action: 'list' }); });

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
        setInlineStatus('e2e-status', 'keyDirty', 'warn');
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
    $('go-manage-server')?.addEventListener('click', openServerEditor);
    $('manage-server-btn')?.addEventListener('click', function () {
      if (!managingServer) return openServerEditor();
      closeServerEditor();
      settingsDirty = selectedMode !== lastKnownMode;
      setFormStatus(settingsDirty ? 'unsaved' : '', '');
      $('manage-server-btn').focus();
    });
    var copyCode = $('copy-code-btn');
    if (copyCode) copyCode.addEventListener('click', onCopyCode);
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

    var updateBox = $('f-updates');
    if (updateBox) updateBox.addEventListener('change', function () {
      void requestUpdate({ enabled: updateBox.checked });
    });
    var checkUpdates = $('updates-check');
    if (checkUpdates) checkUpdates.addEventListener('click', function () {
      void requestUpdate({ check: true });
    });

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
      showToast('logsCleared', 'warn');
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
      if (document.visibilityState === 'hidden' && invitation) hideInvitation();
      if (document.visibilityState === 'visible') {
        void refreshState();
        void pollMetrics();
      }
    });

    window.addEventListener('beforeunload', function () {
      for (var t = 0; t < timers.length; t++) clearInterval(timers[t]);
    });
  }

  function fatal() {
    setBanner('overview-banner', 'bad', t('bridgeUnavailable'), t('bridgeHint'));
    setText('status-left', t('bridgeUnavailable'));
    setText('conn-label', t('offline'));
    $('conn-pill').dataset.phase = 'offline';
    $('save-btn').disabled = true;
  }

  // Update the view in place. Switching language must not reset a draft or
  // initiate a config read, a reconnect or a second metrics sample.
  function repaintLanguage() {
    if (latestState) applyState(latestState, true);
    else if (!api) fatal();
    else {
      setText('conn-label', t('connecting'));
      setText('status-left', t('boot'));
      setText('mode-badge', t('unknown'));
      setText('hub-pill', t('unknown'));
    }
    if (latestMetrics) renderMetrics(latestMetrics, false);
    else {
      setText('cpu-note', t('waiting'));
      setText('mem-note', t('waiting'));
    }
    drawSpark('cpu-spark', cpuHistory, '#4f8cff');
    drawSpark('mem-spark', memHistory, '#34d399');
    renderLogs();
    renderActivity();
  }

  async function boot() {
    i18n.init(api, repaintLanguage);
    wireEvents();
    renderModePicker();
    bind($('e2e-show-btn'), 'show');
    bind($('apply-code-btn'), 'apply');
    repaintLanguage();

    var initialPage = (window.location.hash || '').replace(/^#\/?/, '');
    showPage(initialPage);

    if (!api) return;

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
      if (invitation && document.visibilityState === 'visible') void deviceAction({ action: 'list' }, '', true);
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
