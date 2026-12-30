---
name: podcast-workshop
description: 10–45 分钟专业播客单集（单人主讲或双主播对谈）制作技能：从深度长文或实录音频（.mp3/.wav/.m4a）切分多段双音色发言（单提案最多 48 段），通过本地 audio_podcast 零提案费合成 -16 LUFS 标准响度整集音频、自然气口与配乐闪避，自动生成零漂移 01:23 交互式章节 Shownotes 与 1:1 播客封面，衔接自托管 Podcast RSS 四台同步与闭环播客平台预填。
---

# 播客工作坊（Podcast Workshop）创作技能

当用户希望把深度长文（如 Stage 2 `kind="script"` 主稿）、选题笔记、行业周报改编为 **10–45 分钟单人主讲或双人对谈长播客**，或对用户上传的实录干声（`.mp3` / `.wav` / `.m4a`）进行分段剪辑、片头片尾配乐混音、`-16 LUFS` 响度标准化并发布至国内播客阵地时，启用本技能。

## 1. 核心架构与硬性容量护栏

1. **单段配音边界与 48 段长音频扩容**：
   - 每条 `speech` 操作硬上限为 **`1..1000` Unicode 码点**、单段音频时长 **`≤ 120 秒`**。
   - **最佳实践**：双人对谈按自然发言轮次切分，每段控制在 **`300 ~ 800` 字**（约 `45 ~ 105` 秒），语气连贯且绝不触碰 120 秒截断线。
   - 单个制作提案最多支持 **`48` 个分段操作**，足以稳定覆盖 **30 ~ 50 分钟** 深度对谈播客。
2. **零提案费整集拼接与 `-16 LUFS` 行业标准响度（`assembly: "audio_podcast"`）**：
   - 分段配音或上传录音就绪后，直接调用本地免提案 `render_project` 的 `assembly: "audio_podcast"` 分支：
     - 支持 `1..48` 段有序拼接（可对实录 `.mp3` / `.wav` / `.m4a` 指定 `startMs` + `durationMs` 精确修剪口误）；
     - 段间可配置 `pauseAfterMs`（同话题对话气口建议 **`250 ~ 400ms`**，跨章节切换建议 **`650 ~ 900ms`**）；
     - 支持可选背景/片头片尾音乐 `music`（开启 `duckUnderSpeech: true` 在人声段自动压低配乐增益，避免喧宾夺主）；
     - 内置 FFmpeg EBU R128 `loudnorm` 标准化至播客行业标准 **`-16 LUFS`**（真峰值 `TP = -1.5 dBTP`，`LRA = 11`），直出 `44.1kHz / 192kbps` 高兼容性立体声 MP3（或无损 `48kHz` WAV）。
3. **毫秒级零漂移 `01:23` 交互式章节 Shownotes**：
   - 严禁靠字数粗略估算章节时间点！`audio_podcast` 渲染器在拼接时按每段实测采样帧长 + `pauseAfterMs` 精确累加每个 `chapterTitle` 的起始毫秒偏移，自动派生首章 `00:00` 起步的 `MM:SS`（超 1 小时为 `HH:MM:SS`）Shownotes 文稿，在小宇宙、喜马拉雅、Apple Podcasts 客户端中 100% 支持点击时间戳精准跳转。

## 2. 标准创作工序（Step-by-Step）

### 第一步：对谈脚本设计与主播分角
1. 先交付或确认播客对谈提纲/逐字稿（`deliver_artifacts` `kind="script"`）：
   - **双主播推荐搭档**（Edge 免费配音即开即用，也可按模型池选已启用付费音色）：
     - 主持人 A（提问控场/敏锐追问）：如 `zh-CN-XiaoxiaoNeural`（自然女声）
     - 主理人/嘉宾 B（深度拆解/案例输出）：如 `zh-CN-YunxiNeural`（沉稳男声）
   - 将整集划分为 **4 ~ 8 个清晰章节**（每章起一个信息密度高的短标题，如 `为什么静默群发在 2026 行不通`），开篇前 30 秒直接抛出核心悬念或反常识结论，不写冗长寒暄。
   - **口语化去书面语**：把长定语拆成短句，删掉 Markdown 符号、括号注释与序号代码，确保 TTS 朗读自然顺畅。

### 第二步：批量生成分段配音（或接入实录 `.m4a/.mp3/.wav`）
- 若用户已上传手机语音备忘录 `.m4a` 或录音室 `.wav/.mp3`：直接读取上传产物修订进入第三步修剪混音，无需跑 TTS。
- 若由脚本生成双人对谈：调用 `prepare_production` 一次提交本集分段 `speech` 操作（每段输入文本严格 `≤ 1000` 码点，总操作数 `≤ 48`），也可同批附上片头/垫乐 `music` 或 `1:1` 播客封面图 `image` 操作，请用户在提案卡确认后后台并发合成。

