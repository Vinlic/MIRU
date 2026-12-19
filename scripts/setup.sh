#!/usr/bin/env bash
# Compatibility wrapper: one-command setup/deployment.
# Downloads all local models (speech + Qwen4 via HF mirror), installs deps,
# builds the frontend, and does NOT start services.
# Use `scripts/deploy.sh` to deploy and start automatically.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec "$ROOT/scripts/deploy.sh" --no-start "$@"
