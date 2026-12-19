#!/usr/bin/env bash
# One-command launcher.
#   scripts/start.sh        -> production: http://127.0.0.1:8788 (backend serves frontend/dist)
#   scripts/start.sh dev    -> development: Vite on http://127.0.0.1:5180 proxying to the backend
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
MODE="${1:-prod}"
MIRU_PORT="${MIRU_PORT:-8788}"
VITE_PORT="${VITE_PORT:-5180}"

if [ "$MODE" = "dev" ] && [ ! -d frontend/node_modules ]; then
  echo "Installing frontend dependencies..."
  (cd frontend && npm install)
fi
if [ "$MODE" != "dev" ] && [ ! -f frontend/dist/index.html ] && [ -d frontend/node_modules ]; then
  echo "Building frontend..."
  (cd frontend && npm run build)
fi

"$ROOT/scripts/start-model.sh"
"$ROOT/scripts/start-backend.sh"

if [ "$MODE" = "dev" ]; then
  if [ -f runtime/frontend.pid ] && kill -0 "$(cat runtime/frontend.pid)" 2>/dev/null; then
    echo "Vite is already running."
  else
    (
      cd frontend
      nohup node ./node_modules/vite/bin/vite.js --host 127.0.0.1 </dev/null > "$ROOT/logs/frontend.log" 2>&1 &
      echo $! > "$ROOT/runtime/frontend.pid"
    )
    for _ in $(seq 1 40); do
      curl -fsS -m 2 -o /dev/null "http://127.0.0.1:$VITE_PORT/" 2>/dev/null && break
      sleep 0.5
    done
  fi
  echo ""
  echo "  MIRU 镜语 (dev)  ->  http://127.0.0.1:$VITE_PORT"
  echo "  backend          ->  http://127.0.0.1:$MIRU_PORT"
else
  if ! curl -fsS -m 3 "http://127.0.0.1:$MIRU_PORT/" 2>/dev/null | grep -q '<div id="root">'; then
    echo "Restarting backend so it can serve frontend/dist ..."
    "$ROOT/scripts/stop.sh" backend >/dev/null 2>&1 || true
    "$ROOT/scripts/start-backend.sh"
  fi
  echo ""
  echo "  MIRU 镜语  ->  http://127.0.0.1:$MIRU_PORT"
fi
echo "  stop      ->  scripts/stop.sh"
