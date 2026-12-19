#!/usr/bin/env bash
# Print the health of the model, backend, and (if running) dev server.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SPLASH_PORT="${SPLASH_PORT:-8090}"
MIRU_PORT="${MIRU_PORT:-8788}"
VITE_PORT="${VITE_PORT:-5180}"

echo "== MIRU services =="
printf '  Splash   :%-5s ' "$SPLASH_PORT"
if curl -fsS -m 3 "http://127.0.0.1:$SPLASH_PORT/health" >/dev/null 2>&1; then
  echo "healthy"
else
  echo "not running"
fi
printf '  Backend  :%-5s ' "$MIRU_PORT"
if curl -fsS -m 3 "http://127.0.0.1:$MIRU_PORT/api/health" >/dev/null 2>&1; then
  echo "healthy"
  curl -fsS -m 5 "http://127.0.0.1:$MIRU_PORT/api/health" | MIRU_PORT="$MIRU_PORT" VITE_PORT="$VITE_PORT" python3 -c '
import json, os, sys
d = json.load(sys.stdin)
llm = d.get("llm", {})
print("    LLM    :", "ok" if llm.get("ok") else "DOWN", "|", llm.get("model", "?"), "| vision:", llm.get("vision"), "| latency:", llm.get("latency_ms"), "ms")
for name in ("tts", "asr"):
    s = d.get(name, {})
    print(f"    {name.upper():6s} :", s.get("status"), "|", s.get("model", "?"), ("" if not s.get("error") else "| " + str(s.get("error"))[:80]))
m = os.environ["MIRU_PORT"]
try:
    import urllib.request
    html = urllib.request.urlopen(f"http://127.0.0.1:{m}/", timeout=3).read(2000).decode("utf-8", "ignore")
    print("    Web UI :", f"http://127.0.0.1:{m}" if "<div id=\"root\">" in html else "backend running but frontend/dist not mounted")
except Exception:
    print("    Web UI : unknown")
'
else
  echo "not running"
fi
printf '  Vite dev :%-5s ' "$VITE_PORT"
if curl -fsS -m 2 -o /dev/null "http://127.0.0.1:$VITE_PORT/" 2>/dev/null; then echo "up"; else echo "not running"; fi
