# MIRU · 镜语

> 本地运行、看得见也听得见的 3D 实时对话伙伴。

MIRU 把 **摄像头视觉**、**本地对话大模型（Qwen4 / Splash）**、**本地语音识别（Qwen3-ASR）**、
**有情感的本地语音合成（Qwen3-TTS）** 与 **可被模型主动驱动的 3D VRM 角色** 串成一条低延迟实时对话管线。
全部推理都在你的 Mac 上完成，画面、录音与对话不会离开本机。

![MIRU 主界面](docs/main.png)

| 实时聊天 | 角色选择（内置 4 个角色，可导入 VRM） |
| --- | --- |
| ![聊天界面](docs/chat.png) | ![角色选择](docs/characters.png) |

> [!IMPORTANT]
> **内容与合规提示**：本项目面向 **18 岁及以上成年用户**，内置角色均为成年设定，**禁止未成年人使用**。
> 本地对话模型不做应用层内容过滤，使用者须自行遵守所在地法律法规和平台规则，不得生成或传播违法、
> 侵权或冒充真人的内容。项目与 DeepSeek 官方及任何第三方角色作者无关联。
> 完整声明请阅读 **[内容与合规声明](docs/CONTENT_AND_COMPLIANCE.md)**。

## 功能亮点

- **3D 角色与动作**：Three.js + `@pixiv/three-vrm`，兼容 VRM 0.x / 1.0；呼吸、眨眼、视线跟随、口型同步、
  弹簧骨骼、12 种语义手势、全身动作与模型自定义关键帧动作、绕角色环绕查看（坐标球）与滚轮/双指缩放。
- **虚拟双手触摸**：摄像头手部追踪（MediaPipe Hand Landmarker，Web Worker 本地推理）驱动 WebXR 蒙皮双手；
  支持推动头/躯干/手臂/裙摆/头发等部件。不开摄像头时，**按住鼠标左键**可在模型上模拟 3D 手掌触摸。
- **视觉对话与主动观察**：摄像头 + 屏幕分享 +「你自己与虚拟手」多来源画面；连续缓冲、编号网格拼图、
  变化门控与回放；无摄像头/屏幕时，触摸开始 1 秒后触发一次串行回复。
- **语音管线**：Qwen3-ASR 转写（热词偏置、静音/回声防护）+ Qwen3-TTS 合成（多音色、语气风格、音色克隆）、
  句级流式播放、免提 VAD 与全双工插话打断。
- **运行时布料与道具**：按材质参数解算衣物布料，鼠标/虚拟手可推动或捏起裙摆；可上传 STL/OBJ/GLB/glTF 道具，
  模型可调用 `prop_control` 编排道具动画。
- **持续记忆与角色定制**：按角色持久化的上下文压缩与长期记忆、主人个人设定、角色人设编辑、
  界面一键导入 VRM（自动缩略图与布料区域分析）。
