---
name: illustrated-article
description: 深度图文长文创作与多端分发技能：用 kind="script"（Markdown + embeddedMedia 会话配图绑定与 frame-media://<slotKey> 锚点）编写带AI插图或沙盒离线架构图/数据图的深度文章，支持直推微信公众号草稿箱（内联白名单 HTML），以及导出高清内嵌配图 .docx / Markdown 预填知乎专栏、企鹅号与百度文库。
---

# 深度图文长文（Illustrated Article）创作技能

当用户希望撰写**微信公众号深度长文、知乎专栏文章、企鹅号图文、百度文库专业文档**或跨平台技术/商业/科普图文主稿（含穿插本会话生成、上传或沙盒绘制的多张配图）时，启用本技能。

## 1. 深度长文统一交付模型（`kind: "script"` + `embeddedMedia`）

Frame 不另建割裂的文档草稿类型，统一复用 `deliver_artifacts` 交付 `kind: "script"`（`content.format: "markdown"`），通过结构化 `embeddedMedia` 绑定会话内真实图片并在正文中精确定位：

1. **配图槽位绑定（`content.embeddedMedia`）**：
   - 每张需要嵌入文章的会话图片登记一条记录（`slotKey` 仅限 `1..64` 位字母、数字、下划线或连字符 `^[A-Za-z0-9_-]+$`，单篇最多 `64` 张）：
     ```json
     {
       "slotKey": "fig_arch",
       "artifactId": "<图片 artifactId>",
       "revisionId": "<图片 revisionId>",
       "blobId": "<图片 blobId>",
       "mimeType": "image/png",
       "width": 1600,
       "height": 900,
       "caption": "图 1：多模态创作与跨平台分发架构总览"
     }
     ```
   - **严禁伪造不存在的 `artifactId` / `blobId`**：只可绑定当前会话已上传、已从作品库/免费素材库引入、已由图片提案生成，或已由 `code_project` 渲染产出的真实图片修订。
2. **正文插图语法（`frame-media://<slotKey>`）**：
   - 在 `content.text`（或分段 `content.sections[i].text`）的对应位置独立成段写入：
     ```markdown
     ![图 1：多模态创作与跨平台分发架构总览](frame-media://fig_arch)
     ```
   - 正文中出现的每一个 `frame-media://<slotKey>` 都**必须**在 `embeddedMedia` 中有同名 `slotKey` 条目；首张配图（或专门命名为 `cover` 的 `16:9` / `2.35:1` 横图）同时可作为公众号头条封面与专栏题图。

## 2. 两种配图生产路径（按内容题材选型）

### 路径 A：AI 场景插画 / 题图封面 / 免费版权实拍图
- **通用商业/自然氛围配图**：先检索复用本会话已有图片，或调用 `search_materials` + `import_material` 采用免费版权高清大图（`¥0.00`）。
- **定制主题封面与概念插画**：通过 `prepare_production` 提交 `kind: "image"` 提案（公众号封面与技术长文插图优先 `aspectRatio: "16:9"`），待用户确认产出后再交付绑定了真实图片修订的完整图文稿（也可先交付纯文字初稿请用户审定大纲与论点，再补齐配图升版修订）。

### 路径 B：零提案费禁网沙盒高精度信息图 / 架构图 / 数据对比卡（`code_project`）
- 技术架构图、流程对比图、参数排行榜或精细中文排版封面，无需走付费生图模型：
  1. 在隔离创作沙盒（`frame-creative`）内用预装 `python3-pil`（Pillow）+ 预装中文字体 `/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc` / `NotoSansCJK-Regular.ttc`（或离线 SVG + `chromium --headless`）生成高分辨率 PNG（推荐 `1600×900` 或 `1600×1000`）；
  2. 调用 `publish_project` 封存绘图脚本（切勿把输出文件本身封入 `files`）；
  3. 调用免费本地 `render_project`（`assembly: "code_project"`, `expectedMediaKind: "image"`, `format: "png"`）产出会话图片修订，再绑定进长文 `embeddedMedia`。

## 3. 各目标平台排版与字数硬规范

撰写正文与分平台元数据前，主动贴合国内四大深度图文/文档平台的真实规则：

1. **微信公众号（`wechat_mp`，服务端官方 `draft/add` 草稿箱直推）**：
   - **标题**：`1..32` 字（严禁超 32 字，否则微信接口拒收）；**摘要（`digest`）**：`≤ 120` 字（提炼核心结论，不留空泛套话）；**可见正文**：`< 20,000` 字。
   - **外链自动净化意识**：个人公众号图文不支持外发非 `https://mp.weixin.qq.com/` 外部网页超链接（服务端转换微信白名单内联样式 HTML 时会自动将外部 `[文字](https://...)` 安全降级为纯文本）。因此正文中**切勿写“点击这里查看”之类依赖超链接跳转的锚文本**，如需给出开源仓库或参考来源，直接在正文或文末参考资料中写出清晰标题与可读文本地址。
   - **排版克制**：善用 `##` 二级标题、`###` 三级标题、`>` 核心观点金句引用、管道对比表格 `| 列1 | 列2 |` 与围栏代码块（带语言标记），导出引擎会自动渲染为雅致现代行内样式排版。
2. **知乎专栏（`zhihu`，高清内嵌图片 `.docx` 一键导入预填）**：
   - **标题**：`1..100` 字；话题标签 `0..5` 个。
   - 知乎编辑器原生「文档导入」直接解析 Frame 生成的 OpenXML `.docx`（保留各级标题大纲、原生表格、代码块及高清等比缩放内嵌配图），无需用户手动一张张重传图片。
3. **百度文库（`baidu_wenku`，标准 `.docx` 专业文档上传预填）**：
   - **标题**：`2..50` 字；简介 `≤ 500` 字。适合结构严谨的调研报告、SOP 手册、技术白皮书与复习讲义，建议在开篇包含清晰的背景摘要与章节层次。
4. **企鹅号图文（`penguin`，原生 Markdown 编辑器预填）**：
   - **标题**：`6..30` 字（注意不少于 6 字！）；摘要 `≤ 300` 字。支持直接导入规整 Markdown 正文。

## 4. 审阅交付与多平台分发闭环

- 调用 `deliver_artifacts` 时，将图文主稿挂载到当前作品的 `reviewGroups` 内容组（`item.role: "content"`，`purpose: "production"` 或 `"draft"`），保持版本链清晰可回溯。
- 交付后简要说明文章章节结构、已绑定的配图槽位数量及适投平台；引导用户在工作台审阅面板直接预览图文排版、按需下载 `.docx` / 微信内联 HTML / `.md`，或点击 **「多平台分发」** 一键直推微信公众号草稿箱并预填知乎专栏、企鹅号与百度文库。
