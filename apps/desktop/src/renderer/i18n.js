// Desktop-only UI. The native bridge shares this preference with the tray.
// Keep technical logs, protocol values and user-provided strings out of the catalogue.
(function () {
  'use strict';

  // English, Simplified Chinese, Traditional Chinese.
  const messages = {
    desktop: ['Desktop client', '桌面客户端', '桌面用戶端'],
    sections: ['Sections', '导航', '導覽'],
    overview: ['Overview', '概览', '總覽'],
    pairing: ['Device pairing', '设备配对', '裝置配對'],
    pairNew: ['Pair a browser', '配对浏览器', '配對瀏覽器'],
    pairNotice: [
      'Use the link once within 10 minutes. Your browser stays paired. Each computer enforces the lower of its local and device permissions. Even read-only access includes conversations and files. Use WebUI to share just one chat.',
      '链接仅限 10 分钟内使用一次，配对后长期有效。权限取设备授权和电脑本机设置中的较低者。只读也能查看会话和文件。给他人看单条会话，请在 WebUI 中分享。',
      '連結僅限 10 分鐘內使用一次，配對後長期有效。權限以裝置授權和電腦本機設定中較低的權限為準。唯讀也能查看對話和檔案。若要分享單一對話，請在 WebUI 操作。'
    ],
    pairName: ['Device name (optional)', '设备名称（选填）', '裝置名稱（選填）'],
    pairMode: ['Device permissions', '设备权限', '裝置權限'],
    pairWeb: ['WebUI address (defaults to your server)', 'WebUI 地址（默认与服务器同域）', 'WebUI 網址（預設與伺服器同網域）'],
    pairGenerate: ['Create invitation', '生成配对邀请', '產生配對邀請'],
    pairScan: ['Scan or open the link only on your own trusted device.', '请仅用自己的可信设备扫码或打开链接。', '請只用自己的信任裝置掃碼或開啟連結。'],
    pairExpiry: ['{0} · Expires {1}', '{0} · {1} 失效', '{0} · {1} 失效'],
    pairCopy: ['Copy pairing link', '复制配对链接', '複製配對連結'],
    pairCopied: ['Pairing link copied.', '已复制配对链接。', '已複製配對連結。'],
    pairList: ['Paired devices and pending invitations', '已配对设备与待用邀请', '已配對裝置與待用邀請'],
    pairEmpty: ['No devices or invitations yet.', '还没有设备或邀请。', '還沒有裝置或邀請。'],
    pairUnnamed: ['Browser', '浏览器', '瀏覽器'],
    pairPending: ['Pending · Expires {0}', '待配对 · {0} 失效', '待配對 · {0} 失效'],
    pairReady: ['{0} · Paired {1}', '{0} · {1} 配对', '{0} · {1} 配對'],
    pairRevoke: ['Revoke', '撤销', '撤銷'],
    pairRemove: ['Revoke access for “{0}”?', '撤销“{0}”的授权？', '撤銷「{0}」的授權？'],
    pairRemoveHint: ['Revoking a device also ends its conversation shares. Revoking a pending invitation invalidates its link immediately.', '撤销设备后，该浏览器将断开连接，它创建的会话分享也会失效。撤销待用邀请后，链接立即失效。', '撤銷裝置後，該瀏覽器會中斷連線，透過它建立的對話分享也會失效。撤銷待用邀請後，連結立即失效。'],
    pairTrusted: ['Trust this WebUI address?', '确认信任这个 WebUI 地址？', '確認信任這個 WebUI 網址？'],
    pairTrustHint: ['{0} can use the permissions granted to this browser. Continue only if you trust the site.', '网页 {0} 可使用此浏览器获得的权限。仅在确认网站可信时继续。', '網站 {0} 可使用此瀏覽器獲得的權限。請確認網站可信再繼續。'],
    pairInvalid: ['Enter an HTTPS address without credentials, query or fragment.', '请填写 HTTPS 地址，去掉账号、查询参数和片段。', '請輸入 HTTPS 網址，移除帳號、查詢參數和片段。'],
    pairOffline: ['Connect to a server and resume monitoring to pair a device.', '请先连接服务器并恢复状态刷新。', '請先連線至伺服器並繼續更新狀態。'],
    pairEncryption: ['Pairing requires end-to-end encryption. If another computer is already set up, use its desktop connection code.', '配对需要端到端加密。若已有其他电脑接入，请从那台电脑复制含密钥的桌面连接码。', '配對需要端對端加密。若已有其他電腦連線，請從該電腦複製含金鑰的桌面連線碼。'],
    pairEnable: ['Enable encryption', '开启加密', '開啟加密'],
    pairEnableHint: ['Generate a room key on this computer and reconnect? Other computers in the room need the same key. Use the existing desktop connection code if you already have one.', '在本机生成房间密钥并重新连接？同一房间的电脑需要使用相同密钥。若已有密钥，请取消并使用其他电脑的桌面连接码。', '在本機產生房間金鑰並重新連線？同一房間的電腦需要使用相同金鑰。若已有金鑰，請取消並使用其他電腦的桌面連線碼。'],
    pairUpgrade: ['Update the desktop app and server to use device pairing.', '请更新桌面客户端和服务器后使用设备配对。', '請先更新桌面用戶端及伺服器，再使用裝置配對。'],
    pairWait: ['Contacting server…', '正在联系服务器…', '正在連線至伺服器…'],
    pairFailure: ['Unable to confirm. Check the server and WebUI address, then refresh.', '未能确认操作结果，请检查服务器和 WebUI 地址后刷新。', '無法確認操作結果，請檢查伺服器和 WebUI 網址後重新整理。'],
    pairSuccess: ['Device permissions updated.', '设备权限已更新。', '已更新裝置權限。'],
    pairRevoked: ['Access revoked.', '已撤销授权。', '已撤銷授權。'],
    pairExpired: ['This invitation has expired.', '配对邀请已过期。', '配對邀請已過期。'],
    settings: ['Settings', '设置', '設定'],
    logs: ['Logs', '日志', '記錄'],
    language: ['Language', '界面语言', '介面語言'],
    languageHint: ['Applies immediately to this desktop client.', '仅影响本机客户端，选择后立即生效。', '僅影響這台電腦的用戶端，選擇後立即生效。'],
    updatesTitle: ['AIOmne on this device', '本机 AIOmne 客户端更新', '本機 AIOmne 用戶端更新'],
    updatesMeta: ['Version {0} · Last checked {1}', '当前版本 {0} · 上次检查 {1}', '目前版本 {0} · 上次檢查 {1}'],
    updatesAuto: ['Automatic updates', '自动更新', '自動更新'],
    updatesCheck: ['Check for updates', '检查更新', '檢查更新'],
    updatesNote: ['Automatic and manual checks download available updates for the next launch. Running tasks continue uninterrupted.', '自动和手动检查都会下载可用更新，下次启动时生效，不会打断正在运行的任务。', '自動和手動檢查都會下載可用更新，下次啟動時生效，不會中斷執行中的工作。'],
    updatesLegacy: ['Update and restart the local agent to use this feature.', '请先升级并重启本机后台程序，再使用此功能。', '請先升級並重新啟動本機背景程式，再使用此功能。'],
    updatesUnsupported: ['This installation does not support in-app updates.', '当前安装方式不支持客户端内更新。', '目前的安裝方式不支援用戶端內更新。'],
    updatesIdle: ['Automatic updates are on', '已开启自动更新', '已開啟自動更新'],
    updatesOff: ['Automatic updates are off. You can still check manually.', '已关闭自动更新，仍可手动检查。', '已關閉自動更新，仍可手動檢查。'],
    updatesChecking: ['Checking for updates…', '正在检查更新…', '正在檢查更新…'],
    updatesCurrent: ['Up to date', '已是最新版本', '已是最新版本'],
    updatesDownloading: ['Downloading update{0}…', '正在下载更新{0}…', '正在下載更新{0}…'],
    updatesReady: ['Update{0} verified. It will take effect at next launch.', '更新{0}已通过验证，下次启动时生效。', '更新{0}已通過驗證，下次啟動時生效。'],
    updatesFailed: ['Could not prepare the update. Check your connection and try again.', '更新失败，请检查网络后重试。', '更新失敗，請檢查網路後重試。'],
    updatesSaveFailed: ['Could not save automatic updates. Try again.', '自动更新设置未保存，请重试。', '自動更新設定未儲存，請再試一次。'],
    languageError: ['Could not save the language. Try again.', '语言设置保存失败，请重试。', '無法儲存語言設定，請再試一次。'],
    system: ['Follow system', '跟随系统', '跟隨系統'],
    controlApi: ['Local agent control API (127.0.0.1)', '本机后台程序控制接口 (127.0.0.1)', '本機背景程式控制介面 (127.0.0.1)'],
    memory: ['Memory', '内存', '記憶體'],
    cpuSpark: ['CPU usage history', 'CPU 使用率历史', 'CPU 使用率歷史'],
    memorySpark: ['Memory usage history', '内存使用率历史', '記憶體使用率歷史'],
    agent: ['Agent', '后台程序', '背景程式'],
    name: ['Name', '名称', '名稱'],
    machineId: ['Machine ID', '设备 ID', '裝置 ID'],
    uptime: ['Uptime', '运行时间', '運作時間'],
    network: ['Network', '网络', '網路'],
    connection: ['Connection', '连接', '連線'],
    localReady: ['Local only', '仅本机', '僅限本機'],
    unconfigured: ['Not set up', '未配置', '尚未設定'],
    setupTitle: ['This device is ready', '本机已就绪', '本機已就緒'],
    setupHint: ['You can view local metrics now. To connect a server, paste a connection code or enter the details in Settings.', '现在可以查看本机状态。要连接服务器，请在设置中粘贴连接码或手动填写连接信息。', '現在可以查看本機狀態。若要連線至伺服器，請在設定中貼上連線碼或手動填寫連線資訊。'],
    setupAction: ['Set up connection', '设置连接', '設定連線'],
    firstCodeHint: ['Paste a connection code from a trusted device, then select Apply.', '粘贴来自可信设备的连接码，点击“应用”。', '貼上來自可信任裝置的連線碼，按「套用」。'],
    firstTokenHint: ['Enter a token to connect', '填写服务器令牌后才能连接', '填寫伺服器權杖後才能連線'],
    firstSettingsHint: ['You can save local settings now and connect later.', '可以先保存本机设置，稍后再连接服务器。', '可以先儲存本機設定，稍後再連線至伺服器。'],
    saveLocal: ['Save settings', '保存设置', '儲存設定'],
    savedLocal: ['Saved locally. No server is configured yet.', '已保存到本机，尚未配置服务器连接。', '已儲存到本機，尚未設定伺服器連線。'],
    hub: ['Hub', '服务器', '伺服器'],
    room: ['Room', '房间', '房間'],
    localApi: ['Local API', '本机接口', '本機介面'],
    mode: ['Mode', '权限模式', '權限模式'],
    activity: ['Activity', '最近活动', '近期活動'],
    viewLogs: ['View logs →', '查看日志 →', '查看記錄 →'],
    noEvents: ['No events yet', '暂无活动', '暫無活動'],
    connectionCode: ['Connection code', '连接码', '連線碼'],
    currentServer: ['Current server', '当前服务器', '目前的伺服器'],
    manageServer: ['Manage server', '管理服务器', '管理伺服器'],
    cancelServerEdit: ['Cancel editing', '取消编辑', '取消編輯'],
    serverSummary: ['{0} · Room {1}', '{0} · 房间 {1}', '{0} · 房間 {1}'],
    localSettingsHint: ['Manage server and device details with “Manage server”.', '可在「管理服务器」中修改连接信息、设备名和标签。', '可在「管理伺服器」中修改連線資訊、裝置名稱和標籤。'],
    copyCode: ['Copy current code', '复制当前连接码', '複製目前的連線碼'],
    copyingCode: ['Copying…', '正在复制…', '正在複製…'],
    copyCodeNote: ['This code contains long-term credentials. Use only on a trusted desktop client. For WebUI, use Device pairing.', '连接码含长期凭据，仅供可信桌面客户端配置服务器。浏览器请使用「设备配对」。', '連線碼含長期憑證，僅供信任的桌面用戶端設定伺服器。瀏覽器請使用「裝置配對」。'],
    copiedCode: ['Current connection code copied.', '已复制当前服务器的连接码。', '已複製目前伺服器的連線碼。'],
    copyCodeOffline: ['Connect to a server to copy its code.', '连接服务器后才能复制连接码。', '連上伺服器後才能複製連線碼。'],
    copyCodePaused: ['Resume status updates to copy the code.', '恢复状态刷新后才能复制连接码。', '繼續更新狀態後才能複製連線碼。'],
    copyCodeUpgrade: ['Update the local agent to copy connection codes.', '请更新本机后台程序后再复制连接码。', '請更新本機背景程式後再複製連線碼。'],
    clipboardFailed: ['Could not write to the clipboard. Try again.', '写入剪贴板失败，请重试。', '寫入剪貼簿失敗，請再試一次。'],
    copyCodeFailed: ['Could not get the current code. Check the connection and try again.', '无法获取当前连接码，请检查连接后重试。', '無法取得目前的連線碼，請檢查連線後再試一次。'],
    codeHint: ['Paste a code below to save it and reconnect', '粘贴其他连接码，应用后将保存并重新连接', '貼上其他連線碼，套用後會儲存並重新連線'],
    apply: ['Apply', '应用', '套用'],
    applying: ['Applying…', '正在应用…', '正在套用…'],
    agentSettings: ['Agent settings', '后台程序设置', '背景程式設定'],
    settingsHint: ['Saving updates the local agent and reconnects it to the hub.', '保存后，本机后台程序将按新设置重新连接服务器。', '儲存後，本機背景程式將依新設定重新連線至伺服器。'],
    hubUrl: ['Hub URL', '服务器地址', '伺服器網址'],
    hubToken: ['Hub token', '服务器令牌', '伺服器權杖'],
    writeOnly: ['write-only', '只写', '僅供寫入'],
    tokenHint: ['•••••••• (leave blank to keep the current token)', '••••••••（留空保留现有令牌）', '••••••••（留空保留現有權杖）'],
    machineHint: ['This machine', '本机', '本機'],
    tags: ['Tags', '标签', '標籤'],
    comma: ['comma separated', '用英文逗号分隔', '以半形逗號分隔'],
    tagsHint: ['laptop, office', '笔记本, 办公室', '筆電, 辦公室'],
    e2eSecret: ['E2E secret', '加密密钥', '加密金鑰'],
    e2eLabel: ['end-to-end encryption', '端到端加密', '端對端加密'],
    e2eHint: ['64 hex characters — leave empty to disable E2E', '64 位十六进制字符，留空关闭端到端加密', '64 位十六進位字元，留空關閉端對端加密'],
    e2eInfo: ['Desktop clients in the same room use this key. Paired browsers use independent keys.', '同一房间的桌面客户端使用此密钥。已配对浏览器使用各自独立的密钥。', '同一房間的桌面用戶端使用這組金鑰。已配對瀏覽器各自使用獨立的金鑰。'],
    show: ['Show', '显示', '顯示'],
    hide: ['Hide', '隐藏', '隱藏'],
    copy: ['Copy', '复制', '複製'],
    generate: ['Generate', '生成', '產生'],
    plan: ['Plan', '计划', '規劃'],
    edit: ['Edit', '编辑', '編輯'],
    bypass: ['Full access', '完全访问', '完整存取'],
    readOnly: ['Read-only', '只读', '唯讀'],
    editAccess: ['AI chats and files', 'AI 会话与文件读写', 'AI 對話與檔案讀寫'],
    legacyEditAccess: ['May allow commands', '可能允许运行命令', '可能允許執行指令'],
    fullAccess: ['Adds terminal and system controls', '另含终端与系统控制', '另含終端機與系統控制'],
    modeHint: ['Only this device can raise its permissions. Edit and full access require confirmation.', '只能在本机提升权限。启用编辑或完全访问需要确认。', '只能在本機提升權限。啟用編輯或完整存取需要確認。'],
    autostart: ['Launch at login', '登录时启动', '登入時啟動'],
    signedIn: ['Open AIOmne in the background when you sign in.', '登录系统时在后台启动 AIOmne。', '登入系統時在背景啟動 AIOmne。'],
    sourceLogin: ['Start the menu bar app with the agent in source mode.', '源码模式下，请随后台程序一起启动菜单栏。', '原始碼模式下，請隨背景程式一起啟動選單列。'],
    unavailableLogin: ['Login startup is unavailable.', '暂不支持登录时启动。', '暫不支援登入時啟動。'],
    pause: ['Pause local reporting', '暂停本机监测', '暫停本機監測'],
    pauseHint: ['Stops dashboard polling in this client only.', '仅暂停此客户端的状态刷新。', '僅暫停此用戶端的狀態更新。'],
    save: ['Save & reconnect', '保存并重新连接', '儲存並重新連線'],
    reload: ['Reload from agent', '重新加载设置', '重新載入設定'],
    restartApp: ['Restart app', '重启客户端', '重新啟動用戶端'],
    clientInfo: ['Client info', '客户端信息', '用戶端資訊'],
    tokenFile: ['Token file', '令牌文件', '權杖檔案'],
    localAgent: ['Local agent', '本机后台程序', '本機背景程式'],
    app: ['App', '应用', '應用程式'],
    runtime: ['Runtime', '运行环境', '執行環境'],
    platform: ['Platform', '系统平台', '系統平台'],
    logsHint: ['The last 100 desktop events, including local API calls, state changes and app actions. Agent logs are separate.', '显示最近 100 条桌面端事件，包括本机接口调用、状态变化和应用操作。后台程序日志单独记录。', '顯示最近 100 筆桌面端事件，包含本機介面呼叫、狀態變更和應用程式操作。背景程式另有記錄。'],
    refresh: ['Refresh', '刷新', '重新整理'],
    clear: ['Clear view', '清空列表', '清空清單'],
    confirm: ['Confirm', '确认', '確認'],
    cancel: ['Cancel', '取消', '取消'],
    restart: ['Restart', '重启', '重新啟動'],
    confirmRestart: ['Restart AIOmne?', '重启 AIOmne？', '重新啟動 AIOmne？'],
    restartHint: ['The desktop app will close and reopen. The local agent will stay connected.', '桌面窗口将关闭并重新打开，后台程序会保持连接。', '桌面視窗將關閉並重新開啟，背景程式會保持連線。'],
    confirmEdit: ['Enable edit mode?', '启用编辑模式？', '啟用編輯模式？'],
    editWarning: ['Remote clients can manage AI chats and read, write or delete files. They cannot directly run commands, use the terminal or control processes and services. AI tools can still run commands under their own permissions. Only allow trusted clients.', '远程客户端可以操作 AI 会话，读写或删除文件。不能直接执行命令、使用终端或控制进程和服务。AI 工具仍可按自身权限执行命令。请仅授权给可信客户端。', '遠端用戶端可以操作 AI 對話，讀寫或刪除檔案。無法直接執行指令、使用終端機或控制程序和服務。AI 工具仍可依自身權限執行指令。請僅授權給可信任的用戶端。'],
    legacyEditWarning: ['This agent may still allow remote commands, terminal access and control of processes and services in Edit mode. Update and restart the local agent to restrict access.', '当前后台程序在编辑模式下仍可能允许远程执行命令、使用终端或控制进程和服务。请更新并重启本机后台程序以启用限制。', '目前的背景程式在編輯模式下仍可能允許遠端執行指令、使用終端機或控制程序和服務。請更新並重新啟動本機背景程式以啟用限制。'],
    enableEdit: ['Enable edit', '启用编辑', '啟用編輯'],
    confirmBypass: ['Allow full access?', '允许完全访问？', '允許完整存取？'],
    bypassWarning: ['In addition to Edit permissions, clients in this room can run arbitrary commands, use the terminal and control processes and services without further confirmation from AIOmne. Only enable this on a machine you exclusively control. Switch back to read-only when finished.', '除编辑权限外，此房间内的客户端还能执行任意命令、使用终端、控制进程和服务，AIOmne 不会再次请求确认。仅在你独自控制的设备上启用，操作完成后请切回只读模式。', '除編輯權限外，此房間內的用戶端還能執行任意指令、使用終端機、控制程序和服務，AIOmne 不會再次要求確認。僅在你獨自控制的裝置上啟用，操作完成後請切回唯讀模式。'],
    enableBypass: ['Allow full access', '允许完全访问', '允許完整存取'],
    boot: ['Starting…', '正在启动…', '正在啟動…'],
    connecting: ['Connecting', '正在连接', '正在連線'],
    connected: ['Connected', '已连接', '已連線'],
    paused: ['Paused', '已暂停', '已暫停'],
    offline: ['Offline', '离线', '離線'],
    unknown: ['Unknown', '未知', '未知'],
    unavailable: ['Unavailable', '不可用', '無法使用'],
    hubOnline: ['Hub online', '服务器在线', '伺服器在線'],
    hubOffline: ['Hub offline', '服务器离线', '伺服器離線'],
    waiting: ['Waiting for agent', '等待后台程序', '等候背景程式'],
    noSamples: ['No samples yet', '暂无数据', '暫無資料'],
    agentOffline: ['Agent offline', '后台程序离线', '背景程式離線'],
    cores: ['{0} cores', '{0} 核', '{0} 核心'],
    totalUsage: ['Overall usage', '整体使用率', '整體使用率'],
    daysHours: ['{0}d {1}h', '{0} 天 {1} 小时', '{0} 天 {1} 小時'],
    hoursMinutes: ['{0}h {1}m', '{0} 小时 {1} 分钟', '{0} 小時 {1} 分鐘'],
    minutesSeconds: ['{0}m {1}s', '{0} 分钟 {1} 秒', '{0} 分鐘 {1} 秒'],
    missingToken: ['The token file <code>{1}</code> does not exist. Start the local agent at <code>127.0.0.1:{0}</code> to create it. In a source checkout, run <code>npm run dev:agent</code> from the repository root.', '未找到令牌文件 <code>{1}</code>。请启动本机后台程序 <code>127.0.0.1:{0}</code>，首次启动会自动创建该文件。使用源码时请在仓库根目录运行 <code>npm run dev:agent</code>。', '找不到權杖檔案 <code>{1}</code>。請啟動本機背景程式 <code>127.0.0.1:{0}</code>，首次啟動會自動建立此檔案。使用原始碼時請在專案根目錄執行 <code>npm run dev:agent</code>。'],
    noAgent: ['No response from <code>127.0.0.1:{0}</code>. Start the local agent to load metrics and settings. In a source checkout, run <code>npm run dev:agent</code> from the repository root.', '<code>127.0.0.1:{0}</code> 未响应。请启动本机后台程序以加载监测数据和设置。使用源码时请在仓库根目录运行 <code>npm run dev:agent</code>。', '<code>127.0.0.1:{0}</code> 沒有回應。請啟動本機背景程式以載入監測資料及設定。使用原始碼時請在專案根目錄執行 <code>npm run dev:agent</code>。'],
    rejected: ['The agent rejected the token from <code>{0}</code>. Restart the agent and reload the settings.', '后台程序拒绝了 <code>{0}</code> 中的令牌。请重启后台程序并重新加载设置。', '背景程式拒絕了 <code>{0}</code> 的權杖。請重新啟動背景程式並重新載入設定。'],
    controlError: ['Local API error ({0})', '本机接口异常（{0}）', '本機介面異常（{0}）'],
    localPaused: ['Local reporting paused', '本机监测已暂停', '本機監測已暫停'],
    localResumed: ['Local reporting resumed', '本机监测已恢复', '本機監測已恢復'],
    pauseBanner: ['The agent is still connected to the hub. Resume monitoring here or from the tray menu.', '后台程序仍会连接服务器。可在这里或托盘菜单中恢复监测。', '背景程式仍會連線至伺服器。可在此處或系統匣選單恢復監測。'],
    pauseSettings: ['You can still save settings. Resume monitoring from Overview or the tray menu.', '仍可保存设置。可在概览或托盘菜单中恢复实时监测。', '仍可儲存設定。可在總覽或系統匣選單恢復即時監測。'],
    resume: ['Resume', '恢复监测', '恢復監測'],
    connectingLocal: ['Connecting to the local agent…', '正在连接本机后台程序…', '正在連線至本機背景程式…'],
    connectingBody: ['Reading <code>{0}</code> and checking the local API.', '正在读取 <code>{0}</code> 并检查本机接口。', '正在讀取 <code>{0}</code> 並檢查本機介面。'],
    connectingSettings: ['Settings will load when the agent responds.', '后台程序响应后将自动加载设置。', '背景程式回應後將自動載入設定。'],
    localRejected: ['Local token rejected', '本机令牌验证失败', '本機權杖驗證失敗'],
    localStopped: ['Local agent not running', '本机后台程序未运行', '本機背景程式未執行'],
    needAgent: ['Agent settings need a local connection', '后台程序设置需要本机连接', '背景程式設定需要本機連線'],
    needConnection: ['Reconnect to load settings.', '请重新连接以加载设置。', '請重新連線以載入設定。'],
    loadFailed: ['Could not load settings ({0})', '无法加载设置（{0}）', '無法載入設定（{0}）'],
    loaded: ['Loaded from the local agent', '已加载本机设置', '已載入本機設定'],
    unknownError: ['Unknown error', '未知错误', '未知錯誤'],
    authError: ['Check the local token', '请检查本机令牌', '請檢查本機權杖'],
    timeout: ['Request timed out', '请求超时', '請求逾時'],
    invalid: ['Check your input', '请检查输入内容', '請檢查輸入內容'],
    invalidHub: ['Enter a valid hub URL', '请输入有效的服务器地址', '請輸入有效的伺服器網址'],
    pauseFailed: ['Could not change pause state', '无法更改监测状态', '無法變更監測狀態'],
    noLogs: ['No desktop events yet. Activity will appear here as you use the app.', '暂无桌面端日志。使用客户端时，相关事件会显示在此处。', '暫無桌面端記錄。使用用戶端時，相關事件會顯示於此。'],
    logsCleared: ['Log view cleared', '已清空日志列表', '已清空記錄清單'],
    unsaved: ['Unsaved changes', '有未保存的更改', '有尚未儲存的變更'],
    saveMode: ['Save to apply {0} mode', '保存后启用“{0}”模式', '儲存後啟用「{0}」模式'],
    offlineSave: ['Agent offline. Cannot save settings.', '后台程序离线，无法保存设置。', '背景程式離線，無法儲存設定。'],
    saving: ['Saving…', '正在保存…', '正在儲存…'],
    saveFailed: ['Save failed ({0})', '保存失败（{0}）', '儲存失敗（{0}）'],
    saved: ['Settings saved', '设置已保存', '設定已儲存'],
    savedMode: ['Settings saved. Mode changed to {0}.', '设置已保存，已切换到“{0}”模式。', '設定已儲存，已切換至「{0}」模式。'],
    reconnecting: ['Settings saved. Reconnecting…', '设置已保存，正在重新连接…', '設定已儲存，正在重新連線…'],
    e2eUpgrade: ['Update and restart the local agent to manage the encryption key.', '请更新并重启本机后台程序，以管理加密密钥。', '請更新並重新啟動本機背景程式以管理加密金鑰。'],
    e2eNone: ['No key is saved. Generate or paste one, or leave blank to keep encryption off.', '尚未保存密钥。可以生成或粘贴密钥，留空则保持关闭加密。', '尚未儲存金鑰。可以產生或貼上金鑰，留空則維持關閉加密。'],
    e2eLoaded: ['Encryption key loaded. Select Show to reveal it.', '已加载加密密钥，点击“显示”可查看。', '已載入加密金鑰，按「顯示」即可查看。'],
    e2eMinimum: ['Use at least {0} characters or clear the field to disable encryption.', '请至少输入 {0} 个字符，或清空此项以关闭加密。', '請至少輸入 {0} 個字元，或清空此欄位以關閉加密。'],
    e2eMaximum: ['The key cannot exceed {0} characters.', '密钥不能超过 {0} 个字符。', '金鑰不得超過 {0} 個字元。'],
    shortKey: ['Key too short. Nothing was saved.', '密钥太短，未保存更改。', '金鑰太短，未儲存變更。'],
    longKey: ['Key too long. Nothing was saved.', '密钥太长，未保存更改。', '金鑰太長，未儲存變更。'],
    nothingToCopy: ['No key to copy', '没有可复制的密钥', '沒有可複製的金鑰'],
    copyFailed: ['Could not copy key ({0})', '密钥复制失败（{0}）', '金鑰複製失敗（{0}）'],
    copied: ['Encryption key copied to the clipboard', '密钥已复制到剪贴板', '金鑰已複製到剪貼簿'],
    offlineKey: ['Agent offline. Cannot generate a key.', '后台程序离线，无法生成密钥。', '背景程式離線，無法產生金鑰。'],
    generating: ['Generating an encryption key…', '正在生成加密密钥…', '正在產生加密金鑰…'],
    generateFailed: ['Could not generate key ({0})', '生成密钥失败（{0}）', '產生金鑰失敗（{0}）'],
    missingKey: ['The agent returned no key. Update and restart it.', '后台程序未返回密钥，请更新并重启。', '背景程式未傳回金鑰，請更新並重新啟動。'],
    generatedKey: ['New key saved ({0} characters). Update the other desktop clients in this room and pair your browsers again.', '新密钥已保存（{0} 个字符）。请更新同一房间的其他桌面客户端密钥，并重新配对浏览器。', '新金鑰已儲存（{0} 個字元）。請更新同一房間的其他桌面用戶端金鑰，並重新配對瀏覽器。'],
    generated: ['New key saved', '新密钥已保存', '新金鑰已儲存'],
    keptChanges: ['Key saved. Other unsaved changes are preserved.', '密钥已保存，其他未保存的更改已保留。', '金鑰已儲存，其他尚未儲存的變更已保留。'],
    keyDirty: ['Choose Save & reconnect to apply the new key.', '点击“保存并重新连接”以应用新密钥。', '按「儲存並重新連線」以套用新金鑰。'],
    codeEmpty: ['Paste a connection code first.', '请先粘贴连接码。', '請先貼上連線碼。'],
    codeInvalid: ['Invalid connection URL.', '连接码地址无效。', '連線碼網址無效。'],
    codeScheme: ['Use an aiomne://, wss:// or ws:// connection code.', '请使用以 aiomne://、wss:// 或 ws:// 开头的连接码。', '請使用以 aiomne://、wss:// 或 ws:// 開頭的連線碼。'],
    codeCredentials: ['Remove the username or password from the URL.', '请移除地址中的用户名或密码。', '請移除網址中的使用者名稱或密碼。'],
    codeHost: ['The hub host is missing.', '缺少服务器主机名。', '缺少伺服器主機名稱。'],
    codeFragment: ['The code cannot contain a URL fragment.', '连接码中不能包含网址片段。', '連線碼不得包含網址片段。'],
    confirmPlainCode: ['Disable end-to-end encryption?', '关闭端到端加密？', '關閉端對端加密？'],
    plainCodeWarning: ['This code contains no encryption key. Applying it will clear the existing key and reconnect without end-to-end encryption.', '此连接码不含加密密钥。应用后将清除现有密钥，并在未启用端到端加密的情况下重连。', '此連線碼不含加密金鑰。套用後會清除現有金鑰，並在未啟用端對端加密的情況下重新連線。'],
    codeRoom: ['Missing room parameter.', '缺少 room 参数。', '缺少 room 參數。'],
    codeToken: ['Missing token parameter.', '缺少 token 参数。', '缺少 token 參數。'],
    codeKey: ['The key must have {0} to {1} characters.', '密钥长度应为 {0} 至 {1} 个字符。', '金鑰長度應為 {0} 至 {1} 個字元。'],
    offlineCode: ['Agent offline. Cannot apply a connection code.', '后台程序离线，无法应用连接码。', '背景程式離線，無法套用連線碼。'],
    codeSaving: ['Saving the hub, room and token on this device…', '正在本机保存服务器、房间和令牌…', '正在本機儲存伺服器、房間和權杖…'],
    codeFailed: ['Could not apply the code ({0})', '连接码应用失败（{0}）', '無法套用連線碼（{0}）'],
    codeConnecting: ['Reconnecting to {0} in room “{1}”…', '正在重新连接 {0} 的“{1}”房间…', '正在重新連線至 {0} 的「{1}」房間…'],
    codeApplied: ['Connection code applied', '连接码已应用', '連線碼已套用'],
    loginFailed: ['Could not change startup settings ({0})', '无法更改启动设置（{0}）', '無法變更啟動設定（{0}）'],
    loginEnabled: ['AIOmne will launch at login', '登录时将自动启动 AIOmne', '登入時將自動啟動 AIOmne'],
    loginDisabled: ['Login startup disabled', '已关闭登录时启动', '已關閉登入時啟動'],
    bridgeUnavailable: ['Desktop bridge unavailable', '桌面接口不可用', '桌面介面無法使用'],
    bridgeHint: ['The desktop bridge did not load. Restart AIOmne. If running from source, rebuild the desktop app first.', '桌面接口未加载，请重启 AIOmne。使用源码时，请先重新构建桌面客户端。', '桌面介面未載入，請重新啟動 AIOmne。使用原始碼時，請先重新建置桌面用戶端。'],
  };

  const locales = ['en', 'zh-CN', 'zh-TW'];
  const choices = ['system', ...locales];
  const storageKey = 'aiomne.desktop.language';
  const bindings = new Map();
  let preference = 'system';
  let locale = systemLocale();
  let clock;
  let request = 0;

  function systemLocale() {
    const tag = (navigator.languages?.[0] || navigator.language || 'en').replace(/_/g, '-');
    if (!/^zh(?:-|$)/i.test(tag)) return 'en';
    if (/-Hans\b/i.test(tag)) return 'zh-CN';
    return /-(Hant|TW|HK|MO)\b/i.test(tag) ? 'zh-TW' : 'zh-CN';
  }

  function t(key, ...values) {
    if (!key) return '';
    const words = Object.hasOwn(messages, key) ? messages[key] : messages.unknown;
    return words[locales.indexOf(locale)].replace(/\{(\d+)\}/g, (_, n) => {
      const value = values[n];
      return typeof value === 'function' ? value() : value ?? '';
    });
  }

  // Bind only UI messages to persistent elements. Logs, form values and names stay verbatim.
  function bind(node, key, ...values) {
    if (!node) return;
    const render = () => { node.textContent = t(key, ...values); };
    bindings.set(node, render);
    render();
  }

  function apply(state) {
    preference = choices.includes(state?.preference) ? state.preference : 'system';
    locale = preference !== 'system' ? preference : locales.includes(state?.locale) ? state.locale : systemLocale();
    document.documentElement.lang = locale;
    clock = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
    for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);
    for (const [attr, target] of [['aria', 'aria-label'], ['title', 'title'], ['placeholder', 'placeholder']]) {
      for (const node of document.querySelectorAll('[data-i18n-' + attr + ']')) {
        node.setAttribute(target, t(node.getAttribute('data-i18n-' + attr)));
      }
    }
    document.getElementById('f-language').value = preference;
    for (const render of bindings.values()) render();
  }

  function init(api, repaint) {
    const picker = document.getElementById('f-language');
    const note = document.getElementById('language-note');
    const native = api && typeof api.getLanguage === 'function' && typeof api.setLanguage === 'function';
    function fallback() {
      try { return { preference: localStorage.getItem(storageKey) }; }
      catch { return { preference: 'system' }; }
    }
    async function refresh() {
      if (picker.disabled) return;
      const id = ++request;
      let state;
      try { state = native ? await api.getLanguage() : fallback(); }
      catch { state = { preference }; }
      if (id !== request) return;
      const next = state?.preference || 'system';
      if (next === preference && locale === (next === 'system' ? state?.locale || systemLocale() : next)) return;
      apply(state);
      repaint();
    }

    picker.addEventListener('change', async () => {
      ++request;
      const value = picker.value;
      picker.disabled = true;
      try {
        let state;
        if (native) {
          state = await api.setLanguage(value);
          if (state?.preference !== value) throw new Error('Language update failed');
        } else {
          localStorage.setItem(storageKey, value);
          state = { preference: value };
        }
        apply(state);
        delete note.dataset.kind;
        note.textContent = t('languageHint');
        repaint();
      } catch {
        picker.value = preference;
        note.dataset.kind = 'bad';
        note.textContent = t('languageError');
      } finally {
        picker.disabled = false;
      }
    });
    window.addEventListener('languagechange', refresh);
    window.addEventListener('focus', refresh);
    apply(native ? { preference } : fallback());
    void refresh();
  }

  window.aiomneI18n = { init, t, bind, time: ts => clock.format(ts) };
})();
