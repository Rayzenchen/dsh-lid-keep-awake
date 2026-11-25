#!/bin/bash
# Remove the root watchdog for the DSH lid-keep-awake plugin, and hand sleep
# back if the watchdog still owned the SleepDisabled flag.
#
# Run through `node scripts/setup.mjs --uninstall` (one macOS admin prompt), or
# directly as root.
set -euo pipefail

if [ "$(/usr/bin/id -u)" -ne 0 ]; then
  echo "uninstall.sh must run as root (use: node scripts/setup.mjs --uninstall)" >&2
  exit 1
fi

LABEL="ai.deepseek.dsh-lid-keepawake"
BIN_DIR="/usr/local/libexec/dsh-lid-keepawake"
STATE_DIR="/Library/Application Support/dsh-lid-keepawake"
PLIST="/Library/LaunchDaemons/$LABEL.plist"
MARKER="$STATE_DIR/owns-sleep-disabled"

/bin/launchctl bootout "system/$LABEL" >/dev/null 2>&1 || true
/bin/launchctl disable "system/$LABEL" >/dev/null 2>&1 || true
/bin/rm -f "$PLIST"

if [ -f "$MARKER" ]; then
  /usr/bin/pmset -a disablesleep 0 >/dev/null 2>&1 || true
  /bin/rm -f "$MARKER"
  echo "restored normal lid-close sleep (disablesleep 0)"
fi

/bin/rm -rf "$BIN_DIR"
echo "uninstalled $LABEL"
