# 其它系统与显卡配置清单（未验证）

> [!WARNING]
> **验证状态声明**：本项目目前**仅在 macOS（Apple Silicon）上验证通过**。
> 本文档列出的 Linux / Windows、Intel Mac、NVIDIA / AMD / CPU-only 等其它系统与显卡方案
> **全部未经维护者实测验证（未验证）**，仅作为迁移方向与选型清单，不能保证开箱可用。
> **如果你已经在其它系统/显卡上跑通，非常欢迎提交 PR 补充「已验证方案」**（见文末模板）。

## 1. 平台支持状态一览

| 平台 / 加速 | 状态 | 本地 LLM 推理 | ASR / TTS | 需要的主要改动 / 注意点 |
| --- | --- | --- | --- | --- |
| **macOS + Apple Silicon（MLX）** | ✅ **已验证（官方支持）** | Splash + Qwen4 GGUF（视觉 + DFlash2） | Qwen3-ASR / Qwen3-TTS（MLX 8-bit） | 当前默认方案；详见 [SETUP.md](SETUP.md) |
| Linux x86_64 + NVIDIA CUDA | ❌ 未验证 | 候选：`llama.cpp` / Ollama / LM Studio / vLLM 等兼容 OpenAI 的视觉服务 | 无内置适配 | 需外接 LLM 服务；TTS/ASR 需替换或关闭语音；替换 bash 启动脚本中的 macOS 假定 |
| Linux x86_64 + AMD ROCm | ❌ 未验证 | 候选：`llama.cpp`（ROCm）/ vLLM（ROCm） | 无内置适配 | 同上；ROCm 版本/显卡支持范围以 AMD 官方为准 |
| Windows 11 + NVIDIA CUDA | ❌ 未验证 | 候选：`llama.cpp` CUDA / Ollama / LM Studio / vLLM | 无内置适配 | 推荐 WSL2；原生 Windows 下 `scripts/*.sh` 与 `MIRU.app` 不可直接用 |
| macOS Intel | ❌ 未验证 | 无 Splash/MLX 方案，可尝试外接 OpenAI 兼容服务 | 无内置适配 | MLX 依赖 Apple Silicon；CPU 推理 35B 模型非常慢 |
| CPU-only（任意系统） | ❌ 未验证 | `llama.cpp` CPU / 更小量化或更小模型 | 无内置适配 | 速度与内存压力都很大，不建议作为实时语音对话方案 |
| 浏览器端（Chrome / Chromium） | ✅ 已验证（macOS） | — | — | 需要 WebGL2、ES Module Worker、`localhost`/HTTPS（摄像头/麦克风）；Safari / Firefox 未验证 |

> 「未验证」不是「确定不行」，而是缺少测试报告与维护者确认。欢迎在对应平台验证后补全表格。

## 2. 硬件与系统配置清单

### 2.1 官方支持配置（已验证）

- **系统**：macOS 14+，Apple Silicon（M 系列）
- **内存**：推荐 64 GB 统一内存（Qwen4 Q4_K_M 约 36 GB + 视觉投影 + 草稿模型 + TTS/ASR 约 4 GB）
- **磁盘**：预留 ≥ 60 GB（模型文件 + 运行环境 + 导入角色/道具）
- **工具**：`splash`、`ffmpeg`、Node.js 20+、Python 3.12；`uv` 可选

### 2.2 其它系统 / 显卡的候选清单（以下均为估算，**未验证**）

