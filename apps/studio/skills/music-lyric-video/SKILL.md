---
name: music-lyric-video
description: 将原创音乐（Flow Music WAV/MP3 等）或播客长音频（最长 30 分钟）转化为高音质封面/歌词视频或动态黑胶频谱 MP4：支持 mixed_concat 320k AAC / 无损 ALAC（B站 Hi-Res 音乐区投稿）快速路线，以及禁网沙盒 python3-pil + Noto CJK + ffmpeg 动态视觉路线。
---

# 音乐歌词视频与长音频视频化（Music / Podcast Lyric Video）技能

当用户希望把原创单曲、纯音乐、翻唱或播客/有声节目（最长 30 分钟 / `1_800_000ms`）发布到 **B站音乐区（`tid=130` 音乐综合 / `28` 原创音乐 / `31` 翻唱 / `59` 演奏 / `193` MV）**、今日头条、百家号、西瓜视频、微信视频号等**无纯音频投稿入口或已关停纯音频区**的平台时，启用本技能。

## 路线选型（先选最简高确定性路线）

| 路线 | 适用场景 | 核心实现 | 音频规格 | 耗时与复杂度 |
| --- | --- | --- | --- | --- |
| **路线 ①：快速高保真路线（首选）** | 专辑封面/插画已就绪，追求最快出片、长播客（`≤30min`）或 **B站 Hi-Res 无损音质** | 直接调用 `render_project`（`mixed_concat`）：封面图 `kenBurns` + 可选同步歌词/字幕 `subtitles` + `audioMix` | 通用全平台：`audioCodec: "aac", audioBitrateKbps: 320`；B站无损投稿：`audioCodec: "alac"`（48kHz 立体声无损） | 极快，免启沙盒容器，零代码报错风险 |
| **路线 ②：动态黑胶/频谱视觉路线** | 用户明确要求**旋转黑胶唱片、实时音频频谱/波形跳动、精细杂志排版滚动歌词卡** | 创作沙盒写离线 Python + FFmpeg 脚本 → `publish_project` 封存 → `render_project`（`code_project`）本地执行 | `-c:a aac -b:a 320k -ar 48000 -ac 2`（H.264 `yuv420p` + `+faststart`） | 中等，定制视觉表现力强 |

> **音轨编码选型提醒**：
> - 投递抖音、小红书、视频号、快手、头条、百家号等多平台矩阵时，**默认选用 `audioCodec: "aac", audioBitrateKbps: 320`**，100% 满足手机与全端浏览器直放。
> - **仅当用户明确主投 B站音乐区追求 Hi-Res 无损音轨或桌面无损收藏**时，选用 `audioCodec: "alac"`（`finishing-qc` 会对显式请求的 `alac` 放行并附带非阻塞移动兼容提示；若需同时发手机短视频平台，可额外再渲染一版 `320k AAC`）。

---

## 路线 ①：`mixed_concat` 快速高保真 / Hi-Res 无损路线（零代码直出）

1. **准备视觉底图与歌词字幕（按需）**：
   - 封面图槽位 `0`（单张专辑封面或多张情绪插画轮播，最多 `35` 张图 + `1` 条音频共 `36` 槽）。
   - 音频文件（WAV / MP3）放入独立输入槽（如 `inputSlot: 1`），通过 `music` 绑定完整曲目时长（`repeat: false`，非循环连续播放最长支持 `playDurationMs: 1_800_000` 即 30 分钟！）。
   - 若有歌词或播客对白需要同步字幕，先调用 `create_subtitles` 生成字幕轨草稿，再绑定到 `parameters.subtitles`（`mode: "burn_in"` 或 `"soft"`）。
