# VRM 角色模型：内置模型、下载与导入指南

MIRU 使用标准的 `.vrm`（VRM 0.x / VRM 1.0）角色模型，渲染由 `three.js + @pixiv/three-vrm` 完成。
角色模型文件全部保存在本机，不会上传到任何服务器。

## 1. 随仓库内置的角色（4 个）

以下 4 个 VRoid 示例模型随仓库分发，开箱即用：

| 角色 | 文件 | 许可 / 说明 |
| --- | --- | --- |
| 诗乃 / Shino | `frontend/public/models/shino.vrm` | CC0 1.0，VRM 0.x |
| 维多 / Victoria | `frontend/public/models/victoria.vrm` | CC0 1.0，VRM 0.x |
| 薇塔 / Vita | `frontend/public/models/avatar_sample_a.vrm` | VRoid 官方示例模型 **AvatarSample_A**（VRM 0.x；遵循 VRoid 示例模型条款，**非 CC0**，可免费商用/修改/再分发、无需署名） |
| 薇薇 / Vivi | `frontend/public/models/vivi.vrm` | CC0 1.0，VRM 0.x |

如果 3 个 CC0 模型文件丢失，可以运行 `python3 scripts/fetch_avatars.py` 重新下载；
`avatar_sample_a.vrm` 随仓库直接提供，不在该脚本的下载列表中。
完整来源与许可信息见 [`frontend/public/models/CREDITS.md`](../frontend/public/models/CREDITS.md)。

## 2. 未内置模型：大肥鱼 / DeepSeek-chan

「大肥鱼」（社区也称 DeepSeek-chan / 鲸鱼娘）是一个社区二创蓝鲸拟人 VRM 1.0 模型，
**不随本仓库分发**，原因如下：

- 上游采用 **CC BY-NC-SA 4.0**（署名 - 非商业性使用 - 相同方式共享）许可，禁止商业使用；
- 它是基于角色「溟月」的非官方同人作品，与 DeepSeek 官方无关；
- 仓库只内置可再分发的示例资产（3 个 CC0 模型 + VRoid 官方示例模型 AvatarSample_A，均允许再分发）。

### 下载地址

- 上游仓库：<https://github.com/tegnike/deepseek-chan-vrm>
- 直接下载文件：<https://github.com/tegnike/deepseek-chan-vrm/raw/main/DeepSeek-chan.vrm>

下载前请阅读上游仓库的许可说明。该模型仅限个人非商业用途；如你再分发或发布修改版，
必须保留署名（原创角色「溟月」by 上善无形 / 女仆装设计 by ZipZipPipe / 3D 模型 by ニケ）、
注明修改，并以 CC BY-NC-SA 4.0 相同许可共享。

### 在 MIRU 中导入大肥鱼（推荐流程）

1. 启动 MIRU 并打开 <http://127.0.0.1:8788>。
2. 在角色选择器底部点击 **「导入 VRM 模型」**。
3. 选择刚下载的 `DeepSeek-chan.vrm`。
4. 填写角色信息（可按喜好调整）：
   - **名字**：`大肥鱼`
   - **英文名**：`Dafeiyu`
   - **一句话标签**：例如 `蓝鲸拟人 · 摸鱼干饭`
   - **简介**：例如 `蓝色渐变长发、鲸鳍耳与鲸尾，穿深蓝白女仆装的蓝鲸拟人少女。`
   - **默认音色**：`Vivian`
   - **强调色**：`#7fc4ff`
   - **人设 Prompt**：可留空使用默认人设；也可以自行写一段性格设定
     （例如贪吃、爱把 Token 叫“白饭”、被叫“大肥鱼”会炸毛的傲娇鲸鱼娘）。
     如需参考，本仓库源码 `backend/app/persona.py` 中保留了一份未启用的「大肥鱼」内置设定文本，
     导入时可按需复制其中的性格描述作为起点。
