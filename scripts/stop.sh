#!/usr/bin/env bash
# Stop services started by scripts/start*.sh (only PIDs recorded in runtime/).
# Usage: scripts/stop.sh [frontend|backend|splash|all]
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
TARGET="${1:-all}"

stop_one() {
  local name="$1" file="$ROOT/runtime/$2" pid=""
  if [ ! -f "$file" ]; then
    echo "$name: not running"
    return 0
  fi
  pid="$(cat "$file" 2>/dev/null || true)"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.3
    done
    if kill -0 "$pid" 2>/dev/null; then
      kill -9 "$pid" 2>/dev/null || true
    fi
    echo "$name: stopped (pid $pid)"
  else
    echo "$name: not running"
  fi
  rm -f "$file"
}

if [ "$TARGET" = "all" ] || [ "$TARGET" = "frontend" ]; then
  stop_one "frontend (vite)" "frontend.pid"
fi
if [ "$TARGET" = "all" ] || [ "$TARGET" = "backend" ]; then
  stop_one "backend" "backend.pid"
fi
if [ "$TARGET" = "all" ] || [ "$TARGET" = "splash" ]; then
  stop_one "splash" "splash.pid"
fi
