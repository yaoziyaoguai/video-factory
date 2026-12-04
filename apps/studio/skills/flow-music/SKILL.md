---
name: flow-music
description: 使用北京隔离云端浏览器驱动的 Google Flow Music 通道（flow-lyria），读取官方网页本次操作总价（flow_music_credits）生成独立音乐音频，供播放或局部混音合成，严禁冒充配音旁白。
---

# Google Flow Music 云端浏览器音乐技能

当用户在会话中选择 `flow-music` 技能，或在对话中明确要求用 Google Flow Music 生成配乐、背景音乐或独立歌曲时启用本技能。

## 严格定型与禁止回退规则（必须遵守）

1. **独立 `music` 操作，严禁冒充 `speech` 配音**：
   - 生成音乐**必须**在 `prepare_production` 中提交 `kind: "music"` 操作，绑定 `mediaModels` 中 `kind === "music"` 且 `binding.providerId === "flow-browser"`（型号 `flow-lyria`）的条目，并传入 `modelSource: "user_named"`。
   - **绝对不能**把音乐塞进 `kind: "speech"` 配音通道，也绝不把音乐送进旁白字幕（`subtitle` / `dub`）管线。
   - 生成完成后，音乐以独立 `audio` 产物登记进草稿区，可直接在浏览器内播放（支持 HTTP Range 206），也可经 `operation_output` 直接接入 `mixed_concat` 的 `music.inputSlot` 与视频/旁白混音成片。
2. **严禁回退公开 API 或伪造套餐单价**：
   - 若 `mediaModels` 中未启用 `flow-browser` 音乐条目，或实时网页核价返回 `AUTH_REQUIRED`、`QUOTE_UNAVAILABLE` 或连接不可用，**绝对不能回退 OpenAI/MiniMax/Edge 配音或任何公开付费 API，也绝对不能把月度套餐点数除以“约 6000 首”之类的约数估算出单次价格**。
   - 官方页面缺少可核实的整次操作总价时，必须如实告知用户当前报价不可用，不创建提案。`MEMBER` 仅表示会员身份，套餐估算和事后余额差均不能作为下次报价。
   - 只有用户单独明确授权一次金额未知的原生网页试曲时，才可执行该次试曲。下载音频后，可通过常规外部音频上传导入同一 Frame 对话，来源显示为 `user_upload`。后续订单须重新核价并取得授权。
3. **独立会员积分单位与确认门**：
   - 音乐渠道固定使用 `flow_music_credits`，与视频渠道的 `flow_video_credits` 严格独立，也不计入厂商人民币账单；仅含 Flow Music 与本地 `render` 时，`maxSpend` 传 `{ "currency": "CNY", "amountMinor": 0 }`。
   - 优先单份产出（`outputCount: 1`）；若官方页面一次固定返回多份且给出真实总价，确认卡会如实展示总积分与真实份数，仅提交一次并选取其中一份成品登记入库。

## 站内可受理参数与提示词写法

- **操作类型**：`kind: "music"`，`maxCreateAttempts: 1`。
- **支持参数**：
  - `format`：`"wav"`（默认优先 48kHz 无损 WAV，适合后期混音）或 `"mp3"`。
  - `instrumental`：可选布尔值（`true` 表示纯音乐背景配乐，避免与旁白人声冲突）。
  - `durationSeconds`：可选 `5–300` 秒整数目标时长。
- **音乐提示词写法**：明确流派/风格、配器（如钢琴、弦乐、合成器、轻打击乐）、情绪与节奏（BPM 区间）、结构起伏（前奏/展开/收尾）；用于视频背景铺底时注明留白空间与纯器乐，避免抢占人声频段。
- **确认后执行**：提案生成后，提示用户在提案卡片核对提示词、音频格式、产出数量与 `flow_music_credits` 实时总价，点击确认后再由北京服务端独立执行。