5. 点击 **「开始导入」**，等待四步进度完成：
   1. **上传并校验 VRM 文件**：检查 GLB 文件头与 `VRM` / `VRMC_vrm` 扩展，SHA-256 去重；
   2. **解析模型与服装候选**：在浏览器里渲染角色卡缩略图和服装候选部件；
   3. **识别布料区域**：交给本地 Qwen4 视觉模型判定每个部件（裙子、上衣、飘带等）是否参与布料模拟；
      模型不可用时自动退回命名/几何启发式，不阻塞导入；
   4. **写入角色库**：模型、缩略图、布料档案保存到本机 `data/` 目录。
6. 导入完成后角色卡片带「已导入」标记，可像内置角色一样切换、编辑设定或删除。
   导入后不要手动移动/重命名 `data/` 中已导入的本机文件；删除角色会一并清理
   `data/models/`、`data/cloth-profiles/` 等目录中对应文件。

> 导入大肥鱼不会自动启用仓库里未启用的同名内置角色条目；按上述 UI 流程导入即可。
> 若模型文件、生成缩略图和布料档案恰好同时放在 `frontend/public/models/deepseek-chan.vrm`、
> `frontend/public/characters/dafeiyu.jpg`、`frontend/public/models/profiles/dafeiyu.json`，
> 后端启动时也会自动将其注册为内置角色（仅供本地开发使用，这三个路径已在 `.gitignore` 中忽略）。

## 3. 导入任意 VRM 模型

任何符合以下条件的本地 VRM 模型都可以通过相同的「导入 VRM 模型」流程加入：

| 项目 | 要求 |
| --- | --- |
| 格式 | 扩展名为 `.vrm` 的 glTF 2.0 二进制（GLB），带 `VRM`（0.x）或 `VRMC_vrm`（1.0）扩展 |
| 版本 | VRM 0.x 与 VRM 1.0 均支持 |
| 大小 | 默认上限 300 MB（后端环境变量 `IMPORT_MAX_MB` 可调） |
| 去重 | 按文件 SHA-256 去重，相同模型不能重复导入 |
| 原文件 | 只读取上传副本，不会修改你的原始 VRM 文件 |
| 存储位置 | `data/models/<id>.vrm`、`data/models/<id>.jpg`、`data/custom-characters.json`、`data/cloth-profiles/<id>.json`（全部仅本机） |
| 删除 | 在角色选择器里删除已导入角色，会同时删除模型、缩略图与布料档案（正在对话中的角色需先切换走） |

### 导入后会发生什么

- **角色卡与外观**：自动渲染 640×692 角色卡缩略图；采用与舞台相同的取景归一化逻辑。
- **布料区域分析**：对服装候选部件做分类，结果保存在 `data/cloth-profiles/<id>.json`。
  如果自动识别把某个部件分错（例如把披风当成普通饰品），可以手动编辑该 JSON 里的
  `role` / `cloth` / `fabric` 字段后刷新页面。没有档案或顶点数不匹配时会自动跳过布料模拟，
  仍可正常对话与显示模型。
- **动作与表情**：取决于模型是否包含 VRM 标准表情/骨骼；手势动作通过旋转标准骨骼与表情实现。
- **许可提醒**：请只导入你有权使用的模型，并遵守模型内嵌的 VRM Meta 许可（例如 CC BY-NC-SA
  模型不得商用；再分发时保留署名）。MIRU 不会替你判断第三方模型的授权范围。

### 常见问题

- **提示“这个 GLB 不是 VRM 模型”**：文件是普通 glTF/GLB 或已损坏，需使用带 VRM 扩展的 `.vrm`。
- **提示“模型文件太大”**：超过默认 300 MB；请换更精简的模型，或启动后端前设置 `IMPORT_MAX_MB=500`。
- **提示“这个模型已经导入过了”**：同一文件（SHA-256 相同）已在角色库中，直接切换角色即可。
- **布料乱飘或贴身衣物被顶起**：编辑 `data/cloth-profiles/<id>.json` 调整部件 `role`/`cloth`/`fabric`，
  或把该部件 `cloth` 设为 `false`；详见 [AVATAR.md](AVATAR.md) 的布料说明。
- **导入失败且提示需要视觉模型**：布料识别依赖本地 Qwen4 视觉模型；模型不可用时会自动走启发式回退，
  若上传/解析阶段失败请检查后端日志。
