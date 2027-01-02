# AIOmne Server & Device Agent

**交给 AI 部署**　请先读 [AIreadme.md](./AIreadme.md)，按目标选择 Hub、本机客户端或整套部署。文档含配置、验收和回滚步骤。

<p align="center"><img src="branding/icon.png" width="104" alt="AIOmne logo"></p>

[MIT 许可证](./LICENSE) · [English](#english)

这个仓库包含 Hub 服务器和每台电脑上连接 Hub 的客户端。客户端由后台 Agent 和用于管理它的桌面界面组成。浏览器端在独立的 [aiomne-webui](https://github.com/wlmh110/aiomne-webui) 仓库。

```text
WebUI  ←→  Hub  ←→  本机 Agent  ←→  Codex / Claude / DSH
                       ↕
                 本机桌面管理界面
```

Agent 主动连接 Hub，读取本机的会话和运行状态。发送、排队、审批等操作由设备按本地权限处理。Hub 转发请求和事件。房间端到端密钥仅由可信的本机客户端持有。

浏览器从本机客户端「设备配对」领取一次性邀请，10 分钟内只能使用一次。配对后使用独立密钥，可从电脑调整权限或单独撤销。WebUI 可限时分享一个会话，默认只读 20 分钟。Hub 需要可写的持久化数据目录。详见[配对与撤销](docs/SHARING.md)和[安全检查及升级清单](docs/SECURITY-REVIEW.md)。

连接成功后，桌面版默认收起输入框。主电脑启用端到端加密后，可以从「管理服务器」复制仅使用一次的电脑邀请。目标电脑在 10 分钟内粘贴并确认后以独立身份连接，初始权限为只读。已连接的电脑无需重新配对。界面语言默认跟随系统，也可单独选择简体中文、繁體中文或 English。

## 客户端首次启动

首次配置请在管理电脑上填写服务器地址、房间和管理员令牌。使用电脑邀请前请将 Hub 与两台客户端升级至 v0.2.4 或更新版本。

没有连接码也可以先打开客户端。Windows 安装后打开「设置连接」。Mac 使用完整源码时，安装下方依赖后双击 [AIOmne.command](packaging/macos/AIOmne.command)，从菜单栏选择「手动配置」或粘贴主电脑生成的一次性邀请。连接前只在本机等待，连接后会自动保存设置。详见 [Mac 菜单栏说明](packaging/macos/README.md)。

Mac 用户可从菜单栏圆环打开 **本机概览**，或双击 [Overview.command](packaging/macos/Overview.command)，查看连接、加密和当前权限。点击 **更改权限…** 或右键点击菜单栏圆环，选择 **本机权限**，即可在本机切换模式。详见[权限设置](packaging/macos/README.md#本机权限)。

## 本机自动更新

默认开启，可在 Windows「设置」或 Mac 菜单栏「软件更新」中关闭，也可手动检查。客户端从 GitHub 稳定版下载并校验签名，等后台下次正常启动再切换，不会强制中断任务。旧版要先升级一次。详见[支持范围、排障与发布步骤](docs/CLIENT-UPDATES.md)。

## 本机权限

| 模式 | 远程操作 |
| --- | --- |
| 只读 `plan` | 查看会话、文件、进程和服务 |
| 编辑 `edit` | 增加 AI 会话操作、文件写入和删除 |
| 完全访问 `bypass` | 另可直接执行命令、操作终端、结束进程以及启动、停止或重启服务 |

请只向可信设备授予编辑权限。文件操作受本机系统账户权限约束，AI 工具仍按各自的沙箱和审批设置执行任务。

## 快速开始

需要 Node.js 22.13 或更高版本。在仓库根目录安装依赖并构建。

```sh
npm ci
npm run build
```

在两个终端设置相同的 `AIOMNE_TOKEN`。在第一个终端启动本机 Hub。

```sh
npm run start:server -- --host 127.0.0.1 --port 8787 --rooms main
```

在需要管理的机器上设置 `AIOMNE_E2E`。同机试用时，在第二个终端启动只读 Agent。

```sh
node --import tsx packages/agent/src/index.ts --hub ws://127.0.0.1:8787 --room main --mode plan
```

WebUI 可以独立发布。若希望由 Hub 同时托管网页，先在 [WebUI 仓库](https://github.com/wlmh110/aiomne-webui) 构建静态文件，然后给 Hub 启动命令添加 `--static ../aiomne-webui/apps/web/dist`。相对路径以本仓库根目录为准。

## 仓库结构

| 目录 | 用途 |
| --- | --- |
| `packages/server` | Hub、HTTP API 与 WebSocket 转发 |
| `packages/agent` | 每台电脑的后台连接程序，集成本地 AI 客户端 |
| `apps/desktop`、`apps/desktop-tauri` | Electron 与 Tauri 桌面管理界面 |
| `packages/protocol`、`packages/client` | 与 WebUI 共享的协议和连接 SDK |
| `packaging/docker` | 独立 Hub 镜像 |
| `packaging/windows`、`packaging/systemd` | Windows 安装器与 Linux 服务配置 |
| [`packaging/macos`](packaging/macos/README.md) | Mac 本机连接工具和菜单栏图标 |
| `packaging/dsh-bridge` | DSH 本机桥接插件 |

[安装与部署](docs/INSTALL.md) · [协议](docs/PROTOCOL.md) · [AI 会话集成](docs/AI-INTEGRATION.md) · [Windows 打包](packaging/windows/README.md)

## English

For AI-assisted deployment, start with [AIreadme.md](./AIreadme.md).

This repository contains the Hub, the outbound agent on each managed machine, the Electron and Tauri desktop control panels, and their packaging tools. The [Web UI](https://github.com/wlmh110/aiomne-webui) is built and published independently. Keep the protocol and SDK in sync across both repositories.

Use Node.js 22.13 or later and run `npm ci` followed by `npm run build`. Run the Hub and agent in separate terminals as shown above, using the same room token. Only trusted native clients share the room E2E key. Use Device pairing in the desktop app to generate a one-time invitation. Each browser has an independent, revocable identity. Persist the Hub data directory separately from web assets. The Hub can optionally serve the external Web UI build through `--static`.

Client updates are on by default. Use Windows Settings or the Mac Software Updates menu to turn them off or check manually. Verified releases take effect at the next agent start. See [client updates](docs/CLIENT-UPDATES.md).

## License

AIOmne is distributed under the [MIT License](./LICENSE). Third-party components retain their own licenses.

Before distributing installers or bundled runtimes, include the applicable license texts and notices for Node.js, Electron or Tauri, and all bundled dependencies.
