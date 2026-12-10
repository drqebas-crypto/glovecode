#!/bin/sh
# tests/test-helper-arch.sh  HELPER_BINARY  RUN_DIR
# Runs the seccomp probe through the built helper. RUN_DIR must be /var/lib/hands-py/run-*.
# WARNING: on exit the helper deletes every file owned by the user it runs as under /tmp, /var/tmp and /dev/shm.
# So by default this script runs it as the dedicated user hands_py (sudo -n -u hands_py, the production path; needs
# scripts/install-helper.sh first). To run it as yourself instead, set HELPER_AS_CALLER=1 and do it only in a
# throwaway user, container or namespace where deleting your own files in those directories does not matter.
set -u
H=${1:?helper binary}; D=${2:?run dir (must be /var/lib/hands-py/run-*)}
HERE=$(cd "$(dirname "$0")" && pwd)
if [ "${HELPER_AS_CALLER:-0}" = 1 ]; then RUN=""
elif [ "$(id -u)" != 0 ] && id -u hands_py >/dev/null 2>&1; then RUN="sudo -n -u hands_py"
else echo "refusing: no hands_py user/sudo (run scripts/install-helper.sh) and HELPER_AS_CALLER=1 not set; see header" >&2; exit 2; fi
pass=0; fail=0
chk() { if [ "$2" = "$3" ]; then echo "PASS $1"; pass=$((pass+1)); else echo "FAIL $1 (want $2 got $3)"; fail=$((fail+1)); fi; }
run() { cp "$HERE/probe-seccomp.py" "$D/probe.py"; chmod 750 "$D"; chmod 644 "$D/probe.py"; sleep 4 | $RUN "$H" 10 "$D" probe.py "$1" >/dev/null 2>&1; echo $?; }
chk "normal python run" 0 "$(run normal)"
chk "deny list still blocks socket" 0 "$(run deny)"
if [ "$(uname -m)" = x86_64 ]; then
  rc=$(run x32); chk "x32-ABI socket killed by SIGSYS (rc 159 or 125)" yes "$( [ "$rc" = 159 ] || [ "$rc" = 125 ] && echo yes || echo no)"
  echo "(x32 probe rc=$rc; the helper reports a killed child as 128+signal, SIGSYS=31 so 159)"
else echo "SKIP x32 probe (not x86_64)"; fi
echo "pass=$pass fail=$fail"; [ "$fail" = 0 ]
