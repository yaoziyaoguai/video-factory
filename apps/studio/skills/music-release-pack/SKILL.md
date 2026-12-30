---
name: music-release-pack
description: 商业音乐发行资产包（腾讯音乐人、网易音乐人、字节炙热星河）制作技能：统筹 48kHz WAV 母带（及可选伴奏 WAV）、禁网沙盒 3000×3000px 无水印 1:1 RGB 专辑封面合成、时间轴 .lrc 滚动歌词校准导出与 B站 ALAC 无损音乐视频联动，严守 AIGC 如实声明与版权红线。
---

# 商业音乐发行资产包（Music Release Pack）创作技能

当用户希望创作或整理原创单曲/纯音乐作品，打包投递至 **腾讯音乐人（`y.tencent.com`，通发 QQ音乐 / 酷狗 / 酷我）、网易音乐人（`creator.music.163.com`）、字节炙热星河（`musician.douyin.com`，通发汽水音乐 / 抖音音乐库）** 三大国内商业音乐发行后台时，启用本技能。

## 1. 商业音乐发行核心资产规格（三件套 + 视频宣发）

三大音乐人平台对正式发行单曲有一致的工业级准入标准，缺一不可：

| 资产项 | 平台准入技术规格 | Frame 标准产出路径 |
| --- | --- | --- |
| **① 母带音频（Master）** | **WAV 立体声**（推荐 `48kHz` 或 `44.1kHz`，无削波破音；部分后台兼容高码率 MP3，但商业曲库入库首选无损 WAV） | Google Flow Music 原生 **`48kHz WAV`** 生成（按实时 `flow_music_credits` 会员核价提案），或用户上传自有 DAW 混音母带 WAV |
| **② 伴奏音频（Instrumental，可选）** | 与母带同采样率的纯伴奏 WAV（人声歌曲推荐附带，纯音乐勾选 `isInstrumental: true` 免伴奏） | 用户上传自有真实伴奏 WAV，或经确认由 Flow Music 单独生成纯器乐版本 |
| **③ 专辑封面（Album Art）** | **`3000×3000` 像素、`1:1` 正方形、RGB 色彩空间**（PNG 或高质量 JPEG），**严禁任何水印、二维码、平台 Logo、促销字样或模糊拉伸黑边** | 在 `frame-creative` 禁网沙盒中用 Python Pillow（`LANCZOS` 超采 + Noto Sans/Serif CJK 排版）或单实例 Chromium CDP 直接渲染精确 **`3000×3000` PNG** |
| **④ 时间轴滚动歌词（`.lrc`）** | 标准 `[mm:ss.xx]歌词` 时间标签文本（含 `[ti:歌名]`、`[ar:歌手]`，无错别字、无标点乱码） | 基于母带生成并校对 `SubtitleTrack` 时间轴字幕后，一键导出标准 **`.lrc`** 文件并填入分发抽屉滚动歌词栏 |

## 2. 标准创作工序（Step-by-Step）

### 第一步：词曲企划与 `48kHz WAV` 母带生成
1. 若从零创作：先与用户敲定曲风（Genre）、情绪、BPM、人声/纯器乐设定及完整歌词主稿（`deliver_artifacts` `kind="script"`）。
2. 调用 `prepare_production` 提交 Flow Music（`providerId: "flow-browser"`, `format: "wav"`）生成原生 `48kHz WAV` 母带；若用户自带原创录音/编曲母带（`.wav` / `.mp3` / `.m4a`），直接采用上传修订。

### 第二步：禁网沙盒合成 `3000×3000px` 商业发行级专辑封面
1. **图片来源**：
   - **路线 A（AI 原画 + 沙盒 `3000×3000` 精排超采）**：先用 AI 生图 `aspectRatio: "1:1"`（Seedream `2048x2048` 或 OpenAI `1024x1024`）生成无文字干净视觉主图，注意由于 Seedream 原图右下角可能带平台默认角标或尺寸为 `2048×2048`，需在沙盒中安全裁掉边缘角标或结合纯代码几何画布并用 `Image.Resampling.LANCZOS` 精排输出无水印 **`3000×3000` RGB PNG**！
   - **路线 B（100% 纯代码生成式艺术封面，零水印风险）**：直接在 `frame-creative` 沙盒内用 Python Pillow / Cairo / Chromium CDP `3000×3000` 视口绘制黑胶唱片纹理、包豪斯几何网格、声波等高线与高精度中英文排版（预装 `Noto Serif CJK SC` / `Noto Sans CJK SC`）。
2. **沙盒 `3000×3000` 专辑封面标准工程脚本示例（`build_cover.py`）**：
   在沙盒工作区写入脚本并通过 `publish_project` + `render_project`（`expectedMediaKind: "image"`, `format: "png"`, `width: 3000`, `height: 3000`）渲染落库：