- **桌面控制台**：原生 SwiftUI 应用 **MIRU.app** 随 [GitHub Releases](https://github.com/Vinlic/MIRU/releases/latest) 发布；打开后点击「一键启动」即可自动安装依赖、下载模型、启动全部服务并打开页面，无需手动运行脚本。

更完整的功能说明见 **[docs/FEATURES.md](docs/FEATURES.md)**。

## 下载桌面应用（推荐）

前往 **[GitHub Releases](https://github.com/Vinlic/MIRU/releases/latest)** 下载 `MIRU-<版本>-macOS-arm64.zip`，解压得到 **`MIRU.app`** 并拖入「应用程序」：

1. **首次打开**若提示无法验证开发者（应用为 ad-hoc 签名、未 Apple 公证）：在「应用程序」中右键 `MIRU.app` → 打开，或执行：
   ```bash
   xattr -dr com.apple.quarantine /Applications/MIRU.app
   ```
2. 在控制台点击 **「一键启动」**：首次会自动部署（通过 Homebrew 安装缺失工具 → 创建 Python 环境 → 下载约 4 GB 语音模型与约 40 GB Qwen4 模型 → 启动服务），完成后自动打开页面。
3. 应用已内置后端、脚本与前端构建，**无需手动执行任何脚本**；首次启动会把运行文件释放到 `~/MIRU`（对话记忆等数据保存在 `~/MIRU/data`，模型在 `~/MIRU/models` 与 `~/models/`）。升级新版本应用会自动刷新 `~/MIRU` 中的程序文件并保留数据。
4. 前提：Apple Silicon Mac、macOS 14+；自动安装命令行依赖时需要 [Homebrew](https://brew.sh)（如果尚未安装）。

也可以从源码运行，见下方「快速开始」与 [docs/SETUP.md](docs/SETUP.md)。

## 环境要求

- macOS（Apple Silicon，MLX 必需）；推荐 64 GB 统一内存（Qwen4 Q4_K_M 约 36 GB + 视觉投影 + 草稿模型 + TTS/ASR 约 4 GB）。
- `splash`、`ffmpeg`、Node.js 20+、Python 3.12；`uv` 可选（没有时自动退回 venv + pip）。
- 缺少命令行工具时，`scripts/deploy.sh` 会在已安装 Homebrew 的前提下自动安装（Splash 通过 `incoai/tap/splash`）。
- 模型文件（约 40 GB）与语音模型由部署脚本下载到 `~/models/` 与 `models/`，不随仓库分发。
- 目前仅验证 macOS Apple Silicon；其它系统/显卡的候选配置清单（均标记为未验证，欢迎 PR 补充已验证方案）见 **[docs/PLATFORMS.md](docs/PLATFORMS.md)**。

## 从源码运行

```bash
# 首次部署：安装依赖 → 创建 Python 环境 → 下载并校验模型 → 构建前端 → 启动服务
scripts/deploy.sh

# 日常启动 / 停止
scripts/start.sh
scripts/stop.sh
```

启动后打开 **<http://127.0.0.1:8788>**。默认端口：Splash `8090`、后端 + 生产前端 `8788`、Vite 开发 `5180`，
可用 `SPLASH_PORT`、`MIRU_PORT`、`VITE_PORT` 覆盖。

开发模式与更多部署细节见 **[docs/SETUP.md](docs/SETUP.md)**：

```bash
scripts/start.sh dev      # Vite http://127.0.0.1:5180（代理 /api 与 WebSocket 到 :8788）
scripts/status.sh         # 查看服务状态
```

## 角色模型

- 仓库内置 **4 个 VRoid 示例模型**：诗乃 / 维多 / 薇塔 / 薇薇，开箱即用（其中诗乃 / 维多 / 薇薇为 CC0，薇塔使用 VRoid 官方示例模型 `AvatarSample_A`，遵循 VRoid 示例模型条款、非 CC0，详见 [CREDITS](frontend/public/models/CREDITS.md)）。
- 也支持通过界面 **「导入 VRM 模型」** 加入任意 VRM 0.x / 1.0 模型（自动生成缩略图与布料档案）。
- **大肥鱼 / DeepSeek-chan（`deepseek-chan.vrm`）不随仓库分发**：它是社区二创模型，许可为
  **CC BY-NC-SA 4.0（仅限个人非商业使用）**。
  - 上游仓库与下载：<https://github.com/tegnike/deepseek-chan-vrm>
  - 直接下载：<https://github.com/tegnike/deepseek-chan-vrm/raw/main/DeepSeek-chan.vrm>
  - 详细导入步骤（含推荐填写信息）、VRM 导入通用要求、常见问题与署名要求见
    **[docs/VRM_MODELS.md](docs/VRM_MODELS.md)**。

## 文档索引

| 文档 | 内容 |
| --- | --- |
| [安装与启动](docs/SETUP.md) | 环境要求、一键部署、MIRU.app 构建、开发模式、状态检查 |
| [功能一览](docs/FEATURES.md) | 全部功能与交互细节 |
| [架构与数据流](docs/ARCHITECTURE.md) | 系统架构、目录结构、视觉对话、上下文与长期记忆 |
| [3D 角色与虚拟手](docs/AVATAR.md) | 渲染/动作协议、布料解算、手部追踪与推动、舞台快照与缩放 |
| [语音管线](docs/VOICE.md) | TTS / ASR 选型、流水线、热词与回声防护、插话打断 |
| [本地模型服务](docs/LOCAL_LLM.md) | Splash 与 Qwen4 启动、上下文窗口、模型下载 |
| [配置与接口](docs/CONFIGURATION.md) | 环境变量、REST API、WebSocket 事件 |
| [VRM 模型与导入](docs/VRM_MODELS.md) | 内置/可选模型、下载地址、导入步骤与排查 |
| [其它系统与显卡配置](docs/PLATFORMS.md) | Linux / Windows / NVIDIA / AMD / CPU 候选配置清单（**未验证**，欢迎 PR 补充已验证方案） |
| [测试与验证](docs/TESTING.md) | 单元测试、构建检查、端到端验证与已知未覆盖项 |
| [开发指南](docs/DEVELOPMENT.md) | 目录导览、常见改动入口、依赖与提交规范 |
| [已知限制与常见问题](docs/LIMITATIONS_AND_FAQ.md) | 边界说明、限制、FAQ |
| [内容与合规声明](docs/CONTENT_AND_COMPLIANCE.md) | 年龄限制、使用边界、隐私与许可说明 |
| [ASR 对比评测](docs/asr-benchmark.md) | Whisper vs Qwen3-ASR 实测结果 |

其他项目文件：[贡献指南](CONTRIBUTING.md) · [行为准则](CODE_OF_CONDUCT.md) · [安全策略](SECURITY.md) ·
[更新日志](CHANGELOG.md) · [第三方许可](THIRD_PARTY_NOTICES.md) · [角色资产署名](frontend/public/models/CREDITS.md) ·
[English README](README.en.md)

## 隐私与数据

- 对话、记忆、导入模型、道具与设置均保存在本机 `data/` 等目录；项目自身不包含遥测或云端上传代码。
- `.gitignore` 已忽略 `data/`、`logs/`、`models/`、`runtime/`、`MIRU.app/` 与大肥鱼相关文件；
  请勿将个人数据与未授权模型提交到 Git。
- 本应用默认仅监听 `127.0.0.1`，**没有账号与鉴权**；请勿直接暴露到公网。
- 部署脚本会访问外部模型镜像；浏览器端 MediaPipe 组件按其上游隐私声明可能发送 SDK 指标（不含画面），
  详见 [第三方许可声明](THIRD_PARTY_NOTICES.md)。

## 测试

```bash
cd frontend && npm run build && cd ..
.venv/bin/python -m unittest discover -s backend/tests -v
```

## 许可与致谢

- 本项目**源代码**以 **[MIT License](LICENSE)** 发布。
- 角色模型、字体、手部追踪/人脸检测组件、依赖库与运行时外部工具遵循各自许可，
  详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)、[licenses/](licenses/) 与
  [frontend/public/models/CREDITS.md](frontend/public/models/CREDITS.md)。
- 感谢 VRoid / madjin/vrm-samples、three.js、@pixiv/three-vrm、MediaPipe、WebXR Input Profiles、
  Qwen、MLX 以及其他开源社区项目。
