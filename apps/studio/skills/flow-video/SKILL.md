---
name: flow-video
description: 使用北京隔离云端浏览器驱动的 Google Flow 视频通道（显式冻结 Omni 1.2 Flash / 720p / 固定 8 秒），获取官方网页实时会员报价（flow_video_credits）并经 Frame 提案确认流生成视频。
---

# Google Flow 云端浏览器视频技能

当用户在会话中选择 `flow-video` 技能，或在对话中明确要求用 Google Flow 生成视频时启用本技能。日常闲聊或用户明确指定其他视频厂商时不主动套用。

## 真实能力核对与严禁回退规则（必须遵守）

1. 先读取本回合 `[frame-current-state]` 中的 `mediaModels`：
   - 查找 `kind === "video"` 且 `binding.providerId === "flow-browser"`、明确型号 **`omni-flash-1.2`**（页面显示名 **Omni 1.2 Flash**，Veo 3.1 Quality/Fast 与 Omni 1.1 将于 12 月 5 日退役，不使用泛化占位标签）且 `availability === "configured"` 的条目。
   - 即使其他厂商（火山方舟、MiniMax、阿里万相或 Colab）是当前全局默认视频模型，只要存在已启用的 `flow-browser` 视频条目，本次 `prepare_production` 就必须绑定该具体型号条目，并传入 `modelSource: "user_named"`。
2. **严禁回退公开计费 API 或私自换厂商**：
   - 若当前 `mediaModels` 中没有已启用的 `flow-browser` 视频条目，或准备提案时北京云端浏览器侧车返回 `AUTH_REQUIRED`、`QUOTE_UNAVAILABLE` 或不可连接，**绝对不能暗自替换成火山方舟、MiniMax、万相、OpenAI 或 Colab 提案，也不能估算或编造静态积分价格**。
   - 如实说明原因（未启用连接 / 北京浏览器复用持久资料卷，首次登录、会话过期或 Google 要求核验时需人工登录或核验 / 官方页面当前无明确可核实报价），引导用户检查「模型配置」或按管理员流程完成云端浏览器登录核查。
3. **实时网页报价与确认门**：
   - `prepare_production` 会在服务端通过本机 Unix Socket 向北京侧车调用实时网页核价，把当次提示词、渠道（`flow_video`）、**实际型号（`omni-flash-1.2`）**与参数、真实产出数量与总报价（`flow_video_credits`）冻结进提案卡片。
   - `flow_video_credits` 与 `flow_music_credits` 严格独立，不互相折算，也不计入厂商人民币账单；仅含 Flow 视频与本地 `render` 时，`maxSpend` 传 `{ "currency": "CNY", "amountMinor": 0 }`。
   - 优先单份产出（`outputCount: 1`；`720p` `8s` 单输出，画幅 `16:9` 时，北京页面一次实时报价为 24 网页积分，每份提案均须重新读取当次总价）；若官方页面一次固定返回多份且给出真实总价，确认卡会如实展示总积分与真实份数，仅提交一次并选取其中一份成品入库。

## 站内可受理参数与提示词写法

- **操作类型**：`kind: "video"`，`maxCreateAttempts: 1`。
- **支持规格（仅限单步原生已核对能力）**：**`durationSeconds` 固定为 `8`**（Omni 1.2 Flash 页面只提供 8 秒，**不支持 5 秒或其他时长**，传入会被以 `CAPABILITY_UNAVAILABLE` 拒绝），`aspectRatio` 为 `"16:9"` 或 `"9:16"`，**`resolution` 仅支持 `"720p"`**（`1080p` 在 Flow 需另行执行独立放大步骤，绝不混作一步提交），`audioMode` 为 `"native"` 或 `"none"`。纯文本可用。当前无法核实网页槽位是否收到指定图片，含首帧、尾帧或参考图的请求会在提交前被拦截。
- **单镜提示词**：聚焦单一连续主体运动、清晰运镜方向、光影与材质动态；需要同步音效时选用 `audioMode: "native"`，若计划后续叠加 Flow Music 独立配乐或独立旁白，可按方案选择 `none` 或在 `mixed_concat` 中控制原声增益。
- **防双扣与恢复**：Mac 关机或页面关闭后仍由北京服务端独立持有任务生命周期；若遇断连或状态未知，Frame 仅按原任务号只读查询恢复，不自动补发。完成卡改名后也须在原项目中唯一核对成片，再下载校验并回传；匹配有歧义时保持 `unknown`。
- **确认后执行**：提案生成后，请用户在提案卡片上核对当次提示词、参数、产出数量与 `flow_video_credits` 实时总价，点击确认按钮后再执行。
