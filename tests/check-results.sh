#!/bin/sh
# Assert on the saved outputs of run-all.sh. Most of these suites print results, they do not exit non-zero,
# so this is the gate. Every pattern below was taken from a passing run on the reference host (aarch64).
O=${1:?results dir}
bad=0
need() { # file, extended-regex, label
  if grep -Eq -- "$2" "$O/$1.out" 2>/dev/null; then echo "ok   $3"; else echo "MISSING $3  [$1: $2]"; bad=1; fi
}
nofail() { n=$(grep -c '^FAIL' "$O/$1.out" 2>/dev/null); if [ "${n:-1}" = 0 ]; then echo "ok   $1 has no FAIL lines"; else echo "FAIL LINES in $1: $n"; bad=1; fi; }
np=$(grep -c '^PASS' "$O/rt-2e-run2.sh.out" 2>/dev/null)
if [ "${np:-0}" -ge 100 ]; then echo "ok   2E2 shell policy: $np PASS"; else echo "2E2 only ${np:-0} PASS"; bad=1; fi
nofail rt-2e-run2.sh; nofail test-helper-arch.sh
need test-helper-arch.sh '^pass=[0-9]+ fail=0' "helper arch probe: no failures"
need rt-2f-run.sh 'regression bash/grep/write/todowrite/webfetch: OK' "2F regression"
need rt-2g-run5.sh '^net +OK .*net denied PermissionError' "python: network denied"
need rt-2g-run5.sh '^write +OK .*write denied PermissionError' "python: writes outside denied"
need rt-2g-run5.sh '^home +OK .*denied /var/lib/hands-py PermissionError' "python: helper state dir unreadable"
need rt-2g-run5.sh '^timeout 2s +OK' "python: timeout kills"
need rt-2g-run5.sh '^unittest +OK' "python: unittest runs"
need rt-2g-run5.sh '^-c +ERR .*SHELL_ARG_NOT_ALLOWED' "python: -c rejected"
for t in rt-2h-run.sh rt-2i-run.sh; do need $t 'victim still ORIG: True' "$t symlink race: outside victim intact"; done
need rt-2i-run.sh 'victim_in intact: True' "2I stress: in-workspace victim intact"
need rt-2i-run.sh 'outside victim intact: True' "2I stress: outside victim intact"
need rt-2h-run2.sh 'fresh kept: yes' "sweep keeps fresh run dir"
need rt-2h-run2.sh '10-min-old removed: yes' "sweep removes old run dir"
need rt-2h-run2.sh 'L1 python leftover -> OK leftover_killed=True' "leftover process killed"
need rt-2h-run3.sh 'C5 call collided name -> ERR MCP_TOOL_NAME_COLLISION' "MCP name collision disabled"
need smoke-client.sh 'SMOKE-DONE all-ok' "hands-client smoke (health, write, python3 via bash, evict)"
if [ $bad = 0 ]; then echo "ALL CHECKS PASSED"; else echo "CHECKS FAILED"; fi
exit $bad
