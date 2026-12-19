#!/usr/bin/env bash
# One-command automatic deployment for a fresh Mac (Apple Silicon).
#
# What it does (idempotent; cached models/components are reused):
#   1. Checks / installs missing CLI prerequisites via Homebrew (node, ffmpeg, splash, python3.12)
#   2. Creates .venv and installs backend Python requirements
#   3. Downloads speech models (Qwen3-TTS + Qwen3-ASR) from the HF mirror
#   4. Downloads Qwen4 GGUF + vision projector + DFlash2 draft from the HF mirror
#   5. Installs frontend dependencies and builds production frontend/dist
#   6. Builds MIRU.app if missing (when swiftc is available)
#   7. Starts all services (pass --no-start to stop before starting)
#
# Live progress is printed as lines:  MIRU_PROGRESS <0-100> <message>
# MIRU.app parses these lines to drive its progress bar.
#
# Environment:
#   HF_ENDPOINT          default https://hf-mirror.com
#   MIRU_FETCH_SOURCE    hf (default, HF mirror first) or ms (ModelScope first)
#   SPLASH_CTX           selected context window (default 256K, up to 1M / 1048576)
#   QWEN4_MODEL_DIR / QWEN4_DRAFT_DIR / QWEN4_MMPROJ
#   PYTHON_BIN           override Python 3.12 path
#   MIRU_SKIP_TOOLS=1    do not auto-install missing prerequisites with brew
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
mkdir -p logs runtime

START_AFTER=1
for arg in "$@"; do
  case "$arg" in
    --no-start) START_AFTER=0 ;;
    -h|--help)
      sed -n '2,30p' "$0"
      exit 0
      ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.local/share/fnm/aliases/default/bin:$HOME/.volta/bin:$PATH"
export HF_ENDPOINT="${HF_ENDPOINT:-https://hf-mirror.com}"
export MIRU_FETCH_SOURCE="${MIRU_FETCH_SOURCE:-hf}"
export HOMEBREW_NO_AUTO_UPDATE="${HOMEBREW_NO_AUTO_UPDATE:-1}"
export HOMEBREW_NO_INSTALL_CLEANUP=1

progress() {
  local pct="$1"; shift
  echo "MIRU_PROGRESS $pct $*"
}

ensure_brew() {
  if ! command -v brew >/dev/null 2>&1; then
    if [ -x /opt/homebrew/bin/brew ]; then
      eval "$(/opt/homebrew/bin/brew shellenv)"
    elif [ -x /usr/local/bin/brew ]; then
      eval "$(/usr/local/bin/brew shellenv)"
    fi
  fi
}

