# 参与贡献 / Contributing

感谢你愿意改进 MIRU（镜语）！无论是缺陷修复、文档完善、新功能还是问题反馈都很欢迎。
提交贡献前，请先阅读 [`docs/CONTENT_AND_COMPLIANCE.md`](docs/CONTENT_AND_COMPLIANCE.md)。

## 开始之前

- 本项目面向成年用户（18+）。请勿提交色情、暴力、违法内容，也不要提交任何真人个人数据。
- **不要提交以下内容**（均已在 `.gitignore` 中忽略，请保持在本地）：
  - `data/`（对话记忆、主人设定、角色改动、已导入模型/道具、音色克隆等）
  - `logs/`、`runtime/`、`models/`、`.venv/`、`frontend/node_modules/`、`frontend/dist/`
  - `MIRU.app/`、`model.glb`、`.env*`、`*.log`
  - 未内置的大肥鱼资产：`frontend/public/models/deepseek-chan.vrm`、`frontend/public/characters/dafeiyu.jpg`、
    `frontend/public/models/profiles/dafeiyu.json`
- **不使用 Git LFS**，二进制资源直接提交；新增二进制前请先确认体积合理且许可允许再分发。
- 提交的代码默认以 **MIT License** 授权；第三方资产须保留其原始许可与署名，并在
  [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)（必要时 [`licenses/`](licenses/)）中补充说明。
- 新增依赖请遵守最佳实践：锁定版本（`package-lock.json` / `backend/requirements.lock`），
  选用许可兼容（MIT / BSD / Apache-2.0 / ISC / OFL 等）的包，并更新许可清单
  （`licenses/frontend-dependencies.txt`、`licenses/backend-dependencies.txt`）与 `THIRD_PARTY_NOTICES.md`。

## 本地开发

环境要求与完整安装步骤见 [`docs/SETUP.md`](docs/SETUP.md)。

```bash
# 后端依赖（建议 Python 3.12 + uv）
uv venv .venv --python 3.12
uv pip install --python .venv/bin/python -r backend/requirements.txt

# 前端依赖
cd frontend && npm ci && cd ..

# 启动（开发模式：Vite :5180 代理到后端 :8788）
scripts/start.sh dev
```

日常修改：

- 前端改动由 Vite 热更新；
- 后端改动后执行 `scripts/stop.sh backend && scripts/start-backend.sh`；
- 本地模型文件（约 40 GB）由 `scripts/deploy.sh` 下载，普通前端/文档/单测改动不需要启动大模型。

## 提交前检查

请在提交 PR 前运行：

```bash
# 前端类型检查 + 生产构建
cd frontend && npm run build

# 后端单元测试（无需启动模型服务）
cd .. && .venv/bin/python -m unittest discover -s backend/tests -v
```

两类检查也会在 GitHub Actions（`.github/workflows/ci.yml`）中自动执行。

## 代码与文档约定

- **前端**：TypeScript + React 函数组件；样式集中在 `frontend/src/styles.css` 与组件内 className。
  3D 相关逻辑在 `frontend/src/avatar/`，视觉/音频工具在 `frontend/src/lib/`。
- **后端**：Python 3.12 + FastAPI；提示词、角色设定与工具定义在 `backend/app/`。
  新增解析/防护逻辑请配套在 `backend/tests/` 中添加单元测试。
- **文档**：用户文档放在 `docs/`，并在 `README.md` 的文档索引中登记；中文为主。
  截图放在 `docs/`，须为正常使用界面，**不得包含个人对话、隐私信息、真实摄像头画面或露骨内容**；
  优先使用默认内置角色与干净状态截图。
- 已验证其它系统/显卡方案：欢迎按 [docs/PLATFORMS.md](docs/PLATFORMS.md) 的模板提交 PR，并在 PR 中附硬件、驱动版本、启动命令与测试结果。
- 提交信息请使用清晰的祈使句摘要（中文或英文均可），一个 PR 聚焦一件事；
  大改动请先开 Issue 讨论方案。

## 开发范围提示

- 不要为了“让模型不乱说”而在系统提示词中引入与本项目内容声明相冲突的规则；
  角色身份与安全边界请优先通过提示词、视觉输入与工具协议解决。
- 手部/视觉/语音/3D 相关的调参说明分别见 [`docs/AVATAR.md`](docs/AVATAR.md) 与 [`docs/VOICE.md`](docs/VOICE.md)。

## 报告问题与安全漏洞

- 普通 Bug / 功能建议请使用仓库 Issue 模板。
- 安全漏洞请勿公开提交 Issue，按 [`SECURITY.md`](SECURITY.md) 私下报告。
- 所有参与者须遵守 [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)。