### 第三步：本地合成 `-16 LUFS` 整集音频与零漂移 Shownotes
所有分段音频落盘后，调用 `render_project` 执行 `assembly: "audio_podcast"`：

```json
{
  "workId": "<当前作品 workId>",
  "title": "EP01 · 个人创作者的多模态确定性工作流",
  "purpose": "draft",
  "operations": [
    {
      "operationId": "op_podcast_master",
      "outputSlot": "podcast_audio",
      "inputs": [
        { "kind": "artifact_revision", "artifactId": "<seg1ArtifactId>", "revisionId": "<seg1RevId>", "digest": "<seg1Digest>" },
        { "kind": "artifact_revision", "artifactId": "<seg2ArtifactId>", "revisionId": "<seg2RevId>", "digest": "<seg2Digest>" },
        { "kind": "artifact_revision", "artifactId": "<bgmArtifactId>", "revisionId": "<bgmRevId>", "digest": "<bgmDigest>" }
      ],
      "parameters": {
        "assembly": "audio_podcast",
        "segments": [
          {
            "inputSlot": 0,
            "pauseAfterMs": 320,
            "speaker": "晓晓",
            "chapterTitle": "开场：为什么你的内容总在搬运中损耗"
          },
          {
            "inputSlot": 1,
            "pauseAfterMs": 750,
            "speaker": "云希",
            "chapterTitle": "破局：一套主稿如何派生全平台资产"
          }
        ],
        "music": {
          "inputSlot": 2,
          "gain": 0.16,
          "fadeInMs": 1200,
          "fadeOutMs": 2800,
          "duckUnderSpeech": true
        },
        "targetLufs": -16,
        "sampleRate": 44100,
        "bitrateKbps": 192,
        "format": "mp3"
      },
      "target": {
        "group": { "mode": "create", "key": "podcast-ep", "title": "播客单集", "nextIntent": null },
        "item": { "mode": "create", "key": "ep-master", "label": "整集音频 (-16 LUFS)", "role": "voice", "required": true }
      }
    }
  ]
}
```
> **提示**：只需在每个新章节的第一段发言上填写 `chapterTitle`，同章节后续对谈段省略 `chapterTitle` 即可；渲染完成后系统会自动基于实测拼接时间点生成包含 `00:00` 起步章节列表的 Shownotes 文稿修订。

### 第四步：准备 `1:1` 播客单集/专辑封面（`1400×1400` ~ `3000×3000`）
- Apple Podcasts、小宇宙与喜马拉雅均要求 **`1:1` 正方形封面（推荐 `1400×1400` 至 `3000×3000` 像素，RGB PNG/JPEG）**。
- 可使用 AI 生图 `aspectRatio: "1:1"`（Seedream `2048x2048` 直出即达标；或 OpenAI `1024x1024` 后经 `frame-creative` 排版放缩至 `1400×1400`+），四周留出 10% 安全边距以防客户端圆角裁切。

## 3. 8 大国内播客阵地分发指引

整集音频审阅就绪后，指引用户点击音频版本下方的 **「国内分发」**（选择 **「播客单集」** 模态）：
1. **主力自托管 Podcast RSS 2.0 一源四同步**（首次配置专辑名称、简介、分类与 `1:1` 封面后一键生成专属 RSS 订阅地址，在各平台后台绑定一次后后续每集自动同步音频与 `<content:encoded>` 时间轴 Shownotes）：
   - **小宇宙**（`podcaster.xiaoyuzhoufm.com` RSS 托管同步）
   - **喜马拉雅**（`studio.ximalaya.com` RSS 接入同步）
   - **小红书播客**（专业号后台播客 RSS 绑定同步，自动转音频笔记）
   - **微博播客**（微博音频/播客 RSS 同步）
2. **闭环音频平台浏览器一键上传预填**（针对不支持外部 RSS 导入的平台，由 `frame-cn-publisher` 扩展自动填入 `-16 LUFS` MP3 音频、封面、单集标题与带 `01:23` 时间轴的 Shownotes，停在人工核对页）：
   - **TME 声播 / QQ音乐播客**（`mp.tencentmusic.com`）
   - **网易云音乐创作者中心 · 播客声音**（`creator.music.163.com`）
   - **番茄音频**（`www.novelfm.com/creator/dashboard`）
   - **微信公众号独立音频消息**（`mp.weixin.qq.com` 音频发表页，单条支持 `≤ 200MB / 1 小时`）
3. **跨视频平台宣发拓展**：若用户还想将本期播客或精选金句片段投递至 **B站（纯音频区已关停，需视频投稿）、视频号、抖音、今日头条**，可无缝联动 `music-lyric-video` 或 `slideshow-bgm-video` 技能一键压制 `320k AAC` 高音质封面/频谱视频 MP4。
