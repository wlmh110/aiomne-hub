// macOS JavaScript for Automation. Run with /usr/bin/osascript -l JavaScript.
// A complete source install can start a local Agent on first use. Standalone
// menu archives and menus that already have an Agent parent only attach.
ObjC.import('AppKit');
ObjC.import('Foundation');

var name = 'AIOmne';
var home = ObjC.unwrap($.NSHomeDirectory());
var plist = home + '/Library/LaunchAgents/dev.aiomne.menubar.plist';
var nativeApp, statusItem, menu, actions, timer, agentParent;
var statusLine, modeLine, openItem, refreshItem, quitItem, webAddress, current;
var copyItem, copyWarning, copyTimer, ringImage;
var nodePath, sourceRoot, connectItem, connecting = false, startupPending;
var serverItem, serverMenu, serverHost, switchItem, hasServer = false;
var languageItem, languageMenu, languageWarning, languageChoices = [];
var overviewItem, overview, overviewOnly, lastCheck;
var permissionsItem, trayModes, changingMode = false;
var updatesItem, updatesMenu, updatesLine, autoItem, checkItem;
var pairingItem, pairingOpen = false, qrVisible = false;
var modes = ['plan', 'edit', 'bypass'];
var preference, locale, strings;
var languageFile = home + '/.aiomne/language.txt';
var languages = ['system', 'zh-CN', 'zh-TW', 'en'];
var translations = {
  'zh-CN': {
    overview: '本机概览', device: '设备名称', hub: '服务器', room: '房间', version: 'Agent 版本',
    permissions: '本机权限', encryption: '端到端加密', on: '已开启', off: '未开启',
    changeMode: '更改权限…', cancel: '取消', applyMode: '确认切换',
    confirmMode: '切换到“{mode}”吗？',
    modeNotice: 'AI 工具仍按自身权限执行任务。请仅在信任此房间的所有用户时启用。选择会保存到本机，已配置的 Agent 将重新连接。',
    modeChanged: '设备、服务器或权限已经变化。请核对当前状态后重试。',
    modeFailed: '无法确认权限已切换。请刷新本机概览，核对当前权限。',
    checked: '上次检查', automatic: '每 5 秒刷新', reload: '刷新',
    updates: '软件更新', autoUpdate: '自动更新', checkUpdate: '检查更新',
    updateFailed: '未能确认更新操作。请刷新本机概览后重试。',
    updateStates: {
      idle: '尚未检查更新', checking: '正在检查更新…', current: '已是最新版本',
      downloading: '正在下载更新…', ready: '更新已就绪，下次启动时生效',
      failed: '更新失败，请重试', unsupported: '当前安装不支持自动更新',
      missing: '请更新本机后台程序以使用软件更新'
    },
    access: {
      plan: '远程用户可以查看文件和 AI 会话，无法写入文件、运行命令或发送消息。',
      edit: '可操作 AI 会话，读写或删除文件。不能直接执行命令、使用终端或控制进程和服务。',
      legacyEdit: '编辑模式仍可能允许运行命令和控制系统。请更新并重启本机后台程序以启用限制。',
      bypass: '除编辑权限外，还可执行任意命令、使用终端、控制进程和服务。'
    },
    language: '语言', system: '跟随系统', saveFailed: '无法保存语言设置，请检查文件权限。',
    connected: '已连接服务器', connecting: '正在连接服务器…', waiting: '等待本机客户端启动',
    setup: '尚未配置服务器', connect: '粘贴连接码…', starting: '正在启动本机客户端…',
    manage: '管理服务器', change: '切换服务器…',
    accept: '接受邀请', paste: '请粘贴管理电脑生成的一次性邀请。旧连接码已停用。新电脑默认只读。',
    joinFailed: '未能兑换邀请。请检查服务器版本和网络。若邀请已使用或过期，请重新生成。',
    joined: '本机通过邀请加入。请在管理电脑上管理设备。',
    trustPc: '请确认邀请来自你信任的管理电脑。接受后将替换现有连接。即使本机只读，已配对的浏览器也能查看本机文件和会话。',
    manual: '手动配置', token: '服务器管理员令牌', key: '房间密钥（首次配置可留空）',
    manualHint: '仅用于管理电脑。请填写可信服务器的安全地址、房间、管理员令牌和房间密钥。首次连接后可在「设备配对」中生成密钥。',
    manualConfirm: '请核对服务器地址。管理员令牌将发送到此服务器，现有连接将被替换。',
    manualFailed: '设置未能保存，请核对连接信息和本机客户端版本。',
    pc: '电脑', removePc: '撤销会断开这台电脑的连接，或使待用邀请立即失效。',
    copy: '复制一次性电脑邀请', privateCode: '新版客户端 10 分钟内可用一次，新电脑默认只读',
    copied: '已复制一次性邀请', copyFailed: '无法复制邀请，请检查服务器版本和连接后重试。',
    upgrade: '请先更新并重新启动本机客户端，再使用电脑邀请。', ok: '知道了',
    offline: '后台连接程序未就绪', unknown: '未知权限',
    pairing: '设备配对', pairNext: '继续', pairNew: '配对新浏览器', pairName: '设备名称（选填）',
    pairNotice: '邀请仅限 10 分钟内使用一次，配对后长期有效。权限取设备授权和电脑本机设置中的较低者。只读也能查看会话和文件。给他人看单条会话，请在 WebUI 中分享。',
    pairPending: '待配对，有效至', pairOnline: '在线', pairOffline: '离线',
    pairCreate: '生成配对邀请', pairWeb: 'WebUI 地址（默认与服务器同域）',
    pairTrust: '仅在确认信任此网站时继续。网页可使用授予此浏览器的权限。',
    pairScan: '请仅用自己的可信设备扫码或打开链接。邀请有效至',
    pairCopy: '复制配对链接', pairCopied: '已复制配对链接。', pairHide: '隐藏',
    pairRevoke: '撤销', pairConfirm: '撤销设备后，该浏览器将断开连接，它创建的会话分享也会失效。撤销待用邀请后，链接立即失效。',
    pairRevoked: '已撤销授权。', pairSaved: '设备权限已更新。', pairEncryption: '请先开启端到端加密再配对。',
    pairEnable: '开启加密', pairSetup: '在本机生成端到端加密密钥并重连？若已有管理电脑，请取消并使用那台电脑的一次性邀请。',
    pairEnabled: '已开启端到端加密。重新连接后，请再次打开设备配对。',
    pairFailed: '未能确认操作结果，请检查服务器和 WebUI 地址后重试。', pairUpgrade: '请更新本机后台程序和服务器后重试。',
    modes: { plan: '只读', edit: '编辑', bypass: '完全访问' },
    open: '打开 WebUI', refresh: '刷新连接状态', quit: '退出菜单栏（保留后台连接）'
  },
  'zh-TW': {
    overview: '本機概覽', device: '裝置名稱', hub: '伺服器', room: '房間', version: 'Agent 版本',
    permissions: '本機權限', encryption: '端對端加密', on: '已開啟', off: '未開啟',
    changeMode: '更改權限…', cancel: '取消', applyMode: '確認切換',
    confirmMode: '切換到「{mode}」嗎？',
    modeNotice: 'AI 工具仍會依自身權限執行任務。請僅在信任此房間的所有使用者時啟用。選擇會儲存在本機，已設定的 Agent 將重新連線。',
    modeChanged: '裝置、伺服器或權限已變更。請核對目前狀態後再試。',
    modeFailed: '無法確認權限已切換。請重新整理本機概覽，查看目前的權限。',
    checked: '上次檢查', automatic: '每 5 秒重新整理', reload: '重新整理',
    updates: '軟體更新', autoUpdate: '自動更新', checkUpdate: '檢查更新',
    updateFailed: '無法確認更新操作。請重新整理本機概覽後再試。',
    updateStates: {
      idle: '尚未檢查更新', checking: '正在檢查更新…', current: '已是最新版本',
      downloading: '正在下載更新…', ready: '更新已就緒，下次啟動時生效',
      failed: '更新失敗，請重試', unsupported: '目前安裝不支援自動更新',
      missing: '請更新本機背景程式以使用軟體更新'
    },
    access: {
      plan: '遠端使用者可以查看檔案和 AI 對話，無法寫入檔案、執行指令或傳送訊息。',
      edit: '可操作 AI 對話，讀寫或刪除檔案。無法直接執行指令、使用終端機或控制程序和服務。',
      legacyEdit: '編輯模式仍可能允許執行指令和控制系統。請更新並重新啟動本機背景程式以啟用限制。',
      bypass: '除編輯權限外，還可執行任意指令、使用終端機、控制程序和服務。'
    },
    language: '語言', system: '跟隨系統', saveFailed: '無法儲存語言設定，請檢查檔案權限。',
    connected: '已連線至伺服器', connecting: '正在連線至伺服器…', waiting: '等待本機用戶端啟動',
    setup: '尚未設定伺服器', connect: '貼上連線碼…', starting: '正在啟動本機用戶端…',
    manage: '管理伺服器', change: '切換伺服器…',
    accept: '接受邀請', paste: '請貼上管理電腦產生的一次性邀請。舊連線碼已停用。新電腦預設唯讀。',
    joinFailed: '未能兌換邀請。請檢查伺服器版本和網路。若邀請已使用或過期，請重新產生。',
    joined: '本機透過邀請加入。請在管理電腦上管理裝置。',
    trustPc: '請確認邀請來自你信任的管理電腦。接受後會取代現有連線。即使本機唯讀，已配對的瀏覽器也能查看本機檔案及對話。',
    manual: '手動設定', token: '伺服器管理員權杖', key: '房間金鑰（首次設定可留空）',
    manualHint: '僅供管理電腦使用。請輸入可信任伺服器的安全網址、房間、管理員權杖及房間金鑰。首次連線後可在「裝置配對」產生金鑰。',
    manualConfirm: '請核對伺服器網址。管理員權杖將送到此伺服器，現有連線會被取代。',
    manualFailed: '設定未能儲存，請核對連線資訊及本機用戶端版本。',
    pc: '電腦', removePc: '撤銷會中斷這台電腦的連線，或使待用邀請立即失效。',
    copy: '複製一次性電腦邀請', privateCode: '新版用戶端 10 分鐘內可用一次，新電腦預設唯讀',
    copied: '已複製一次性邀請', copyFailed: '無法複製邀請，請檢查伺服器版本和連線後再試一次。',
    upgrade: '請先更新並重新啟動本機用戶端，再使用電腦邀請。', ok: '知道了',
    offline: '背景連線程式尚未就緒', unknown: '未知權限',
    pairing: '裝置配對', pairNext: '繼續', pairNew: '配對新瀏覽器', pairName: '裝置名稱（選填）',
    pairNotice: '邀請僅限 10 分鐘內使用一次，配對後長期有效。權限以裝置授權和電腦本機設定中較低的權限為準。唯讀也能查看對話和檔案。若要分享單一對話，請在 WebUI 操作。',
    pairPending: '待配對，有效至', pairOnline: '在線', pairOffline: '離線',
    pairCreate: '產生配對邀請', pairWeb: 'WebUI 網址（預設與伺服器同網域）',
    pairTrust: '請確認網站可信再繼續。網站可使用授予此瀏覽器的權限。',
    pairScan: '請只用自己的信任裝置掃碼或開啟連結。邀請有效至',
    pairCopy: '複製配對連結', pairCopied: '已複製配對連結。', pairHide: '隱藏',
    pairRevoke: '撤銷', pairConfirm: '撤銷裝置後，該瀏覽器會中斷連線，透過它建立的對話分享也會失效。撤銷待用邀請後，連結立即失效。',
    pairRevoked: '已撤銷授權。', pairSaved: '已更新裝置權限。', pairEncryption: '請先開啟端對端加密再配對。',
    pairEnable: '開啟加密', pairSetup: '在本機產生端對端加密金鑰並重新連線？若已有管理電腦，請取消並使用該電腦的一次性邀請。',
    pairEnabled: '已開啟端對端加密。重新連線後，請再次開啟裝置配對。',
    pairFailed: '無法確認操作結果，請檢查伺服器和 WebUI 網址後再試。', pairUpgrade: '請先更新本機背景程式及伺服器。',
    modes: { plan: '唯讀', edit: '編輯', bypass: '完整存取' },
    open: '開啟 WebUI', refresh: '重新整理連線狀態', quit: '結束選單列程式（保留背景連線）'
  },
  en: {
    overview: 'Device overview', device: 'Device name', hub: 'Server', room: 'Room', version: 'Agent version',
    permissions: 'Local permissions', encryption: 'End-to-end encryption', on: 'Enabled', off: 'Disabled',
    changeMode: 'Change permissions…', cancel: 'Cancel', applyMode: 'Switch mode',
    confirmMode: 'Switch to {mode}?',
    modeNotice: 'AI tools retain their own permissions. Only proceed if you trust everyone in this room. The Agent saves this choice locally and reconnects if configured.',
    modeChanged: 'The device, server or permissions changed. Check the current status and try again.',
    modeFailed: 'Could not confirm the change. Refresh the device overview to check the current permissions.',
    checked: 'Last checked', automatic: 'Refreshes every 5 seconds', reload: 'Refresh',
    updates: 'Software updates', autoUpdate: 'Automatic updates', checkUpdate: 'Check for updates',
    updateFailed: 'Could not confirm the update request. Refresh the device overview and try again.',
    updateStates: {
      idle: 'No update check yet', checking: 'Checking for updates…', current: 'Up to date',
      downloading: 'Downloading update…', ready: 'Update ready for the next launch',
      failed: 'Update failed. Try again.', unsupported: 'Automatic updates unavailable for this installation',
      missing: 'Update the local agent to manage software updates'
    },
    access: {
      plan: 'Remote users can read files and AI sessions. They cannot write files, run commands or send messages.',
      edit: 'Manage AI chats and read, write or delete files. No direct commands, terminal access or control of processes and services.',
      legacyEdit: 'Edit may still allow commands and system control. Update and restart the local agent to restrict access.',
      bypass: 'Full access adds arbitrary commands, terminal access and control of processes and services to Edit.'
    },
    language: 'Language', system: 'Follow system', saveFailed: 'Could not save the language. Check file permissions.',
    connected: 'Connected to server', connecting: 'Connecting to server…', waiting: 'Waiting for the local client',
    setup: 'Server not configured', connect: 'Paste connection code…', starting: 'Starting local client…',
    manage: 'Manage server', change: 'Switch server…',
    accept: 'Accept invitation', paste: 'Paste a one-time invitation from the administrator computer. Old codes are disabled. This Mac starts in read-only mode.',
    joinFailed: 'Could not redeem the invitation. Check the server version and connection. If used or expired, create another invitation.',
    joined: 'Use the administrator computer to manage devices.',
    trustPc: 'Only accept invitations from your own trusted administrator. This replaces any current connection. Paired browsers can view files and conversations on this Mac even in read-only mode.',
    manual: 'Manual setup', token: 'Server administrator token', key: 'Room key (optional for first setup)',
    manualHint: 'For administrator computers only. Enter the secure server URL, room, administrator token and room key. On first setup you can generate the key under Device pairing after connecting.',
    manualConfirm: 'Check the address carefully. Your administrator token will be sent to this server and any current connection will be replaced.',
    manualFailed: 'Could not save the settings. Check the connection details and local client version.',
    pc: 'Computer', removePc: 'Revoking disconnects the computer or immediately invalidates a pending invitation.',
    copy: 'Copy one-time computer invitation', privateCode: 'Updated clients only. Use once in 10 minutes. Read-only by default.',
    copied: 'One-time invitation copied', copyFailed: 'Could not copy the invitation. Check the server version and connection.',
    upgrade: 'Update and restart the local client to use computer invitations.', ok: 'OK',
    offline: 'Local agent unavailable', unknown: 'Unknown permissions',
    pairing: 'Device pairing', pairNext: 'Continue', pairNew: 'Pair a new browser', pairName: 'Device name (optional)',
    pairNotice: 'Use the invitation once within 10 minutes. Your browser stays paired. Each computer enforces the lower of its local and device permissions. Even read-only access includes conversations and files. Use WebUI to share just one chat.',
    pairPending: 'Pending until', pairOnline: 'Online', pairOffline: 'Offline',
    pairCreate: 'Create invitation', pairWeb: 'WebUI address (defaults to your server)',
    pairTrust: 'Only continue if you trust this site. It can use the permissions granted to this browser.',
    pairScan: 'Scan or open the link only on your own trusted device. Invitation expires',
    pairCopy: 'Copy pairing link', pairCopied: 'Pairing link copied.', pairHide: 'Hide',
    pairRevoke: 'Revoke', pairConfirm: 'Revoking a device also ends its conversation shares. Revoking a pending invitation invalidates its link immediately.',
    pairRevoked: 'Access revoked.', pairSaved: 'Device permissions updated.', pairEncryption: 'Enable end-to-end encryption before pairing.',
    pairEnable: 'Enable encryption', pairSetup: 'Generate a room key on this Mac and reconnect? If you have an administrator computer, cancel and use its one-time invitation.',
    pairEnabled: 'Encryption enabled. Open device pairing again after reconnecting.',
    pairFailed: 'Unable to confirm. Check the server and WebUI address and try again.', pairUpgrade: 'Update the local agent and server and try again.',
    modes: { plan: 'Read only', edit: 'Edit', bypass: 'Full access' },
    open: 'Open WebUI', refresh: 'Refresh connection status', quit: 'Quit menu bar app (keep agent running)'
  }
};

