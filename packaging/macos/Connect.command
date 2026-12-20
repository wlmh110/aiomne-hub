#!/bin/sh
# Connect an existing local Agent. Keep the connection code out of argv and logs.
set -eu
[ "$(uname -s)" = Darwin ] && [ "$(id -u)" != 0 ] || { echo '请用 Mac 的桌面用户运行。'; exit 1; }
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
export PATH
if ! command -v node >/dev/null; then
  echo '找不到 Node.js，请从运行 AIOmne 后台程序的终端执行此脚本。'
  exit 1
fi
cd "$(dirname "$0")"
/usr/bin/osascript -e 'text returned of (display dialog "请粘贴自己的 AIOmne 连接码。确认后，本机后台程序将保存设置并重新连接。" default answer "" with hidden answer with title "连接 AIOmne" buttons {"取消", "连接"} default button "连接" cancel button "取消")' | node ./connect.mjs