| 项目 | 候选配置 / 估算 | 说明 |
| --- | --- | --- |
| **NVIDIA GPU** | 支持 CUDA 12.x 的显卡，驱动按 CUDA 版本匹配 | 显存门槛取决于量化档位与上下文长度；Q4_K_M 权重约 36 GB，建议 ≥ 48 GB 显存更稳妥；24 GB 显卡通常需要更低量化、较短上下文或 CPU/显存混合 offload（未验证） |
| **AMD GPU** | Linux + ROCm 6.x 支持列表内的显卡 | ROCm 对消费级显卡的支持随版本变化，需自行核对；显存需求同上（未验证） |
| **Apple Silicon（Linux / 虚拟机）** | 不推荐 | MLX 与 Splash 的可用性受运行环境限制；建议直接在 macOS 上运行 |
| **CPU** | x86_64，支持 AVX2；≥ 16 核更佳 | 纯 CPU 运行 35B 模型延迟高，建议换用更小模型/更低量化；实时语音体验无法保证（未验证） |
| **系统内存** | 若 GPU 显存不足以完整容纳模型 + KV，则需 ≥ 64 GB 系统内存做 offload | 上下文（KV cache）随窗口增大而增加；窗口越大显存/内存越紧张 |
| **磁盘** | ≥ 60 GB 可用空间 | LLM 权重约 36 GB + 视觉投影约 0.9 GB + 草稿模型约 0.8 GB + 可选 TTS/ASR 模型 + Python/Node 环境（视是否放在本机而定） |
| **Python** | 3.12（3.10+ 理论可行，未验证） | 后端依赖以 `backend/requirements.txt` 为准；跨平台核心依赖见 §3.4 |
| **Node.js** | 20+（CI 使用 22） | 前端 `npm ci && npm run build` 与系统无关 |
| **ffmpeg** | 任意较新版本，需在 `PATH` 中或设置 `FFMPEG_BIN` | 用于音频转码/语速调整；非 Homebrew 路径时可显式设置 `FFMPEG_BIN=/usr/bin/ffmpeg` |
| **浏览器** | 新版 Chrome / Chromium，开启 WebGL2 与硬件加速 | 摄像头/麦克风只能在 `localhost` 或 HTTPS 下授权；手部追踪 Worker、OffscreenCanvas 依赖现代浏览器特性 |
| **系统工具** | `curl`、`bash`（或 WSL2） | 启动/部署脚本是 bash 脚本并含 macOS/Homebrew 路径假定；Windows 建议 WSL2 或手动执行命令 |

> 显卡显存能否跑满 256K 上下文、DFlash2 草稿模型是否可用，取决于推理后端实现；
> 在较小显存上建议降低上下文窗口（`MIRU_CONTEXT_WINDOW=64K` 等）并关闭深度思考/减少视觉输入。

## 3. 分组件迁移清单

后端通过 OpenAI 兼容接口调用 LLM，因此**最省事的跨平台路径是：保留前后端，只替换 LLM 推理服务**。
但 ASR/TTS 目前没有外部服务适配层，需要额外改动或先关闭语音。

### 3.1 本地 LLM 推理服务（相对最容易替换）

- **接口要求**：OpenAI 兼容 `/v1/chat/completions` 流式输出；若要视觉对话/主动观察/触摸画面，
  需要支持 `image_url`（base64 data URL）图片输入；若要模型主动控制动作，需要支持 `tools` / `tool_choice` 与流式 `tool_calls`。
- **配置项**（`backend/app/config.py`）：
  ```bash
  LLM_BASE_URL=http://127.0.0.1:8090/v1   # 指向你的 OpenAI 兼容服务地址
  LLM_API_KEY=local                       # 如服务需要鉴权则填写
  LLM_MODEL=你的模型 ID
  MIRU_CONTEXT_WINDOW=64K                 # 可选：按实际服务上下文调小/调大
  ```
- **健康检查**：后端会请求 `GET {LLM_BASE_URL}/models`；`/api/health`、`/api/config` 会读取返回中的
  `vision`、`context_length`、`input_modalities` 等可选字段。若你的服务不返回这些字段，界面可能显示
  `vision: false`，但请求仍可能正常工作（未验证）。
