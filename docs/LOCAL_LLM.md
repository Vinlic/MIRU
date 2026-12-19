# 本地模型服务（Splash / Qwen4）

`scripts/start-model.sh` 实际执行的命令（等价手动启动）：

```bash
splash serve \
  --model OpenUncensored/Qwen4-35B-A3B-Uncensored-GGUF \
  --model-dir "$HOME/models/Qwen4-35B-A3B-Uncensored-GGUF" \
  --draft-model "$HOME/models/Qwen4-35B-A3B-Dflash2" \
  --mmproj "$HOME/models/Qwen4-35B-A3B-Uncensored-GGUF/mmproj-Qwen4-35B-A3B-Uncensored-BF16.gguf" \
  --max-context 256K --port 8090 --host 127.0.0.1 \
  --offline --no-webui \
  --default-reasoning-effort "${SPLASH_REASONING:-${SPLASH_REASONING_EFFORT:-low}}"
```

- **视觉投影必须显式传 `--mmproj`**：只在 `--model-dir` 里放文件时 Splash 会以 text-only 模式启动；加上后 `/v1/models` 返回 `"vision": true`、`input_modalities: ["text","image","pdf"]`。
- **DFlash2 草稿模型**：Splash 默认会自动解析 `RadixArk/Qwen4-35B-A3B-Dflash2`；离线模式必须用 `--draft-model` 指向本地目录（或先在线下载到 HF 缓存）。没有草稿目录时脚本会警告并在不带 `--draft-model` 的情况下启动（部分 Splash 版本可能拒绝加载，请先准备好草稿）。
- **thinking / 推理默认开启，并支持界面逐请求开关**：Splash 不能再传 `--reasoning-effort`（它会强制所有请求使用同一 effort、屏蔽请求级开关），`scripts/start-model.sh` 改为传 `--default-reasoning-effort`（默认 `low`，来自 `SPLASH_REASONING_EFFORT` / `SPLASH_REASONING`），只影响没有显式指定 effort 的请求。后端每次请求都会显式携带 `reasoning_effort`：界面开关开启时为 `LLM_THINKING_EFFORT`（默认 `low`），关闭时为 `"none"`；同时带 `thinking_token_budget`（对话默认 512 token、主动观察 64 token，`-1` 表示不限）。实测开启后 `/v1/models` 返回 `reasoning: {thinks: true, efforts: ["low","high","xhigh"], default: "low"}`，流式响应先出现 `delta.reasoning_content` 再出现 `delta.content`；`low` 思考约 30–190 字、首字约 0.9–1.8 秒，速度很快，适合实时语音。想更深入可设 `LLM_THINKING_EFFORT=high`（或 `xhigh`）后重启后端；`SPLASH_REASONING=none` 仅改 Splash 的默认 effort（例如给其他本地客户端用），不影响界面开关。
- 当前采样参数在后端请求中设置：`temperature 0.75, top_p 0.85, top_k 20, presence_penalty 1.1`，`LLM_MAX_TOKENS=900`（包含思考与回答）、`AMBIENT_MAX_TOKENS=420`。
- 上下文窗口可在 MIRU.app 选择预设 **16K / 32K / 64K / 128K / 256K / 512K / 1M** 或直接输入自定义值（如 `768K`、`1024K`、`1048576`；K=1024、M=1,000,000，模型/Splash 上限为 1M / 1048576 tokens；不按本机当前 256K 限制选项），传入 `SPLASH_CTX` 与后端 `MIRU_CONTEXT_WINDOW`，重启服务后生效；后端压缩/硬上限阈值随所选窗口自动缩放（触发 50% / 保留 35% / 硬上限 80%，例如 `16K→8192/5734/13107`、`64K→32768/22937/52428`、`256K→131072/91750/209715`、`512K→262144/183500/419430`、`1M→500000/350000/800000`，也可用 `CONTEXT_*` 环境变量显式覆盖）；`/v1/models` 与 `/api/config` 会返回当前窗口。当前 Splash 运行在 256K（`context_length: 262144`）；本机内存较紧张（Splash 实测常驻约 25–32 GB；本机另有 8080 端口的 RWKV llama-server 占用约 15 GB）。也可在命令行用 `SPLASH_CTX=1M scripts/start-model.sh`（随后重启后端）或 `--idle-release` 让 Splash 在空闲时释放权重。Splash 自身有请求前缀缓存、int8 KV、DFlash2 投机解码与专家/词表按需读取；冷启动约 20–60 秒。
- Splash 自身有请求前缀缓存、int8 KV、DFlash2 投机解码与专家/词表按需读取；冷启动约 20–60 秒。

**本机实测：** 短文本 41 tokens 用时 0.60 s（约 66–73 tok/s，TTFT 85–315 ms）；带图请求（种子图 566×336，229 prompt tokens，73 tokens 回答）总耗时约 1.2 s。首次启动后若同时预热 TTS/ASR，可能会短暂变慢，属正常现象。

> 若你更换模型/端口，在 `backend/.env` 之外可直接用环境变量：`LLM_BASE_URL`、`LLM_MODEL`、`LLM_API_KEY`；后端会用 Splash 返回的模型 ID，默认值只是兜底。
