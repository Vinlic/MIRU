#!/usr/bin/env bash
# Start the local Qwen4-35B-A3B-Uncensored model with Splash (text + vision + DFlash2 draft).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
mkdir -p logs runtime

PORT="${SPLASH_PORT:-8090}"
MODEL_ID="${QWEN4_MODEL_ID:-OpenUncensored/Qwen4-35B-A3B-Uncensored-GGUF}"
MODEL_DIR="${QWEN4_MODEL_DIR:-$HOME/models/Qwen4-35B-A3B-Uncensored-GGUF}"
DRAFT_DIR="${QWEN4_DRAFT_DIR:-$HOME/models/Qwen4-35B-A3B-Dflash2}"
MMPROJ="${QWEN4_MMPROJ:-$MODEL_DIR/mmproj-Qwen4-35B-A3B-Uncensored-BF16.gguf}"
CTX="${SPLASH_CTX:-256K}"
if [[ ! "$CTX" =~ ^[0-9]+[KkMm]?$ ]]; then
  echo "error: invalid SPLASH_CTX '$CTX' (examples: 64K, 256K, 512K, 1M, 1048576)" >&2
  exit 1
fi
# Thinking / reasoning: the app switches it per request (UI toggle sends
# reasoning_effort = "none" to turn it off, or the effort below to turn it on).
# Do NOT pass --reasoning-effort: that forces every request and would disable
# the in-app switch. --default-reasoning-effort only applies to requests that
# do not specify an effort (e.g. other local clients talking to Splash).
# Effort: low | medium (alias of high on Qwen4) | high | xhigh; default low.
REASONING_EFFORT="${SPLASH_REASONING_EFFORT:-low}"
DEFAULT_REASONING="${SPLASH_REASONING:-$REASONING_EFFORT}"

if curl -fsS -m 2 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
  echo "Splash is already running on http://127.0.0.1:$PORT"
  exit 0
fi
if ! command -v splash >/dev/null 2>&1; then
  echo "error: 'splash' command not found (install Splash first)" >&2
  exit 1
fi
if [ ! -f "$MMPROJ" ]; then
  echo "error: vision projector not found: $MMPROJ" >&2
  echo "       set QWEN4_MMPROJ or QWEN4_MODEL_DIR to your local Qwen4 GGUF folder." >&2
  exit 1
fi

ARGS=(
  serve
  --model "$MODEL_ID"
  --model-dir "$MODEL_DIR"
  --mmproj "$MMPROJ"
  --max-context "$CTX"
  --port "$PORT"
  --host 127.0.0.1
  --offline
  --no-webui
  --default-reasoning-effort "$DEFAULT_REASONING"
)
if [ -d "$DRAFT_DIR" ]; then
  ARGS+=(--draft-model "$DRAFT_DIR")
else
  echo "warning: DFlash2 draft folder not found ($DRAFT_DIR); continuing without --draft-model" >&2
fi

nohup splash "${ARGS[@]}" > logs/splash.log 2>&1 &
echo $! > runtime/splash.pid
echo "Starting Splash (Qwen4-35B-A3B-Uncensored + vision) on :$PORT ..."
echo "  context: $CTX"
echo "  model: $MODEL_DIR"
echo "  log:   logs/splash.log"
echo "  thinking/reasoning: default=$DEFAULT_REASONING, effort=$REASONING_EFFORT (per-request switch enabled)"

for i in $(seq 1 240); do
  if ! kill -0 "$(cat runtime/splash.pid)" 2>/dev/null; then
    echo "error: Splash exited during startup. Last log lines:" >&2
    tail -20 logs/splash.log >&2 || true
    exit 1
  fi
  if grep -q 'Ready ·' logs/splash.log 2>/dev/null && curl -fsS -m 2 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
    printf '%s\n' "$CTX" > runtime/sp_context
    echo "Splash ready after ${i}s: $(grep 'Ready ·' logs/splash.log | tail -1)"
    exit 0
  fi
  sleep 1
done
echo "error: Splash did not become ready in time; see logs/splash.log" >&2
exit 1
