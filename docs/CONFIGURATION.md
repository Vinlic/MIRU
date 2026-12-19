# 配置与接口

## 环境变量配置

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SPLASH_PORT` | `8090` | Splash 端口（脚本用） |
| `MIRU_PORT` | `8788` | 后端端口（脚本与 `config.py` 用） |
| `VITE_PORT` | `5180` | 开发服务器端口 |
| `QWEN4_MODEL_DIR` / `QWEN4_DRAFT_DIR` / `QWEN4_MMPROJ` | `~/models/...` | 视觉模型与草稿路径 |
| `QWEN4_MODEL_ID` | `OpenUncensored/Qwen4-35B-A3B-Uncensored-GGUF` | 传给 Splash 的 `--model` |
| `MIRU_CONTEXT_WINDOW` | 读取 `runtime/sp_context` | 后端使用的上下文窗口（tokens 或 `256K`）；未设置时由 `scripts/start-model.sh` 写入的 `runtime/sp_context` 自动推断；用于缩放 `CONTEXT_*` 默认压缩阈值并显示在 `/api/config` |
| `HF_ENDPOINT` | `https://hf-mirror.com` | 模型下载使用的 HF 镜像端点（`scripts/fetch_models.py` / `scripts/deploy.sh`）；也支持 `MIRU_FETCH_SOURCE=ms` 优先 ModelScope |
| `SPLASH_CTX` | `256K` | Splash 上下文窗口，最高到模型上限 `1048576` tokens（示例 `64K`、`256K`、`512K`、`1M`、`1024K`、`1048576`；K=1024、M=1,000,000，与 Splash `--max-context` 一致）；MIRU.app 选择会传给此项与 `MIRU_CONTEXT_WINDOW` |
| `LLM_BASE_URL` | `http://127.0.0.1:8090/v1` | Splash 的 OpenAI 兼容地址（含 `/v1`） |
| `LLM_MODEL` | `OpenUncensored/Qwen4-35B-A3B-Uncensored-GGUF` | 请求模型 ID |
| `LLM_MAX_TOKENS` / `LLM_TEMPERATURE` / `LLM_TOP_P` / `LLM_TOP_K` / `LLM_PRESENCE_PENALTY` | `900` / `0.75` / `0.85` / `20` / `1.1` | 采样参数（`LLM_MAX_TOKENS` 包含思考与回答 token） |
| `LLM_THINKING_DEFAULT` | `1` | 新建会话/首次使用默认开启深度思考；`0/false/off` 为默认关闭（界面仍可切换） |
| `LLM_THINKING_EFFORT` | `low` | 开启思考时的 `reasoning_effort`：`low` / `medium`(等价 high) / `high` / `xhigh` |
| `LLM_THINKING_BUDGET` | `512` | 对话思考 token 上限（`thinking_token_budget`）；`-1` 不限 |
| `AMBIENT_THINKING_BUDGET` | `64` | 主动观察判断的思考 token 上限，避免对多帧片段思考过久 |
| `TTS_MODEL_PATH` / `TTS_REPO_ID` | `models/tts-qwen3-1.7b-8bit` | 可换成 `0.6B` 或 `4bit` 本地目录 |
| `TTS_CLONE_MODEL_PATH` / `TTS_CLONE_REPO_ID` | `models/tts-qwen3-1.7b-base-8bit` / `mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit` | 克隆音色使用的 Qwen3-TTS Base 模型（按需懒加载；`python scripts/fetch_models.py tts_clone` 或界面一键下载） |
| `VOICE_CLONES_DIR` / `VOICE_CLONE_MAX_MB` | `data/voice-clones` / `20` | 克隆音色存储目录 / 参考音频上传大小上限 |
| `TTS_DEFAULT_VOICE` / `TTS_DEFAULT_STYLE` | `Serena` / `auto` | 默认音色与语气 |
| `TTS_TEMPERATURE` | `0.9` | 合成采样温度 |
| `TTS_TARGET_RATE` | `5.0` | 语速归一化目标（中文约 5 字/秒；英文按 ~2.4 词/秒）；温柔/慵懒/轻缓/迟疑类语气自动 ×0.9 |
| `TTS_SPEED` | `1.0` | 目标语速倍率（>1 更快，<1 更慢），参与语速归一化 |
| `TTS_PACING_NORMALIZE` | `1` | 是否启用停顿修剪 + atempo 语速归一化 + 慢句重试（`0` 关闭） |
| `TTS_MAX_TEMPO` / `TTS_SLOW_RETRY_FACTOR` | `1.75` / `1.45` | 单块最大加速倍率 / 超过目标时长多少倍时降温度重试一次 |
| `TTS_WARMUP` / `ASR_WARMUP` | `1` | 启动时后台预热 |
| `ASR_ENGINE` | `qwen3` | `qwen3`（默认，Qwen3-ASR）或 `whisper`（旧引擎回退） |
| `ASR_MODEL_PATH` / `ASR_REPO_ID` | `models/asr-qwen3-0.6b-8bit` / `mlx-community/Qwen3-ASR-0.6B-8bit` | Qwen3-ASR 本地路径与仓库；可切 1.7B（`models/asr-qwen3-1.7b-8bit`） |
| `ASR_HOTWORDS` | 空 | 追加中文热词（逗号/顿号分隔）；默认已内置角色名与常用词 |
| `ASR_SILENCE_RMS` | `0.0045` | 静音 RMS 门限（约 -47 dBFS），低于此值不送入模型 |
| `ASR_MIN_PEAK_RMS` / `ASR_MIN_ACTIVE_RATIO` | `0.012` / `0.08` | 静音前置门限：20ms 帧峰值 RMS 下限 / 活动帧占比下限（过滤短暂噪声尖峰） |
| `ASR_HALLUCINATION_MAX_RMS` / `ASR_HALLUCINATION_MIN_PEAK` / `ASR_HALLUCINATION_MIN_ACTIVE_RATIO` | `0.014` / `0.024` / `0.16` | 单独热词/角色名（如“大肥鱼”）误识别防护：音频活动证据低于阈值时丢弃该结果；清晰说话的短角色名与长句不受影响 |
| `WHISPER_MODEL_PATH` / `WHISPER_REPO_ID` | `models/asr-whisper-turbo` / `mlx-community/whisper-large-v3-turbo` | 仅 `ASR_ENGINE=whisper` 时使用 |
| `ASR_DEFAULT_LANGUAGE` | `zh` | 默认识别语言 |
| `MIRU_HOST` | `127.0.0.1` | 后端监听地址 |
| `MAX_IMAGE_EDGE` / `MAX_IMAGE_BYTES` / `MAX_AUDIO_BYTES` | `1280` / 8 MB / 25 MB | 上传限制（1280 用于保留屏幕分享/合成图的文字清晰度） |
| `HISTORY_MAX_MESSAGES` | `1000` | 历史消息硬上限（达到前会由 compaction 自动压缩；画面不进入历史） |
| `CONTEXT_COMPACTION_ENABLED` | `1` | 是否启用长对话自动压缩 / 长期记忆摘要（`0/false/off` 关闭，届时仅用硬上限兜底） |
| `CONTEXT_TRIGGER_TOKENS` | `12000`（选定窗口时为窗口 50%） | 历史 + 摘要估算 token 超过此值时触发压缩（本地启发式估算；`MIRU_CONTEXT_WINDOW` 生效时自动缩放，环境变量显式设置优先） |
| `CONTEXT_KEEP_RECENT_TOKENS` | `8000`（选定窗口时为窗口 35%） | 压缩时最近保留的原文 token 预算（切点在用户消息边界） |
| `CONTEXT_TRIGGER_MESSAGES` | `240` | 历史消息数超过此值也触发压缩（防止极短消息过多） |
| `CONTEXT_KEEP_RECENT_MESSAGES` | `160` | 压缩时最多保留的原文消息数 |
| `CONTEXT_SUMMARY_MAX_TOKENS` / `CONTEXT_SUMMARY_MAX_CHARS` | `700` / `4000` | 生成长期记忆摘要的最大输出 token / 保存时的字符上限 |
| `CONTEXT_HARD_LIMIT_TOKENS` | `42000`（选定窗口时为窗口 80%） | 关闭压缩或压缩失败时的兜底硬上限（超过则丢弃最旧轮次） |
| `AMBIENT_MAX_TOKENS` | `420` | 主动观察判断时允许模型输出的最大 token 数（含思考） |
| `AMBIENT_REALTIME_DEFAULT` | `0` | 新建会话默认实时模式；界面开关会同步并持久化当前会话设置 |
| `AMBIENT_COOLDOWN_SECONDS` | `0` | 可选的最短主动发言间隔（秒）；默认关闭，节奏由串行循环控制；设为 >0 时冷却期内直接跳过且不调用模型 |
| `AMBIENT_CHANGE_THRESHOLD` | `0.026` | 画面变化门限（16×16 RGB 指纹的 `mean + 0.4×P95 + 0.4×P99 + 0.2×P99.6`，0–1；高分位数项放大局部小动作）；低于此值视为没有变化。想更敏感可调到 `0.020`，想更安静可调大到 `0.04+` |
| `AMBIENT_HEARTBEAT_SECONDS` | `60` | 画面一直不变时，每隔多久允许模型重新考虑一次（可保持 `<silent/>`） |
| `AMBIENT_MAX_FRAMES` | `16` | 后端单次观察最多接收/解析的帧数（拼图模式下前端最多发送 2 张拼图，每张最多 16 格；前端抽样常量 `AMBIENT_MIN_BATCH_FRAMES=5`、`AMBIENT_BATCH_MAX_FRAMES=16`、`AMBIENT_PENDING_MAX_FRAMES=48`、`AMBIENT_CAM_EDGE=640`、`AMBIENT_SCREEN_EDGE=768`、`AMBIENT_SNAP_THRESHOLD=0.025` 均在 `frontend/src/App.tsx` 顶部；>8 帧的拼图每格宽度在 `frontend/src/lib/contactSheet.ts` 里按 √(8/N) 自适应缩放） |
| `SPLASH_REASONING_EFFORT` | `low` | 开启思考时 Splash `--default-reasoning-effort` 的默认 effort（应与 `LLM_THINKING_EFFORT` 一致，请求会显式传值） |
| `SPLASH_REASONING` | 跟随上面 | 覆盖 Splash `--default-reasoning-effort`（`none`/`low`/`high`/`xhigh`...）；只影响未带 effort 的请求，界面开关始终有效 |

