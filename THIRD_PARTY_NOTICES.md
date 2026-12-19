# 第三方组件与许可声明 / Third-Party Notices

本项目（MIRU · 镜语）源代码以 **MIT License** 发布，全文见 [`LICENSE`](LICENSE)。
项目内包含或依赖的第三方代码、模型、字体与资产遵循各自的许可，说明如下。
完整的许可原文与依赖清单保存在 [`licenses/`](licenses/) 目录中。

## 随仓库分发的第三方资产

| 组件 | 位置 | 许可 | 说明 |
| --- | --- | --- | --- |
| VRoid 示例 VRM 模型（诗乃 / 维多 / 薇薇） | `frontend/public/models/{shino,victoria,vivi}.vrm`、`frontend/public/characters/{shino,victoria,vivi}.jpg` | **CC0 1.0** | 来自 [`madjin/vrm-samples`](https://github.com/madjin/vrm-samples) 的 `vroid/beta/`；详见 [`frontend/public/models/CREDITS.md`](frontend/public/models/CREDITS.md) |
| VRoid 官方示例模型 AvatarSample_A（角色「薇塔 / Vita」） | `frontend/public/models/avatar_sample_a.vrm`、`frontend/public/characters/vita.jpg` | **VRoid 示例模型使用条款（非 CC0）** | 作者 VRoid，标题 AvatarSample_A；可免费用于个人及商业用途、允许修改与再分发、无需署名，但不得标注为 CC0 或无正当理由付费转售原始模型文件。官方说明：<https://vroid.pixiv.help/hc/en-us/articles/4402394424089>；详见 [`frontend/public/models/CREDITS.md`](frontend/public/models/CREDITS.md) |
| MediaPipe Tasks Vision（WASM/JS 运行时与 Hand Landmarker 模型） | `frontend/node_modules/@mediapipe/tasks-vision`（构建产物）、`frontend/public/hand/wasm/`、`frontend/public/hand/hand_landmarker.task` | **Apache-2.0** | Google MediaPipe；许可与 NOTICE 见 [`licenses/mediapipe-tasks-vision-LICENSE.txt`](licenses/mediapipe-tasks-vision-LICENSE.txt)、[`licenses/mediapipe-tasks-vision-NOTICE.txt`](licenses/mediapipe-tasks-vision-NOTICE.txt)（NOTICE 较大，含上游第三方声明）。注意：MediaPipe Tasks 的隐私声明称其 SDK 可能向 Google 发送性能/使用指标，但不发送摄像头等输入画面，详见 NOTICE 开头 |
| WebXR generic-hand 蒙皮手模型 | `frontend/public/hand/left.glb`、`right.glb` | **MIT** | Copyright (c) 2019 Amazon；来自 [`immersive-web/webxr-input-profiles`](https://github.com/immersive-web/webxr-input-profiles)，许可全文见 [`licenses/webxr-input-profiles-LICENSE.txt`](licenses/webxr-input-profiles-LICENSE.txt) 与 `frontend/public/hand/LICENSE-webxr-input-profiles.txt` |
| Ultra-Light-Fast-Generic-Face-Detector-1MB（UltraFace slim-320 模型与检测逻辑） | 经 npm 包 `momo-ultra-light-fast-generic-face-detector` 打包 | **MIT** | Copyright (c) 2019 linzai；<https://github.com/Linzaer/Ultra-Light-Fast-Generic-Face-Detector-1MB>；见 [`licenses/ultraface-LICENSE.txt`](licenses/ultraface-LICENSE.txt) |
| Tencent/ncnn WebAssembly 运行时 | 经 npm 包 `momo-ultra-light-fast-generic-face-detector` 打包 | **BSD-3-Clause** | Copyright (C) 2017 Tencent；<https://github.com/Tencent/ncnn>；见 [`licenses/ncnn-LICENSE.txt`](licenses/ncnn-LICENSE.txt)，上游包还附有 `THIRD_PARTY_NOTICES.md`（见 [`licenses/momo-THIRD_PARTY_NOTICES.md`](licenses/momo-THIRD_PARTY_NOTICES.md)） |
| Manrope 字体 | 经 `@fontsource-variable/manrope` 打包 | **SIL OFL 1.1** | 见 [`licenses/OFL-Manrope.txt`](licenses/OFL-Manrope.txt) |
| Cormorant Garamond 字体 | 经 `@fontsource/cormorant-garamond` 打包 | **SIL OFL 1.1** | 见 [`licenses/OFL-CormorantGaramond.txt`](licenses/OFL-CormorantGaramond.txt) |
| 布料区域分析档案 | `frontend/public/models/profiles/*.json` | **MIT**（本项目生成） | 随项目代码分发 |

> **未包含的模型**：`deepseek-chan.vrm`（大肥鱼 / DeepSeek-chan）不随仓库分发，其上游许可为
> **CC BY-NC-SA 4.0**（仅限个人非商业用途），下载与署名信息见 [`docs/VRM_MODELS.md`](docs/VRM_MODELS.md)。

## 前端 npm 依赖

生产依赖树（由 `package-lock.json` 生成，含传递依赖）的版本与许可清单见
[`licenses/frontend-dependencies.txt`](licenses/frontend-dependencies.txt)。主要许可包括：

- **MIT**：react、react-dom、three、@pixiv/three-vrm 及子包、vite、@vitejs/plugin-react、@types/* 等
- **ISC**：lucide-react 等
- **Apache-2.0**：@mediapipe/tasks-vision、playwright-core、typescript 等
- **OFL-1.1**：@fontsource-variable/manrope、@fontsource/cormorant-garamond
- **npm 包内置声明**：`momo-ultra-light-fast-generic-face-detector`（含 UltraFace MIT 与 ncnn BSD-3-Clause，见上表）

各依赖的完整许可文本可在安装依赖后的 `frontend/node_modules/<包名>/LICENSE*` 中查看；
仓库的 [`licenses/`](licenses/) 保存了需要随二进制/资源再分发的重点许可原文。

## 后端 Python 依赖

后端依赖声明在 [`backend/requirements.txt`](backend/requirements.txt)，本次验证所用环境的完整锁定版本见
[`backend/requirements.lock`](backend/requirements.lock)，已安装包的版本与许可清单见
[`licenses/backend-dependencies.txt`](licenses/backend-dependencies.txt)。主要依赖许可：

- **MIT**：fastapi、pydantic、pydantic-core、pillow（MIT-CMU）、mlx、mlx-whisper、mlx-audio、typer、rich、click 等
- **BSD-3-Clause**：uvicorn、starlette、httpx、httpcore、websockets、soundfile、numpy（复合许可）等
- **Apache-2.0**：python-multipart、huggingface_hub、tokenizers、safetensors、transformers、regex（复合许可）等
- 其他（MPL-2.0、PSF-2.0、ISC 等）：以 `licenses/backend-dependencies.txt` 所列各包元数据为准

完整的包级许可文本随 pip/uv 安装在虚拟环境的 `.dist-info` 目录中。

## 运行时外部工具与模型（不随仓库分发）

以下组件不包含在本仓库中，由用户按需安装或由部署脚本从公开源下载；它们遵循各自的许可：

| 组件 | 获取方式 | 许可 / 说明 |
| --- | --- | --- |
| **Splash** 本地推理引擎 | Homebrew `incoai/tap/splash` 或自行安装 | 遵循 Splash 自身许可，详见其发行说明 |
| **Qwen4-35B-A3B-Uncensored GGUF** 对话模型 | Hugging Face `OpenUncensored/Qwen4-35B-A3B-Uncensored-GGUF`（可由 `scripts/fetch_models.py` 下载） | 基于 Qwen4-35B-A3B，遵循上游模型卡许可（Qwen4 基础模型为 Apache-2.0）；具体权重许可以 Hugging Face 模型卡为准 |
| **Qwen4 DFlash2** 草稿模型 | `RadixArk/Qwen4-35B-A3B-Dflash2` | 以模型卡许可为准 |
| **Qwen3-TTS**（CustomVoice 1.7B / Base 等） | `mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit` 等 | 上游 Qwen/Qwen3-TTS，**Apache-2.0** |
| **Qwen3-ASR**（0.6B / 1.7B） | `mlx-community/Qwen3-ASR-0.6B-8bit` 等 | 上游 Qwen/Qwen3-ASR，**Apache-2.0** |
| **Whisper large-v3-turbo**（可选旧 ASR 引擎） | `mlx-community/whisper-large-v3-turbo` | OpenAI Whisper，**MIT** |
| **ffmpeg** | Homebrew / 系统安装 | 以其构建版本许可为准（LGPL/GPL） |
| **Node.js / Python / uv** | 各自官网或 Homebrew | 遵循各自许可 |
| **大肥鱼 / DeepSeek-chan VRM**（可选，用户自行导入） | <https://github.com/tegnike/deepseek-chan-vrm> | **CC BY-NC-SA 4.0**，仅限个人非商业使用，需署名；详见 [`docs/VRM_MODELS.md`](docs/VRM_MODELS.md) |
| 用户自行导入的 VRM / 道具模型 | 用户本地文件 | 由导入者自行确认授权与使用范围 |

## 隐私相关提示

- 全部 ASR / TTS / LLM 推理、视觉画面、对话记录与导入模型均在本机处理与保存，项目本身不包含遥测、
  统计或云端上传代码。
- 浏览器端的 MediaPipe Tasks（手部追踪）与 momo/UltraFace（人脸检测）均在本地运行；
  按 Google 随包 NOTICE 的隐私声明，MediaPipe Tasks SDK 可能向 Google 发送 SDK 性能/使用指标（不包含输入画面）。
  若你对此有顾虑，可在前端屏蔽相应网络请求或使用不含该 SDK 的网络隔离环境。
- 测试/部署脚本会访问 Hugging Face 镜像、ModelScope、GitHub 与 Homebrew 以获取模型与工具，具体网络行为以各脚本为准。

## 许可问题反馈

如你认为本仓库中某项资产的署名或使用方式不妥，请通过仓库 Issue 或安全渠道联系维护者，
我们会尽快核实并处理。