- **请求字段兼容性**：客户端（`backend/app/llm.py`）在请求里可能携带
  `top_k`、`presence_penalty`、`reasoning_effort`、`thinking_token_budget`、`tools`、`tool_choice`。
  不同推理后端对非标准字段的容忍度不同；若返回 400 / 忽略字段 / 不支持工具调用，需要按后端能力调整
  `llm.py`、`AVATAR_CTRL_MODE=tags`（回退到旧版 `<ctrl>` 标签模式，不依赖 tools）或关闭深度思考。
- **候选推理后端（均未验证）**：
  - **llama.cpp `llama-server`**（CUDA / ROCm / Metal / CPU）：需同时加载视觉投影（`--mmproj`）与合适的聊天模板；
    是否支持 Qwen4 架构、视觉与工具调用以你使用的 llama.cpp 版本为准。
  - **Ollama / LM Studio**：提供 OpenAI 兼容端点；需确认模型具备视觉能力且 API 返回 tool_calls。
  - **vLLM**（NVIDIA CUDA / AMD ROCm）：需确认模型架构与视觉/工具模板支持。
  - 也可将推理服务放在另一台机器/局域网主机上，用 `LLM_BASE_URL=http://<host>:<port>/v1` 指向（注意延迟与隐私）。
- **启动脚本差异**：`scripts/start-model.sh` 是 **Splash 专用**（并含 macOS/Homebrew 假定）。
  其它平台请自行启动推理服务，再只启动后端与前端，例如：
  ```bash
  # 后端（跨平台，需先安装 Python 核心依赖，见 §3.4）
  uvicorn app.main:app --app-dir backend --host 127.0.0.1 --port 8788

  # 前端（先构建，或使用 Vite 开发服务器）
  cd frontend && npm ci && npm run build
  # 访问 http://127.0.0.1:8788
  ```

### 3.2 TTS（语音合成）

- 内置 `LocalTTS`（`backend/app/tts.py`）依赖 **mlx-audio + Qwen3-TTS 8-bit MLX 权重**，仅适用于 Apple Silicon。
- 其它平台可选方向（**均未验证，且没有现成 HTTP 适配配置，需要改代码**）：
  1. 在 `backend/app/tts.py` 中新增一个 TTS 后端（例如 PyTorch/ONNX 版 Qwen3-TTS，或 CosyVoice / GPT-SoVITS /
     Kokoro 等），保持 `/api/tts` 返回 24 kHz WAV 的契约；
  2. 或新增外部 TTS HTTP 服务的适配层（如有）向社区提交 PR；
  3. 暂时不使用语音：在界面设置中关闭语音回复（文字模式），并设置 `TTS_WARMUP=0` 避免启动时加载模型。
- 音色克隆同样依赖 MLX Base 模型，跨平台时需一并替换或关闭。

### 3.3 ASR（语音识别）

- 内置 `LocalASR`（`backend/app/asr.py`）依赖 **mlx-audio（Qwen3-ASR）** 或 **mlx-whisper**，两者都是 Apple Silicon MLX。
  `ASR_ENGINE=whisper` 只是切换到 `mlx-whisper`，**并不是**跨平台 Whisper。
- 其它平台可选方向（**均未验证，需要改代码**）：
  - 在 `backend/app/asr.py` 中适配 `faster-whisper` / `whisper.cpp` / FunASR / PyTorch 版 Qwen3-ASR 等，
    保持 `/api/asr` 的请求/响应契约（浏览器上传音频，后端用 `ffmpeg` 解码为 16 kHz 单声道 PCM）。
  - 不启用语音输入时保留纯文字对话即可，并设置 `ASR_WARMUP=0`。
- 音频处理依赖 `ffmpeg`；非 macOS 请安装对应系统的 ffmpeg 并确认 `FFMPEG_BIN` 或 `PATH` 可用。

### 3.4 后端 Python 依赖

