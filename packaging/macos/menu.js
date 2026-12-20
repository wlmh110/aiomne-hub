// macOS JavaScript for Automation. Run with /usr/bin/osascript -l JavaScript.
// A login helper for script-only deployments. Never starts another Agent.
ObjC.import('AppKit');
ObjC.import('Foundation');

var name = 'AIOmne';
var home = ObjC.unwrap($.NSHomeDirectory());
var plist = home + '/Library/LaunchAgents/dev.aiomne.menubar.plist';
var nativeApp, statusItem, menu, actions, timer, agentParent;
var statusLine, modeLine, openItem, webAddress;

function item(label, action) {
  var entry = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent(label, action || null, '');
  if (action) entry.target = actions;
  else entry.enabled = false;
  menu.addItem(entry);
  return entry;
}

function localStatus() {
  // Do not pass the token in argv, a URL, the UI or a log.
  var file = home + '/.aiomne/local-token.json';
  var text = $.NSString.stringWithContentsOfFileEncodingError(file, $.NSUTF8StringEncoding, null);
  var config = JSON.parse(ObjC.unwrap(text));
  if (typeof config.token !== 'string' || !/^[a-zA-Z0-9_-]{16,256}$/.test(config.token) ||
      !Number.isInteger(config.port) || config.port < 1 || config.port > 65535) return null;
  var url = $.NSURL.URLWithString('http://127.0.0.1:' + config.port + '/status');
  var req = $.NSMutableURLRequest.requestWithURLCachePolicyTimeoutInterval(url, 1, 1);
  req.setValueForHTTPHeaderField(config.token, 'x-aiomne-token');
  var data = $.NSURLConnection.sendSynchronousRequestReturningResponseError(req, null, null);
  if (!data || !data.length) return null;
  var body = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding);
  var status = JSON.parse(ObjC.unwrap(body));
  return status.ok ? status : null;
}

function webURL(hub) {
  // Preserve only the scheme, host and optional port. Never copy credentials.
  var match = /^(wss?|https?):\/\/(\[[0-9a-f:]+\]|[a-z0-9.-]+)(:\d{1,5})?(?:[/?#]|$)/i.exec(hub || '');
  if (!match) return '';
  return (/s$/i.test(match[1]) ? 'https://' : 'http://') + match[2] + (match[3] || '') + '/';
}

function refresh() {
  if (agentParent && ($.getppid() !== agentParent || $.NSFileManager.defaultManager.fileExistsAtPath(plist))) {
    nativeApp.terminate(null);
    return;
  }
  // Leave the full client's own icon in charge while it is running.
  try {
    var packaged = $.NSRunningApplication.runningApplicationsWithBundleIdentifier('com.aiomne.desktop').count ||
      $.NSRunningApplication.runningApplicationsWithBundleIdentifier('dev.aiomne.desktop').count;
    if (Boolean(statusItem.visible) !== !packaged) statusItem.visible = !packaged;
  } catch (_) { /* The menu can still be used without Launch Services. */ }
  var current;
  try { current = localStatus(); } catch (_) { current = null; }
  webAddress = current ? webURL(current.hub) : '';
  openItem.enabled = Boolean(webAddress);
  statusLine.title = current ? (current.connected ? '已连接服务器' : '正在连接服务器…') : '等待本机客户端启动';
  var modes = { plan: '只读', edit: '编辑', bypass: '完全访问' };
  modeLine.title = current ? String(current.name || name).slice(0, 48) + ' · ' + (modes[current.mode] || '未知权限') : '后台连接程序未就绪';
  statusItem.button.toolTip = name + ' · ' + ObjC.unwrap(statusLine.title);
}

function run(argv) {
  if (argv[0] === '--agent') {
    ObjC.bindFunction('getppid', ['int', []]);
    agentParent = Number(argv[1]);
    if (!agentParent || $.getppid() !== agentParent) return;
  }
  nativeApp = $.NSApplication.sharedApplication;
  nativeApp.setActivationPolicy(1); // Accessory: no Dock window or focus steal.
  ObjC.registerSubclass({
    name: 'AIOMenuActions',
    superclass: 'NSObject',
    methods: {
      'update:': { types: ['void', ['id']], implementation: function () { refresh(); } },
      'openConsole:': { types: ['void', ['id']], implementation: function () {
        if (webAddress) $.NSWorkspace.sharedWorkspace.openURL($.NSURL.URLWithString(webAddress));
      } },
      'closeMenu:': { types: ['void', ['id']], implementation: function () { nativeApp.terminate(null); } }
    }
  });
  actions = $.AIOMenuActions.alloc.init;
  statusItem = $.NSStatusBar.systemStatusBar.statusItemWithLength(-1); // NSVariableStatusItemLength
  statusItem.button.title = name;
  try {
    var ring = $.NSImage.imageWithSystemSymbolNameAccessibilityDescription('circle.circle', name);
    if (ring && ring.isValid) {
      ring.template = true;
      statusItem.button.image = ring;
      statusItem.button.title = '';
    }
  } catch (_) { /* Keep a readable title if SF Symbols is unavailable. */ }
  menu = $.NSMenu.alloc.initWithTitle(name);
  menu.autoenablesItems = false;
  item(name);
  statusLine = item('正在检查连接…');
  modeLine = item('本机客户端');
  menu.addItem($.NSMenuItem.separatorItem);
  openItem = item('打开 WebUI', 'openConsole:');
  item('刷新连接状态', 'update:');
  menu.addItem($.NSMenuItem.separatorItem);
  item('退出菜单栏（保留后台连接）', 'closeMenu:');
  statusItem.menu = menu;
  refresh();
  timer = $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(5, actions, 'update:', null, true);
  nativeApp.run;
}
