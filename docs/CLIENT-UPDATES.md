# 本机 AIOmne 自动更新

自动更新默认开启，每台电脑单独保存。Windows 在「设置 → 本机 AIOmne 客户端更新」中操作。Mac 可在菜单栏「软件更新」或「本机概览」操作。没有配置服务器也能查看和修改。

- 启动后 30 到 60 秒检查一次，之后每 6 小时检查。只从 [官方 GitHub Releases](https://github.com/wlmh110/aiomne-hub/releases) 获取稳定版。普通提交、分支和预发布版本不会自动安装。
- 「检查更新」会在找到新版后下载并准备安装。关闭自动更新后也可单次检查，不会重新打开自动开关。
- 关闭自动更新会停止自动检查，取消正在进行的自动下载，并暂停尚未启用的自动更新。已经启用的版本会继续使用。重新启用时会重新校验待更新包。
- 后台 Agent 下次正常启动时切换版本。桌面窗口、菜单栏在各自下次启动时读取已生效版本。仅关闭窗口或重启托盘图标通常不会重启后台。等任务结束后正常重启电脑即可同时重启这些组件。
- 本功能更新本机 Agent、桌面管理页面和 Mac 菜单脚本。原生外壳、系统启动项、IPC 接口、Node 运行时和原生依赖需要安装包升级。Hub、WebUI 和其他厂商的 AI 应用独立升级。

## 首次接入与排障

旧版程序需要先升级一次。使用源码版时更新完整仓库和依赖，正常重启 Agent，Windows 还需使用新版桌面程序。安装了 Mac 登录项时重新运行 `packaging/macos/AIOmne.command`，让启动项使用含校验器的新版菜单。Mac 菜单需有可用的 Node.js。旧 WebView 不支持 Ed25519 时会继续显示内置界面。

本机 `GET /status` 的 `version` 表示正在运行的 Agent 版本。`updates.enabled` 是当前用户的自动更新选项。`updates.state` 可为 `idle`、`checking`、`current`、`downloading`、`ready`、`failed`。`ready` 时 `updates.version` 是下次启动版本。只允许本机带令牌、无浏览器 Origin 的 `POST /updates`，请求体只能为 `{"enabled":true}`、`{"enabled":false}` 或 `{"check":true}`。接口立即返回，进度通过 `/status` 查看。没有发布稳定版时显示已是最新。

检查失败时核对网络能否通过 HTTPS 访问 `api.github.com`、`github.com` 和 `release-assets.githubusercontent.com`，稍后重试。更新请求不附带服务器地址、房间、会话信息或令牌。GitHub 能看到请求来源 IP。客户端仅从固定仓库获取清单，校验包大小、版本和内置 Ed25519 公钥签名。缓存保存在当前用户的 `~/.aiomne/updates/`，不修改源码、连接凭据和权限。

启动时重新验证缓存。新版本取得本机控制端口后才将已验证的包切换到 `active.json`。校验或同步加载失败时继续使用原版。若新版本在初始化期间提前退出，下次启动会跳过此版本，保留上次可用版本。可手动检查以重试。如需人工回滚，等所有任务空闲，退出本机 Agent 和桌面程序，备份并移出更新目录中的 `active.json`、`pending.json` 和 `trial`，保留其他设置，正常启动内置版本并关闭自动更新。不要删除整个 `~/.aiomne`。

## 维护者发布流程

1. 在可信、干净的 Hub 检出目录使用 Node.js 22 及以上版本构建、测试。示例中的 `0.1.1` 仅为占位版本。正式版本要高于已发行版本，使用三段数字。检查对现有启动器、原生 IPC 和运行时的兼容性。原生协议不兼容时另行发布新安装包。

   ```sh
   npm ci --include=dev
   npm run build
   node --import tsx --test packages/agent/test/updates.test.mts packages/agent/test/connection-code.test.mts
   node --experimental-vm-modules --test apps/desktop/scripts/tray.test.cjs apps/desktop/scripts/update-loader.test.cjs packaging/macos/menu.test.cjs
   node --import tsx tools/build-client-update.mts 0.1.1
   ```

2. 检查 `dist-installer/updates/v0.1.1/client-input.json`，确认仅含可分发的 Agent、桌面页面和菜单脚本。用测试签名和临时用户目录验证启动、权限及回退。准备依赖的许可证及声明。不要在普通构建或 PR 环境放入发布私钥。
3. 在受信任的签名环境使用经审核的 `tools/sign-client-update.mjs`。可从安全密钥管理工具向标准输入传入 PKCS#8 DER；Windows 发布账户也可用 `--dpapi` 读取当前用户保护的本地密钥。脚本核对公钥，不接受其他签名者。私钥不得进入仓库、命令行参数、日志或更新包。

   ```powershell
   node tools/sign-client-update.mjs dist-installer/updates/v0.1.1/client-input.json --dpapi
   ```

4. 创建标签 `v0.1.1` 的 GitHub Release 草稿，上传签名产物 **aiomne-client-v1.json** 和所需许可文件，核对版本后发布为最新稳定版。只发布签名产物，不上传构建输入、签名材料或机器配置。已发布版本不能覆盖复用。需要回退时用更高的版本号重新发布经过验证的代码。

独立分发或软件分支应在首次分发前将固定仓库地址及所有公钥替换为自己的发布渠道与公钥，保管并备份私钥。密钥丢失或需要更换信任根时，使用经独立验证的新安装包。
