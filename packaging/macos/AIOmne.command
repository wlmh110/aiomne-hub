#!/bin/sh
# Install the current user's menu bar item. The Agent has its own lifecycle.
set -eu
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
unset CDPATH
umask 077
fail() { printf 'AIOmne: %s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = Darwin ] || fail '此安装程序仅适用于 macOS。'
uid=$(id -u)
[ "$uid" != 0 ] || fail '请用登录桌面的普通用户运行，不要使用 sudo。'
[ "$#" -le 1 ] || fail '用法：AIOmne.command [--remove]'
case "${1-}" in ''|--remove) ;; *) fail '用法：AIOmne.command [--remove]' ;; esac
case "${HOME-}" in /*) ;; *) fail '找不到当前用户的主目录。' ;; esac
domain="gui/$uid"
label=dev.aiomne.menubar
service="$domain/$label"
launchctl print "$domain" >/dev/null 2>&1 || fail '请先登录 Mac 图形桌面。'

dir="$HOME/Library/Application Support/AIOmne"
agents="$HOME/Library/LaunchAgents"
script="$dir/menu.js"
plist="$agents/$label.plist"
for file in "$dir" "$agents" "$script" "$plist"; do
  [ ! -L "$file" ] || fail "拒绝修改符号链接 $file"
done
for file in "$script" "$plist"; do
  [ ! -e "$file" ] || [ -f "$file" ] || fail "目标不是普通文件 $file"
done

# A matching name alone never gives us ownership of a file or running job.
field() { plutil -extract "$1" raw -o - "$plist" 2>/dev/null; }
if [ -f "$plist" ]; then
  [ "$(field Label)" = "$label" ] &&
    [ "$(field ProgramArguments.0)" = /usr/bin/osascript ] &&
    [ "$(field ProgramArguments.1)" = -l ] &&
    [ "$(field ProgramArguments.2)" = JavaScript ] &&
    [ "$(field ProgramArguments.3)" = "$script" ] &&
    signature=$(field EnvironmentVariables.AIOMNE_MENUBAR_CKSUM) ||
    fail "同名登录项并非此程序安装，已保留 $plist"
  if [ -f "$script" ]; then
    [ "$signature" = "$(cksum < "$script")" ] || fail "菜单脚本已被修改，已保留 $script"
  fi
elif [ -f "$script" ]; then
  fail "存在其他同名文件，已保留 $script"
fi
loaded=no
if job=$(launchctl print "$service" 2>/dev/null); then
  job_path=$(printf '%s\n' "$job" | sed -n '/^[[:space:]]*path = /{s/^[[:space:]]*path = //;p;q;}')
  [ -f "$plist" ] && [ "$job_path" = "$plist" ] || fail "另一个登录项正在使用 $label，未做修改。"
  loaded=yes
fi

if [ "${1-}" = --remove ]; then
  if [ "$loaded" = yes ]; then launchctl bootout "$service"; fi
  rm -f "$script" "$plist"
  printf '%s\n' '已移除 AIOmne 菜单栏和登录项，原后台连接程序保持不变。'
  exit 0
fi

source_dir=$(cd -P "$(dirname "$0")" && pwd)
source_js="$source_dir/menu.js"
[ -s "$source_js" ] && [ ! -L "$source_js" ] && [ -f "$source_js" ] ||
  fail '请完整解压下载包，确保 menu.js 与 AIOmne.command 位于同一目录。'
mkdir -p "$dir" "$agents"
stage=$(mktemp -d "$dir/.menubar.XXXXXXXX")
rollback=no
cleanup() {
  set +e
  if [ "$rollback" = yes ]; then
    rm -f "$script" "$plist"
    if [ -f "$stage/old.js" ]; then mv "$stage/old.js" "$script" || return 1; fi
    if [ -f "$stage/old.plist" ]; then mv "$stage/old.plist" "$plist" || return 1; fi
    if [ "$loaded" = yes ]; then launchctl bootstrap "$domain" "$plist"; fi
  fi
  rm -f "$stage/menu.js" "$stage/menu.plist" "$stage/old.js" "$stage/old.plist"
  rmdir "$stage"
}
trap cleanup 0
trap 'exit 1' HUP INT TERM
cp "$source_js" "$stage/menu.js"
new="$stage/menu.plist"
plutil -create xml1 "$new"
plutil -insert Label -string "$label" "$new"
plutil -insert ProgramArguments -array "$new"
plutil -insert ProgramArguments.0 -string /usr/bin/osascript "$new"
plutil -insert ProgramArguments.1 -string '-l' "$new"
plutil -insert ProgramArguments.2 -string JavaScript "$new"
plutil -insert ProgramArguments.3 -string "$script" "$new"
plutil -insert EnvironmentVariables -dictionary "$new"
plutil -insert EnvironmentVariables.AIOMNE_MENUBAR_CKSUM -string "$(cksum < "$stage/menu.js")" "$new"
plutil -insert LimitLoadToSessionType -string Aqua "$new"
plutil -insert RunAtLoad -bool YES "$new"
plutil -lint -s "$new"
chmod 600 "$stage/menu.js" "$new"

if [ -f "$script" ]; then cp "$script" "$stage/old.js"; fi
if [ -f "$plist" ]; then cp "$plist" "$stage/old.plist"; fi
if [ "$loaded" = yes ]; then launchctl bootout "$service"; fi
rollback=yes
mv "$stage/menu.js" "$script"
mv "$new" "$plist"
launchctl bootstrap "$domain" "$plist" || fail '菜单栏启动失败，将撤销本次安装。'
# bootstrap only confirms that launchd accepted the job. Catch early failures.
sleep 2
launchctl print "$service" 2>/dev/null | grep -Eq '^[[:space:]]*pid = [0-9]+' ||
  { launchctl bootout "$service" 2>/dev/null || true; fail '菜单栏进程未能保持运行，将撤销本次安装。'; }
rollback=no
printf '%s\n' '已安装 AIOmne 菜单栏，登录时会自动显示。未更改后台连接程序。'