2. **调用 `render_project`（`mixed_concat`）**：
   - 横屏音乐 MV / B站投稿推荐 `width: 1920, height: 1080, fps: 30`（方图专辑封面配 `fitMode: "blur_backdrop"` 自动生成虚化毛玻璃唱片背景！）。
   - 竖屏音乐卡片推荐 `width: 1080, height: 1440`（`3:4`）或 `width: 1080, height: 1920`（`9:16`）。
   - `audioMix` 参数：
     - 音乐响度建议 `targetLufs: -14`，播客长音频建议 `targetLufs: -16`。
     - 全平台高码率版：`{ "targetLufs": -14, "audioBitrateKbps": 320, "audioCodec": "aac" }`
     - B站 Hi-Res 无损版：`{ "targetLufs": -14, "audioCodec": "alac" }`

---

## 路线 ②：`code_project` 禁网沙盒动态黑胶 + 实时频谱 + 歌词路线

当用户明确要求旋转黑胶唱盘、动态频谱条或自定义艺术排版时，在隔离创作沙盒（`frame-creative`）内构建并冻结代码工程。

### 1. 沙盒环境铁律与资源护栏（必须严守）
- **完全禁网（`--network none`）**：禁止任何 `pip install`、`npm install`、`curl` 或加载外部网络字体/图片，只用容器预装依赖：
  - Python 3 + `PIL`（`python3-pil` / Pillow）
  - FFmpeg / `ffprobe`（含 `showfreqs` / `showwaves` / `overlay` / `rotate` 滤镜）
  - 预装中文字体（`fonts-noto-cjk`）：优先按候选路径探测 `/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc`、`/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc`、`/usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc`（兼容回退 `fc-match`）。
- **内存与线程红线（`1g` RAM / `2` vCPU / `pids-limit=128`）**：
  - **严禁在 Python 内存中一次性生成全部视频帧数组或落盘数千张未压缩大图**！只用 Pillow 渲染**静态背景底板 PNG（1 张）**、**黑胶圆盘透明 PNG（1 张）**及**按句切分的少量透明歌词卡片 PNG（每句 1 张）**。
  - 所有逐帧旋转、频谱绘制与合成一律交给**单次流式 `ffmpeg` 进程**完成，且**必须显式传 `-threads 2 -filter_threads 2 -filter_complex_threads 2`**，严防多核帧缓冲撑爆 `1g` 内存！
- **输入与输出路径契约**：
  - `render_project`（`code_project`）执行时，宿主会将 `operations[0].inputs` 按槽位自动物化为只读文件 `inputs/<slot>.<ext>`（例如槽 `0` 为 WAV 音乐即 `inputs/0.wav`，槽 `1` 为 PNG 封面即 `inputs/1.png`；脚本内按 `glob("inputs/0.*")` 动态匹配扩展名最稳健）。
  - `parameters.outputPath`（如 `"dist/lyric-video.mp4"`）**绝对不能**已存在于 `publish_project` 封存的 `files` 列表中（封存前必须 `rm -rf dist` 或仅封存脚本与歌词 JSON，由 `render_project` 执行期实时生成 `dist/lyric-video.mp4`）。

### 2. 无外网可运行脚本范式（`build_lyric_video.py`）

在创作工作区用 `write` 工具写入 `lyrics.json`（格式：`[{"start": 0.0, "end": 4.5, "text": "第一句歌词"}]`）与 `build_lyric_video.py`：

