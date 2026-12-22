#!/bin/sh
# Open just the local window. Do not start another Agent or menu bar item.
set -eu
unset CDPATH
cd -P "$(dirname "$0")"
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
export PATH
exec /usr/bin/osascript -l JavaScript ./menu.js --overview "$(command -v node || true)" "$PWD/Connect.command"