function item(label, action, parent) {
  var entry = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent(label, action || null, '');
  if (action) entry.target = actions;
  else entry.enabled = false;
  (parent || menu).addItem(entry);
  return entry;
}

// The macOS display language can differ from the region and terminal locale.
function systemLocale() {
  try {
    var tag = ObjC.unwrap($.NSLocale.preferredLanguages.firstObject).toLowerCase().replace(/_/g, '-');
    if (/^zh(-|$)/.test(tag)) {
      if (/^zh-hans(-|$)/.test(tag)) return 'zh-CN';
      return /^zh-(hant|tw|hk|mo|cht)(-|$)/.test(tag) ? 'zh-TW' : 'zh-CN';
    }
  } catch (_) { /* No preferred language available. */ }
  return 'en';
}

function readPreference() {
  try {
    var text = $.NSString.stringWithContentsOfFileEncodingError(languageFile, $.NSUTF8StringEncoding, null);
    var value = ObjC.unwrap(text).trim();
    if (languages.indexOf(value) >= 0) return value;
  } catch (_) { /* A missing or unreadable preference follows macOS. */ }
  return 'system';
}

function syncLanguage() {
  var chosen = readPreference();
  var resolved = chosen === 'system' ? systemLocale() : chosen;
  if (preference === chosen && locale === resolved) return;
  preference = chosen;
  locale = resolved;
  strings = translations[locale];
  if (overviewOnly) return;
  overviewItem.title = strings.overview;
  openItem.title = strings.open;
  connectItem.title = strings.connect;
  serverMenu.title = serverItem.title = strings.manage;
  switchItem.title = strings.change;
  pairingItem.title = strings.pairing;
  copyWarning.title = strings.privateCode;
  refreshItem.title = strings.refresh;
  quitItem.title = strings.quit;
  languageMenu.title = languageItem.title = strings.language;
  languageWarning.title = strings.saveFailed;
  languageChoices[0].title = strings.system;
  languageChoices.forEach(function (entry, i) { entry.state = languages[i] === chosen ? 1 : 0; });
}