```python
#!/usr/bin/env python3
import glob
import json
import os
import subprocess
from PIL import Image, ImageDraw, ImageFilter, ImageFont

WIDTH, HEIGHT, FPS = 1920, 1080, 30
FONT_CANDIDATES = [
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
]

def load_font(size: int) -> ImageFont.FreeTypeFont:
    for p in FONT_CANDIDATES:
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()

def find_input(slot: int) -> str:
    matches = sorted(glob.glob(f"inputs/{slot}.*"))
    if not matches:
        raise FileNotFoundError(f"未找到输入槽 inputs/{slot}.*")
    return matches[0]

def probe_duration(audio_path: str) -> float:
    out = subprocess.check_output([
        "ffprobe", "-v", "error", "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1", audio_path,
    ], text=True).strip()
    dur = float(out)
    if not (dur > 0):
        raise RuntimeError(f"音频时长无效: {out}")
    return dur

def build_static_assets(cover_path: str, meta: dict, tmp_dir: str) -> tuple[str, str]:
    cover = Image.open(cover_path).convert("RGB")
    # 1) 毛玻璃暗调背景 + 右侧曲目信息排版（仅 1 张 PNG）
    bg = cover.resize((WIDTH, HEIGHT), Image.Resampling.LANCZOS).filter(ImageFilter.GaussianBlur(42))
    dark = Image.new("RGBA", (WIDTH, HEIGHT), (12, 12, 16, 175))
    bg_rgba = Image.alpha_composite(bg.convert("RGBA"), dark)
    draw = ImageDraw.Draw(bg_rgba)
    title_font = load_font(54)
    sub_font = load_font(28)
    draw.text((960, 210), meta.get("title", ""), font=title_font, fill=(246, 246, 248, 255))
    if meta.get("subtitle"):
        draw.text((960, 290), meta["subtitle"], font=sub_font, fill=(180, 184, 196, 255))
    bg_file = os.path.join(tmp_dir, "bg.png")
    bg_rgba.convert("RGB").save(bg_file, "PNG")

    # 2) 黑胶唱盘 + 居中圆形专辑封面（仅 1 张 640x640 RGBA PNG）
    disc_size = 640
    disc = Image.new("RGBA", (disc_size, disc_size), (0, 0, 0, 0))
    ddraw = ImageDraw.Draw(disc)
    ddraw.ellipse((8, 8, disc_size - 8, disc_size - 8), fill=(20, 20, 24, 255), outline=(58, 58, 66, 255), width=4)
    for r in range(56, 180, 18):
        ddraw.ellipse((r, r, disc_size - r, disc_size - r), outline=(36, 36, 42, 255), width=2)
    inner_size = 300
    art = cover.resize((inner_size, inner_size), Image.Resampling.LANCZOS)
    mask = Image.new("L", (inner_size, inner_size), 0)
    ImageDraw.Draw(mask).ellipse((0, 0, inner_size, inner_size), fill=255)
    offset = (disc_size - inner_size) // 2
    disc.paste(art, (offset, offset), mask)
    ddraw.ellipse((disc_size // 2 - 14, disc_size // 2 - 14, disc_size // 2 + 14, disc_size // 2 + 14), fill=(18, 18, 22, 255))
    disc_file = os.path.join(tmp_dir, "disc.png")
    disc.save(disc_file, "PNG")
    return bg_file, disc_file

def write_ass_lyrics(cues: list[dict], ass_path: str) -> None:
    def fmt_ts(sec: float) -> str:
        cs = max(0, int(round(sec * 100)))
        h, rem = divmod(cs, 360000)
        m, rem = divmod(rem, 6000)
        s, c = divmod(rem, 100)
        return f"{h}:{m:02d}:{s:02d}.{c:02d}"

    header = (
        "[Script Info]\nScriptType: v4.00+\nPlayResX: 1920\nPlayResY: 1080\n\n"
        "[V4+ Styles]\n"
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, "
        "Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, "
        "Alignment, MarginL, MarginR, MarginV, Encoding\n"
        "Style: Lyric,Noto Sans CJK SC,44,&H00F8F8FA,&H00B0B4C0,&H660C0C10,&H00000000,"
        "1,0,0,0,100,100,1,0,1,2,0,4,960,120,40,1\n\n"
        "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
    )
    lines = [header]
    for cue in cues:
        text = str(cue["text"]).replace("\n", "\\N").replace("{", "(").replace("}", ")")
        lines.append(f"Dialogue: 0,{fmt_ts(float(cue['start']))},{fmt_ts(float(cue['end']))},Lyric,,0,0,0,,{{\\fad(180,180)}}{text}\n")
    with open(ass_path, "w", encoding="utf-8") as f:
        f.writelines(lines)

def main() -> None:
    audio_path = find_input(0)
    cover_path = find_input(1)
    with open("lyrics.json", "r", encoding="utf-8") as f:
        payload = json.load(f)
    duration = min(probe_duration(audio_path), float(payload.get("maxDurationSec", 1800)))
    tmp_dir = "/tmp/frame-lyric-build"
    os.makedirs(tmp_dir, exist_ok=True)
    os.makedirs("dist", exist_ok=True)
    bg_file, disc_file = build_static_assets(cover_path, payload, tmp_dir)
    ass_file = os.path.join(tmp_dir, "lyrics.ass")
    write_ass_lyrics(payload.get("cues", []), ass_file)

    # 单遍流式合成：静态背景 + 匀速旋转黑胶 + 实时音频频谱条 + ASS 歌词渲染（严格限定 2 线程护内存）
    filter_complex = (
        f"[0:v]fps={FPS},format=rgba[bg];"
        f"[1:v]fps={FPS},format=rgba,rotate=2*PI*t/18:c=none:ow=640:oh=640[disc];"
        f"[bg][disc]overlay=180:220:format=auto[v1];"
        f"[2:a]aformat=sample_rates=48000:channel_layouts=stereo,"
        f"showfreqs=s=760x140:rate={FPS}:mode=bar:ascale=cbrt:fscale=log:colors=0xE4E6EC@0.82[spec];"
        f"[v1][spec]overlay=960:780:format=auto,subtitles={ass_file},format=yuv420p[vout]"
    )
    subprocess.run([
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-threads", "2", "-filter_threads", "2", "-filter_complex_threads", "2",
        "-loop", "1", "-framerate", str(FPS), "-i", bg_file,
        "-loop", "1", "-framerate", str(FPS), "-i", disc_file,
        "-i", audio_path,
        "-filter_complex", filter_complex,
        "-map", "[vout]", "-map", "2:a:0",
        "-t", f"{duration:.3f}",
        "-r:v", str(FPS), "-fps_mode:v", "cfr",
        "-c:v", "libx264", "-threads", "2", "-preset", "veryfast", "-crf", "18",
        "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "320k", "-ar", "48000", "-ac", "2",
        "-movflags", "+faststart",
        "dist/lyric-video.mp4",
    ], check=True)

if __name__ == "__main__":
    main()
```

