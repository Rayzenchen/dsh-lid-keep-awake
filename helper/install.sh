#!/bin/bash
# Install the root watchdog for the DSH lid-keep-awake plugin.
#
# Run through `node scripts/setup.mjs` (which wraps this in one macOS admin
# prompt). Direct invocation requires root:
#
#   sudo bash helper/install.sh /Users/<you>/.dsh/lid-keep-awake/heartbeat
#
# Idempotent: re-running replaces the daemon and reloads it.
set -euo pipefail

if [ "$(/usr/bin/id -u)" -ne 0 ]; then
  echo "install.sh must run as root (use: node scripts/setup.mjs)" >&2
  exit 1
fi

if [ "$#" -lt 1 ]; then
  echo "usage: install.sh <heartbeat-path> [version]" >&2
  exit 1
fi

HEARTBEAT_PATH="$1"
VERSION="${2:-unknown}"
case "$HEARTBEAT_PATH" in
  /*) ;;
  *)
    echo "heartbeat path must be absolute: $HEARTBEAT_PATH" >&2
    exit 1
    ;;
esac

LABEL="ai.deepseek.dsh-lid-keepawake"
BIN_DIR="/usr/local/libexec/dsh-lid-keepawake"
STATE_DIR="/Library/Application Support/dsh-lid-keepawake"
WATCHDOG="$BIN_DIR/watchdog.sh"
PLIST="/Library/LaunchDaemons/$LABEL.plist"
SOURCE_DIR="$(cd "$(dirname "$0")" && pwd)"
TEMPLATE="$SOURCE_DIR/watchdog.sh"

if [ ! -f "$TEMPLATE" ]; then
  echo "watchdog template not found: $TEMPLATE" >&2
  exit 1
fi

/usr/bin/install -d -m 0755 -o root -g wheel "$BIN_DIR"
/usr/bin/install -d -m 0700 -o root -g wheel "$STATE_DIR"
/usr/bin/printf '%s\n' "$VERSION" >"$BIN_DIR/VERSION"
/usr/sbin/chown root:wheel "$BIN_DIR/VERSION"
/bin/chmod 0644 "$BIN_DIR/VERSION"

# Embed the exact heartbeat path; the template is not launchd's entry point.
/usr/bin/sed "s|__HEARTBEAT_PATH__|$HEARTBEAT_PATH|g" "$TEMPLATE" >"$WATCHDOG"
/usr/sbin/chown root:wheel "$WATCHDOG"
/bin/chmod 0755 "$WATCHDOG"
/bin/sh -n "$WATCHDOG"

/bin/mkdir -p /Library/LaunchDaemons
cat >"$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>$WATCHDOG</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>$STATE_DIR/launchd.out.log</string>
  <key>StandardErrorPath</key>
  <string>$STATE_DIR/launchd.err.log</string>
</dict>
</plist>
EOF
/usr/sbin/chown root:wheel "$PLIST"
/bin/chmod 0644 "$PLIST"
/usr/bin/plutil -lint "$PLIST" >/dev/null

/bin/launchctl bootout "system/$LABEL" >/dev/null 2>&1 || true
/bin/launchctl bootstrap system "$PLIST"
/bin/launchctl enable "system/$LABEL"
# Run once right now so the deadline already written by DSH takes effect.
/bin/launchctl kickstart -k "system/$LABEL" >/dev/null 2>&1 || true

echo "installed $LABEL v$VERSION"
echo "  heartbeat: $HEARTBEAT_PATH"
echo "  watchdog:  $WATCHDOG"
echo "  plist:     $PLIST"
echo "  log:       $STATE_DIR/watchdog.log"