function chooseLanguage(sender) {
  var choice = languages[sender.tag];
  if (!choice) return;
  try {
    var fs = $.NSFileManager.defaultManager;
    var made = fs.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(home + '/.aiomne', true, null, null);
    var saved = made && $(choice + '\n').writeToFileAtomicallyEncodingError(languageFile, true, $.NSUTF8StringEncoding, null);
    if (!saved) throw Error();
    syncLanguage();
    languageWarning.hidden = preference === choice;
    renderStatus();
  } catch (_) {
    languageWarning.hidden = false;
  }
}

function localRequest(operation, value) {
  if (['status', 'connection-code', 'mode', 'updates', 'devices', 'config'].indexOf(operation) < 0) return null;
  var body = {};
  if (operation === 'config') {
    body = value;
  } else if (operation === 'mode') {
    if (modes.indexOf(value) < 0) return null;
    body.mode = value;
  } else if (operation === 'updates') {
    if (value === 'check') body.check = true;
    else if (typeof value === 'boolean') body.enabled = value;
    else return null;
  } else if (operation === 'devices') {
    if (!value || ['list', 'create', 'update', 'revoke', 'enableEncryption'].indexOf(value.action) < 0) return null;
    body = value;
  }
  // Keep the local token out of argv. Ignore curl config and proxies, never
  // follow redirects, and keep the response exclusively in a private pipe.
  var file = home + '/.aiomne/local-token.json';
  var text = $.NSString.stringWithContentsOfFileEncodingError(file, $.NSUTF8StringEncoding, null);
  var config = JSON.parse(ObjC.unwrap(text));
  if (typeof config.token !== 'string' || !/^[a-zA-Z0-9_-]{16,256}$/.test(config.token) ||
      !Number.isInteger(config.port) || config.port < 1 || config.port > 65535) return null;
  var args = ['-q', '--silent', '--noproxy', '*', '--max-redirs', '0', '--max-time',
    operation === 'config' ? '20' : operation === 'devices' || operation === 'connection-code' ? '12' : '2',
    '--write-out', '\n%{http_code}'];
  var stdin = 'x-aiomne-token: ' + config.token + '\n';
  if (operation === 'config') {
    // Both the invitation and the local authorization header stay out of argv.
    // Both invitation redemption and manual setup use the private pipe.
    stdin = 'header = ' + JSON.stringify(stdin.trim()) + '\ndata = ' + JSON.stringify(JSON.stringify(body)) + '\n';
    args.push('--config', '-');
  } else args.push('--header', '@-');
  if (operation !== 'status') {
    args.push('--header', 'Content-Type: application/json');
    if (operation !== 'config') args.push('--data', JSON.stringify(body));
  }
  args.push('http://127.0.0.1:' + config.port + '/' + operation);
  var task = $.NSTask.alloc.init;
  var input = $.NSPipe.pipe, output = $.NSPipe.pipe;
  task.launchPath = '/usr/bin/curl';
  task.arguments = args;
  task.standardInput = input;
  task.standardOutput = output;
  task.standardError = $.NSFileHandle.fileHandleWithNullDevice;
  task.launch;
  var writer = input.fileHandleForWriting;
  try { writer.writeData($(stdin).dataUsingEncoding($.NSUTF8StringEncoding)); }
  finally { writer.closeFile; }
  var data = output.fileHandleForReading.readDataToEndOfFile;
  task.waitUntilExit;
  if (task.terminationStatus !== 0 || !data || !data.length) return null;
  var raw = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding));
  var status = raw.slice(-3);
  if ((operation === 'connection-code' || operation === 'devices') && (status === '404' || status === '405' || status === '501')) return { unsupported: true };
  if (status !== '200') return null;
  var response = JSON.parse(raw.slice(0, -4));
  return response.ok === true ? response : null;
}

function quietTask(executable, args) {
  var task = $.NSTask.alloc.init;
  task.launchPath = executable;
  task.arguments = args;
  task.standardInput = task.standardOutput = task.standardError = $.NSFileHandle.fileHandleWithNullDevice;
  return task;
}