### 3. 封存工程（`publish_project`）与触发渲染（`render_project`）

1. **封存工程**（注意只封存源码与配置，不封存 `dist/lyric-video.mp4`）：
   - `publish_project` 参数：`files: ["build_lyric_video.py", "lyrics.json"]`，`entrypoint: { "argv": ["python3", "build_lyric_video.py"] }`，`dependencyLocks: []`，`timelineFiles: ["lyrics.json"]`，`sourceRevisions` 填入引用的音频与封面修订。
2. **提交免费本地渲染**（`render_project`）：
   - `operations[0].inputs` 按顺序传入 `[音频 InputRef（slot 0）, 封面图 InputRef（slot 1）]`。
   - `operations[0].parameters`：
     ```json
     {
       "assembly": "code_project",
       "projectRevision": { "artifactId": "<projectArtifactId>", "revisionId": "<projectRevisionId>" },
       "entrypoint": { "argv": ["python3", "build_lyric_video.py"] },
       "outputPath": "dist/lyric-video.mp4",
       "expectedMediaKind": "video",
       "format": "mp4",
       "width": 1920,
       "height": 1080,
       "fps": 30
     }
     ```
3. **成片校验与 B站音乐区 / 多平台投递**：
   - `read_run` 确认输出成功后，引导用户在成片面板点击 **「多平台分发」**；勾选 **哔哩哔哩** 时提醒选择对应音乐分区（如 `130` 音乐综合、`28` 原创音乐、`31` 翻唱、`59` 演奏、`193` MV），并可同步勾选微信视频号、小红书、抖音、今日头条、百家号、西瓜视频等平台分发。
