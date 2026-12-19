# 安装与启动

## 快速开始

### 环境要求

- macOS（Apple Silicon，MLX 必需）；推荐 64 GB 统一内存（Qwen4 Q4_K_M 约 36 GB + 视觉投影 0.9 GB + DFlash2 草稿 0.8 GB + TTS/ASR 约 4 GB）。
- `splash`、`ffmpeg`、Node.js 20+、Python 3.12；`uv` 可选（没有时自动退回 `python -m venv` + `pip`）。新机器上缺少这些命令行工具时，`scripts/deploy.sh` 会在已安装 Homebrew 的情况下自动 `brew install`（Splash 通过 `incoai/tap/splash` 安装）。
- 模型文件无需手动准备：部署脚本会自动从 HF 镜像下载到以下默认路径（可用环境变量覆盖）：

  ```text
  ~/models/Qwen4-35B-A3B-Uncensored-GGUF/
    ├── Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf
    ├── mmproj-Qwen4-35B-A3B-Uncensored-BF16.gguf
    └── mtp-Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf
  ~/models/Qwen4-35B-A3B-Dflash2/          # DFlash2 草稿模型（RadixArk/Qwen4-35B-A3B-Dflash2）
  models/asr-qwen3-0.6b-8bit/              # Qwen3-ASR 0.6B
  models/tts-qwen3-1.7b-8bit/              # Qwen3-TTS 1.7B CustomVoice
  ```

> **其它系统 / 显卡**：本项目目前仅在 macOS Apple Silicon 上验证。Linux / Windows、NVIDIA / AMD GPU、Intel Mac 或 CPU-only 的候选配置清单见 [PLATFORMS.md](PLATFORMS.md)（**均为未验证**，欢迎 PR 提交已验证方案）。

### 新机器一键自动部署（推荐）

```bash
# 首次在新机器上：自动安装缺失依赖 → 创建 Python 环境 → 从 HF 镜像下载模型（实时进度/断点续传/SHA-256 校验）→ 构建前端 → 启动服务
scripts/deploy.sh

# 已部署后日常使用
scripts/start.sh          # 一键启动（Splash → 后端 → 打开浏览器）
scripts/stop.sh           # 停止（只停止本项目启动的进程）
```

- 默认模型源为 **HF 镜像** `HF_ENDPOINT=https://hf-mirror.com`（可用环境变量覆盖）；镜像不可用时自动回退 ModelScope（`MIRU_FETCH_SOURCE=ms` 可改成优先 ModelScope）。大文件（Qwen4 36 GB 等）使用多线程 Range 下载、`.part` + `.part.state` 断点续传，下载后校验 SHA-256，已存在的完整文件直接复用。
- `scripts/deploy.sh --no-start` 只部署不启动；`scripts/setup.sh` 是兼容封装（等价于 `scripts/deploy.sh --no-start`）。
- 可选模型：克隆音色用的 Qwen3-TTS Base `python3 scripts/fetch_models.py tts_clone`、Whisper 回退 `python3 scripts/fetch_models.py whisper`、1.7B ASR `python3 scripts/fetch_models.py qwen_asr_17b`。
- 下载与部署进度以 `MIRU_PROGRESS <百分比> <消息>` 行实时输出，`MIRU.app` 会解析它显示进度条和当前步骤。

启动后打开 **<http://127.0.0.1:8788>**。

> **端口说明**：本项目默认使用 `8090`（Splash）、`8788`（后端 + 生产前端）、`5180`（Vite 开发服务器），
> 以避开常见的 8080/8787/5173 端口。可用 `SPLASH_PORT`、`MIRU_PORT`、`VITE_PORT` 覆盖。

### 桌面控制台程序（MIRU.app）

