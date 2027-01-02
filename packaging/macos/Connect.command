#!/bin/sh
# Connect an existing local Agent. Keep the connection code out of argv and logs.
set -eu
unset CDPATH
cd -P "$(dirname "$0")"
ui_language=en
message() { printf '%s\n' "$1"; }
if [ -f ./language.sh ] && [ ! -L ./language.sh ]; then . ./language.sh; fi
[ "$(uname -s)" = Darwin ] && [ "$(id -u)" != 0 ] || {
  message 'Run as the signed-in Mac user.' '请用 Mac 的桌面用户运行。' '請以登入 Mac 桌面的使用者執行。'
  exit 1
}
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
export PATH
node_path=$(command -v node || true)
if [ "${1-}" = --menu ]; then node_path=${2-}; fi
if [ ! -x "$node_path" ]; then
  message 'Node.js was not found. Run this script from the terminal that starts the AIOmne agent.' \
    '找不到 Node.js，请从运行 AIOmne 后台程序的终端执行此脚本。' \
    '找不到 Node.js，請在啟動 AIOmne 背景程式的終端機執行此指令稿。'
  exit 1
fi
prompt=$(message 'Paste a one-time computer invitation from an updated AIOmne client. Valid once for 10 minutes. This Mac starts in read-only mode.' \
  '请粘贴新版 AIOmne 生成的一次性电脑邀请，10 分钟内可使用一次。本机默认只读。' \
  '請貼上新版 AIOmne 產生的一次性電腦邀請，10 分鐘內可使用一次。本機預設唯讀。')
title=$(message 'Connect to AIOmne' '连接 AIOmne' '連線至 AIOmne')
cancel=$(message 'Cancel' '取消' '取消')
connect=$(message 'Connect' '连接' '連線')
/usr/bin/osascript -e 'on run argv' \
  -e 'return text returned of (display dialog (item 1 of argv) default answer "" with hidden answer with title (item 2 of argv) buttons {item 3 of argv, item 4 of argv} default button 2 cancel button 1)' \
  -e 'end run' "$prompt" "$title" "$cancel" "$connect" 2>/dev/null | "$node_path" ./connect.mjs "$ui_language" "${1-}"
