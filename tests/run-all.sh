#!/bin/sh
# Run the whole suite against a built daemon: tests/run-all.sh /absolute/path/to/daemon-binary
# Needs the helper installed (scripts/install-helper.sh), bun, git, ripgrep, python3 and a built .upstream/ (for the MCP SDK).
# Uses a FRESH temp dir, never a running service's dir. Does not touch any installed daemon.
set -u
BIN=${1:?absolute path to daemon binary}
HERE=$(cd "$(dirname "$0")" && pwd)
# Never default to /tmp: the helper sweeps /tmp, /var/tmp and /dev/shm for files of the user it runs as.
BASE=${HANDS_TEST_BASE:-$HOME/.cache}; mkdir -p "$BASE"
export HANDS_TEST_DIR=${HANDS_TEST_DIR:-$(mktemp -d "$BASE/glovecode-test.XXXXXX")}
OUT=${OUT:-$HANDS_TEST_DIR/results}; mkdir -p "$OUT"
rc=0
D=/var/lib/hands-py/run-archtest-$$; mkdir -p "$D"   # inherits group hands_py from the setgid parent
sh "$HERE/test-helper-arch.sh" /usr/local/libexec/hands-pyrun "$D" >"$OUT/test-helper-arch.sh.out" 2>&1 || { echo "FAILED (exit) test-helper-arch.sh"; rc=1; }
rm -rf "$D"
for t in rt-2f-run.sh rt-2e-run2.sh rt-2g-run5.sh rt-2h-run.sh rt-2h-run2.sh rt-2h-run3.sh rt-2i-run.sh smoke-client.sh; do
  echo "running $t"
  timeout 900 sh "$HERE/$t" "$BIN" >"$OUT/$t.out" 2>&1 || { echo "FAILED (exit or timeout) $t"; rc=1; }
done
sh "$HERE/check-results.sh" "$OUT" || rc=1
echo "results in $OUT"; exit $rc