原生 macOS 控制台应用（SwiftUI/AppKit，无需 Electron 或额外运行时）。**普通用户推荐直接从 [GitHub Releases](https://github.com/Vinlic/MIRU/releases/latest) 下载 `MIRU-<版本>-macOS-arm64.zip`**，解压后把 `MIRU.app` 拖入「应用程序」：

- **无需手动跑脚本**：发布版应用内置 `backend/`、`scripts/`、`licenses/` 与已构建的 `frontend/dist/`（不含模型与个人数据）。首次打开时会把运行文件释放到工作目录 `~/MIRU`（可用 `MIRU_HOME` 覆盖），之后点击 **「一键启动」** 即自动完成部署与启动。
- 首次打开若提示无法验证开发者（ad-hoc 签名、未 Apple 公证）：右键 `MIRU.app` → 打开，或执行 `xattr -dr com.apple.quarantine /Applications/MIRU.app`。
- 自动安装命令行依赖需要 [Homebrew](https://brew.sh)；发布版使用内置前端，不要求安装 Node.js。
- 升级新版本应用时按 `CFBundleShortVersionString` 刷新 `~/MIRU` 中的 `backend/`、`scripts/`、`frontend/dist/` 等运行时文件，保留 `data/`、`logs/`、`runtime/`、`models/`、`.venv/` 与 `~/models/`。标记文件为 `~/MIRU/runtime/bundle_version`。
- 从源码构建时：

  ```bash
  scripts/build-app.sh            # 轻量开发版（直接使用仓库内文件）
  scripts/build-app.sh --bundle   # 自包含发布版（需先构建 frontend/dist）
  ```

- 发布流程：推送 `v*` 标签（或手动触发 GitHub Actions 的 `Release` workflow）会自动在 macOS runner 上构建 arm64 `MIRU.app --bundle`，生成 `MIRU-<版本>-macOS-arm64.zip` 与 `.sha256` 并创建 GitHub Release（见 `.github/workflows/release.yml`）。

以下是源码/开发版与发布版共用的控制台功能：

- 双击 **`MIRU.app`** 打开控制台窗口：实时显示 **模型服务 Splash (:8090)** 与 **对话后端 (:8788)** 的运行状态，以及后端上报的 LLM / TTS / ASR 状态、当前上下文窗口和页面地址。
- **「一键启动」**：按顺序调用 `scripts/start-model.sh` → `scripts/start-backend.sh`（已运行的服务会自动跳过），流式输出脚本日志；若检测到尚未部署/缺少组件（Python 环境、前端构建、语音模型、Qwen4 模型、Splash/ffmpeg/Node.js），会先自动执行部署流程（从 HF 镜像下载模型，显示实时进度条与当前步骤，日志同步输出），下载与构建完成后自动启动全部服务，若勾选「启动完成后自动打开页面」会用默认浏览器打开 <http://127.0.0.1:8788>。
- **「自动部署」**：随时显式触发 `scripts/deploy.sh --no-start`（自动安装缺失依赖、下载模型、构建前端），完成后自动启动服务；启动或定时检测发现缺少组件时界面会显示黄色缺失项提示。
- **「上下文窗口」**：预设 **16K / 32K / 64K / 128K / 256K / 512K / 1M**（默认 256K，不按本机内存上限封顶，最高到模型/Splash 的 1M 上限），输入框也可直接填写自定义值（如 `768K`、`1024K`、`1048576`；与 Splash 一致：`K=1024`、`M=1,000,000`，模型上限 `1048576` tokens）。选择会传给 `scripts/start-model.sh` 的 `SPLASH_CTX`（Splash `--max-context`）和后端 `MIRU_CONTEXT_WINDOW`；后端上下文压缩阈值（触发 50% / 保留原文 35% / 硬上限 80%）随窗口自动缩放。运行中切换会提示“重启服务后生效”，点击 **「重启服务」** 会用新窗口重启 Splash 与后端；输入非法或超过 1M 上限会提示并禁用启动/重启按钮。
- **「停止服务」/「重启服务」**：调用 `scripts/stop.sh` 停止本项目启动的 Splash / 后端 / Vite 开发服务器；重启服务会先全部停止再按当前上下文窗口重新启动。
- **「打开页面」**：后端就绪后一键在浏览器打开 Web 页面；旁边可打开日志文件夹、切换自动打开页面与「退出程序时停止全部服务」（默认勾选，取消后退出控制台不会停掉后台服务）。
- 控制台每 2 秒检查一次服务健康状态与当前 Splash 上下文窗口（后端运行中时复用 `/api/health`，否则查询 Splash `/v1/models`）；关闭窗口/退出程序时若勾选了退出停止，会同步执行停止脚本后再退出。
- 应用图标为全画幅不透明设计（`scripts/launcher/AppIcon.icns`），适配 macOS 26 Dock 的圆角玻璃托盘，不会再出现 Logo 内缩留白。
- 修改启动器源码后可重新构建：

  源码位于 `scripts/launcher/MiruLauncher.swift`，图标为 `scripts/launcher/AppIcon.icns`。需要 `swiftc`（Xcode Command Line Tools）；在仓库根目录生成 `./MIRU.app`。启动器通过 `/bin/bash` 调用现有脚本并自动把 `/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/bin`、fnm Node 路径等前置到 PATH，因此从 Finder 双击启动也能找到 `splash` / `node` 等命令；支持用环境变量 `MIRU_ROOT` 覆盖项目根目录、`MIRU_HOME` 覆盖发布版工作目录、`MIRU_AUTOSTART=1` 在启动控制台时自动启动（缺少组件时自动部署）。
### 开发模式

```bash
scripts/start.sh dev      # Vite 开发服务器 http://127.0.0.1:5180，/api 与 WebSocket 代理到 :8788
scripts/stop.sh           # 停止全部服务
scripts/stop.sh backend && scripts/start-backend.sh   # 只重启后端
```

前端热更新；后端修改后执行 `scripts/stop.sh backend && scripts/start-backend.sh`。

### 查看状态

```bash
scripts/status.sh
```
