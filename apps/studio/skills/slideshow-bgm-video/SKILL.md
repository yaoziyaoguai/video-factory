---
name: slideshow-bgm-video
description: 将 1–35 张图片卡片与自产 Flow Music、免费曲库或配音旁白通过本地 render_project（mixed_concat）零提案费合成为带配乐微动效动态图集 MP4（推荐 1080×1440 3:4 或 1080×1920 9:16 + 256k/320k AAC），破解小红书、微信视频号、快手等 PC Web 图文入口无法挂在线 BGM 的限制。
---

# 动态图集配乐视频（Slideshow + BGM Video）创作技能

当用户希望把一组图片、杂志卡片、漫画分镜、摄影套图或图文笔记配上自产音乐（Flow Music / 本地生成 / 上传音频 / 免费曲库）或旁白发往国内视频/图文平台（尤其是小红书、微信视频号、快手、抖音、B站等 PC Web 图文页不支持在线配 BGM 的场景）时，启用本技能。

## 核心优势与原则

1. **纯本地合成、零提案费（`¥0.00`）**：
   - 已有图片与音频均在会话就绪时，**严禁调用 `prepare_production` 发起付费提案**，直接调用免费本地 `render_project`（`assembly: "mixed_concat"`）一次出片。
   - 若用户需要先新生成图片、Flow Music 或付费配音，再按对应通道规则先准备媒体提案；待媒体就绪后走免费 `render_project` 合成。
2. **最高 36 输入槽扩容（最多 `35` 张图 + `1` 条音乐，或 `34` 张图 + `1` 条音乐 + `1` 条旁白）**：
   - `render_project` 的 `mixed_concat` 单操作支持最多 `36` 个 `inputs`（槽位 `0..35`）与最多 `36` 个视觉 `segments`，单张图片即可成片，最高完整覆盖抖音/小红书 `35` 图长套图。
3. **高保真移动兼容音质**：
   - 音乐向动态图集建议在 `parameters.audioMix` 显式设置 `audioBitrateKbps: 256` 或 `audioBitrateKbps: 320`（保持默认 `audioCodec: "aac"` + `48000Hz` 立体声 + MP4 `faststart`，兼顾高音质与全平台手机直放兼容性）。

## 画幅与节奏设计规范

### 1. 画幅选择（按主发平台定画布）
- **小红书 / 微信小绿书卡片风首选 `3:4` 竖版**：`width: 1080, height: 1440`，`fps: 30`。
- **抖音 / 视频号 / 快手全屏竖版 `9:16`**：`width: 1080, height: 1920`，`fps: 30`。
- **B站 / 西瓜 / 公众号横版图集 `16:9`**：`width: 1920, height: 1080`，`fps: 30`。
- **比例不一致保护**：同组图片比例完全一致时用 `fitMode: "cover_crop"` 或 `"contain_pad"`；横竖混排套图优先选用 `fitMode: "blur_backdrop"`（高斯模糊氛围底边，绝不生硬裁掉卡片文字边缘！）。

### 2. 微动效（`kenBurns`）与单张停留时长
- **文字密集型知识卡片 / 长文切图**：每张停留 `3500–6000ms`，优先 `kenBurns: "none"` 或极克制的交替 `"zoom_in"` / `"zoom_out"`，保证手机阅读文字清晰不眩晕。
- **摄影作品 / 穿搭 / 氛围套图**：每张停留 `2000–3500ms`，按节奏交替编排 `"zoom_in"` → `"zoom_out"` → `"pan"`，营造呼吸感。
- **尾帧收束**：末张图可适当延长 `500–1000ms`，配合 `music.fadeOutMs: 1200` 自然收尾。

### 3. 配乐与旁白编排
- **纯配乐动态图集**：
  - 将音乐放入独立输入槽（例如第 `N` 张图之后 `inputSlot: N`）。
  - 计算视觉总时长 `totalMs = segments.reduce((s, x) => s + x.durationMs, 0)`。
  - 若源音乐长于 `totalMs`：`repeat: false`，`sourceStartMs` 选高潮/主歌起点，`sourceDurationMs: totalMs`，`playDurationMs: totalMs`，`fadeInMs: 400`，`fadeOutMs: 1200`，`gain: 0.85`。
  - 若源音乐短于 `totalMs` 且总长 `<= 120_000ms`（且选区 `<= 120_000ms`）：可设 `repeat: true` 循环铺满并加 `fadeOutMs`。
- **配音旁白 + 背景音乐混音**：
  - 旁白放 `narration: { inputSlot, timelineStartMs: 0, gain: 1 }`，配乐设 `duckUnderNarration: true`、`gain: 0.28`，并在 `audioMix` 选 `preset: "dialogue_first"`、`targetLufs: -16`、`audioBitrateKbps: 256`。
  - 若需同步字幕，先对旁白调用 `create_subtitles`，再将字幕草稿绑定到 `parameters.subtitles`（`mode: "burn_in"`，注意设置安全区避开卡片底部关键文字）。

## 标准 `render_project` 调用范式（`3:4` 卡片套图 + 高码率配乐）

单操作新草稿可直接利用 `render_project` 参数简化能力（自动派生 `inputSources`、`segmentIds`、`operationId`、`outputSlot` 与 `format: "mp4"`）：

```json
{
  "workId": "<当前 workId>",
  "title": "春季胶片摄影图集配乐版",
  "purpose": "draft",
  "operations": [
    {
      "inputs": [
        { "kind": "artifact_revision", "artifactId": "<图1>", "revisionId": "<rev1>", "digest": "<d1>" },
        { "kind": "artifact_revision", "artifactId": "<图2>", "revisionId": "<rev2>", "digest": "<d2>" },
        { "kind": "artifact_revision", "artifactId": "<音乐>", "revisionId": "<revM>", "digest": "<dM>" }
      ],
      "parameters": {
        "assembly": "mixed_concat",
        "width": 1080,
        "height": 1440,
        "fps": 30,
        "fitMode": "contain_pad",
        "segments": [
          { "kind": "image", "inputSlot": 0, "durationMs": 3000, "kenBurns": "zoom_in" },
          { "kind": "image", "inputSlot": 1, "durationMs": 3000, "kenBurns": "zoom_out" }
        ],
        "music": {
          "inputSlot": 2,
          "sourceStartMs": 0,
          "sourceDurationMs": 6000,
          "timelineStartMs": 0,
          "playDurationMs": 6000,
          "repeat": false,
          "gain": 0.9,
          "fadeInMs": 300,
          "fadeOutMs": 1000,
          "duckUnderNarration": false
        },
        "audioMix": {
          "targetLufs": -14,
          "audioBitrateKbps": 320,
          "audioCodec": "aac"
        }
      },
      "target": {
        "group": { "mode": "create", "key": "final", "title": "动态图集成片", "nextIntent": null },
        "item": { "mode": "create", "key": "video", "label": "3:4 配乐图集视频", "role": "video", "required": true }
      }
    }
  ]
}
```

## 交付与多平台分发衔接

- 渲染完成后调用 `read_run` 核对实测分辨率（如 `1080×1440`）、总时长与音轨状态，切勿虚报未核验画面。
- 提示用户可在成片审阅面板直接试看，点击 **「多平台分发」** 即可将带自产配乐的 MP4 一并预填投递至小红书、微信视频号、抖音、B站、快手及扩展视频平台矩阵。
