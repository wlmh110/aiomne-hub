#!/bin/sh
# Install the current user's menu bar item. A complete checkout can also start
# its own Agent in the absence of another installation.
set -eu
node_path=$(command -v node 2>/dev/null || true)
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
unset CDPATH
umask 077
source_dir=$(cd -P "$(dirname "$0")" && pwd)
message() { printf '%s\n' "$1"; } # English fallback for a partial download.
if [ -f "$source_dir/language.sh" ] && [ ! -L "$source_dir/language.sh" ]; then . "$source_dir/language.sh"; fi
fail() { printf 'AIOmne: %s\n' "$(message "$@")" >&2; exit 1; }
usage() { fail 'Usage: AIOmne.command [--remove]' '用法：AIOmne.command [--remove]' '用法：AIOmne.command [--remove]'; }

[ "$(uname -s)" = Darwin ] || fail 'This installer requires macOS.' '此安装程序仅适用于 macOS。' '此安裝程式僅適用於 macOS。'
uid=$(id -u)
[ "$uid" != 0 ] || fail 'Run as the signed-in user without sudo.' '请用登录桌面的普通用户运行，不要使用 sudo。' '請以登入桌面的使用者執行，勿使用 sudo。'
[ "$#" -le 1 ] || usage
case "${1-}" in ''|--remove) ;; *) usage ;; esac
case "${HOME-}" in /*) ;; *) fail 'Home folder not found.' '找不到当前用户的主目录。' '找不到目前使用者的個人專屬檔案夾。' ;; esac
domain="gui/$uid"
label=dev.aiomne.menubar
service="$domain/$label"
launchctl print "$domain" >/dev/null 2>&1 || fail 'Sign in to the Mac desktop first.' '请先登录 Mac 图形桌面。' '請先登入 Mac 桌面。'

dir="$HOME/Library/Application Support/AIOmne"
agents="$HOME/Library/LaunchAgents"
script="$dir/menu.js"
plist="$agents/$label.plist"
for file in "$dir" "$agents" "$script" "$plist"; do
  [ ! -L "$file" ] || fail "Cannot modify symbolic link $file" "拒绝修改符号链接 $file" "拒絕修改符號連結 $file"
done
for file in "$script" "$plist"; do
  [ ! -e "$file" ] || [ -f "$file" ] || fail "Expected a regular file at $file" "目标不是普通文件 $file" "目標不是一般檔案 $file"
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
    fail "An unrelated login item was left intact at $plist" "同名登录项并非此程序安装，已保留 $plist" "同名登入項目並非此程式安裝，已保留 $plist"
  if [ -f "$script" ]; then
    [ "$signature" = "$(cksum < "$script")" ] || fail "Preserved the modified menu script at $script" "菜单脚本已被修改，已保留 $script" "選單指令稿已修改，已保留 $script"
  fi
elif [ -f "$script" ]; then
  fail "Preserved an existing file at $script" "存在其他同名文件，已保留 $script" "已有同名檔案，已保留 $script"
fi
loaded=no
if job=$(launchctl print "$service" 2>/dev/null); then
  job_path=$(printf '%s\n' "$job" | sed -n '/^[[:space:]]*path = /{s/^[[:space:]]*path = //;p;q;}')
  [ -f "$plist" ] && [ "$job_path" = "$plist" ] || fail "Another login item uses $label. No changes made." "另一个登录项正在使用 $label，未做修改。" "另一個登入項目正在使用 $label，未做修改。"
  loaded=yes
fi

if [ "${1-}" = --remove ]; then
  if [ "$loaded" = yes ]; then launchctl bootout "$service"; fi
  rm -f "$script" "$plist"
  message 'Removed the AIOmne menu and login item. The agent is unchanged.' '已移除 AIOmne 菜单栏和登录项，原后台连接程序保持不变。' '已移除 AIOmne 選單列和登入項目，原背景連線程式保持不變。'
  exit 0
fi

source_js="$source_dir/menu.js"
[ -s "$source_js" ] && [ ! -L "$source_js" ] && [ -f "$source_js" ] ||
  fail 'Extract the entire archive and keep menu.js beside AIOmne.command.' '请完整解压下载包，确保 menu.js 与 AIOmne.command 位于同一目录。' '請完整解壓縮，將 menu.js 與 AIOmne.command 放在相同檔案夾。'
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
# Only paths go into launchd. The Agent reads the user's saved settings.
case "$node_path" in /*) ;; *) node_path='' ;; esac
if [ ! -x "$node_path" ]; then
  for candidate in /opt/homebrew/bin/node /usr/local/bin/node; do
    if [ -x "$candidate" ]; then node_path=$candidate; break; fi
  done
fi
root=$(cd -P "$source_dir/../.." && pwd)
if [ -x "$node_path" ]; then
  plutil -insert ProgramArguments.4 -string '--installed' "$new"
  plutil -insert ProgramArguments.5 -string "$node_path" "$new"
  plutil -insert ProgramArguments.6 -string "$source_dir/Connect.command" "$new"
  # Keep standalone menu archives and existing Agent login jobs independent.
  if [ "$source_dir" = "$root/packaging/macos" ] &&
      [ -f "$root/packages/agent/src/index.ts" ] && [ -f "$root/packages/agent/package.json" ] &&
      [ -f "$root/node_modules/tsx/package.json" ] && [ -f "$root/node_modules/ws/package.json" ] &&
      ! launchctl list | grep -Eiq 'aiomne.*agent|agent.*aiomne'; then
    plutil -insert ProgramArguments.7 -string "$root" "$new"
    # Quitting the menu must leave the background connection running.
    plutil -insert AbandonProcessGroup -bool YES "$new"
  fi
fi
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
launchctl bootstrap "$domain" "$plist" || fail 'Could not start the menu. Undoing installation.' '菜单栏启动失败，将撤销本次安装。' '選單列啟動失敗，正在還原安裝。'
# bootstrap only confirms that launchd accepted the job. Catch early failures.
sleep 2
launchctl print "$service" 2>/dev/null | grep -Eq '^[[:space:]]*pid = [0-9]+' ||
  { launchctl bootout "$service" 2>/dev/null || true; fail 'The menu exited early. Undoing installation.' '菜单栏进程未能保持运行，将撤销本次安装。' '選單列程式提前結束，正在還原安裝。'; }
rollback=no
message 'Installed the AIOmne menu. It will appear at sign-in.' '已安装 AIOmne 菜单栏，登录时会自动显示。' '已安裝 AIOmne 選單列，登入時會自動顯示。'