采样与提示词相关的核心文件：`backend/app/persona.py`（人设/语气指令/系统提示）、`frontend/src/avatar/poses.ts`（手势预设）、`frontend/src/styles.css`（主题配色）。

---

## 接口速查

### REST

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/config` | 角色、音色、语气、可用情绪/手势、限制 |
| `GET` | `/api/health` | LLM / TTS / ASR 状态（`?force=true` 跳过 2.5 s 缓存） |
| `POST` | `/api/sessions` | 新建会话 `{character?, voice?, style?, tts_enabled?, vision?, asr_language?}` |
| `PATCH` | `/api/sessions/{id}` | 更新音色/语气/开关等 |
| `POST` | `/api/sessions/{id}/reset` | 清空历史 |
| `PUT` | `/api/characters/{id}` | 修改角色设定：`name/latin/tagline/bio/persona/default_voice/accent`（校验长度、音色白名单、`#RRGGBB`），写入 `data/characters.json`，返回 `{character, config}` |
| `DELETE` | `/api/characters/{id}` | 内置角色：恢复默认设定并删除对应覆盖；导入角色：从角色库删除（一并删除模型/缩略图/布料档案；若有已连接会话正在使用该角色则返回 409） |
| `POST` | `/api/characters/import/upload` | `multipart/form-data`: `file`（`.vrm`，默认上限 300 MB，`IMPORT_MAX_MB` 可调）→ 校验 GLB/VRM 扩展、SHA-256 去重，返回 `{upload_id, filename, size, sha256, vrm_version}` |
| `POST` | `/api/characters/import/{upload_id}/analyze` | `{model_name, candidates, images}` → 本地视觉模型（`reasoning_effort=none`）判定布料部件，返回 `{verdicts, elapsed_ms}`；模型不可用返回 502（前端退回启发式） |
| `POST` | `/api/characters/import/{upload_id}/commit` | `{name, latin, tagline, bio, persona, default_voice, accent, profile, thumbnail}` → 落盘模型/缩略图/布料档案并登记角色，返回 `{character, profile, config}` |
| `GET` / `PUT` | `/api/owner` | 查看 / 保存主人个人设定（`name` 最多 24 字、`profile` 最多 3000 字），持久化到 `data/owner.json` |
| `PUT` | `/api/sessions/{id}/memory` | 手动修改 / 清空该会话的长期记忆摘要（≤4000 字；摘要为空时同时重置压缩计数；会同步写入该角色的 `data/memories/<character_id>.json`），返回最新 `session`（设置界面已不提供编辑入口） |
| `POST` | `/api/asr` | `multipart/form-data`: `file`（wav/webm/ogg/mp4…）、`language`、`hint`（当前角色名，用于热词偏置）→ `{text, language, duration, elapsed_ms, rtf, engine}`（静音片段返回 `text:""` 与 `silence:true`） |
| `POST` | `/api/tts` | `{text, voice?, style?, emotion?, instruct?}` → `audio/wav`（响应头 `X-TTS-Elapsed-Ms`、`X-TTS-Duration`） |
| `POST` | `/api/voices/clones` | `multipart/form-data`: `file`（参考音频 wav/mp3/m4a/webm/ogg/flac…，默认上限 20 MB）、`name`（≤16 字）、`text`（音频文字，≤400 字；留空时自动用本地 ASR 转写）、`language`（默认 `auto`）→ 归一化为 24 kHz 单声道、去静音后校验 2~30 秒，保存到 `data/voice-clones/<id>/`，返回 `{clone, config}` |
| `DELETE` | `/api/voices/clones/{id}` | 删除克隆音色（含参考音频与文字）；使用该音色的会话与角色默认音色自动回退，返回 `{config}` |
| `GET` / `POST` | `/api/voices/clone-model` / `/api/voices/clone-model/install` | 查询克隆模型（Qwen3-TTS Base）是否已安装 / 下载状态与进度；POST 触发后台下载（`scripts/fetch_models.py tts_clone`） |

