#!/bin/sh
# Logic test for helper/watchdog.sh. Runs in DSH_LID_TEST=1 mode, so it never
# touches pmset and never sleeps the machine.
#
#   sh test/watchdog.test.sh
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
TEMPLATE="$HERE/../helper/watchdog.sh"

WORK=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/dsh-lid-watchdog-test.XXXXXX")
trap '/bin/rm -rf "$WORK"' EXIT

# Materialize the template with a test heartbeat path.
WB="$WORK/watchdog.sh"
/usr/bin/sed "s|__HEARTBEAT_PATH__|$WORK/heartbeat|g" "$TEMPLATE" >"$WB"
/bin/sh -n "$WB"

run_case() {
  name="$1"
  current="$2"
  lid="$3"
  idle_ns="$4"
  expect="$5"
  out=$(DSH_LID_TEST=1 \
    DSH_LID_TEST_STATE_DIR="$WORK/state" \
    DSH_LID_TEST_CURRENT="$current" \
    DSH_LID_TEST_CLAMSHELL="$lid" \
    DSH_LID_TEST_IDLE_NS="$idle_ns" \
    /bin/sh "$WB")
  case "$out" in
    *"$expect"*) /bin/echo "ok: $name" ;;
    *)
      /bin/echo "FAIL: $name"
      /bin/echo "--- output ---"
      /bin/echo "$out"
      /bin/echo "--- expected to contain: $expect"
      exit 1
      ;;
  esac
}

/bin/mkdir -p "$WORK/state"

# 1. A live heartbeat must hold sleep off.
/bin/echo $(( $(/bin/date +%s) + 300 )) >"$WORK/heartbeat"
run_case 'fresh heartbeat engages' 0 No 0 'would run: /usr/bin/pmset -a disablesleep 1'
test -f "$WORK/state/owns-sleep-disabled"

# 2. Already engaged -> no further command.
out2=$(DSH_LID_TEST=1 DSH_LID_TEST_STATE_DIR="$WORK/state" DSH_LID_TEST_CURRENT=1 \
  DSH_LID_TEST_CLAMSHELL=No DSH_LID_TEST_IDLE_NS=0 /bin/sh "$WB")
if [ -n "$out2" ]; then
  /bin/echo "FAIL: already engaged must be silent, got: $out2"
  exit 1
fi
/bin/echo 'ok: already engaged is a no-op'

# 3. Deadline passed, lid closed, user away -> release AND sleep now.
/bin/echo 1 >"$WORK/heartbeat"
run_case 'lid closed + idle releases and sleeps' 1 Yes 200000000000 'would run: /usr/bin/pmset sleepnow'

# 4. Deadline passed, lid open -> release only, never sleep.
/bin/echo 1 >"$WORK/heartbeat"
/usr/bin/touch "$WORK/state/owns-sleep-disabled"
run_case 'lid open releases without sleeping' 1 No 0 'would run: /usr/bin/pmset -a disablesleep 0'
case $(DSH_LID_TEST=1 DSH_LID_TEST_STATE_DIR="$WORK/state" DSH_LID_TEST_CURRENT=1 DSH_LID_TEST_CLAMSHELL=No DSH_LID_TEST_IDLE_NS=0 /bin/sh "$WB") in
  *sleepnow*) /bin/echo 'FAIL: lid open must not sleep'; exit 1 ;;
esac

# 5. Deadline passed, lid closed but user active -> release only.
/bin/echo 1 >"$WORK/heartbeat"
/usr/bin/touch "$WORK/state/owns-sleep-disabled"
run_case 'recent input suppresses forced sleep' 1 Yes 1000000000 'would run: /usr/bin/pmset -a disablesleep 0'
case $(DSH_LID_TEST=1 DSH_LID_TEST_STATE_DIR="$WORK/state" DSH_LID_TEST_CURRENT=0 DSH_LID_TEST_CLAMSHELL=Yes DSH_LID_TEST_IDLE_NS=999999999999 /bin/sh "$WB") in
  *sleepnow*) /bin/echo 'FAIL: an inert tick must not sleep'; exit 1 ;;
esac

/bin/echo 'watchdog test: ok'
