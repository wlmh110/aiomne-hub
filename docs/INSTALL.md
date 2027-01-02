# 安装与部署

`aiomne-hub` 包含 Hub、每台设备上的 Agent、Electron / Tauri 桌面端和安装脚本。
WebUI 在独立仓库 [aiomne-webui](https://github.com/wlmh110/aiomne-webui)。
用源码运行时，请安装 Node.js 22.13 或更高版本，并在各自的仓库根目录执行 `npm ci`。
下文命令默认在 `aiomne-hub` 根目录执行。

## 本机试用

Windows 上可使用 PowerShell 启动本地 Hub 和只读 Agent。

```powershell
powershell -File tools\dev.ps1 up
powershell -File tools\dev.ps1 status
```

使用 `AIOMNE_TOKEN` 指定开发令牌。未指定时会为当前用户按端口生成并复用开发令牌，保存至 `%LOCALAPPDATA%\AIOmne\dev\<port>\token.txt`。
另开终端在 `aiomne-webui` 根目录启动 WebUI。在桌面客户端的「设备配对」中填写 `http://127.0.0.1:5181/` 后生成邀请，浏览器打开一次性链接。
若已安装 Agent，先确认它连接的 Hub 和房间，避免同一设备重复启动。
试用完毕后执行 `powershell -File tools\dev.ps1 down`，停止脚本启动的本地服务。

## Hub

### 源码启动

```bash
npm run start:server -- --host 127.0.0.1 --port 8787
```

可用 `http://127.0.0.1:8787/api/health` 检查服务。远程连接时，在 Hub 前配置
支持 WebSocket 升级的 HTTPS 反向代理，转发 `/ws` 和 HTTP 请求。
浏览器和 Agent 使用同一个 `wss://` 地址，客户端会追加 `/ws`。

Hub 按 `--token`、`AIOMNE_TOKEN`、数据目录中的 `token.txt` 依次查找房间令牌。
均未设置时会生成随机令牌，保存到文件，仅记录路径。写入失败时检查目录权限或显式配置 `AIOMNE_TOKEN`。默认数据目录是启动目录下的
`data`，可用 `--data` 或 `AIOMNE_DATA` 更改。请妥善保管令牌、连接码和日志。

### Docker

镜像只提供 Hub。在启动容器的终端中预先设置并导出 `AIOMNE_TOKEN`。
保留 `token.txt` 和 `links-v1.json`，让已配对的浏览器在重建容器后仍能连接。只允许一个 Hub 写入，数据目录与静态文件必须分离。

```bash
docker build -f packaging/docker/Dockerfile -t aiomne-hub .
docker run -d --name aiomne-hub -p 127.0.0.1:8787:8787 -e AIOMNE_TOKEN \
  --mount type=volume,src=aiomne-hub-data,dst=/app/data aiomne-hub
```

数据卷 `aiomne-hub-data` 保存授权记录，更新容器时复用该卷。旧容器若没有挂载数据目录，先停止写入并备份原来的数据，迁移到卷后再切换。镜像以 `node` 用户运行，旧卷和自定义挂载目录需要为它提供读写权限，目录建议 `0700`，文件建议 `0600`。每个部署使用独立的数据卷，只运行一个写入实例。

### 可选的 WebUI 托管

WebUI 可独立发布，也可由 Hub 托管构建产物。若两仓库在同一父目录，
先在 `aiomne-webui` 执行 `npm ci` 和 `npm run build -w @aiomne/web`，
再从 `aiomne-hub` 使用以下命令启动 Hub。

```bash
npm run start:server -- --host 127.0.0.1 --static ../aiomne-webui/apps/web/dist
```

使用 Docker 时，可在上面的 `docker run` 命令中、镜像名之前加上
`-v "$(realpath ../aiomne-webui/apps/web/dist):/web:ro" -e AIOMNE_STATIC=/web`。
只挂载生成的 `dist` 目录即可。

## 每台设备上的 Agent

无需提前填写服务器信息。运行 `npm run start:agent`，再打开桌面端，在「设置连接」中手动配置管理电脑，或粘贴一次性电脑邀请。Mac 也可按 [菜单栏说明](../packaging/macos/README.md) 启动。首次启动仅提供有本地令牌保护的回环接口，配对后自动连接，重启会沿用设置。

如需手动指定服务器，Agent 主动连接 Hub，设备无需开放入站端口。先设置与 Hub 一致的
`AIOMNE_TOKEN`。同一房间内的管理电脑共用 `AIOMNE_E2E`，受邀电脑使用独立凭据。可在第一台电脑的「设备配对」中启用加密。
浏览器用独立密钥配对，不需要输入房间主凭据。首次升级请阅读[配对说明](SHARING.md)和[安全检查清单](SECURITY-REVIEW.md)。
在 Hub 所在机器上，可这样手动运行只读 Agent。

```bash
node --import tsx packages/agent/src/index.ts --hub ws://127.0.0.1:8787 --room main --mode plan
```

在其他机器上将 `--hub` 改为实际的 Hub 地址。命令行参数优先于环境变量，
环境变量优先于 `~/.aiomne/agent.json`。默认 `plan` 为只读模式，
需要发送指令时在设备本机调整模式。

### Windows 登录时启动

可直接执行 `.\packaging\windows\install.ps1`，启动时保留已有配置，未配置时等待桌面设置。需要预先连接服务器时，在目标电脑的 PowerShell 中设置 `AIOMNE_HUB` 和 `AIOMNE_TOKEN`，再执行以下命令。

```powershell
.\packaging\windows\install.ps1 -Repo (Get-Location).Path -Hub $env:AIOMNE_HUB -Token $env:AIOMNE_TOKEN -Room main -Mode plan
```

脚本注册 `AIOmne-Agent` 计划任务。可用 `-E2e` 指定密钥，省略时沿用已有密钥
或生成新密钥，并写入 `%USERPROFILE%\.aiomne\e2e-secret.txt`。
卸载计划任务执行 `.\packaging\windows\install.ps1 -Uninstall`，配置和身份信息会保留。

### Linux systemd

将 [服务模板](../packaging/systemd/aiomne-agent.service) 复制到
`/etc/systemd/system/aiomne-agent.service`。按实际安装位置调整
`WorkingDirectory`、Node 路径和 `ExecStart`，指定登录用户作为 `User`，
确保该用户能写入自己的 `~/.aiomne`。若保留 `ProtectHome=read-only`，
先创建这个目录，并用 `ReadWritePaths` 为其绝对路径开放写权限。
以管理员身份创建 `/etc/aiomne/agent.env`，权限设为 `0600`。每行一个 `名称=值`，
填写 `AIOMNE_HUB`、`AIOMNE_TOKEN`、`AIOMNE_E2E` 和 `AIOMNE_ROOM`。

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now aiomne-agent
systemctl status aiomne-agent
```

## 桌面端

桌面端通过 `127.0.0.1:8791` 连接本机 Agent。本地控制令牌保存在
`~/.aiomne/local-token.json`，与房间令牌分开管理。

```bash
npm run build -w @aiomne/desktop
npx electron apps/desktop
```

Windows 安装包见 [打包说明](../packaging/windows/README.md)，
Tauri 版本见 [Tauri 桌面端说明](../apps/desktop-tauri/README.md)。

## 连接排查

| 现象 | 检查项 |
|---|---|
| Hub 健康检查成功，但首页没有 WebUI | 检查独立 WebUI 服务，或确认 Hub 的静态目录包含构建后的 `index.html`。 |
| WebUI 登录成功但看不到设备 | 确认本机后台和桌面界面已升级，已连接同一房间、已启用加密并支持设备配对。 |
| Agent 一直重连 | 检查令牌、TLS 证书和反向代理的 WebSocket 支持。 |
| 看到设备但无法读取会话 | 核对同房间各电脑的端到端密钥。轮换密钥后请重新配对。 |
