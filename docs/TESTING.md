# 测试与验证

## 自动化检查

仓库的 CI（[`.github/workflows/ci.yml`](../.github/workflows/ci.yml)）与本机开发使用同一组命令：

```bash
# 1. 前端类型检查 + 生产构建
cd frontend && npm run build && cd ..

# 2. 后端单元测试（无需启动 Splash / 模型服务）
.venv/bin/python -m unittest discover -s backend/tests -v

# 3. 服务状态（需要已启动本地服务）
scripts/status.sh
```

> 后端单元测试在 Linux CI 上只安装跨平台核心依赖即可运行（MLX / 本地模型相关包为惰性导入）；
> 在本机 Apple Silicon 上安装完整 `backend/requirements.txt` 后运行与真实推理环境一致。

## 测试覆盖概览

`backend/tests/` 下的单元测试覆盖：

| 测试文件 | 覆盖内容 |
| --- | --- |
| `test_avatar.py` | 控制标签解析、工具调用白名单与限幅、文本清理、旁白过滤 |
| `test_tools.py` | `avatar_control` / 道具动画工具的参数与执行、手指握持/双手 IK 字段、动作关键帧 |
| `test_turn_guard.py` | 流式输出守卫、脏输出检测/重试、提示词回声与观察草稿泄漏防护 |
| `test_thinking.py` | 深度思考开关、请求参数与默认值 |
| `test_ambient.py` | 主动观察提示词、变化门控指纹、网格拼图解析与逐格比较、`realtime` 规则 |
| `test_realtime.py` | 实时模式强制回复规则、会话默认值与开关 |
| `test_asr.py` | 热词构造、提示词回声过滤、语音活动检测与单独热词幻觉防护 |
| `test_tts.py` | 静音裁剪、停顿压缩、目标语速与 atempo 计算 |
| `test_voice_clones.py` | 音色克隆参考音频管理与校验 |
| `test_context.py` | token 估算、压缩切点、摘要合并、统计与失败回退 |
| `test_memory_store.py` | 按角色持久化记忆与恢复 |
| `test_owner.py` | 主人个人设定保存/清空/校验与提示词注入顺序 |
| `test_library.py` | VRM 导入上传、GLB/VRM 校验、去重、缩略图与删除 |
| `test_props.py` | 道具上传校验、场景状态、动画序列与工具解析 |

`npm run build` 会先执行 `tsc --noEmit` 再执行 Vite 生产构建，覆盖前端类型错误与资源打包问题。

## 本地端到端验证

端到端验证需要先启动完整服务（`scripts/deploy.sh` 或 `scripts/start.sh`），然后打开
<http://127.0.0.1:8788> 或使用无头浏览器脚本。没有可用的真实摄像头/麦克风时，可以在 Chrome 中：

- 使用 `--use-fake-device-for-media-stream` / `--use-file-for-fake-video-capture=xxx.y4m`
  注入合成摄像头画面（用于手部追踪、视觉对话与主动观察测试）；
- 使用 `--use-fake-ui-for-media-stream` 自动允许权限，并用合成麦克风音频测试 ASR/免提。

建议在每次涉及以下模块的改动后手动或自动确认：

1. **前端与角色渲染**：进入页 → 进入主界面 → 切换角色 → 呼吸/眨眼/视线/手势 → 拖拽坐标球与滚轮缩放/双击复位。
2. **视觉对话**：开启摄像头 / 屏幕分享 → 「让 TA 看看你」→ 附带画面的文字消息 → 拼接图标题与内容对应。
3. **手部互动与触摸**：开启「手部互动」确认追踪到 1–2 只手，虚拟手镜像与推动角色，鼠标左键按住出现 3D 手掌并触发推动；
   发送消息时包含「你自己与虚拟手」画面与 `stage_touch` 提示；无摄像头/屏幕时触摸后约 1 秒触发一次串行回复。
4. **语音链路**：手动录音 → ASR → LLM → TTS 播放；免提 VAD 断句；播放中插话打断。
5. **主动观察**：开启摄像头/屏幕后空闲等待主动回复，确认消息带「回放她看到的 N 帧」且可逐帧查看。
6. **角色库**：导入一个 VRM（可见进度四步）→ 切换角色 → 布料交互 → 删除角色并确认 `data/` 清理。

## 已知未覆盖项与说明

- **真实物理摄像头 / 麦克风**：仓库维护环境的自动化验证使用浏览器虚拟设备与合成音频，
  真实设备上的权限弹窗、光照、口音、回声与手感仍建议你首次使用时实测一次。
- **真实人声评测**：ASR 引擎对比见 [`asr-benchmark.md`](asr-benchmark.md)（基于公开测试集，在 Apple Silicon 上测得）。
- **模型输出**：对话与视觉理解结果具有随机性；单元测试只覆盖确定性解析与防护逻辑，
  不保证每次本地模型推理都得到相同文本。
- **平台**：自动化测试主要针对 macOS（Apple Silicon）与 Chromium；其他平台/浏览器未验证。