function startSourceAgent() {
  // Give existing login jobs the first refresh interval. Never take over an
  // occupied port, even if its credentials are missing or belong to another user.
  var root = sourceRoot;
  sourceRoot = null;
  try {
    var files = $.NSFileManager.defaultManager;
    if (!files.isExecutableFileAtPath(nodePath) ||
        !files.fileExistsAtPath(root + '/packages/agent/src/index.ts') ||
        !files.fileExistsAtPath(root + '/node_modules/tsx/package.json')) return;
    var probe = quietTask('/usr/bin/nc', ['-z', '-w', '1', '127.0.0.1', '8791']);
    probe.launch;
    probe.waitUntilExit;
    if (probe.terminationStatus !== 1) return;
    var agent = quietTask(nodePath, ['--import', 'tsx', root + '/packages/agent/src/index.ts']);
    agent.currentDirectoryPath = root;
    agent.launch;
  } catch (_) { /* Keep the menu available for an externally started Agent. */ }
}

function computerInvitation(value) {
  if (typeof value !== 'string' || value.length > 4096 || /\s/.test(value)) return null;
  var parts = /^(aiomne|wss?):\/\/(\[[\da-fA-F:]+\]|[A-Za-z0-9.-]+)(:\d{1,5})?(\/[^\s?#\\]*)?\?room=aiomne-join-v1&token=(join1\.[\w-]{22}\.[\w-]{43})$/.exec(value);
  if (!parts || (parts[1] === 'ws' && ['127.0.0.1', 'localhost', '[::1]'].indexOf(parts[2]) < 0)) return null;
  var hub = (parts[1] === 'ws' ? 'ws' : 'wss') + '://' + parts[2] + (parts[3] || '') + (parts[4] || '').replace(/\/+$/, '');
  return { hub: hub, room: 'aiomne-join-v1', token: parts[5] };
}

function joinedComputer(status) {
  return !!status && ((status.caps && status.caps['agent.joined'] === 1) || /^joined-[\w-]{22}$/.test(status.id || ''));
}

function canInvite(status) {
  return !!(status && status.connected && status.caps && status.caps['agent.invite'] === 1 &&
    status.caps.e2e === 1 && !joinedComputer(status));
}

function manualSettings(before) {
  var view = $.NSView.alloc.initWithFrame($.NSMakeRect(0, 0, 380, 156));
  var fields = ['wss://…', strings.room, strings.token, strings.key].map(function (label, i) {
    var type = i < 2 ? $.NSTextField : $.NSSecureTextField;
    var field = type.alloc.initWithFrame($.NSMakeRect(0, 122 - i * 40, 380, 28));
    field.placeholderString = label;
    view.addSubview(field);
    return field;
  });
  fields[1].stringValue = 'main';
  try {
    if (pairingDialog(strings.manual, strings.manualHint, [strings.cancel, strings.pairNext], view) !== 1) return null;
    var values = fields.map(function (field) { return ObjC.unwrap(field.stringValue).trim(); });
    var hub = values[0].replace(/^http/, 'ws').replace(/\/+$/, '');
    var parts = /^(wss?):\/\/(\[[\da-fA-F:]+\]|[A-Za-z0-9.-]+)(:\d{1,5})?(?:\/[^\s?#\\]*)?$/.exec(hub);
    var room = values[1], token = values[2], key = values[3];
    if (!parts || (parts[1] === 'ws' && ['localhost', '[::1]', '127.0.0.1'].indexOf(parts[2]) < 0) ||
        !room || room === 'aiomne-join-v1' || room.length > 256 || !token || /^join1\.|^\*+$/.test(token) ||
        token.length > 4096 || key.length > 512 || ((key || before.configured !== false) && key.length < 8) ||
        values.some(function (value) { return /[\x00-\x1f\x7f]/.test(value); })) throw Error();
    return { hub: hub, room: room, token: token, e2e: key, mode: 'plan' };
  } finally {
    fields.forEach(function (field) { field.stringValue = ''; });
  }
}

// Signed menu updates do not replace an installed Connect.command helper.
// Redeem here so older helpers never interpret an invitation as a room token.
function connectToServer() {
  if (!current || connecting) return;
  if (!current.caps || current.caps['agent.invite'] !== 1) return pairingMessage(strings.upgrade);
  var before = current;
  connecting = true;
  var field, manual = false;
  try {
    renderStatus();
    field = $.NSSecureTextField.alloc.initWithFrame($.NSMakeRect(0, 0, 380, 28));
    field.placeholderString = 'aiomne://…';
    var choice = pairingDialog(strings.connect, strings.paste, [strings.cancel, strings.pairNext, strings.manual], field);
    if (choice !== 1 && choice !== 2) return;
    manual = choice === 2;
    var code = ObjC.unwrap(field.stringValue).trim();
    field.stringValue = '';
    var settings = manual ? manualSettings(before) : computerInvitation(code);
    if (!settings) return manual ? undefined : pairingMessage(strings.paste);
    var endpoint = webURL(settings.hub);
    if (!endpoint || pairingDialog(endpoint, manual ? strings.manualConfirm : strings.trustPc,
        [strings.cancel, manual ? strings.manual : strings.accept]) !== 1) return;
    var latest = localRequest('status');
    if (!latest || !latest.caps || latest.caps['agent.invite'] !== 1 ||
        ['id', 'pid', 'hub', 'room'].some(function (k) { return before[k] !== latest[k]; })) throw Error();
    var result = localRequest('config', settings);
    if (!result || !result.config || (manual ? !result.config.hasToken :
        result.config.id !== 'joined-' + settings.token.split('.')[1])) throw Error();
  } catch (_) {
    pairingMessage(manual ? strings.manualFailed : strings.joinFailed);
  } finally {
    if (field) field.stringValue = '';
    connecting = false;
    refresh();
  }
}

function copyConnectionCode() {
  if (!canInvite(current)) return;
  if (copyTimer) { copyTimer.invalidate; clearCopy(); }
  var failure = strings.copyFailed;
  try {
    var reply = localRequest('connection-code');
    if (reply && reply.unsupported) failure = strings.upgrade;
    if (!reply || !reply.ok || !computerInvitation(reply.code)) throw Error();
    var board = $.NSPasteboard.generalPasteboard;
    board.clearContents;
    if (!board.setStringForType(reply.code, $.NSPasteboardTypeString)) throw Error();
  } catch (_) {
    var alert = $.NSAlert.alloc.init;
    alert.messageText = name;
    alert.informativeText = failure;
    alert.addButtonWithTitle(strings.ok);
    alert.runModal;
    return;
  }
  // The menu closes when clicked. Briefly show a checkmark on the menu bar.
  copyTimer = $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(3, actions, 'clearCopy:', null, false);
  statusItem.button.image = null;
  statusItem.button.title = '✓';
  renderStatus();
}

function clearCopy() {
  copyTimer = null;
  statusItem.button.title = ringImage ? '' : name;
  if (ringImage) statusItem.button.image = ringImage;
  renderStatus();
}

function webURL(hub) {
  // Preserve only the scheme, host and optional port. Never copy credentials.
  var match = /^(wss?|https?):\/\/(\[[0-9a-f:]+\]|[a-z0-9.-]+)(:\d{1,5})?(?:[/?#]|$)/i.exec(hub || '');
  if (!match) return '';
  return (/s$/i.test(match[1]) ? 'https://' : 'http://') + match[2] + (match[3] || '') + '/';
}

function serverLabel() {
  return webAddress ? webAddress.replace(/^https?:\/\//, '').slice(0, -1) : '';
}

// The standalone helper ships as a single JXA file. Keep the invitation and
// its PNG in memory, never in a menu title, process argument, log or file.
function pairingDialog(title, detail, buttons, view) {
  var alert = $.NSAlert.alloc.init;
  alert.messageText = title;
  alert.informativeText = detail;
  if (view) alert.accessoryView = view;
  buttons.forEach(function (button) { alert.addButtonWithTitle(button); });
  nativeApp.activateIgnoringOtherApps(true);
  return Number(alert.runModal) - 1000;
}

function pairingMessage(message) {
  pairingDialog(strings.pairing, message, [strings.ok]);
}

function pairingPopup(labels, index) {
  var popup = $.NSPopUpButton.alloc.initWithFramePullsDown($.NSMakeRect(0, 0, 380, 30), false);
  labels.forEach(function (label) { popup.addItemWithTitle(label); });
  popup.selectItemAtIndex(index);
  return popup;
}

function deviceLabel(device) {
  var label = String(device.name || 'WebUI').replace(/[\r\n\t]/g, ' ').slice(0, 80);
  if (computerRecord(device)) label = strings.pc + ' · ' + label.slice('[AIOmne-PC] '.length);
  return label + ' · ' + device.id.slice(0, 6);
}

function computerRecord(device) {
  return !!device && String(device.name || '').indexOf('[AIOmne-PC] ') === 0;
}

function pairingRequest(before, request) {
  // A server change in a second desktop window invalidates a pending prompt.
  var latest = localRequest('status');
  if (!latest || !latest.connected || joinedComputer(latest) || !latest.caps || (latest.caps.e2e === 1) === (request.action === 'enableEncryption') ||
      ['id', 'pid', 'hub', 'room'].some(function (k) { return before[k] !== latest[k]; })) throw Error();
  var result = localRequest('devices', request);
  if (result && result.unsupported) throw Error('upgrade');
  if (!result || !Array.isArray(result.devices) || !result.devices.every(function (d) {
    return d && /^[\w-]{22}$/.test(d.id) && modes.indexOf(d.mode) >= 0;
  })) throw Error();
  return result;
}

function showPairingCode(reply) {
  var parts = typeof reply.url === 'string' && /^(https?:\/\/[^#?\s@]+)#connect\/([\w-]{22})\.[\w-]{43}(?:\/[\w%!.~*'()-]+)?$/.exec(reply.url);
  if (!parts || !reply.devices.some(function (d) { return d.id === parts[2] && !d.pairedAt; }) ||
      !Number.isSafeInteger(reply.expiresAt) || reply.expiresAt <= Date.now() ||
      !/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(reply.qr)) throw Error();
  var data = $.NSData.alloc.initWithBase64EncodedStringOptions(reply.qr.split(',')[1], 0);
  var image = $.NSImage.alloc.initWithData(data);
  if (!image || !image.isValid) throw Error();
  var qr = $.NSImageView.alloc.initWithFrame($.NSMakeRect(0, 0, 280, 280));
  qr.image = image;
  qr.imageScaling = 0; // NSImageScaleProportionallyDown
  var ttl = Math.min(600, (reply.expiresAt - Date.now()) / 1000);
  if (ttl <= 0) return;
  // NSAlert runs a nested modal run loop. A default-mode timer won't fire.
  var end = $.NSTimer.timerWithTimeIntervalTargetSelectorUserInfoRepeats(ttl, actions, 'expirePairing:', null, false);
  $.NSRunLoop.currentRunLoop.addTimerForMode(end, $.NSModalPanelRunLoopMode);
  qrVisible = true;
  var pressed;
  try {
    var detail = parts[1] + '\n' + strings.pairScan + ' ' + new Date(reply.expiresAt).toLocaleString();
    pressed = pairingDialog(strings.pairing, detail, [strings.pairHide, strings.pairCopy], qr);
  } finally {
    qrVisible = false;
    end.invalidate;
    qr.image = null;
  }
  if (pressed !== 1 || Date.now() >= reply.expiresAt) return;
  var board = $.NSPasteboard.generalPasteboard;
  board.clearContents;
  if (!board.setStringForType(reply.url, $.NSPasteboardTypeString)) throw Error();
  pairingMessage(strings.pairCopied);
}

function editPairing(before, device) {
  if (computerRecord(device)) {
    if (pairingDialog(deviceLabel(device), strings.removePc, [strings.cancel, strings.pairRevoke]) !== 1) return;
    pairingRequest(before, { action: 'revoke', id: device.id });
    return pairingMessage(strings.pairRevoked);
  }
  var popup = pairingPopup(modes.map(function (mode) { return strings.modes[mode]; }), device ? modes.indexOf(device.mode) : 0);
  var title = device ? deviceLabel(device) : strings.pairNew;
  var view = popup;
  var nameField, webField;
  var defaults = webURL(before.hub);
  var buttons = [strings.cancel, strings.applyMode, strings.pairRevoke];
  if (!device) {
    view = $.NSView.alloc.initWithFrame($.NSMakeRect(0, 0, 380, 152));
    nameField = $.NSTextField.alloc.initWithFrame($.NSMakeRect(0, 120, 380, 26));
    nameField.placeholderString = strings.pairName;
    var label = $.NSTextField.labelWithString(strings.pairWeb);
    label.frame = $.NSMakeRect(0, 86, 380, 22);
    webField = $.NSTextField.alloc.initWithFrame($.NSMakeRect(0, 55, 380, 26));
    webField.placeholderString = defaults;
    [nameField, label, webField, popup].forEach(function (field) { view.addSubview(field); });
    buttons = [strings.cancel, strings.pairCreate];
  }
  var choice = pairingDialog(title, defaults + ' · ' + String(before.room || '') + '\n' + strings.pairNotice, buttons, view);
  if (choice === 2 && device) {
    if (pairingDialog(title, strings.pairConfirm, [strings.cancel, strings.pairRevoke]) !== 1) return;
    pairingRequest(before, { action: 'revoke', id: device.id });
    return pairingMessage(strings.pairRevoked);
  }
  if (choice !== 1) return;
  var mode = modes[Number(popup.indexOfSelectedItem)];
  if (!mode || (device && mode === device.mode)) return;
  if (mode !== 'plan' && pairingDialog(strings.modes[mode], strings.access[mode] + '\n\n' + strings.pairNotice,
      [strings.cancel, strings.pairNext]) !== 1) return;
  if (device) {
    pairingRequest(before, { action: 'update', id: device.id, mode: mode });
    return pairingMessage(strings.pairSaved);
  }
  var labelText = ObjC.unwrap(nameField.stringValue).trim();
  var address = ObjC.unwrap(webField.stringValue).trim();
  if (labelText.length > 80 || address.length > 1024 || (address &&
      (!/^https?:\/\//i.test(address) || /[?#@\s\\]/.test(address)))) throw Error();
  if (address && address !== defaults && pairingDialog(address, strings.pairTrust, [strings.cancel, strings.pairNext]) !== 1) return;
  showPairingCode(pairingRequest(before, { action: 'create', name: labelText, mode: mode, webUrl: address }));
}

function showPairing() {
  if (pairingOpen || !current || !current.connected || joinedComputer(current)) return;
  if (!current.caps) return pairingMessage(strings.pairEncryption);
  var before = current;
  pairingOpen = true;
  try {
    if (before.caps.e2e !== 1) {
      if (pairingDialog(strings.pairing, serverLabel() + '\n' + strings.pairSetup, [strings.cancel, strings.pairEnable]) !== 1) return;
      pairingRequest(before, { action: 'enableEncryption', hub: before.hub, room: before.room });
      return pairingMessage(strings.pairEnabled);
    }
    var devices = pairingRequest(before, { action: 'list' }).devices;
    if (!devices.length) return editPairing(before);
    var options = devices.map(function (device) {
      var state = device.pairedAt ? (device.online ? strings.pairOnline : strings.pairOffline)
        : strings.pairPending + ' ' + new Date(device.expiresAt).toLocaleString();
      return deviceLabel(device) + (computerRecord(device) ? '' : ' · ' + strings.modes[device.mode]) + ' · ' + state;
    });
    var select = pairingPopup([strings.pairNew].concat(options), 0);
    if (pairingDialog(strings.pairing, serverLabel() + ' · ' + String(before.room || '') + '\n\n' + strings.pairNotice,
        [strings.cancel, strings.pairNext], select) !== 1) return;
    var index = Number(select.indexOfSelectedItem);
    if (index === 0 || devices[index - 1]) editPairing(before, devices[index - 1]);
  } catch (error) {
    pairingMessage(error.message === 'upgrade' ? strings.pairUpgrade : strings.pairFailed);
  } finally {
    pairingOpen = false;
    refresh();
  }
}

function createModeMenu(context) {
  var popup = $.NSMenu.alloc.initWithTitle('');
  popup.autoenablesItems = false;
  var heading = context ? item('', null, popup) : null;
  var choices = modes.map(function (mode, index) {
    var choice = item('', 'chooseMode:', popup);
    choice.tag = index;
    return choice;
  });
  return { menu: popup, heading: heading, choices: choices };
}

function canChangeMode() {
  return !!current && modes.indexOf(current.mode) >= 0 && !changingMode && !connecting;
}

function restrictsEdit(status) {
  return !!(status && status.caps && status.caps['mode.editRestricted'] === 1);
}

function modeDescription(mode) {
  return strings.access[mode === 'edit' && !restrictsEdit(current) ? 'legacyEdit' : mode];
}

function renderModes(group) {
  var allowed = canChangeMode();
  group.menu.title = strings.permissions;
  if (group.heading) group.heading.title = strings.permissions;
  group.choices.forEach(function (choice, i) {
    var mode = modes[i];
    choice.title = strings.modes[mode];
    choice.toolTip = modeDescription(mode);
    choice.state = current && current.mode === mode ? 1 : 0;
    choice.enabled = allowed;
  });
}

function confirmMode(mode) {
  var prompt = $.NSAlert.alloc.init;
  prompt.messageText = strings.confirmMode.replace('{mode}', strings.modes[mode]);
  var host = serverLabel();
  var context = host ? host + ' · ' + String(current.room || '').replace(/[\r\n\t]/g, ' ') : strings.setup;
  prompt.informativeText = context + '\n\n' + modeDescription(mode) + '\n\n' + strings.modeNotice;
  // Make the default response safe for Return, Escape and dismissed dialogs.
  prompt.addButtonWithTitle(strings.cancel);
  prompt.addButtonWithTitle(strings.applyMode);
  nativeApp.activateIgnoringOtherApps(true);
  return Number(prompt.runModal) === 1001; // NSAlertSecondButtonReturn
}

function chooseMode(sender) {
  var next = modes[Number(sender.tag)];
  if (!next || !canChangeMode() || next === current.mode) return;
  var before = current;
  var failure;
  changingMode = true;
  try {
    if (next !== 'plan' && !confirmMode(next)) return;
    // A second overview or desktop client can change the target during a prompt.
    var latest = localRequest('status');
    if (!latest || (next === 'edit' && restrictsEdit(before) !== restrictsEdit(latest)) ||
        ['id', 'pid', 'configured', 'hub', 'room', 'mode'].some(function (key) {
      return before[key] !== latest[key];
    })) {
      failure = strings.modeChanged;
    } else {
      var reply = localRequest('mode', next);
      if (!reply || reply.mode !== next) failure = strings.modeFailed;
    }
  } catch (_) {
    failure = strings.modeFailed;
  } finally {
    changingMode = false;
    refresh();
  }
  // Never move the checkmark optimistically. Show only the reported mode.
  if (failure || !current || current.mode !== next) {
    var alert = $.NSAlert.alloc.init;
    alert.messageText = strings.permissions;
    alert.informativeText = failure || strings.modeFailed;
    alert.addButtonWithTitle(strings.ok);
    alert.runModal;
  }
}

function showModes(sender) {
  if (!overview || !canChangeMode()) return;
  overview.modes.menu.popUpMenuPositioningItemAtLocationInView(overview.modes.heading, $.NSMakePoint(0, 0), sender);
}

function updateInfo(status) {
  var info = status && status.updates;
  if (!info || typeof info.enabled !== 'boolean' ||
      ['idle', 'checking', 'current', 'downloading', 'ready', 'failed', 'unsupported'].indexOf(info.state) < 0) return null;
  return info;
}

function canCheck(info) {
  return !!info && ['checking', 'downloading', 'unsupported'].indexOf(info.state) < 0;
}

function requestUpdate(check) {
  var info = updateInfo(current);
  if (!info || info.state === 'unsupported' || (check && !canCheck(info))) return;
  var value = check ? 'check' : !info.enabled;
  var confirmed;
  try {
    confirmed = updateInfo(localRequest('updates', value));
  } catch (_) { /* Reload the actual settings on failure. */ }
  // NSButton toggles itself before firing. Always restore the Agent's reported state.
  refresh();
  var latest = updateInfo(current);
  if (!confirmed || confirmed.state === 'unsupported' ||
      (!check && (confirmed.enabled !== value || !latest || latest.enabled !== value))) {
    var alert = $.NSAlert.alloc.init;
    alert.messageText = strings.updates;
    alert.informativeText = strings.updateFailed;
    alert.addButtonWithTitle(strings.ok);
    alert.runModal;
  }
}

function renderUpdates() {
  var info = updateInfo(current);
  var supported = !!info && info.state !== 'unsupported';
  var summary = !current ? strings.offline : strings.updateStates[info ? info.state : 'missing'];
  if (info && typeof info.version === 'string' && /^[a-zA-Z0-9._+-]{1,48}$/.test(info.version)) {
    summary += ' · ' + info.version;
  }
  var details = summary;
  if (info && typeof info.checkedAt === 'number' && info.checkedAt > 0 && info.checkedAt < 8640000000000000) {
    details += '\n' + strings.checked + ' ' + new Date(info.checkedAt).toLocaleString(locale);
  }
  function controls(toggle, check) {
    toggle.title = strings.autoUpdate;
    toggle.enabled = supported;
    toggle.state = supported && info.enabled ? 1 : 0;
    check.title = strings.checkUpdate;
    check.enabled = canCheck(info);
  }
  if (overview) {
    controls(overview.autoUpdate, overview.checkUpdate);
    overview.updates.stringValue = summary;
    overview.updates.toolTip = details;
  }
  if (!overviewOnly) {
    updatesItem.title = updatesMenu.title = strings.updates;
    updatesLine.title = summary;
    updatesLine.toolTip = details;
    controls(autoItem, checkItem);
  }
}

// The menu helper is also distributed as a single script. Use AppKit directly
// and reuse the existing /status snapshot, never /config or the connection code.
function createOverview() {
  var win = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer(
    $.NSMakeRect(0, 0, 544, 510), 7, 2, false); // titled, closable, miniaturizable
  win.releasedWhenClosed = false;
  win.center;
  var view = win.contentView;
  function label(x, y, width, height, size, bold) {
    var field = $.NSTextField.labelWithString('');
    field.frame = $.NSMakeRect(x, y, width, height);
    field.font = bold ? $.NSFont.boldSystemFontOfSize(size) : $.NSFont.systemFontOfSize(size);
    field.textColor = bold ? $.NSColor.labelColor : $.NSColor.secondaryLabelColor;
    field.lineBreakMode = 4; // truncate long names at the tail
    view.addSubview(field);
    return field;
  }
  function separator(y) {
    var line = $.NSBox.alloc.initWithFrame($.NSMakeRect(26, y, 492, 1));
    line.boxType = 2; // NSBoxSeparator
    view.addSubview(line);
  }
  function button(x, y, width, action) {
    var control = $.NSButton.buttonWithTitleTargetAction('', actions, action);
    control.frame = $.NSMakeRect(x, y, width, 32);
    view.addSubview(control);
    return control;
  }
  var panel = {
    window: win, rows: {},
    modes: createModeMenu(true),
    changeMode: button(342, 195, 180, 'showModes:'),
    autoUpdate: $.NSButton.checkboxWithTitleTargetAction('', actions, 'toggleUpdates:'),
    checkUpdate: button(338, 95, 184, 'checkUpdates:'),
    updates: label(26, 69, 492, 22, 13, false),
    dot: label(26, 460, 24, 27, 17, true),
    status: label(52, 456, 346, 33, 22, true),
    time: label(53, 434, 450, 20, 12, false),
    reload: button(416, 450, 106, 'update:'),
    pairing: button(22, 16, 164, 'showPairing:'),
    connect: button(192, 16, 180, 'connectToServer:'),
    open: button(378, 16, 144, 'openConsole:')
  };
  panel.autoUpdate.frame = $.NSMakeRect(26, 97, 290, 28);
  view.addSubview(panel.autoUpdate);
  view.menu = panel.modes.menu;
  panel.dot.stringValue = '●';
  separator(419);
  ['device', 'hub', 'room', 'encryption', 'version', 'permissions'].forEach(function (key, i) {
    var y = key === 'permissions' ? 199 : 383 - i * 33;
    panel.rows[key] = {
      title: label(26, y, 160, 22, 13, false),
      value: label(190, y, key === 'permissions' ? 150 : 328, 22, 14, true)
    };
  });
  separator(233);
  panel.detail = label(26, 147, 492, 44, 13, false);
  panel.detail.lineBreakMode = 0; // word wrapping
  panel.detail.maximumNumberOfLines = 2;
  panel.detail.usesSingleLineMode = false;
  separator(141);
  separator(61);
  return panel;
}

function showOverview() {
  if (!overview) overview = createOverview();
  refresh();
  nativeApp.activateIgnoringOtherApps(true);
  overview.window.makeKeyAndOrderFront(null);
}

function renderOverview(status, canConnect) {
  var ui = overview;
  ui.window.title = name + ' · ' + strings.overview;
  ui.status.stringValue = status;
  ui.dot.textColor = !current ? $.NSColor.secondaryLabelColor
    : current.connected ? $.NSColor.systemGreenColor : $.NSColor.systemOrangeColor;
  ui.time.stringValue = strings.checked + ' ' + lastCheck + '  ·  ' + strings.automatic;
  function row(key, value) {
    var fields = ui.rows[key];
    var text = typeof value === 'string' && value ? value.replace(/[\r\n\t]/g, ' ') : '—';
    fields.title.stringValue = strings[key];
    fields.value.stringValue = text;
    fields.value.toolTip = text;
  }
  var mode = current && current.mode;
  var knownMode = modes.indexOf(mode) !== -1;
  row('device', current && current.name);
  row('hub', serverLabel());
  row('room', current && hasServer && current.room);
  row('encryption', current && hasServer && current.caps && (current.caps.e2e === 1 ? strings.on : strings.off));
  row('version', current && current.version);
  row('permissions', knownMode ? strings.modes[mode] + ' · ' + mode : current && strings.unknown);
  renderModes(ui.modes);
  ui.changeMode.title = strings.changeMode;
  ui.changeMode.enabled = canChangeMode();
  ui.detail.stringValue = knownMode ? modeDescription(mode) : current ? strings.unknown : strings.offline;
  ui.reload.title = strings.reload;
  ui.pairing.title = strings.pairing;
  ui.pairing.enabled = !!current && current.connected === true && !pairingOpen && !joinedComputer(current);
  ui.pairing.toolTip = joinedComputer(current) ? strings.joined : '';
  ui.connect.title = hasServer ? strings.change : strings.connect;
  ui.connect.enabled = canConnect;
  ui.open.title = strings.open;
  ui.open.enabled = Boolean(webAddress);
}

function syncMenuVisibility() {
  // Leave the full client's own icon in charge while it is running.
  try {
    // JXA can return the count as a string, including the truthy value "0".
    var packaged = Number($.NSRunningApplication.runningApplicationsWithBundleIdentifier('com.aiomne.desktop').count) > 0 ||
      Number($.NSRunningApplication.runningApplicationsWithBundleIdentifier('dev.aiomne.desktop').count) > 0;
    if (statusItem.visible !== !packaged) statusItem.visible = !packaged;
  } catch (_) { /* The menu can still be used without Launch Services. */ }
}

function refresh() {
  if (agentParent && ($.getppid() !== agentParent || $.NSFileManager.defaultManager.fileExistsAtPath(plist))) {
    nativeApp.terminate(null);
    return;
  }
  if (!overviewOnly) syncMenuVisibility();
  syncLanguage();
  try { current = localRequest('status'); } catch (_) { current = null; }
  lastCheck = new Date().toTimeString().slice(0, 8);
  if (current) {
    sourceRoot = null;
    // Older agents could only start with a configured server. Retain the
    // last known state during a local restart to avoid offering setup again.
    hasServer = current.configured !== false;
  }
  if (sourceRoot && startupPending) startSourceAgent();
  startupPending = true;
  webAddress = current && current.configured !== false ? webURL(current.hub) : '';
  renderStatus();
}

function renderStatus() {
  var status = !current ? (sourceRoot ? strings.starting : strings.waiting)
    : current.connected ? strings.connected : current.configured === false ? strings.setup : strings.connecting;
  var canConnect = !!current && !connecting;
  renderUpdates();
  if (overview) renderOverview(status, canConnect);
  if (overviewOnly) return;
  permissionsItem.title = strings.permissions;
  permissionsItem.enabled = canChangeMode();
  renderModes(trayModes);
  openItem.enabled = Boolean(webAddress);
  pairingItem.enabled = !!current && current.connected === true && !pairingOpen && !joinedComputer(current);
  statusLine.title = status;
  modeLine.title = current ? String(current.name || name).slice(0, 48) + ' · ' + (strings.modes[current.mode] || strings.unknown) : strings.offline;
  connectItem.hidden = hasServer;
  connectItem.enabled = !hasServer && canConnect;
  serverItem.hidden = !hasServer;
  serverItem.enabled = hasServer && !!current;
  serverHost.title = serverLabel();
  serverHost.hidden = !webAddress;
  switchItem.enabled = hasServer && canConnect;
  copyItem.enabled = canInvite(current);
  copyWarning.title = joinedComputer(current) ? strings.joined
    : current && (!current.caps || current.caps['agent.invite'] !== 1) ? strings.upgrade
    : current && current.caps.e2e !== 1 ? strings.pairEncryption : strings.privateCode;
  copyItem.title = copyTimer ? strings.copied : strings.copy;
  statusItem.button.toolTip = name + ' · ' + (copyTimer ? strings.copied : ObjC.unwrap(statusLine.title));
}

// This self-contained verifier runs in Node because JXA has no Ed25519 API.
// Its only argument is the fixed active cache path. No staged or remote data
// participates in the command line, key selection or program construction.
function verifyMenuBundle() {
  var fs = require('node:fs');
  var crypto = require('node:crypto');
  var publicKey = crypto.createPublicKey({
    key: Buffer.from('MCowBQYDK2VwAyEA1EiUg7F4S1bSFO3Ti3HnkZkxTfkJX7fjxQs7Li/U1JA=', 'base64'),
    format: 'der', type: 'spki'
  });
  var maxFile = 16 * 1024 * 1024, maxMenu = 512 * 1024;
  function verified(envelope, limit) {
    if (!envelope || typeof envelope.payload !== 'string' || Buffer.byteLength(envelope.payload) > limit ||
        typeof envelope.signature !== 'string' || envelope.signature.length !== 88) throw Error();
    var signature = Buffer.from(envelope.signature, 'base64');
    var bytes = Buffer.from(envelope.payload, 'utf8');
    if (signature.length !== 64 || signature.toString('base64') !== envelope.signature ||
        bytes.toString('utf8') !== envelope.payload || !crypto.verify(null, bytes, publicKey, signature)) throw Error();
    return JSON.parse(envelope.payload);
  }
  function versionParts(version) {
    if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) throw Error();
    var parts = version.split('.').map(Number);
    if (!parts.every(Number.isSafeInteger)) throw Error();
    return parts;
  }
  // A single descriptor pins this snapshot across an atomic replacement.
  var fd = fs.openSync(process.argv[1], fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  var data;
  try {
    var stat = fs.fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.size > maxFile) return;
    data = Buffer.alloc(stat.size);
    for (var at = 0; at < data.length;) {
      var n = fs.readSync(fd, data, at, data.length - at, null);
      if (!n) return;
      at += n;
    }
    if (fs.readSync(fd, Buffer.alloc(1), 0, 1, null)) return;
  } finally {
    fs.closeSync(fd);
  }
  var release = verified(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)), maxFile);
  if (!release || release.format !== 1) return;
  var bundle = verified(release.menu, maxMenu);
  if (!bundle || bundle.type !== 'aiomne-menu-v1' || bundle.version !== release.version ||
      typeof bundle.script !== 'string' || !bundle.script || bundle.script.indexOf('\0') >= 0 ||
      Buffer.from(bundle.script, 'utf8').toString('utf8') !== bundle.script) return;
  var next = versionParts(bundle.version), embedded = versionParts('0.1.0');
  for (var i = 0; i < next.length; i++) {
    if (next[i] > embedded[i]) return process.stdout.write(bundle.script, 'utf8');
    if (next[i] < embedded[i]) return;
  }
}

function loadActiveMenu(node) {
  var file = home + '/.aiomne/updates/active.json';
  var files = $.NSFileManager.defaultManager;
  if (typeof node !== 'string' || node.charAt(0) !== '/' || !files.fileExistsAtPath(file) ||
      !files.isExecutableFileAtPath(node)) return null;
  var task = quietTask(node, ['-e', '(' + verifyMenuBundle.toString() + ')()', file]);
  // Do not inherit Node preload hooks or search paths from the launcher.
  task.environment = $.NSDictionary.dictionary;
  task.currentDirectoryPath = '/';
  var output = $.NSPipe.pipe;
  task.standardOutput = output;
  task.launch;
  var data = output.fileHandleForReading.readDataToEndOfFile;
  task.waitUntilExit;
  if (Number(task.terminationStatus) !== 0 || !data || !data.length || data.length > 512 * 1024) return null;
  return ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding));
}

function run(argv) {
  var node = argv[0] === '--agent' ? argv[2] :
    argv[0] === '--installed' || argv[0] === '--overview' ? argv[1] : null;
  try {
    var script = loadActiveMenu(node);
    if (typeof script === 'string' && script) {
      // Never reopen a filename after verification. Enter the signed menu
      // directly, skipping its own update loader and keeping its globals local.
      return new Function('argv', 'var runBundledMenu;\n' + script + '\nreturn runBundledMenu(argv);')(argv);
    }
  } catch (_) { /* An absent, damaged or incompatible cache leaves the built-in menu available. */ }
  return runBundledMenu(argv);
}

function runBundledMenu(argv) {
  overviewOnly = argv[0] === '--overview';
  if (argv[0] === '--agent') {
    ObjC.bindFunction('getppid', ['int', []]);
    agentParent = Number(argv[1]);
    if (!agentParent || $.getppid() !== agentParent) return;
    nodePath = argv[2];
  } else if (overviewOnly || argv[0] === '--installed') {
    nodePath = argv[1];
    if (!overviewOnly) sourceRoot = argv[3];
  }
  nativeApp = $.NSApplication.sharedApplication;
  nativeApp.setActivationPolicy(1); // Accessory: no Dock window or focus steal.
  ObjC.registerSubclass({
    name: 'AIOMenuActions',
    superclass: 'NSObject',
    methods: {
      'showOverview:': { types: ['void', ['id']], implementation: showOverview },
      'showPairing:': { types: ['void', ['id']], implementation: showPairing },
      'expirePairing:': { types: ['void', ['id']], implementation: function () {
        if (qrVisible) nativeApp.abortModal;
      } },
      'showModes:': { types: ['void', ['id']], implementation: showModes },
      'chooseMode:': { types: ['void', ['id']], implementation: chooseMode },
      'toggleUpdates:': { types: ['void', ['id']], implementation: function () { requestUpdate(false); } },
      'checkUpdates:': { types: ['void', ['id']], implementation: function () { requestUpdate(true); } },
      'update:': { types: ['void', ['id']], implementation: function () { refresh(); } },
      'connectToServer:': { types: ['void', ['id']], implementation: connectToServer },
      'copyConnectionCode:': { types: ['void', ['id']], implementation: copyConnectionCode },
      'clearCopy:': { types: ['void', ['id']], implementation: clearCopy },
      'chooseLanguage:': { types: ['void', ['id']], implementation: chooseLanguage },
      'openConsole:': { types: ['void', ['id']], implementation: function () {
        if (webAddress) $.NSWorkspace.sharedWorkspace.openURL($.NSURL.URLWithString(webAddress));
      } },
      'closeMenu:': { types: ['void', ['id']], implementation: function () { nativeApp.terminate(null); } }
    }
  });
  actions = $.AIOMenuActions.alloc.init;
  if (overviewOnly) {
    showOverview();
    $.NSNotificationCenter.defaultCenter.addObserverSelectorNameObject(
      actions, 'closeMenu:', $.NSWindowWillCloseNotification, overview.window);
  } else {
    createMenu();
    refresh();
  }
  timer = $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(5, actions, 'update:', null, true);
  nativeApp.run;
}

function createMenu() {
  statusItem = $.NSStatusBar.systemStatusBar.statusItemWithLength(-1); // NSVariableStatusItemLength
  statusItem.button.title = name;
  try {
    var ring = $.NSImage.imageWithSystemSymbolNameAccessibilityDescription('circle.circle', name);
    if (ring && ring.isValid) {
      ring.template = true;
      statusItem.button.image = ring;
      ringImage = ring;
      statusItem.button.title = '';
    }
  } catch (_) { /* Keep a readable title if SF Symbols is unavailable. */ }
  menu = $.NSMenu.alloc.initWithTitle(name);
  menu.autoenablesItems = false;
  item(name);
  statusLine = item('');
  modeLine = item('');
  menu.addItem($.NSMenuItem.separatorItem);
  overviewItem = item('', 'showOverview:');
  pairingItem = item('', 'showPairing:');
  permissionsItem = item('');
  trayModes = createModeMenu(false);
  permissionsItem.submenu = trayModes.menu;
  updatesItem = item('');
  updatesItem.enabled = true;
  updatesMenu = $.NSMenu.alloc.initWithTitle('');
  updatesMenu.autoenablesItems = false;
  updatesItem.submenu = updatesMenu;
  updatesLine = item('', null, updatesMenu);
  autoItem = item('', 'toggleUpdates:', updatesMenu);
  checkItem = item('', 'checkUpdates:', updatesMenu);
  connectItem = item('', 'connectToServer:');
  serverItem = item('');
  serverMenu = $.NSMenu.alloc.initWithTitle('');
  serverMenu.autoenablesItems = false;
  serverItem.submenu = serverMenu;
  serverHost = item('', null, serverMenu);
  switchItem = item('', 'connectToServer:', serverMenu);
  serverMenu.addItem($.NSMenuItem.separatorItem);
  copyItem = item('', 'copyConnectionCode:', serverMenu);
  copyWarning = item('', null, serverMenu);
  openItem = item('', 'openConsole:');
  refreshItem = item('', 'update:');
  languageItem = item('');
  languageItem.enabled = true;
  languageMenu = $.NSMenu.alloc.initWithTitle('');
  languageMenu.autoenablesItems = false;
  languageItem.submenu = languageMenu;
  ['', '简体中文', '繁體中文', 'English'].forEach(function (label, i) {
    var entry = item(label, 'chooseLanguage:', languageMenu);
    entry.tag = i;
    languageChoices.push(entry);
  });
  languageWarning = item('');
  languageWarning.hidden = true;
  menu.addItem($.NSMenuItem.separatorItem);
  quitItem = item('', 'closeMenu:');
  statusItem.menu = menu;
  statusItem.button.menu = menu;
}