### WebSocket `/api/ws/{session_id}`

客户端 → 服务端：

- `{type:"chat", text, image?, speak?, thinking?, stage_touch?}` — 普通消息；`image` 为 JPEG/PNG data URL（最多 3 格带标题栏的合成图或单图）；`thinking` 可选（不传则用会话设置）；`stage_touch` 可选（`"hands"` 或 `"mouse"`），表示本轮画面包含「你自己与虚拟手」且用户正在通过摄像头虚拟手或鼠标触碰角色，后端据此在当轮提示词末尾追加「用户正在通过摄像头/鼠标触碰你」的说明；`look` 同样支持 `stage_touch`
- `{type:"look", image, speak?, thinking?}` — “让 TA 看看你”（`image` 为摄像头 / 屏幕单图，或两者左右拼接的合成图）
- `{type:"greet", speak?, thinking?}` — 开场问候
- `{type:"interrupt"}` — 打断当前回答
- `{type:"ambient", images:[1~2 张网格拼图], count:5~16, grid:{cols,rows,header_px:34}, sources:["camera","screen"]?, interval_ms, segment_ms, segment_id, seq, realtime?}` — 空闲时把缓冲中选出的帧按来源拼成带烧入编号（#1..#N）的网格拼图提交（仍兼容旧 `images:[多张散帧]` / `image` 字段：无 `grid`/`sources` 时走旧的逐帧指纹逻辑）；`realtime: true` 时跳过画面变化门控/冷却并强制模型回复（超时或未传时用会话的 `realtime` 设置）。后端忙时回 `ambient_skip/busy`；非实时模式下整批画面未变化回 `unchanged`（带 `frames`/`diff`），不调用模型
- `{type:"cancel_ambient", ambient_seq}` — 用户开始说话/输入时取消尚在判断中的观察请求（若她已开口则走 `chat` / `interrupt` 正常打断）
- `{type:"update", voice?, style?, tts_enabled?, vision?, thinking?, realtime?, asr_language?}`（`thinking`/`realtime` 也可通过 `PATCH /api/sessions/{id}` 或 `POST /api/sessions` 修改/指定）
- `{type:"ping"}`
- `{type:"cloth_reset", parts:[{key,label,role,fabric,integrity}]}` — 角色模型/布料层（重新）初始化时上报全部布料部件（初始完整度 1），后端清空并重建该会话的衣物完整度与待送达撕裂事件
- `{type:"cloth_torn", events:[{key,label,role,fabric,integrity}]}` — 某个布料部件被撕碎后上报新的完整度（0~1，按剩余三角形占比）；后端对比该部件上一次完整度，计算降低的百分点并入队，供后续回复的上下文使用

