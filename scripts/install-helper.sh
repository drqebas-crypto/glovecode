#!/bin/sh
# Install the python3 helper and its user, directory and sudo rule. READ BEFORE RUNNING, then run as root.
#   scripts/install-helper.sh --print [SERVICE_USER]   show every command, change nothing
#   sudo scripts/install-helper.sh [SERVICE_USER]      do it
# SERVICE_USER is the unprivileged user that runs the daemon (default: $SUDO_USER).
# HANDS_PYTHON overrides the python3 the helper execs (absolute path; default: `command -v python3`).
# For a FRESH host. On a host that already has a helper, check /usr/local/libexec/hands-pyrun and
# /etc/sudoers.d first; this script overwrites the helper and writes /etc/sudoers.d/glovecode-hands-py.
set -eu
PRINT=0
if [ "${1:-}" = "--print" ]; then PRINT=1; shift; fi
SVC=${1:-${SUDO_USER:-}}
[ -n "$SVC" ] || { echo "give SERVICE_USER" >&2; exit 2; }
[ "$SVC" != root ] || { echo "SERVICE_USER must not be root" >&2; exit 2; }
ROOT=$(cd "$(dirname "$0")/.." && pwd)
PY=${HANDS_PYTHON:-$(command -v python3)}
case "$PY" in /*) ;; *) echo "HANDS_PYTHON must be absolute" >&2; exit 2;; esac
[ "$PRINT" = 1 ] || [ "$(id -u)" = 0 ] || { echo "run as root (or use --print)" >&2; exit 2; }
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
x() { echo "+ $*"; [ "$PRINT" = 1 ] || "$@"; }
id -u hands_py >/dev/null 2>&1 || x useradd --system --no-create-home --shell /usr/sbin/nologin hands_py
x gcc -O2 -Wall -Wextra -Werror "-DHANDS_PYTHON=\"$PY\"" -o "$TMP/hands-pyrun" "$ROOT/helper/hands-pyrun.c"
x install -d -o root -g root -m 0755 /usr/local/libexec
x install -o root -g root -m 0755 "$TMP/hands-pyrun" /usr/local/libexec/hands-pyrun
x install -d -o "$SVC" -g hands_py -m 0755 /var/lib/hands-py
x chmod 2710 /var/lib/hands-py   # setgid; group hands_py may enter (x) but not list; matches the reference host
{
  echo "$SVC ALL=(hands_py) NOPASSWD: /usr/local/libexec/hands-pyrun"
  echo "Defaults!/usr/local/libexec/hands-pyrun !use_pty"
} > "$TMP/sudoers"
echo "+ sudoers drop-in:"; sed 's/^/    /' "$TMP/sudoers"
x visudo -cf "$TMP/sudoers"
x install -o root -g root -m 0440 "$TMP/sudoers" /etc/sudoers.d/glovecode-hands-py
echo "done (python: $PY, service user: $SVC)"
