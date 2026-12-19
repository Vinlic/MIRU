#!/usr/bin/env bash
# Start the FastAPI backend (also serves frontend/dist when present).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
mkdir -p logs runtime

PORT="${MIRU_PORT:-8788}"
if [ -x .venv/bin/uvicorn ]; then
  UVICORN=(.venv/bin/uvicorn)
elif command -v uvicorn >/dev/null 2>&1; then
  UVICORN=(uvicorn)
else
  echo "error: uvicorn not found. Run scripts/setup.sh first." >&2
  exit 1
fi

if curl -fsS -m 2 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
  echo "Backend is already running on http://127.0.0.1:$PORT"
  exit 0
fi
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "error: port $PORT is in use by another process. Set MIRU_PORT to a free port." >&2
  exit 1
fi

nohup "${UVICORN[@]}" app.main:app --app-dir backend --host 127.0.0.1 --port "$PORT" > logs/backend.log 2>&1 &
echo $! > runtime/backend.pid

for _ in $(seq 1 60); do
  if curl -fsS -m 2 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
    echo "Backend ready: http://127.0.0.1:$PORT (log: logs/backend.log)"
    exit 0
  fi
  if ! kill -0 "$(cat runtime/backend.pid)" 2>/dev/null; then
    echo "error: backend exited during startup:" >&2
    tail -30 logs/backend.log >&2 || true
    exit 1
  fi
  sleep 0.5
done
echo "error: backend did not become ready; see logs/backend.log" >&2
exit 1
