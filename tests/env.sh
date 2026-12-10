# Sourced by every test script. Override any of these before running.
# HANDS_TEST_DIR must be a FRESH directory owned by the user running the tests (not a live service's dir).
HERE=$(cd "$(dirname "$0")" && pwd)
: "${HANDS_TEST_DIR:=$(mktemp -d "${HANDS_TEST_BASE:-$HOME/.cache}/glovecode-test.XXXXXX")}"
: "${HANDS_HOME:=$HOME}"
: "${HANDS_STATE_DIR:=$HANDS_TEST_DIR/state}"
: "${HANDS_WORK_ROOT:=$HANDS_TEST_DIR/hands-work}"
: "${HANDS_BUN:=$(command -v bun)}"
HANDS_BUN_DIR=$(dirname "$HANDS_BUN")
if [ -z "${HANDS_SDK_DIR:-}" ]; then
  for c in "$HERE/../.upstream/packages/opencode/node_modules" "$HERE/../.upstream/node_modules"; do
    [ -d "$c/@modelcontextprotocol/sdk/dist/esm" ] && HANDS_SDK_DIR="$c/@modelcontextprotocol/sdk/dist/esm" && break
  done
fi
mkdir -p "$HANDS_TEST_DIR" "$HANDS_STATE_DIR" "$HANDS_WORK_ROOT"
export HANDS_TEST_DIR HANDS_HOME HANDS_STATE_DIR HANDS_WORK_ROOT HANDS_BUN HANDS_SDK_DIR