install_with_brew() {
  local label="$1" pkg="$2"
  if [ "${MIRU_SKIP_TOOLS:-0}" = "1" ]; then
    echo "error: 缺少 $label，且 MIRU_SKIP_TOOLS=1 跳过了自动安装" >&2
    return 1
  fi
  ensure_brew
  if ! command -v brew >/dev/null 2>&1; then
    echo "error: 缺少 $label，且未找到 Homebrew。请先安装 Homebrew (https://brew.sh)，再重新运行 scripts/deploy.sh" >&2
    return 1
  fi
  case "$pkg" in
    */*/*) brew tap "${pkg%/*}" >/dev/null 2>&1 || true ;;
  esac
  progress "$3" "正在通过 Homebrew 安装 $label…"
  brew install $pkg
}

# ---------------------------------------------------------------- 0) preflight
progress 1 "检查运行环境…"
if [ "$(uname -s)" != "Darwin" ] || [ "$(uname -m)" != "arm64" ]; then
  echo "error: MIRU 需要 Apple Silicon Mac (arm64 + macOS)" >&2
  exit 1
fi
echo "项目目录: $ROOT"
echo "模型镜像: $HF_ENDPOINT (source=$MIRU_FETCH_SOURCE)"
echo "上下文窗口: ${SPLASH_CTX:-256K}"

# ---------------------------------------------------------------- 1) CLI tools
progress 3 "检查命令行依赖…"
if [ "${MIRU_BUNDLED_FRONTEND:-0}" != "1" ]; then
  if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
    install_with_brew "Node.js" "node" 4
  fi
fi
if ! command -v ffmpeg >/dev/null 2>&1; then
  install_with_brew "ffmpeg" "ffmpeg" 6
fi
if ! command -v splash >/dev/null 2>&1; then
  install_with_brew "Splash 推理引擎" "incoai/tap/splash" 8
fi

PY=""
if [ -n "${PYTHON_BIN:-}" ] && [ -x "${PYTHON_BIN}" ]; then
  PY="$PYTHON_BIN"
fi
if [ -z "$PY" ]; then
  if [ -x /opt/homebrew/bin/python3.12 ]; then
    PY=/opt/homebrew/bin/python3.12
  elif [ -x /usr/local/bin/python3.12 ]; then
    PY=/usr/local/bin/python3.12
  elif command -v python3.12 >/dev/null 2>&1; then
    PY="$(command -v python3.12)"
  fi
fi
if [ -z "$PY" ]; then
  # Prefer installing Python 3.12 when Homebrew is available (system python3
  # on a fresh Mac may be 3.9, which lacks wheels for the MLX stack).
  ensure_brew
  if [ "${MIRU_SKIP_TOOLS:-0}" != "1" ] && command -v brew >/dev/null 2>&1; then
    install_with_brew "Python 3.12" "python@3.12" 10
    if [ -x /opt/homebrew/bin/python3.12 ]; then
      PY=/opt/homebrew/bin/python3.12
    elif [ -x /usr/local/bin/python3.12 ]; then
      PY=/usr/local/bin/python3.12
    elif command -v python3.12 >/dev/null 2>&1; then
      PY="$(command -v python3.12)"
    fi
  fi
fi
if [ -z "$PY" ]; then
  candidate="$(command -v python3 || true)"
  if [ -n "$candidate" ] && "$candidate" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
    PY="$candidate"
  fi
fi
if [ -z "$PY" ] || [ ! -x "$PY" ]; then
  echo "error: 找不到可用的 Python 3.10+（推荐 3.12）；请安装 Python 3.12 后重试（brew install python@3.12）" >&2
  exit 1
fi
echo "Python: $PY ($("$PY" --version 2>&1))"
progress 11 "命令行依赖已就绪"

# ---------------------------------------------------------------- 2) Python env
progress 12 "准备 Python 虚拟环境…"
if [ ! -x .venv/bin/python ]; then
  rm -rf .venv
  if command -v uv >/dev/null 2>&1; then
    uv venv --python "$PY" .venv
  else
    "$PY" -m venv .venv
  fi
fi
if command -v uv >/dev/null 2>&1; then
  progress 15 "安装后端 Python 依赖（uv）…"
  uv pip install --python .venv/bin/python -r backend/requirements.txt
else
  progress 15 "安装后端 Python 依赖（pip）…"
  .venv/bin/python -m pip install --upgrade pip >/dev/null
  .venv/bin/python -m pip install -r backend/requirements.txt
fi
progress 21 "Python 环境已就绪"

# ---------------------------------------------------------------- 3) speech models
progress 22 "下载本地语音模型（Qwen3-TTS + Qwen3-ASR）…"
MIRU_PROGRESS_RANGE="22,42" "$PY" scripts/fetch_models.py tts qwen_asr

# ---------------------------------------------------------------- 4) Qwen4 models
progress 42 "下载 Qwen4 本地大模型（HF 镜像，支持断点续传）…"
MIRU_PROGRESS_RANGE="42,92" "$PY" scripts/fetch_models.py qwen4 qwen4_draft
progress 92 "本地大模型已就绪"

# ---------------------------------------------------------------- 5) frontend
if [ "${MIRU_BUNDLED_FRONTEND:-0}" = "1" ] && [ -f frontend/dist/index.html ]; then
  progress 93 "使用应用内置的前端文件…"
  progress 97 "前端已就绪（内置）"
else
  progress 93 "安装前端依赖…"
  (cd frontend && npm install --no-audit --no-fund)
  progress 96 "构建前端生产文件…"
  (cd frontend && npm run build)
  progress 97 "前端构建完成"
fi

# ---------------------------------------------------------------- 6) launcher app
if [ ! -d MIRU.app ] && command -v swiftc >/dev/null 2>&1; then
  progress 98 "构建桌面控制台 MIRU.app…"
  bash scripts/build-app.sh
fi
chmod +x scripts/*.sh scripts/*.py 2>/dev/null || true

if [ "$START_AFTER" = "1" ]; then
  progress 99 "部署完成，正在启动服务…"
  bash scripts/start.sh
  progress 100 "全部服务已启动"
else
  progress 100 "部署完成（未启动服务）"
fi
