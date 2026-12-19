## 下载与安装（macOS Apple Silicon）

1. 下载 **`MIRU-{{VERSION}}-macOS-arm64.zip`**，解压后把 **`MIRU.app`** 拖入「应用程序」。
2. 首次打开如提示“无法验证开发者 / 已损坏”等（应用为 ad-hoc 签名、未经过 Apple 公证）：
   - 在「应用程序」中**右键 `MIRU.app` → 打开**；或
   - 在终端执行：`xattr -dr com.apple.quarantine /Applications/MIRU.app`
3. 打开 **MIRU · 镜语 控制台**，点击 **「一键启动」**：
   - 首次会自动部署：安装缺失的命令行依赖（需要已安装 [Homebrew](https://brew.sh)）→ 创建 Python 环境 → 下载语音模型（约 4 GB）与 Qwen4 本地大模型（约 40 GB，支持断点续传/校验）→ 启动服务；
   - 完成后会自动在浏览器打开 `http://127.0.0.1:8788`。
4. 应用内置后端、脚本和前端构建，无需手动运行任何脚本；运行数据保存在 `~/MIRU`，模型保存在 `~/MIRU/models` 与 `~/models/`。
5. 退出应用时默认停止全部本地服务（可在界面中取消勾选）。

## 系统要求

- Apple Silicon Mac（M 系列），macOS 14 及以上；推荐 64 GB 统一内存。
- 自动安装依赖时使用 Homebrew（<https://brew.sh>）。
- 浏览器建议使用新版 Chrome / Chromium（摄像头、麦克风与手部追踪）。

## 许可与内容提示

- 源代码以 MIT License 发布；内置 VRM 示例模型、字体、MediaPipe 等第三方组件遵循各自许可，详见应用内 `THIRD_PARTY_NOTICES.md` 与 `licenses/`。
- 本项目面向 18 岁及以上成年用户，详见 [内容与合规声明](https://github.com/Vinlic/MIRU/blob/main/docs/CONTENT_AND_COMPLIANCE.md)。

校验文件：下载同目录的 `.sha256` 后可用 `shasum -a 256 -c MIRU-{{VERSION}}-macOS-arm64.zip.sha256` 校验。
