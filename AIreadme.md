# AIOmne 部署手册 · Hub 与本机客户端

给接手部署的 AI。先确定目标，再执行对应章节。命令默认在 `aiomne-hub` 仓库根目录执行。跨仓示例假设两个仓库在同一父目录下。

| 部署目标 | 执行范围 |
| --- | --- |
| 新装整套系统 | 准备配置 → 构建 WebUI → 启动 Hub → 启动本机客户端 → 验收 |
| 仅更新 Hub | 核对现有服务的版本、静态目录和配置来源，更新 `packages/server` 所在的服务 |
| 接入另一台电脑 | 在那台电脑上用实际运行 Codex、DSH 等应用的用户启动本机客户端，复用现有 Hub |
| 只改网页 | 直接读 [WebUI 部署手册](https://github.com/wlmh110/aiomne-webui/blob/main/AIreadme.md)，无需重装本机客户端 |

浏览器和本机客户端都主动连接 Hub。本机客户端由后台连接程序（Agent）和可选的桌面管理界面组成。网页关闭、管理窗口关闭后，后台程序仍可运行。Codex、Claude、DSH 的登录和会话保留在各自电脑上。

## 1. 部署前确认

- 先记录目标主机、操作系统、现有进程或服务管理器、域名、监听端口、当前版本和可回滚版本。用 `git status --short` 和 `git rev-parse HEAD` 核对源码。用独立目录构建，避免 `npm ci` 清理正在运行的服务所用的依赖。
- 常规升级保留服务配置。若旧网页曾持有主凭据，先按[迁移清单](docs/SECURITY-REVIEW.md)安排轮换。检查现有 Docker 挂载、启动参数或计划任务时，只输出需要的非敏感字段。仓库提供 [Dockerfile](packaging/docker/Dockerfile)，没有预置的 Compose 项目或线上 SSH 配置。
- 新部署用密码管理器分别生成两个独立的随机值，建议各 32 字节以上。通过私密环境变量或受保护的配置注入。不要把令牌、连接码、E2E 密钥、私钥或配置全文贴进聊天、提交到 Git 或写进前端产物。

| 配置 | 使用位置 | 规则 |
| --- | --- | --- |
| `AIOMNE_TOKEN` | Hub、可信本机客户端 | 两端一致。未指定时 Hub 从数据目录的 `token.txt` 读取或安全生成，默认只记录路径。生产环境建议单独注入 |
| `AIOMNE_E2E` | 同一房间的可信本机客户端 | 每台电脑一致。浏览器使用独立设备密钥，Hub 无需这个密钥 |
| `AIOMNE_HUB` | 本机客户端的 Hub 地址 | 同机 `ws://127.0.0.1:8787`，跨设备示例 `wss://hub.example.com`。客户端会自动追加 `/ws` |
| 房间 | Hub 的 `--rooms`、本机客户端的 `--room` | 示例均为 `main`。Hub 的 `--room` 只控制连接码中展示的房间，限制可加入的房间用 `--rooms` |
| `AIOMNE_STATIC` 或 `--static` | Hub 可选 | 指向含 `index.html` 的静态目录。容器内必须使用容器路径 |

手机上的 `127.0.0.1` 指向手机本身。远程访问使用可达域名和受信任的 TLS 证书。先确认已有凭据由谁保管，缺少生产目标或密钥时只完成本地验证，并向操作者索取部署位置或密钥引用。`--show-connection` 会输出含令牌的连接码并退出，不要将它用作启动或健康检查命令。

## 2. 准备源码

首次安装可在同一父目录执行以下命令，已有检出时跳过克隆。构建 Hub、桌面端和 WebUI 需要 Node.js 22.13 或更高版本。保留开发依赖，源码启动需要 `tsx`。PowerShell 若限制 `npm.ps1`，使用 `npm.cmd`。

```sh
git clone https://github.com/wlmh110/aiomne-hub.git
git clone https://github.com/wlmh110/aiomne-webui.git
cd aiomne-webui
npm ci --include=dev
npm run typecheck
npm run build
cd ../aiomne-hub
npm ci --include=dev
npm run build
```

独立 WebUI 已发布时可省略网页仓库。只构建 Hub 镜像时可直接使用下一节的 Docker 命令。记录两个仓库各自的提交号，尤其是 `packages/protocol` 和 `packages/client` 有变动时。

## 3. 启动 Hub，选择一种方式

### 源码运行

在只注入了 `AIOMNE_TOKEN` 的 Hub 终端执行。以下命令同时托管网页，独立静态站部署时去掉 `--static` 及其参数。

```sh
npm run start:server -- --host 127.0.0.1 --port 8787 --rooms main --static ../aiomne-webui/apps/web/dist
```

默认数据目录是启动目录下的 `data`，可通过 `--data` 或 `AIOMNE_DATA` 指定。使用文件令牌或[一次性配对和会话分享](docs/SHARING.md)时，请持久化这个目录，保持它与静态网站目录分离。仅允许一个 Hub 实例写入 `links-v1.json`。当前 Hub 用内存保存事件回放，重启后要重新核对实时状态。

### Docker 运行

以下 Bash 示例供新安装使用，反向代理位于同一宿主机。先导出 `AIOMNE_TOKEN`，再从本仓库根目录执行。容器内保留默认监听地址，宿主机仅绑定回环端口。

```bash
set -eu
: "${AIOMNE_TOKEN:?请先注入 Hub 令牌}"
tag=$(git rev-parse --short HEAD)
docker build -f packaging/docker/Dockerfile -t "aiomne-hub:$tag" .
docker run -d --name aiomne-hub --restart unless-stopped \
  -p 127.0.0.1:8787:8787 -e AIOMNE_TOKEN \
  --mount type=volume,src=aiomne-hub-data,dst=/app/data \
  --mount "type=bind,src=$(realpath ../aiomne-webui/apps/web/dist),dst=/web,readonly" \
  -e AIOMNE_STATIC=/web "aiomne-hub:$tag" --rooms main
```

数据卷 `aiomne-hub-data` 保存授权记录，更新容器时复用该卷。旧容器若没有挂载数据目录，先停止写入并备份原来的数据，迁移到卷后再切换。镜像以 `node` 用户运行，旧卷和自定义挂载目录需要为它提供读写权限，目录建议 `0700`，文件建议 `0600`。每个部署使用独立的数据卷，只运行一个写入实例。

独立静态站部署时仅删除指向 `/web` 的 `--mount type=bind` 和 `-e AIOMNE_STATIC=/web`，保留数据卷、镜像名和 `--rooms main`。若已有容器，按原部署方式更新该服务，先保留旧镜像摘要和挂载信息。镜像只运行 Hub，本机客户端要在有 AI 会话的电脑上运行。

### 公网入口

将 HTTPS 域名的 HTTP 请求和 WebSocket 升级请求转发到 Hub。举例，已有 Caddy 且域名 DNS、80/443 已就绪时，可在配置中新增以下站点，替换示例域名后校验并重载。

```caddyfile
hub.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

使用 Nginx 时给 `/ws` 保留 HTTP/1.1、`Upgrade` 和 `Connection: upgrade`，设置长连接超时，保留原始 Host 和转发协议。代理 `/api/`，由 Hub 托管 WebUI 时也转发 `/`。反向代理在另一个容器时，使用双方可达的内网地址。不要公开本机控制端口 `8791`。

## 4. 启动本机客户端

**先启动，稍后连接**　没有服务器参数时，用 `npm run start:agent` 启动已有依赖的源码客户端，或直接打开已安装的 Windows 客户端。Windows 源码自启可执行 `.\packaging\windows\install.ps1`。Mac 完整源码可运行 `sh packaging/macos/AIOmne.command`。已有设置会沿用。首次启动时，本机 `/status` 返回 `configured: false`、`connected: false` 即可确认正在等待配置，无需生成临时房间令牌。请设备主人在桌面设置或 Mac 菜单栏粘贴连接码。

**复制当前连接码**　同时升级本机后台和桌面界面，确认后台已重启并连接到 Hub。已配置服务器后，桌面版默认收起连接输入框。在「设置 → 当前服务器」可直接复制当前连接码，点击「管理服务器」可修改连接信息或粘贴新的连接码。在 Mac 菜单栏选择「管理服务器 → 复制当前连接码」。未保存的设置不会写入连接码。连接码含长期凭证和已启用的端到端加密密钥，仅交给自己的可信桌面客户端。浏览器通过「设备配对」的[一次性链接](docs/SHARING.md)接入。

在目标电脑上以本地 AI 应用的登录用户运行。先完成本仓库依赖安装，检查有无现有客户端，避免同一设备身份启动两次。以下方式选一种。

**前台验证**　在另一终端注入 `AIOMNE_TOKEN` 和 `AIOMNE_E2E`，跨机器时替换 `--hub` 后的地址。

```sh
node --import tsx packages/agent/src/index.ts --hub ws://127.0.0.1:8787 --room main --mode plan
```

连接地址、令牌、房间、权限模式和 E2E 密钥按命令行、环境变量、`~/.aiomne/agent.json` 的顺序取值。临时传参不保证重启后仍生效。`plan` 用于只读验收，发送 AI 消息、写入和删除文件需取得设备所有者授权后启用 `edit`。直接运行命令、操作终端、结束进程和控制服务需 `bypass`。不要用放宽权限解决连接问题。

macOS 用户可在「本机概览 → 更改权限…」或菜单栏圆环的「本机权限」菜单切换模式。若要在重启后保留本机选择，常驻启动脚本应省略示例中的 `--mode plan`，也不要固定 `AIOMNE_MODE`。首次启动未设置模式时默认只读。

**macOS 菜单栏**　用已登录桌面的普通用户启动新版源码客户端，右上角会出现圆环图标。原有脚本仍在运行旧版时，可以单独运行 `sh packaging/macos/AIOmne.command` 安装[菜单栏登录项](packaging/macos/README.md)。它复用本机连接，无需修改原脚本或重新配对。

**Windows 桌面版**　安装桌面版后，登录时会自动显示托盘图标。左键打开管理窗口，关闭窗口后保留图标。仅安装以下后台任务的电脑需要另外安装桌面版才能显示托盘。已有桌面版可用 `AIOmne.exe --tray` 单独打开托盘。

**Windows 登录自启**　在已有目录确认没有同名任务后，用 PowerShell 执行。脚本会写入配置并立即启动 `AIOmne-Agent`。使用 `-DryRun` 可以预览操作。密钥保存在当前用户的 `~/.aiomne/e2e-secret.txt`，避免把它复制到日志或聊天中。

```powershell
if (!$env:AIOMNE_HUB -or !$env:AIOMNE_TOKEN -or !$env:AIOMNE_E2E) { throw '缺少连接配置' }
if (Get-ScheduledTask -TaskName AIOmne-Agent -ErrorAction SilentlyContinue) { throw '已有本机客户端，请核对原安装' }
if (Get-NetTCPConnection -LocalPort 8791 -State Listen -ErrorAction SilentlyContinue) { throw '本地控制端口已占用，请核对运行实例' }
& .\packaging\windows\install.ps1 -Repo (Get-Location).Path -Hub $env:AIOMNE_HUB -Token $env:AIOMNE_TOKEN -E2e $env:AIOMNE_E2E -Room main -Mode plan
Get-ScheduledTask -TaskName AIOmne-Agent | Select-Object TaskName, State
```

**Linux 常驻**　参考 [systemd 模板](packaging/systemd/aiomne-agent.service) 和 [安装说明](docs/INSTALL.md)。设置正确的运行用户、Node 路径和工作目录。在仅管理员可读的 `/etc/aiomne/agent.env`（权限 `0600`）中设置 `AIOMNE_HUB`、`AIOMNE_TOKEN`、`AIOMNE_E2E` 和 `AIOMNE_ROOM`。提前为运行用户创建 `~/.aiomne`，并在 `ReadWritePaths` 中填写它的绝对路径。安装系统服务后执行 `sudo systemctl daemon-reload` 和 `sudo systemctl enable --now aiomne-agent`。

如需桌面管理窗口，在同一登录用户下执行 `npm start -w @aiomne/desktop`。本地控制令牌 `~/.aiomne/local-token.json` 仅供本机使用，不能拿来登录网页。

## 5. 验收与排障

1. 在 Hub 主机执行以下命令，公网部署再把地址换成实际 HTTPS 域名测一次。预期 `ok=true`、`protocolVersion=2`，`agents` 是所有房间的总数。

   ```sh
   node -e "fetch('http://127.0.0.1:8787/api/health').then(r=>r.json()).then(h=>{console.log({ok:h.ok,protocolVersion:h.protocolVersion,agents:h.agents});process.exitCode=h.ok&&h.protocolVersion===2?0:1})"
   ```
2. 在目标电脑用同一用户执行以下只读检查。预期 `connected=true`、`e2e=true`，权限符合部署要求。若端口已占用，先确认返回状态属于目标实例。

   ```sh
   node --input-type=module -e "import fs from 'node:fs'; import os from 'node:os'; const {port,token}=JSON.parse(fs.readFileSync(os.homedir()+'/.aiomne/local-token.json','utf8')); const s=await (await fetch('http://127.0.0.1:'+port+'/status',{headers:{'x-aiomne-token':token}})).json(); const e2e=s.caps?.e2e===1; console.log({connected:s.connected,mode:s.mode,e2e}); process.exitCode=s.connected&&e2e?0:1"
   ```
3. 在可信电脑上打开「设备配对」，生成默认只读的邀请。按 [网页验收步骤](https://github.com/wlmh110/aiomne-webui/blob/main/AIreadme.md) 登录，确认目标设备在线，打开一条已有会话验证读取。无需发送消息或代用户处理审批。
4. 在隔离环境验证邀请不能重复领取、刷新保持配对、撤销只影响目标设备及其分享。首次升级需同时更新 Hub、本机后台、桌面界面和 WebUI，按[迁移说明](docs/SECURITY-REVIEW.md)处理曾交给旧浏览器的主令牌和密钥。

| 现象 | 优先核对 |
| --- | --- |
| 健康检查成功，首页 404 | 仅运行 Hub 时属正常。需要网页时检查 `--static`、目录挂载和 `index.html` |
| 网页能打开，一直重连 | Hub 地址、证书、`/ws` 升级、房间白名单及设备授权状态 |
| 设备在线，读取失败 | 各电脑的房间密钥、配对状态、设备用户、文件读取权限、本地 AI 应用登录状态 |
| 可读但发不出 | 本机模式、目标客户端能力和待处理审批，保留用户的审批策略 |

## 6. 升级与回滚

本机自动更新默认开启，按电脑保存选择，只跟随带签名更新包的 GitHub 稳定发布。旧版首次接入要更新后台与桌面程序，安装过 Mac 登录项时重新运行 `AIOmne.command`。通过本机 `/status` 的 `version` 和 `updates` 核对。`ready` 表示已下载，仍在运行旧版。见[客户端更新、验收与回退](docs/CLIENT-UPDATES.md)。

- 先保留上一版可运行目录、镜像、静态资源和受保护配置。新版本先在独立目录构建。只替换本次目标组件，保留原设备身份和服务管理器，按迁移方案处理主凭据。
- 重启本机客户端可能中断它托管的任务。先确认运行任务、队列、审批、待回答问题和终端均空闲。如果部署会话本身由它托管，安排独立的空闲切换，或说明待生效状态。不要强制关闭 Codex、DSH。
- Windows 源码版在原目录更新后，运行 `.\packaging\windows\install.ps1 -UseSavedConfig` 更新启动任务，已有设备身份和配置会保留。安装包用户请用新版安装程序升级。确认桌面端显示已连接，再试「复制当前连接码」。如提示后台版本过旧，核对本机控制端口 `8791` 的监听进程。仅看到计划任务运行或旧令牌文件存在，无法确认升级成功。
- 验收失败时使用已验证的旧程序重新验收。保留当前授权记录和已轮换的密钥，禁止直接恢复旧授权快照或失效令牌。保留故障证据并脱敏。报告组件、提交号、实际访问地址、验证结果、未验证项和回滚位置，不能只凭构建成功宣称已上线。
