# 开发指南

本文面向想修改代码的贡献者；安装、运行与配置见 [SETUP.md](SETUP.md) 与 [CONFIGURATION.md](CONFIGURATION.md)，
模块细节见各专题文档。

## 目录速览

- `backend/app/`：FastAPI 后端
  - `main.py`：REST / WebSocket 对话管线、打断、句级 TTS 流水线、工具调用分发
  - `llm.py`：Splash OpenAI 兼容流式客户端
  - `avatar.py` / `motion.py`：控制协议解析、白名单/限幅、动作关键帧规范化
  - `persona.py`：内置角色、人设/音色/语气预设、System Prompt、角色覆盖与导入角色
  - `library.py`：VRM 导入、校验、布料区域 VLM 分析、落盘与删除
  - `props.py`：道具库、场景状态与动画序列
  - `asr.py` / `tts.py`：本地语音识别与合成
  - `context.py` / `memory_store.py` / `owner.py`：上下文压缩、长期记忆、主人设定
  - `imaging.py`：图片校验与缩放（不落盘）
  - `sessions.py`：内存会话与连接状态
- `frontend/src/`：React + TypeScript 前端
  - `avatar/AvatarEngine.ts`：Three.js / three-vrm 渲染、姿态、弹簧骨骼、推动物理、视角环绕与缩放、舞台快照
  - `avatar/hands.ts`：WebXR generic-hand 虚拟双手与鼠标 3D 手掌
  - `avatar/clothSim.ts`、`clothProfile.ts`：运行时布料解算与导入时布料分析/缩略图
  - `lib/handWorker.ts`、`useHandTracking.ts`：MediaPipe Hand Landmarker（Web Worker）
  - `lib/sheetWorker.ts`、`contactSheet.ts`：主动观察网格拼图（Worker）
  - `lib/composite.ts`：摄像头/屏幕/舞台合帧
  - `App.tsx`：状态与各方言管线总调度
- `scripts/`：部署、启动、模型下载、启动器构建与源码
- `docs/`：文档与截图；`licenses/`：第三方许可原文与依赖清单

## 开发模式

```bash
scripts/start.sh dev        # Vite :5180 → /api + WebSocket 代理到后端 :8788
scripts/stop.sh backend && scripts/start-backend.sh   # 只重启后端
```

- 前端热更新；后端改动后重启 backend。
- 只改前端/文档/单测时无需下载或启动 Qwen4 权重；`scripts/start-backend.sh` 启动的后端会尝试连接本地 Splash，
  不可用时 LLM/视觉相关功能不可用，但静态页面与多数接口正常。
- **MediaPipe Worker 注意**：开发模式下 `frontend/vite.config.ts` 有一个小插件，把
  `frontend/public/hand/wasm/vision_wasm_internal.js` 以原始 JS 方式提供，Worker 内通过 fetch+eval 预加载，
  解决 module worker 没有 `importScripts` 的问题。修改相关路径时请同时测试 `npm run build` 后的生产构建。

## 常见改动入口

### 调整角色人设 / 提示词

- 内置角色与 System Prompt：`backend/app/persona.py`（`CHARACTERS`、`build_system_prompt` 等）。
- 用户可在界面覆盖内置角色设定，覆盖写入 `data/characters.json`（不入库）；修改默认设定不会清除本机覆盖。
- 视觉/舞台/触摸相关提示与身份说明：`backend/app/main.py` 中 `_prepare_user_turn`、`_build_ambient_messages`
  与 `AMBIENT_*` 规则。
- 修改后请同步检查 `backend/tests/test_*` 中与提示词相关的断言。

### 新增角色动作 / 工具

- 控制协议白名单与工具 schema：`backend/app/avatar.py`。
- 全身动作与关键帧规范化：`backend/app/motion.py`。
- 前端姿态/动作应用：`frontend/src/avatar/AvatarEngine.ts` 与 `poses.ts`。
- 道具工具：`backend/app/props.py` 与 `frontend/src/components/PropPanel.tsx`。

### 新增内置角色

推荐不改代码，使用界面「导入 VRM 模型」。若要作为内置角色随仓库分发，必须确认模型许可允许再分发：

1. 将模型放到 `frontend/public/models/<id>.vrm`，缩略图放到 `frontend/public/characters/<id>.jpg`；
2. 在 `backend/app/persona.py` 的 `CHARACTERS` 中登记（名字、音色、强调色、人设、模型与布料档案路径）；
3. 用导入流程或脚本生成 `frontend/public/models/profiles/<id>.json`；
4. 更新 `frontend/public/models/CREDITS.md` 与 `THIRD_PARTY_NOTICES.md`。

### 新增依赖

- 前端：`cd frontend && npm install <pkg>` 更新 `package-lock.json`；确认许可兼容。
- 后端：修改 `backend/requirements.txt`；在 Apple Silicon 环境下更新 `backend/requirements.lock`
  （`uv pip freeze --python .venv/bin/python > backend/requirements.lock`）。
- 重新生成 `licenses/frontend-dependencies.txt` / `licenses/backend-dependencies.txt`，并把新的许可原文放到
  `licenses/`，同步更新 `THIRD_PARTY_NOTICES.md`。

## 发布桌面应用

- 发布版应用使用 `scripts/build-app.sh --bundle` 构建（需要先 `cd frontend && npm ci && npm run build`），会把 `backend/`（不含 tests/缓存）、`scripts/`、`licenses/`、`frontend/dist/`、`LICENSE`、`THIRD_PARTY_NOTICES.md` 打包进 `MIRU.app/Contents/Resources/app`，并排除未内置的大肥鱼文件；用户数据与模型不打包。
- 发布版启动时会把上述运行时载荷释放到工作目录 `~/MIRU`（`MIRU_HOME` 可覆盖）并写入 `runtime/bundle_version`，再由界面调用 `deploy.sh`（带 `MIRU_BUNDLED_FRONTEND=1` 跳过前端构建）与启动脚本。
- 推送 `v*` 标签或手动运行 GitHub Actions `Release` workflow 会自动构建并发布 `MIRU-<版本>-macOS-arm64.zip`（ad-hoc 签名，未公证）与 `.sha256` 到 GitHub Releases；发布说明模板在 `.github/release-notes.md`。
- 修改启动器后请在本地验证：`scripts/build-app.sh --bundle`，复制 `MIRU.app` 到临时目录并在空工作目录（`MIRU_HOME=/tmp/...`）启动，确认自动释放与界面正常。

## 提交规范

- 提交前运行 [TESTING.md](TESTING.md) 中的前端构建与后端单测。
- 不要提交 `data/`、`logs/`、`runtime/`、模型权重、个人配置，或 `deepseek-chan.vrm` 及其衍生文件。
- 截图必须使用正常界面且不含个人信息（见 `CONTRIBUTING.md`）。
- PR 请填写模板中的检查清单；安全漏洞按 [SECURITY.md](../SECURITY.md) 私下报告。

## 修改文档与截图

- `README.md` 保持简洁，作为入口与索引；详细说明写入 `docs/` 对应主题文件。
- 新增文档请在 README 的文档索引中登记，并检查跨文档相对链接。
- 本仓库不使用 Git LFS，图片/模型等二进制文件直接提交；替换截图前请确认最终体积合理。