服务端 → 客户端（均带 `turn_id`，旧轮次事件可据此丢弃）：

- `hello` / `session` / `vision`（本轮附带图片的元数据）
- `status`: `{phase:"thinking"|"streaming"|"speaking"|"idle", thinking?: boolean, ttft_ms?, tts_first_ms?}`（`thinking` 阶段会标明本轮是否开启思考）
- `reasoning`: `{text}` — 开启思考时逐段推送模型的 `reasoning_content`（仅普通对话轮次；前端实时显示在「思考中」气泡里）
- `delta`: `{text}` — 逐 token 显示文本（已剥离标签）
- `avatar`: `{controls, merged, seq}` — 本轮控制标签；`merged` 是本轮至今的合并姿态
- `audio`: `{seq, mime:"audio/wav", data:base64, text, voice, duration, elapsed_ms}` — 逐句音频
- `tts_error`: `{message}` — 语音合成失败（对话仍会继续显示文字）
- `done`: `{message:{id, role:"assistant", text, controls, reasoning?, thinking?}, metrics:{ttft_ms, llm_ms, tts_first_ms, audio_chunks, chars, chars_per_s, has_image, reasoning_chars}}`（主动观察的 `done.message.reasoning` 同样携带思考内容）
- `ambient_skip`: `{ambient_seq, reason:"silent"|"cooldown"|"unchanged"|"busy"|"cancelled"|"error", turn_id?, next_in?, diff?}` — 她选择不出声，或该帧被门控/忙碌跳过
- 主动开口时复用 `status(thinking/streaming/speaking, ambient:true)`、`avatar`、`delta`、`audio`、`done` 事件；`done.message.ambient=true`，前端在消息上方显示「她主动看了看周围」标记。若请求开始时已有其他轮次在执行，直接回 `ambient_skip/busy`，保证任何时刻只有一个推理任务。
- `error`: `{message}`；`interrupted`: `{was_active}`；`pong`
