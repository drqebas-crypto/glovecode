#!/bin/sh
# Build the glovecode daemon: scripts/build.sh /absolute/path/to/output-binary
# Needs: git, network access to github.com, Bun 1.3.4 (other versions mis-bundle; see scripts/build-hands.mjs).
# Nothing in the upstream checkout is edited: src/hands.ts is copied in next to it, and .upstream/ is scratch space.
set -eu
OUT=${1:-}
case "$OUT" in /*) ;; *) echo "usage: scripts/build.sh /absolute/outfile" >&2; exit 2;; esac
ROOT=$(cd "$(dirname "$0")/.." && pwd)
COMMIT=$(head -n 1 "$ROOT/UPSTREAM_COMMIT" | tr -d '[:space:]')
UPSTREAM_URL=https://github.com/anomalyco/opencode.git
command -v bun >/dev/null || { echo "bun not found" >&2; exit 2; }
[ "$(bun --version)" = "1.3.4" ] || echo "WARNING: Bun $(bun --version), tested with 1.3.4" >&2
U="$ROOT/.upstream"
[ -d "$U/.git" ] || { mkdir -p "$U"; git -C "$U" init -q; }
git -C "$U" fetch -q --depth 1 "$UPSTREAM_URL" "$COMMIT"
git -C "$U" checkout -q --detach FETCH_HEAD
[ "$(git -C "$U" rev-parse HEAD)" = "$COMMIT" ] || { echo "upstream commit mismatch" >&2; exit 1; }
cp "$ROOT/src/hands.ts" "$U/packages/opencode/src/hands.ts"
(cd "$U" && bun install --frozen-lockfile 2>&1 | tail -n 3)
if [ "${SKIP_TYPECHECK:-0}" != 1 ]; then
  (cd "$U/packages/opencode" && bun --bun run typecheck)
fi
(cd "$U/packages/opencode" && bun "$ROOT/scripts/build-hands.mjs" "$OUT")
echo "built $OUT"
