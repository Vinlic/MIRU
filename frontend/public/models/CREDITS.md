# VRM 角色资产来源与许可 / Credits

仓库 `frontend/public/models/` 下随项目分发 **4 个 CC0** VRM 角色模型，来自公开的 VRoid 示例模型仓库
[`madjin/vrm-samples`](https://github.com/madjin/vrm-samples)（`vroid/beta/`）。

> **大肥鱼 / DeepSeek-chan（`deepseek-chan.vrm`）不随本仓库分发。** 该模型是社区二创作品，
> 许可为 **CC BY-NC-SA 4.0**（禁止商业使用），因此不纳入仓库与自动下载脚本。
> 下载地址、署名信息与导入方法见 [`docs/VRM_MODELS.md`](../../../docs/VRM_MODELS.md)。

## 随项目分发的 4 个 CC0 VRoid 示例模型

可由 `scripts/fetch_avatars.py` 重新下载：

| 本地文件 | 角色 | 上游文件 | 内嵌 VRM Meta 许可 |
| --- | --- | --- | --- |
| `shino.vrm` | 千駄ヶ谷 詩乃 / Sendagaya Shino | `vroid/beta/Sendagaya_Shino.vrm` | `licenseName: CC0`，`allowedUserName: Everyone`，允许商用/修改/再分发 |
| `victoria.vrm` | Victoria Rubin / 维多 | `vroid/beta/Victoria_Rubin.vrm` | 同上（CC0） |
| `vita.vrm` | Vita / 薇塔 | `vroid/beta/Vita.vrm` | 同上（CC0） |
| `vivi.vrm` | Vivi / 薇薇 | `vroid/beta/Vivi.vrm` | 同上（CC0） |

许可说明参考：

- VRoid Studio 示例模型使用条款：<https://vroid.pixiv.help/hc/en-us/articles/4402614652569>
- CC0 1.0 Universal：<https://creativecommons.org/publicdomain/zero/1.0/>
- 每个文件的实际许可字段以 VRM 内嵌 `meta` 为准（以上 4 个文件均为 CC0）。

`frontend/public/models/profiles/*.json` 是这 4 个内置角色在本项目中生成的布料区域分析档案，
跟随项目以 MIT License 分发（模型本身仍为 CC0）。

## 可选、不随项目分发的模型：大肥鱼（DeepSeek-chan）

| 项目 | 信息（取自上游文件内嵌 VRM Meta） |
| --- | --- |
| 上游仓库 | <https://github.com/tegnike/deepseek-chan-vrm> |
| 文件名 | `DeepSeek-chan.vrm`（VRM 1.0） |
| 原创角色 | 溟月（Mingyue）by 上善无形 — <https://www.bilibili.com/opus/1231977657712771073> |
| 女仆装设计 | ZipZipPipe — <https://t.bilibili.com/1231980045693616162> |
| 3D 模型 | ニケ（`authors: ["ニケ"]`，VRM Add-on for Blender v4.10.2 生成） |
| 许可 | **CC BY-NC-SA 4.0**（署名-非商业性使用-相同方式共享）<https://creativecommons.org/licenses/by-nc-sa/4.0/> |
| 版权信息 | `Original character 溟月 (Mingyue) by 上善无形 / Maid design by ZipZipPipe / 3D model by ニケ / Licensed under CC BY-NC-SA 4.0` |

- 该模型仅限**个人非商业**使用；如再分发或发布修改后的衍生作品，必须保留以上署名、注明修改，
  并以相同的 CC BY-NC-SA 4.0 许可共享。本仓库不包含该模型文件，也不包含其缩略图或布料档案。
- 「大肥鱼」/「鲸鱼娘」是网络社区对 DeepSeek-chan 的民间二创称呼，**并非 DeepSeek 官方角色**；
  本项目与 DeepSeek 官方及模型作者无关联或背书关系。
- `frontend/public/characters/*.jpg` 是用本项目前端渲染上述角色后截取的缩略图，仅供角色选择界面使用；
  其中 4 张对应 CC0 模型（沿用 CC0）。仓库不包含 `dafeiyu.jpg`。

角色性格设定、中文名（诗乃 / 维多 / 薇塔 / 薇薇 / 大肥鱼）为本项目原创整理内容，
与上游模型作者无关。

## 人脸检测（注视跟随）

- 通过 npm 包 `momo-ultra-light-fast-generic-face-detector@0.1.0` 在构建时打包
  `ultraface-wasm.wasm`（约 1.79 MB）与 UltraFace slim-320 NCNN 模型（`slim_320.param` / `slim_320.bin`，
  约 1.03 MB）。
  - Ultra-Light-Fast-Generic-Face-Detector-1MB（Copyright (c) 2019 linzai，MIT License）：
    <https://github.com/Linzaer/Ultra-Light-Fast-Generic-Face-Detector-1MB>
  - Tencent/ncnn WebAssembly 运行时（BSD 3-Clause）：<https://github.com/Tencent/ncnn>
  - 完整第三方许可文本见仓库 [`licenses/`](../../../licenses/) 目录与 npm 包自带的
    `THIRD_PARTY_NOTICES.md`。
- 仅在本机浏览器内用于定位用户面部位置、驱动角色视线跟随，画面不会离开本机。
