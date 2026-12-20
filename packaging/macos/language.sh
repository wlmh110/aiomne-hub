# Sourced by the two .command tools. Use the display language, not the regional
# format from LANG. No saved preference is needed to run either tool.
aiomne_language() {
  pref="${HOME-}/.aiomne/language.txt"
  if [ -f "$pref" ] && [ -r "$pref" ]; then
    value=$(tr -d '\r' < "$pref") || value=''
    case "$value" in en|zh-CN|zh-TW) printf '%s\n' "$value"; return ;; esac
  fi
  preferred=$(/usr/bin/osascript -l JavaScript -e 'ObjC.import("Foundation"); ObjC.unwrap($.NSLocale.preferredLanguages.firstObject)' 2>/dev/null) || preferred=en
  tag=$(printf '%s' "$preferred" | tr '[:upper:]_' '[:lower:]-')
  case "$tag-" in
    zh-hant-*|zh-hk-*|zh-mo-*|zh-tw-*|zh-cht-*) echo zh-TW ;;
    zh-*) echo zh-CN ;;
    *) echo en ;;
  esac
}
ui_language=$(aiomne_language)
message() {
  case "$ui_language" in
    zh-CN) printf '%s\n' "$2" ;;
    zh-TW) printf '%s\n' "$3" ;;
    *) printf '%s\n' "$1" ;;
  esac
}
