---
name: flow-music
description: 使用北京隔离云端浏览器驱动的 Google Flow Music 通道（flow-lyria），使用会员积分生成独立音乐音频，页面未标价时先让用户确认扣点未知，供播放或局部混音合成，严禁冒充配音旁白。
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
   - 官方作曲面板和 Producer 聊天共用这条通道。聊天使用新会话，保留旧草稿。只交付本次请求返回的可播放音频。聊天文字、旧曲或底部播放器都不能当成作品。网页未显示具体底层型号时，称为 Flow Music，不宣称已核实特定 Lyria 版本。
   - 用户要求制作时直接调用 `prepare_production`。页面未标价时，服务端核实会员、正余额和单份产出后可返回「本次扣点未知」的提案。提示用户在卡片里确认后才会提交一次。不能把未标价说成免费或承诺固定扣点，也不能从余额差推算下一次的价格。
   - 若核验失败，说明具体原因，保留原请求，不自动重试或改为站外手动下单。
3. **独立会员积分单位与确认门**：
   - 音乐渠道固定使用 `flow_music_credits`，与视频渠道的 `flow_video_credits` 严格独立，也不计入厂商人民币账单；仅含 Flow Music 与本地 `render` 时，`maxSpend` 传 `{ "currency": "CNY", "amountMinor": 0 }`。
   - 优先单份产出（`outputCount: 1`）；若官方页面一次固定返回多份且给出真实总价，确认卡会如实展示总积分与真实份数，仅提交一次并选取其中一份成品登记入库。

## 站内可受理参数与提示词写法

- **操作类型**：`kind: "music"`，`maxCreateAttempts: 1`。
- **支持参数**：
  - `format`：`"wav"`（默认优先 48kHz 无损 WAV，适合后期混音）或 `"mp3"`。
  - `instrumental`：可选布尔值（`true` 表示纯音乐背景配乐，避免与旁白人声冲突）。
  - `durationSeconds` 为 `5–300` 秒的目标时长。网页可能返回完整曲目，别承诺精确时长。用于视频时按画面长度选取音乐，独立音频保留原曲。
- **音乐提示词写法**：明确流派/风格、配器（如钢琴、弦乐、合成器、轻打击乐）、情绪与节奏（BPM 区间）、结构起伏（前奏/展开/收尾）；用于视频背景铺底时注明留白空间与纯器乐，避免抢占人声频段。
- **确认后执行**：提案生成后，提示用户在提案卡片核对提示词、音频格式、产出数量与实时总价或「本次扣点未知」提示，点击确认后再由北京服务端独立执行。
