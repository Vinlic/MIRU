# 更新日志 / Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 风格，版本号遵循语义化版本（SemVer）。

## [1.0.0] - 2026-12-19

首次开源发布。

### 新增

- 本地 3D 实时对话伙伴：React + Three.js / `@pixiv/three-vrm` 舞台，支持 VRM 0.x / 1.0。
- 本地对话模型（Splash + Qwen4 GGUF，支持视觉与深度思考）、本地 ASR（Qwen3-ASR / 可选 Whisper）、
  本地 TTS（Qwen3-TTS）与低延迟流式语音管线。
- 摄像头视觉、屏幕分享、持续主动观察（编号网格拼图 + 变化门控 + 回放）与上下文压缩/长期记忆。
- 3D 角色肢体驱动：表情、注视、头/躯干/手臂/腿骨骼、语义手势、全身动作与模型自定义关键帧动作。
- 运行时布料解算、衣物空心补偿、舞台道具与动画序列（`prop_control`）。
- 摄像头手部追踪（MediaPipe Hand Landmarker，Web Worker）驱动 WebXR generic-hand 虚拟双手，
  支持推动角色、鼠标左键模拟触摸与「你自己与虚拟手」第三视觉画面。
- 舞台画面缩放（滚轮 / 双指捏合 / 双击复位）与 3D 视角环绕坐标球。
- 角色设定编辑、主人个人设定、角色库导入 VRM（自动缩略图与布料区域分析）、音色克隆。
- 原生 macOS 控制台启动器源码（`scripts/launcher/`，由 `scripts/build-app.sh` 构建为 `MIRU.app`）。
- 开源配套：MIT License、第三方许可与依赖清单、内容与合规声明、VRM 模型下载与导入指南、
  Issue/PR 模板与 CI。

### 许可说明

- 仓库随附 4 个 CC0 VRoid 示例 VRM 模型；社区二创模型「大肥鱼 / DeepSeek-chan」
  （CC BY-NC-SA 4.0）不随仓库分发，仅提供官方下载地址与导入指南。