- `backend/requirements.txt` 包含 `mlx-whisper`、`mlx-audio`（仅 Apple Silicon 可安装）；在 Linux / Windows 上直接安装会失败。
- 跨平台核心依赖（与 CI 后端单测使用的一致，**仅验证了单元测试，未验证完整运行**）：
  ```bash
  python -m pip install fastapi uvicorn httpx python-multipart pillow numpy soundfile huggingface_hub
  ```
- `backend/app/asr.py` / `tts.py` 对 MLX 是**惰性导入**，因此未安装 MLX 时后端理论上仍可启动并提供
  文字对话/前端/角色库/道具等功能；ASR/TTS 相关接口会返回错误（未验证完整启动路径）。
- 建议在其它平台使用独立的虚拟环境（`.venv`），不要混用 macOS 的 `.venv`。

### 3.5 前端与浏览器

- `frontend/` 是纯 Web 应用（React + Vite + Three.js），`npm ci && npm run build` 与操作系统无关。
- 需要浏览器支持 **WebGL2**、**ES Module Worker**、`OffscreenCanvas`/`createImageBitmap`（主动观察拼图与手部追踪 Worker 使用）。
- 摄像头/麦克风/屏幕分享只在 `http://localhost` / `http://127.0.0.1` 或 HTTPS 安全上下文可用。
- `frontend/scripts/` 中现有的自动化脚本硬编码了 macOS 的 Chrome 路径
  （`/Applications/Google Chrome.app/...`）并可能引用本机测试工具；在其它平台需自行修改路径。
- 无头/远程 Linux 环境若没有 GPU/WebGL，需要软件渲染（如 SwiftShader）或带 GPU 的桌面会话，未验证。

### 3.6 脚本与桌面启动器

- `scripts/*.sh` 使用 bash，并默认按 macOS 路径寻找 `/opt/homebrew/bin`、Node、ffmpeg、`splash` 等；
  `scripts/deploy.sh` 还会调用 Homebrew 安装依赖，`scripts/build-app.sh` 生成的 `MIRU.app` 仅限 macOS。
- Linux / WSL2 可参考脚本内的命令手动执行；Windows 原生环境请使用 WSL2 或手动启动后端与前端。
- 不要直接依赖 `scripts/start.sh` / `scripts/status.sh` 在非 macOS 上开箱可用（未验证）。

## 4. 已验证方案提交指南（欢迎 PR）

如果你已在其它系统或显卡上跑通，请提交 PR：

1. 在 [`docs/PLATFORMS.md`](PLATFORMS.md) 的表格中把对应平台标记为 **✅ 已验证**，并新增一节「已验证配置」；
2. 附上完整可复现信息：
   - 操作系统与版本、CPU、GPU 型号与显存、驱动/CUDA/ROCm 版本；
   - Python / Node / 推理后端（如 llama.cpp / Ollama / vLLM）的版本与启动命令；
   - 使用的模型与量化档位、上下文窗口；
   - 环境变量（`LLM_BASE_URL`、`LLM_MODEL`、`MIRU_CONTEXT_WINDOW` 等）；
   - 验证通过的功能（文字对话 / 视觉 / 工具动作 / 语音）与已知限制；
   - 如有代码改动，请同时在 `backend/app/` 或 `scripts/` 中提交适配并补充测试/文档。
3. 提交前请确认不包含个人数据、私钥或未授权的第三方模型权重；截图遵循 [`CONTRIBUTING.md`](../CONTRIBUTING.md) 的要求。

已验证配置示例格式：

```markdown
### ✅ 已验证：Ubuntu 24.04 + NVIDIA RTX 4090 (24 GB) + llama.cpp（示例占位，待 PR 补充）
- 日期 / 版本 / 提交：
- 推理后端与启动命令：
- 模型与上下文：
- 环境变量：
- 已测试功能：
- 已知限制：
```

---

如果你只是想在官方支持路径上启动本机服务，请直接按 [SETUP.md](SETUP.md) 操作，无需参考本文档中的未验证方案。