```python
#!/usr/bin/env python3
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont, ImageOps

SIZE = 3000
# 若挂载了 inputs/0.png 或 inputs/0.jpg 作为底图则高精度 LANCZOS 居中铺满并转换为纯粹 RGB，否则渲染极简黑胶艺术画布
input_candidates = sorted(Path("inputs").glob("0.*")) if Path("inputs").exists() else []
if input_candidates:
    src = Image.open(input_candidates[0]).convert("RGB")
    # 轻微内缩 4% 居中裁切可彻底避开边缘杂边，并用 LANCZOS 超采至 3000x3000
    w, h = src.size
    crop_margin_x, crop_margin_y = int(w * 0.04), int(h * 0.04)
    cropped = src.crop((crop_margin_x, crop_margin_y, w - crop_margin_x, h - crop_margin_y))
    canvas = ImageOps.fit(cropped, (SIZE, SIZE), method=Image.Resampling.LANCZOS)
else:
    canvas = Image.new("RGB", (SIZE, SIZE), (14, 15, 19))
    draw_bg = ImageDraw.Draw(canvas)
    # 同心黑胶声学纹路
    cx, cy = SIZE // 2, int(SIZE * 0.44)
    for r in range(360, 1180, 18):
        shade = 26 + (r % 54)
        draw_bg.ellipse((cx - r, cy - r, cx + r, cy + r), outline=(shade, shade + 2, shade + 6), width=3)
    draw_bg.ellipse((cx - 260, cy - 260, cx + 260, cy + 260), fill=(238, 236, 230))
    draw_bg.ellipse((cx - 48, cy - 48, cx + 48, cy + 48), fill=(14, 15, 19))

draw = ImageDraw.Draw(canvas)
serif_bold = "/usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc"
sans_reg = "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"
font_title = ImageFont.truetype(serif_bold, 168)
font_artist = ImageFont.truetype(sans_reg, 68)

# 底部极简编辑排版（严格留出 240px 安全边距，零二维码、零水印、零促销语）
draw.line((240, 2420, SIZE - 240, 2420), fill=(220, 222, 228), width=4)
draw.text((240, 2480), "夜航星轨", font=font_title, fill=(244, 245, 248))
draw.text((240, 2710), "ORIGINAL SINGLE · PRODUCED IN FRAME", font=font_artist, fill=(164, 170, 182))

canvas.save("cover_3000.png", format="PNG", optimize=True)
```

### 第三步：时间轴歌词校准与 `.lrc` 导出
- 若为有人声歌曲：调用 `generate_subtitles` 基于母带与定稿歌词文本生成时间轴字幕修订（`SubtitleTrack`），提醒用户在工作台审阅校对时间点。
- 用户可在字幕导出菜单或 `/api/agent/v1/artifacts/{artifactId}/revisions/{revisionId}/subtitles?format=lrc` 直接获取标准 `[mm:ss.xx]歌词` 格式的 `.lrc` 文件，并在分发抽屉中绑定该歌词字幕修订。
- 若为纯音乐（器乐曲）：无需歌词字幕，分发时开启「纯音乐 / 器乐曲（`isInstrumental: true`）」。

### 第四步：三大音乐人后台预填与 B站 Hi-Res 视频联动
1. **三大商业音乐人平台预填**：
   - 指引用户在母带 WAV 版本下方点击 **「国内分发」** 并切换至 **「音乐发行」**（`music_release`）模态；
   - 选择 `3000×3000` 专辑封面修订、可选伴奏修订、`.lrc` 歌词字幕修订，填写作词、作曲、编曲、演唱者与曲风元数据；
   - 点击分发后，`frame-cn-publisher` 扩展自动打开 **腾讯音乐人（`y.tencent.com`）、网易音乐人（`creator.music.163.com`）、字节炙热星河（`musician.douyin.com`）** 上传页，自动填入 WAV 母带、`3000×3000` 封面、歌名、歌手/词曲信息与 `.lrc` 滚动歌词，并停在草稿核对页由创作者本人确认协议后提交。
2. **B站 / 抖音 / 视频号 MV 宣发联动**：
   - B站纯音频投稿区已关停，发歌必配视频；可联动 `music-lyric-video` 技能将同一条 `48kHz WAV` 母带 + `3000×3000` 封面 + 歌词字幕以 `audioEncoder: "alac"`（无损 ALAC 音轨）或 `"aac_320k"` 一步合成动态歌词/黑胶频谱 MP4，直通视频分发矩阵。

## 3. ⚠️ 商业发行合规与客观能力红线（必须如实告知用户）

1. **严禁伪造假 DAW 多轨分轨（Stems）**：
   - 云端 AI 音乐生成（如 Flow Music）产出的是立体声混音母带 WAV，**并非**真实 DAW 多轨工程（独立干声轨、鼓组轨、贝斯轨、和声轨及 `.als/.logicx/.flp` 工程文件）。
   - **绝对禁止**在沙盒中用简单频段滤波（EQ 切高低频）伪造假分轨去应付音乐人平台针对“纯人工原创激励”的工程文件抽查！
2. **AIGC 创作声明必须如实勾选**：
   - 凡使用 AI 生成或辅助生成词、曲、编曲、伴奏或人声演唱的单曲，在腾讯音乐人、网易音乐人、炙热星河后台提交时，**必须由创作者本人如实勾选平台的「AI 辅助创作 / AIGC 声明」选项**（Frame 分发抽屉默认标记 `isAiGenerated: true` 并醒目提醒，浏览器扩展严禁代勾法律协议或自动点击最终提交审核按钮）。
3. **版权与声线红线**：
   - 严禁未经词曲权利人书面授权上传翻唱（Cover）、填词改编或采样受版权保护录音的曲目申请商业发行；
   - 严禁模仿、克隆任何真人歌手或公众人物声线，严禁在专辑封面（`3000×3000`）中出现第三方平台水印、二维码、他人肖像或侵权商标。
