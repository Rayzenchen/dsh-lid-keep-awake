#!/bin/sh
# Root watchdog installed by the DSH `@local/dsh-lid-keep-awake` plugin.
#
# Installed at /usr/local/libexec/dsh-lid-keepawake/watchdog.sh and started by
# launchd every 5 seconds. It is the only part of the feature that runs as root,
# because `pmset -a disablesleep` is root-only.
#
# Contract with the (user-space) DSH plugin:
#   - The plugin writes an epoch second into HEARTBEAT_PATH while DSH work runs.
#   - While that deadline is in the future, hold `disablesleep 1`.
#   - When the deadline lapses (DSH exited, crashed, or went idle), restore
#     `disablesleep 0` — but only if this daemon was the one that set it.
#   - If the lid is closed and the user is idle when the release happens, also
#     force sleep. This is the 0.1.1 fix: restoring `disablesleep 0` only makes
#     sleep *legal* again; with the lid already shut there is no new clamshell
#     event, and apps holding `PreventUserIdleSystemSleep` (music players,
#     Electron apps, audio daemons) can keep the machine awake all night.
#
# The marker file is what makes the last sentence true: a user who already had
# SleepDisabled=1 before installing this helper keeps their setting, because the
# daemon never creates the marker unless it performed the 0 -> 1 transition.
#
# Test hook (no pmset is executed): DSH_LID_TEST=1 with other DSH_LID_TEST_*
# variables; see helper/../../test/watchdog.test.sh.
set -u

HEARTBEAT_PATH="__HEARTBEAT_PATH__"
STATE_DIR="${DSH_LID_TEST_STATE_DIR:-/Library/Application Support/dsh-lid-keepawake}"
MARKER="$STATE_DIR/owns-sleep-disabled"
LOG_FILE="$STATE_DIR/watchdog.log"
TEST_MODE="${DSH_LID_TEST:-0}"

# How long the user must have been idle before a release is allowed to force
# sleep while the lid is closed (2 minutes, in nanoseconds).
IDLE_BEFORE_SLEEP_NS=120000000000

log() {
  if [ "$TEST_MODE" = "1" ]; then
    /bin/echo "log: $*"
  else
    /bin/echo "$(/bin/date '+%Y-%m-%d %H:%M:%S') $*" >>"$LOG_FILE" 2>/dev/null || true
  fi
}

run() {
  if [ "$TEST_MODE" = "1" ]; then
    /bin/echo "[test] would run: $*"
    return 0
  fi
  "$@" >/dev/null 2>&1
}

now=$(/bin/date +%s)
deadline=$(/bin/cat "$HEARTBEAT_PATH" 2>/dev/null || /bin/echo 0)
case "$deadline" in
  '' | *[!0-9]*) deadline=0 ;;
esac

if [ "$TEST_MODE" = "1" ]; then
  current="${DSH_LID_TEST_CURRENT:-0}"
else
  current=$(/usr/bin/pmset -g | /usr/bin/awk '/^[[:space:]]*SleepDisabled[[:space:]]/ { print $2; exit }')
  [ -n "$current" ] || current=0
fi

if [ "$deadline" -gt "$now" ]; then
  if [ "$current" != "1" ]; then
    if run /usr/bin/pmset -a disablesleep 1; then
      /usr/bin/touch "$MARKER"
      log "hold: disablesleep 1 (deadline $deadline)"
    else
      log "error: pmset -a disablesleep 1 failed"
    fi
  fi
  exit 0
fi

released=0
if [ "$current" = "1" ] && [ -f "$MARKER" ]; then
  if run /usr/bin/pmset -a disablesleep 0; then
    /bin/rm -f "$MARKER"
    released=1
    log "release: disablesleep 0 (deadline $deadline)"
  else
    log "error: pmset -a disablesleep 0 failed"
  fi
elif [ "$current" != "1" ] && [ -f "$MARKER" ]; then
  # Someone else already restored sleep; the marker is stale.
  /bin/rm -f "$MARKER"
fi

# The missing piece in 0.1.0: the task may finish while the lid is already
# closed. Nothing will trigger clamshell sleep then, so force it — but only
# when the user is clearly away (idle) and the lid really is shut. The registry
# reads happen only on an actual release, not on every 5 s tick.
if [ "$released" = "1" ]; then
  if [ "$TEST_MODE" = "1" ]; then
    lid="${DSH_LID_TEST_CLAMSHELL:-No}"
    idle_ns="${DSH_LID_TEST_IDLE_NS:-0}"
  else
    lid=$(/usr/bin/ioreg -r -k AppleClamshellState -d 4 2>/dev/null | /usr/bin/awk -F'= ' '/"AppleClamshellState"/ { print $2; exit }')
    [ -n "$lid" ] || lid=No
    idle_ns=$(/usr/bin/ioreg -c IOHIDSystem -d 4 2>/dev/null | /usr/bin/awk -F'= ' '/"HIDIdleTime"/ { print $2; exit }')
    case "$idle_ns" in
      '' | *[!0-9]*) idle_ns=0 ;;
    esac
  fi
  if [ "$lid" = "Yes" ] && [ "$idle_ns" -ge "$IDLE_BEFORE_SLEEP_NS" ]; then
    log "sleep now: lid closed, user idle $((idle_ns / 1000000000))s, no DSH work left"
    run /usr/bin/pmset sleepnow
  fi
fi
