# Frame v1 的行为约定

本文件解释 [OpenAPI](openapi.json) 和 [JSON Schema](contracts.schema.json) 的使用语义。当前修订为 **0.1.77**；接口字段、错误码及可选项以这两份机器可读文档为准。Schema 是 HTTP、SSE、工具和执行端口的同一形状来源。

**0.1.77 异构富文本带图长文（11 台 `article` 矩阵）、搜索/AI GEO 外链导流净化与 A/B 多候选标题**

- 扩容多模态分发票据上限：`SocialPublishAsset.ordinal.maximum` 升至 `128`，`SocialPublishDispatch.assets.maxItems` 与 `SocialPublishDispatchTarget.targetAssetKeys.maxItems` 统一升至 `80`，避免多配图深度长文触碰 35 项套图上限。
- 新增富文本分段与合规净化载荷 `SocialPublishArticleSanitizedCounts`（记录外链剥离 `externalLinks`、裸 URL/网盘清除 `bareUrls` 与私域导流话术清除 `leadGenPhrases` 计数）、`SocialPublishArticleSegment`（`kind: "html"` 语义 HTML 段与 `kind: "image"` 本地票据图片段）及 `SocialPublishArticleRichPayload`（同时携带 L1 含 `【插图 k】` 占位锚点的 `fullHtml` 与 L2 有序交错 `segments`）。
- `SocialPublishPlatformCopy` 新增可选 `alternateTitles`（最多 5 条单行 A/B 候选标题，适配今日头条最多 6 标题 A/B 与百家号双标题 A/B）与 `geoSummaryLead`（顶部前置核心摘要导语块以增强搜索与 AI 引擎摘录）；`SocialPublishDispatchTarget` 新增可选 `alternateTitles` 与 `articleRich`，将 `article` 模态从 4 台扩展至 11 台（主力微信公众号 `server_api` + 知乎专栏 `.docx` 导入；扩展百家号 `?type=news`、今日头条图文、B站 Opus 专栏、抖音 8000 字长文、企鹅号富文本带图升级、大鱼号图文、支付宝生活号+图文、新浪微博头条文章 `card.weibo.com` 与百度文库 `.docx`）。

**0.1.76 播客 `-16 LUFS` 音频合成、自托管 Podcast RSS 2.0 同步、商业音乐三件套与国内 23 平台全覆盖**

- `UploadMime` 与 `MediaContent.mimeType` 新增 `audio/mp4`（兼容 `.m4a` 实录音频），字幕下载 `GET /artifacts/{artifactId}/revisions/{revisionId}/subtitles` 查询参数 `format` 新增 `lrc`（标准 `[mm:ss.xx]` 时间轴歌词）；`ProductionSpec.operations`（及提案请求 `operations`）、本地渲染 `inputs` 与 `ExecutionInput.resolvedInputs` 上限统一放宽至 `48`（槽位 `0..47`）；`RenderParameters` / `RenderInputParameters` 新增纯音频播客拼接分支 `AudioPodcastParameters`（`assembly: "audio_podcast"`, `segments` `1..48` 含自然气口 `pauseAfterMs` 与章节标题 `chapterTitle`，可选片头片尾 `music` 避让与 `-16 LUFS` 响度标准化）。
- `DomesticVideoPlatform` 扩充至全部 **23** 个国内主流内容平台，新增 `xiaoyuzhou`（小宇宙播客）、`ximalaya`（喜马拉雅）、`tme_podcast`（TME 声播 / QQ音乐播客）、`tomato_audio`（字节番茄音频）、`tencent_musician`（腾讯音乐人 `y.tencent.com`）、`netease_creator`（网易云音乐创作者中心 `creator.music.163.com`，双模态支持 `music_release` 与 `podcast_episode`）、`douyin_musician`（字节炙热星河 `musician.douyin.com`）；`SocialPublishChannel` 新增 `podcast_rss`。
- `SocialPublishDraft` / `SocialPublishDispatch` 放行 `audio/*` MIME，`SocialPublishPlatformCopy` / `SocialPublishDispatchTarget` 描述上限扩至 `10000` 字以容纳完整时间轴 Shownotes；新增 `SocialPublishAudioReleaseConfig`（绑定专辑封面、伴奏音轨、`.lrc` 歌词及词曲编唱元数据）与 `SocialPublishMusicMetadata`，允许同一 `audio/*` 修订在 `podcast_episode`（8 台：小宇宙/喜马拉雅/小红书播客/微博播客 RSS 四同步 + TME 声播/网易播客/番茄音频/微信公众号音频 Web 预填）与 `music_release`（3 大商业音乐人后台三件套预填）之间显式指定 `modality` 独立保存草稿与投递。
- 新增自托管 Podcast RSS 2.0 专辑配置模型 `PodcastShowView` 与 `SavePodcastShowInput`（支持高熵订阅令牌轮换 `rotateFeedToken`）。

**0.1.75 有序套图产物（`ImageSetContent`）、禁网沙盒 `3:4` 杂志切卡、公众号小绿书 `newspic` 与 14 平台多图卡片矩阵**

- 新增 `ImageAspectRatio`（`16:9` / `9:16` / `1:1` / `3:4` / `4:3`），`ImageParameters.aspectRatio` 与 `Bootstrap` 能力摘要 `aspectRatios` / `resolutions` 同步扩展支持杂志竖卡 `3:4`（如 `1080x1440`、`1728x2304`、`1024x1536`）及 `4:3`。
- 在 `ArtifactHead.kind === "image"` 下新增有序套图修订内容 `ImageSetContent`（`format: "image_set"`, `items: ImageSetItem[]` [`1..35`]，可选 `aspectRatio`）；`CodeProjectParameters` 新增 `expectedMediaKind: "image_set"` 分支（`outputPaths` [`1..35`], `format: "png" | "jpeg"`, `width`/`height` `64..8192`, 可选 `aspectRatio` 与 `captions`），`ExecutionObservation` 新增可选 `blobs` 数组返回全部落盘卡片元数据；`DeliveryItem` / `ToolDelivery` 支持创建与修订 `format: "image_set"`，并支持基于 `baseRevisionId` 的 `replaceItems` 局部单张/多张替换（未替换页零拷贝沿用原 `blobId`）。
- `DomesticVideoPlatform` 扩充至 16 个平台（新增新浪微博 `weibo`，同时支持 `image_set` 9 图博文与 `video` 高清视频），并点亮 14 大 `image_set` 多图卡片阵地（小红书 18图、微信公众号小绿书 `newspic` 20图服务端直推、抖音图文 35图、B站动态 18图、微信视频号 9图、新浪微博 9图、快手 9图、头条微头条 9图、知乎想法 9图、百家号动态 9图、淘宝光合 9图、支付宝生活号+ 9图、大鱼号图集 2..25图、企鹅号组图 3..30图带逐图图注）。
- `SocialPublishDraft` / `SocialPublishDispatch` 放行 `image/*` MIME；`SocialPublishPlatformCopy` 新增可选 `selectedImageIndices`（显式勾选保留卡片下标，严禁静默截断超限卡片）与 `imageCaptions`；`SocialPublishDispatchTarget` 新增可选 `doubleHashTag`（双井号 `#话题#`）与 `targetAssetKeys`（按平台声明有序图片资产键子集）。

**0.1.74 带会话配图深度长文（`article`）、微信公众号官方草稿箱连接与 15 平台多模态分发**

- `MarkdownContent`（及 `DeliveryItem` / `ToolDelivery` 对应的文稿创建与修订分支）新增可选 `embeddedMedia`（`MarkdownEmbeddedMediaItem[]`，`maxItems: 64`），支持将本会话图片产物修订与 `blobId` 绑定到命名槽位 `slotKey`（正文中以 `![说明](frame-media://<slotKey>)` 引用）。
- `DomesticVideoPlatform` 扩充至 15 个平台，新增 `wechat_mp`（微信公众号，官方 `draft/add` 服务端直推通道，标题 `1..32` 字、摘要 `≤ 120` 字）、`zhihu`（知乎专栏 `.docx` 文档导入预填，标题 `1..100` 字）、`baidu_wenku`（百度文库 `.docx` 文档预填，标题 `2..50` 字），并为 `penguin`（企鹅号）扩展 `article` 原生 Markdown 预填支持；`SocialPublishPlatformCopy.title` 与 `SocialPublishDispatchTarget.title` 字符上限放宽至 `120`。
- 新增 `SocialPublishChannel`（`browser_extension` / `server_api`），`SocialPublishDispatchTarget` 新增可选 `channel` 与 `externalDraftId`（记录如公众号草稿箱 `media_id`），`SocialPublishDraft` 支持 `blobId: null` 与 `text/markdown` / `.docx` / `.pdf` MIME 类型，`SocialPublishDispatch.videoUrl` 与 `posterUrl` 在非视频体裁下允许空字符串 `""`。
- 新增个人微信公众号连接模型 `WechatMpConnectionView`（密钥 `appSecret` 严格只写不回读）、`SaveWechatMpConnectionInput` 与 `DeleteWechatMpConnectionInput`。

**0.1.73 音画视频化 36 槽渲染、多模态通用分发票据基座与国内 12 视频平台扩圈**

- `MixedConcatAudioMix` 新增可选 `audioBitrateKbps`（`192` / `256` / `320`）与可选 `audioCodec`（`aac` / `alac`），支持高品质音乐视频与 Hi-Res 无损音轨封装；`MixedConcatMusic.playDurationMs` 上限扩展至 `1800000 ms`（30 分钟）；`MixedConcatSegments`、`MixedConcatSegmentIds` 及本地渲染 `LocalRenderOperation.inputs` / `ProjectRenderRequestOperation.inputs` / `ExecutionInput.resolvedInputs` 输入槽上限由 `24` 扩展至 `36`（对齐 35 图动态轮播 + 1 配乐槽，保持 `EditService` 精选选段 `maxItems: 24` 不变）。
- `DomesticVideoPlatform` 由原 5 个主平台（抖音、微信视频号、小红书、B站、快手）扩展至 12 个国内主流视频创作者后台，新增 `toutiao`（今日头条）、`ixigua`（西瓜视频）、`baijiahao`（百度百家号 `videoV2`）、`penguin`（腾讯企鹅号）、`dayu`（阿里大鱼号）、`taobao_guanghe`（淘宝光合，限 `≤ 1.5 GiB` / `≤ 15 分钟`）、`alipay_life`（支付宝生活号+，限 `≤ 2 GiB` / `≤ 30 分钟`），B站新增音乐细分叶子分区（28 原创音乐、31 翻唱、59 演奏、193 MV）；`SocialPublishDraft.platforms`、保存/投递入参 `platforms` 与 `SocialPublishDispatch.targets` 解除固定 5 项限制，支持 `1..25` 项按平台唯一性校验并兼容存量 5 平台草稿记录。
- 新增多模态分发扩展类型 `SocialPublishModality`（`video` / `image_set` / `article` / `music_release` / `podcast_episode`）、`SocialPublishAssetRole` 与 `SocialPublishAsset`（有序资产描述符，最大 2 GiB），`SocialPublishDraft` 与 `SocialPublishDispatch` 向后兼容新增可选 `modality`、`dispatchTicketUrl`、`receiptsTicketUrl`、`assets` 字段及通用只读资产流端点 `GET /social-publish/tickets/{ticket}/asset`，保留原有 `videoUrl` 与 `posterUrl` 字段不变。

**0.1.72 视频上传容量扩展至 1 GiB、本地长片混剪与无痕去水印、分发票据回执**

- 单个视频上传与事实记录上限（`UploadForm`、`UploadFacts.sizeBytes`、`OpenUploadSession.sizeBytes`）由 `512 MiB` 扩展至 `1024 MiB`（`1,073,741,824` 字节）；图片（`30 MiB`）与音频（`100 MiB`）上限保持不变。
- 配合 `256 KiB` 最小分片尺寸，分片上传会话 `UploadSessionState.totalChunks` 与 `uploadedChunks` 上限扩展至 `4096`（分片序号 `0..4095`），`UploadChunkReceipt.chunkIndex` 上限同步扩展至 `4095`。
- 本地 `mixed_concat` 与 `edit_video`（`direct`/`patch`/`recut`）成片时间轴上限由 `120000 ms`（2 分钟）扩展至 `1800000 ms`（30 分钟），保留 `timed_narrated_concat` 与 `EditService` 精选建议 `120000 ms` 边界不变；`VisualPatchKind` 新增 `delogo_mask`（无痕边缘插值去水印遮罩）。
- `SocialPublishDispatchTarget` 新增可选字段 `customPoster`（`posterAtMs !== null`），区分显式自定义 1080p 封面帧与平台原生智能默认封面；超过 `128 MiB` 的大视频分发票据有效期自适应扩展至 `60` 分钟；新增免会话能力端点 `POST /social-publish/tickets/{ticket}/receipts`（要求 `Origin` 与 `x-video-factory-request: studio`），供扩展在工作台标签页已关闭时可靠回写终态回执。

**0.1.71 国内五平台分发权威查询与安全加固**

- 新增免会话能力端点 `GET /social-publish/tickets/{ticket}/dispatch`（及对应受控 CORS `OPTIONS` 预检），仅接受未过期的视频分发票据（`kind=video`），返回 `{ dispatch: SocialPublishDispatch }` 供浏览器扩展回源核验服务端权威发布参数；封面票据或未知票据返回 404，已过期票据在周期清扫前返回 410、清扫移除后返回 404，账号已停用或来源不在白名单返回 403。
- 票据端点在 OpenAPI 中补齐 `410`/`416`/`503` 与 `video/*`、`image/jpeg` 媒体类型声明；票据在持久化表按 SHA-256 哈希保存，服务端请求日志对票据路径段做脱敏；重放已过期投递单的同 `commandId` 返回 409；单账号创建投递受 60 秒窗口限流（429）；B站分区校验限定已核验叶子分区（215 美食记录、183 影视剪辑、182 影视杂谈，拒绝不可投稿主分区 181）。

**0.1.70 国内五平台视频分发**

- 分发目标固定为国内五平台：`douyin`（抖音）、`weixin_channels`（微信视频号）、`xiaohongshu`（小红书）、`bilibili`（B站）、`kuaishou`（快手）。读取 `GET /artifacts/{artifactId}/revisions/{revisionId}/social-publish` 仅作用于当前所有者的有效视频修订（`video/*`）；首次读取不落写事务，由服务端结合视频标题、关联已认可文稿/成片说明、字幕轨与媒体尺寸按各平台字数和标签上限生成初始草稿。
- 保存草稿与创建投递均校验启用平台的规则边界：视频号短标题去除首尾空白后必须为 6..16 个字符且仅含中英文、数字、空格及官方支持的书名号、引号、冒号、加号、问号、百分号、摄氏度、间隔号与连字符；小红书标题 1..20 字；抖音标题 1..30 字且标签至多 5 个；快手标题至多 50 字、正文至多 500 字且标签至多 4 个；B站标题 1..80 字、正文至多 2000 字且标签 1..10 个。未探测出有效正时长（`durationMs` 为空或 0）的视频仅允许默认首帧封面（`posterAtMs: null`）。定时发布非空时须距当前至少 2 小时且不超过 14 天。
- 创建投递必须显式提交 `confirmExternalPublish: true` 且至少启用一个平台；同 `commandId` 同正文幂等返回原投递记录，正文不同返回 409。投递签发 15 分钟有效、绑定精确视频修订与封面时刻的只读高熵票据，票据端点仅开放受控创作者后台与浏览器扩展读取，支持字节范围请求且不暴露会话凭据。浏览器扩展或前端桥接层通过 `receipts` 幂等回写各平台打开、填充、提交或失败状态。

**0.1.69 网页文本型号配置**

- `GET /settings/model-connections/text-capability` 只按协议、型号实际地址和精确型号 ID 读取本地规格。目录与已保存型号可附同一能力投影，账户通过显式目录读取声明的容量只对该账户及目录地址有效。
- 容量按字段记录 Pi 目录、已核规格、账户声明或兼容推断。已核规格和账户声明冲突时，建议取较小的可用值。输出建议也受 16,384 和建议窗口四分之一限制。兼容推断容量只供参考，缺依据的建议字段为 null。可靠上限用于校验，建议可由用户主动采用。
- 保存值与当前可执行配置分别展示，`default` 解析为本型号具体推理档位。单次请求的输出空间还受已使用的上下文和协议限制影响。新型号、变化的能力字段或执行身份、设默认和重新启用时校验相应配置。原样保留的历史值允许随无关修改传回，已冻结版本保留。

**0.1.68 继续制作、自动剪合和字幕回执**

- 工作台发送“用这版继续”时，`ReviewContext` 除 `workId`、`groupId` 和 `intent=continue` 外，还需提供 `itemId` 和 `source`。修订按 `artifactId`、`revisionId`、`digest` 核验。消息稿按 `messageId` 和原文核验。普通聊天仍可只带组信息。
- 先验证身份、会话归属并处理同命令同正文的合法重放，重放返回请求的当前状态。新请求缺少准确绑定或已偏离当前认可稿时，返回 409 `STALE_REVISION`。同组在途时只合并动作及来源一致的请求，发生冲突则返回 409 `RUN_BUSY`，不写新回执。领取及执行前再次检查来源。
- 回执丢失时，浏览器按账号和会话核对 `GET /conversations/{conversationId}/messages/commands/{commandId}`。未查到时，替代请求可带 `supersedesCommandId`。旧命令已受理则返回 409 `RUN_BUSY`，否则新命令受理与旧命令作废在同一事务完成，迟到的旧请求无法再次受理。
- `Proposal.autoEdit` 新增 `completed` 和 `failed`。仅 `stopped` 时按实际情况提供 `autoEditReason`，区分用户停手、要求变更及提案到期。接续结束不保证已有成片，播放和下载以真实交付为准。
- `SubtitleReceipt.cueCount` 表示回执所指修订的字幕条数。旧回执可能缺少该字段，需按指定修订读取。展示当前审阅状态时另行核对最新稿，不能把用户后来保存的新稿算作原始交付。

**0.1.67 实拍对话衔接。** 只有整版实拍按 `visual_and_dialogue` 授权精选时才安排自动衔接。模型可提出画面建议，本地根据选段顺序、词界、声音强度、画幅、锁定和预算核验，实际采纳的处理保存到本次不可变的 `EditDecision.assembly`。仅画面、口播和局部授权不触发整版处理。旧版没有此字段时沿用原剪点。

- `lCuts` 让下镜画面先出现，上一句原声继续播放。`covers` 在删段留下的短句中使用紧邻下镜的反应画面。二者仅消耗已入选下镜的无词前导，播过的画面不会再次从头播放。在紧凑剪辑中，短句前经核验的无词部分可以缩短（`trimStartMs`），反应镜头可从该段内更靠后的位置起播（`coverOffsetMs`）。`framings` 仅允许规定的近景预设。
- `order` 仍引用原始候选。方案的 `durationMs` 扣除了画面重叠和已缩短的空白。确认使用同一修订、同一组字幕引用。变更选段和分割会让旧的衔接失效。
- `mixed_concat` 的视频段保留 `inputSlot` 与 `startMs` 作为原声、字幕的基准。可选 `pictureSource` 只指定画面使用的已绑定视频槽与毫秒入点。声画使用同一个 `durationMs`，各自校验素材边界。可选 `framing` 对画面生效。
- 通用后期内核扩展（向后兼容）：`mixed_concat` 视频段支持可选 `timeAnchors`（严格单调、0.25x..4x 受限、相对本段画面的分段重定时，不修改原声轨、保持总帧数与切点准确，不宣称唇音生成）与 `flipHorizontal`（图片段亦可水平镜像）；`mixed_concat` 顶层与 `edit_video`（`direct`/`patch`）支持可选 `visualPatches`（最多 32 项，归一化 `[0,1]` 有限关键帧移动的 `blur_mask` / `text_patch` / `image_patch`，按 `cutClock` 精确帧序号门控消除非整帧切点错帧，`text_patch` 支持字号/描边/阴影/对齐用于独立已压字幕成片替换区间补字，图片贴片仅限本会话已验证图片修订，严禁外链/裸路径/滤镜注入，合成顺序严格为画面处理→贴片→数据字卡→字幕）与 `audioProtection`（`copy_if_compatible` 对单条未改动且兼容的独立成片 AAC 原声走码流复制，不兼容时回退既有 48kHz 重编码并在质检回执显式披露）；`RenderSubtitles` 新增可选 `windows`（仅在指定成片区间内烧录/封装已有同源字幕，严禁按相近时长跨源配字幕）；`edit_video.patch` 新增 `segmentTransforms` 与替换项 `timeAnchors`/`flipHorizontal`。
- 作品库新增「素材」查询 `GET /library/assets`（`LibraryAssetPage`）与只读工具 `list_library_assets`（`ToolListLibraryAssets` / `LibraryAssetSearchResult`），用于跨会话找回当前账号下未定稿/未采用的生成原片（Flow/Colab/其他视频、音频、图片）、上传素材、旧记录与已成功但无独立草稿的 `production_attempt_outputs`；排除已过期清理或文件不可用的记录，支持名称/来源/类型筛选、多版本选择与来源说明。`LibrarySelection` 新增排他分支 `{ kind: "library_asset", ref }`，发送时服务端重核归属、版本与文件完整性后物化进新会话，绝不放宽既有已定稿 `sourceVideo` 校验。Pi 查询只返回纯文本元数据，不构成外发授权，也不伪造隐藏引用。

**0.1.66 会员音乐未标价。** 仅 Flow Music 会员在可核对正余额且生成按钮未标价时，允许一次操作的提案显式携带 `credits: null` 和 `maxCredits: null`。提案须显示扣点未知，确认后单次提交。报价模式发生变化需重做提案。执行证据 `creditsQuoted: null` 时不填预估金额，账户差额单列，不当作逐笔实扣。视频仍必须有数字报价。

**0.1.65 选段、试听和复用。** `requirements` 修改核对事项，`choose` 选择目标版、保全版或按新字幕更新依据，`canvas` 修改画幅。都要携带当前任务版本、计划和字幕引用。原始 `targetMs` 不变。服务端重算保全候选，只有主动选择并成功升版后才可用相应 `budgetMs`。候选证据按源槽和原片半开区间定位，`coverage` 的 review 只表示待核对。金额、批准状态与有冲突的事项需在本版确认中提交 `reviewed: true`。缺项先恢复或调整要求。已提交任务的 `confirmedReview` 记录本次显式回听声明，缺省不推定用户核实过，重开时清除。确认时服务端重新校验依赖和投影，探测结束后在同一事务再次核对修订。重复命令只返回原回执，换内容会冲突。

按选段修订获取 `join`，`right` 是保留顺序中右侧候选的零基下标，最小为 1。响应为双声道 WAV，每侧至多一秒，使用预览原声。声音摘要中的配乐状态与候选来源可分别存在，旧版缺项不能推算为静音。`LibrarySelectionSource` 支持 `finalized_video`，必须指向同一用户可读的实际定稿版本。物化时重新核对身份和摘要，不回退到原件。

**0.1.64 剪点和分析范围。** 实拍选段可用 split 将未锁定镜头在源时间 atMs 处分成两段，保留前后两段和历史。首次扫描取消后重开仅重新排队本地分析。analyze_content 的 range 是这版全部候选原序的闭区间，first 与 last 从零开始。省略时仍需满足整版上限。每次授权只覆盖该区间，其他区间保留用户选择。混音的可选 windows 记录原配乐完成循环、淡入淡出后的 offsetMs、选用 durationMs 和成片 timelineStartMs，按成片时间有序且不重叠，首项与轨道入点一致。playDurationMs 表示取窗前的播放长度。

**0.1.63 选段协议。** `edit_video` 的 `suggest` 仅排队分析，`read` 返回进度与候选编号，`revise` 按全量顺序与锁定项产生后继版本。`EditCommand.analyze_content` 是单独的传输许可，绑定任务、准确 plan、字幕和原请求冻结的模型四元组，必须显式 `allowTransfer:true`。同命令不重发，重启不自动恢复向外请求。输出只允许原候选编号。最多 11 批内容判断与一次汇总。`EditCommand.confirm` 仅来自鉴权工作台，必须指定 commandId、expectedRevision、plan 和准确 captions。新任务只读取本会话下有权使用的文件。确认时先查同单回执，旧方案不能提交成新方案；取消和重试均不意味着提交。`reopen` 只恢复取消或制作失败后的建议。`direct` 使用原片坐标，`recut` 使用基准成片坐标；`restoreHeadMs` 从第一段原片的入点之前恢复。输入槽和合并后片段各至多 24，源片时间至 86400000 ms，成片至 120000 ms。`RenderSubtitles.otherTracks` 引用额外已认可音源的字幕；跨句时使用词边界或退回校对。

生产消息首发需 `x-frame-draft-send: 1`；原命令同一正文仍可无版本重放。所有工作台写入都需匹配 `Origin` 和 `x-video-factory-request: studio`。内部接口遵守所有者归属与鉴权，分块 PUT 使用 `application/octet-stream`。分析、生成、首段文字和最终下载是不同计时口径。

1. **会话、作品和版本分开。** 一个会话可容纳闲聊和多件作品。正式开始作品才建 work；选择素材、索要 Prompt、发布工程都不自动建作品或启动制作。`start_work` 的 title-only 调用保持原行为；用户明确开始视频并采用已有文稿时，可选 adoptContent:ContentSourceInput 引用准确已存在文本修订或消息。宿主核对归属和文本来源，以当前真实用户来源在同一事务创建 work、内容采用组/事项及该 work 的真实确认；不复制正文或创建文稿修订，不把独立稿 confirmationId 复用为 work 审批，也不自动制作。工具不能自报认可来源消息、身份或独立认可 ID。新 Work 只写有序 `reviewGroups`，每组有稳定 item 身份与准确 draft/approved。role 表示用途，媒体类型看 ArtifactHead.kind，不以标题猜类型。
2. **认可精确到单项版本。** ReviewConfirmation / ToolConfirmReview 的旧 work 分支保持无 kind 的 workId/groupId/items/action 形状，显式列出 group、item 与 ContentSourceInput；不加整组版本锁阻止未变化单项。独立稿分支为 `kind=standalone_artifact, artifactId, revisionId, action=approve`，仅认可无 work 的独立 script；不伪造 work，不创建提案或运行。ArtifactHead 的可选只读 standaloneApproval 保存真实 confirmationId、revisionId、approvedAt；改稿后可继续指向已认可旧版，读取旧修订沿用 read_artifact。只提交本次实际认可的项，空 items 不是“继续”。认可不改其他项，也不把新 draft 自动加入确认区；调整组成员、required 或建议内容要发布用户可见的后继组版本。
3. **认可与继续分别处理。** `approve` 只记录事实；按钮的 `approve_and_continue` 记录后只排一次普通请求。`confirm_review` 从当前真实请求读取认可来源，在同回合处理用户其余意图。全组已认可后“继续”是普通消息。旧分支的 `finalize_video` 只作用于准确最终视频当前修订并入库。新增 `kind=adopt_preview, workId, groupId, itemId, source:RevisionRef, action=finalize_video` 只将已交付准确预览同字节采用为成片并一次定稿；宿主原子核对必要认可、写新 video 及真实定稿，保留原 clip/修订/认可/run，不重编码或建新运行。只作为成片候选仍走既有 local_output 交付，保持草稿。三个确认分支 oneOf 排他；模型不能自报 owner/sourceMessageId。按钮来源必须匹配原结构化动作、目标和准确修订，approve/approve_and_continue 不可升级为 finalize；普通自然语言仍可明确一次定稿及复合动作。
4. **命令与边界。** HTTP 写请求携带工作台安全头和匹配的 Origin。命令按身份与正文重放；幂等冲突沿既有错误语义。消息/工具入口校验外部形状一次，随后内部类型化传递。受理时重新核对真实认可、当前范围、费用和有效期，这是状态/授权边界，不在 route/service/store 重复校验同一形状。
5. **实际输入与认可依据分开。** CreationBinding 和新制作快照冻结 `inputSources`、`reviewInputs`、purpose/scope。前者为实际执行来源，后者只列本次必须取得的创作认可及准确 confirmationId；服务端核实该确认事实存在且 subject/source 相同；认可的 group/item 属于上游来源，新产出可交付到同一 work 的另一组，完整保留这份引用。工程文件、素材选择、试做请求不自行变成认可。用户原消息可直接作为来源，不强制先发布成脚本。只保存实际用到的直接绑定，不从最新 head 反推历史。CreationBinding 的可选只读 adoptedFrom:RevisionRef 只在同字节采用时指原准确预览，沿原 inputSources/reviewInputs/projectRevision/projectRevisions/runId 追溯，不构造通用来源图或重采工程。
6. **局部试做与正式制作。** draft/preview 只取得当前明确目标及范围，允许使用此次试做的未认可稿；不能把许可扩成整片制作，或以 preview/clip 绕过正式范围必要依据。正式制作沿直接 binding 核对准确认可，初始样张可按范围具有空 reviewInputs。付费操作继续使用现有提案授权；纯本地动作不增加“确认 ¥0”卡。准备与受理共用判断，admit 不补造认可。
7. **运行来源与财务。** Run.origin 只有 proposal 或 local_request 两个真实分支，不另双写顶层 proposalId。新 ProductionSpec 标记 `paid_production` 并保留费用；LocalCreationSpec 标记 `local_creation`，保存真实 request/message、范围、来源、目标及仅本地 render operations。local run.finance 必须为 null，不伪造提案、user_action、authorization、预留或账单。生成、取消、供应商费用和最终产物是不同事实，unknown 不触发猜测性重发付费创建。
8. **本地制作冻结实际输入。** `publish_project` 持久化选定源码、模板、字体、锁文件、时间线、来源修订和宿主固定镜像，返回 kind=project 修订；它不认可、不执行、不逐文件交付 UI 卡。`render_project` / ProjectRenderRequestOperation.parameters 复用现有 RenderParameters 联合，接受 code_project、ordered_concat、narrated_concat、timed_narrated_concat、mixed_concat、audio_podcast，沿同一 kind=render 和既有 Worker 执行，纯本地批次不走 ¥0 提案。原生视频拼接输出 video，audio_podcast 原生音频拼接输出 audio；工程须先封存，image/audio/video 使用各自参数，PNG/音频没有 fps。ExecutionInput.resolvedProject 是宿主核对过的 blob 文件清单，不是任意脚本或宿主路径。LocalRenderOperation.musicSource 与付费 OperationSpec 的来源字段同义，仅由服务端从实际音乐输入解析并在 digest 前冻结，工具不能自填。正式代码样张和短预览也走这条路径，定稿只引用生成时工程。
9. **同次分配目标与交付。** 已有目标引用准确 group/item；新目标在同次交付或受理参数声明并由服务端分配稳定身份，返回 reviewTargets，不先造空媒体。`local_output` 只引用已登记落盘的 run/operation/outputSlot 或可信免费工具结果修订；目标由同次 reviewGroups 绑定，修订带准确 baseRevisionId，不能用可变裸路径补推来源。worker 直接使用同职责发布逻辑，完成批次等待用户，不再拉一次 Pi、不自动认可/继续/审计。
10. **后台生命周期与版本。** 运行输入不可变；聊天切到其他 work、回合结束、继续讨论新稿不改变在途归属。沿用每 work 在途受理限制；保存后继稿与独立认可仍可继续。明确取消只停止对应 run。旧运行回来时若目标已有后继稿，保留其可查看输出但不覆盖当前 draft。事件继续复用 artifact.delivered/work.changed/run.changed，进度来自实际 worker，不制造无来源百分比。ExecutionObservation.message 与 Run.issue.message 最长 9600 字符，容纳本地执行约 8KiB 真实输出尾部及退出上下文；诊断保持有界，取消仍是 cancelled，不新增日志或事件协议。
11. **作品库与持久选材。** LibraryVideo 以准确已定稿视频修订为身份并去重，保留既有 plan/content/originMessageId 含义，扩展冻结 project、实际使用 materials 和 reviewSources。明确保留工程资源与成片采用素材分开；历史缺项返回 null/[] 与 `provenanceStatus=not_recorded`，不拿新 head 补齐。LibraryMaterial.source 保留旧无 kind 的 RevisionRef，并接受 `kind=run_input, runId, operationId, inputIndex, blobId`；inputIndex 是准确冻结 operation.inputs 的零起始位置，范围沿每操作最多 48 个输入为 0..47。发送 librarySelections 时 sourceVideo 仍必填，旧素材转 artifact_revision、project_file 沿既有 project RevisionRef+relativePath，run_input 原样传入。宿主核对准确视频归属和定稿事实，并确认 run/operation/位置/blob 均属于该成片实际消费集合；坐标不独立授权访问 blob。媒体修订共享原字节并持久回传 Message，不列未消费候选，不为 raw 输入伪造来源修订；工程文件仍走 projectFiles。按钮认可不得同时携带选材；选择本身不制作，也不更改原作。
12. **媒体、工程下载与能力状态。** 二进制复用鉴权 blob 入口；工程文件用下载语义、受控 Content-Type 和 nosniff，JS/HTML/SVG 源文件不作为顶层同源网页执行，不新增公开上传。read_artifact 的图片/视频反馈帧作为真实 image blocks，时间用毫秒；只返回元数据不等于看过，转写/信号分析不冒充试听，未验证音频适配不注册空工具。Skill 发现 status 与 runtimeStatus 分开；未知依赖为 unchecked，ready 需要实际探测证据。普通聊天、健康检查、事件和创作环境不回显或持有真实 Key。
13. **可操作的受理缺口。** Proposal 与索引返回只读 acceptanceBlocker，缺认可、输入已变、能力不可用分别给 review_inputs/prepare_again/configure_capability。它从同一受理条件即时推导，不另外存状态。只有 state=ready 且 blocker=null 展示确认制作；明确拒绝后刷新事实，过期或缺项时不继续引导用户“回复确认就能制作”。
14. **一次历史读取兼容。** LegacyWork、旧 StageDraft/StageConfirmation/ToolConfirmStage、LegacyCreationBinding 与无 type 的 LegacyProductionSpec 仅为旧不可变记录和旧测试读取保留。旧 binding、plan_source、快照在共同读取边界一次规范化，保留原 JSON/digest/真实认可；不能回填缺失事实、重写旧 Pi 历史或让每个消费者各猜一遍。新消息/交付/制作意图不接收固定阶段双写字段；新回合只挂 confirm_review，不同时挂 confirm_stage。旧素材/工程缺项明确显示“当时未记录”。

免费配音的 `rate` 是生成语速，必须完整匹配带符号百分比；边界已对应生成后的准确音频字节。当前 narration 只支持增益、起播与补尾，时间线 cue 等于源边界加 `timelineStartMs`，不再次按 rate 缩放。同字节 `local_output/artifact_revision` 正式交付保留该准确修订已有的 `dub/sources`；跨会话作品库选择按当前修订的既有关联共享同 owner blob，不修改原归属。未记录的元数据不按 blob 全库猜配，普通工程文件没有准确绑定时不补造配音信息。

离线 contracts:generate/check 验证本地引用、外部 JSON 正反例、HTTP 连接和派生 TypeScript；它不证明实现 provider、真实沙盒、数据库迁移、付费服务或端到端旅程已通过。

PC 工作台的继续按钮发送 `ReviewContext.intent=continue`，仅用于 `mode=new` 且不带选材的同组继续。同一 owner、会话、作品、组已有 queued/running 的继续请求时，新 commandId 记录并返回同一个 requestId；请求结束后可再次继续。`approve_and_continue` 只在准确认可 payload 相同时复用，来源变更返回 RUN_BUSY，用户仍可单独认可新稿。普通聊天及未标记 intent 的组内修改指令保留各自请求。消息读取将原 approve_and_continue 的组投影为带 intent 的 reviewContext，以便刷新后恢复按钮状态；该只读投影不改变原认可事实。

SSE `request.progress` 是不带业务游标的暂态真实进展：requestId、单调 sequence、phase、面向用户的 label、updatedAt，不含工具参数、工具结果或思考内容。重连仅重放仍在执行的最新进展；进程重启可能无历史步骤，前端回退到真实请求状态。`text.delta.replace=true` 开始一段新的 assistant 答复，前端应先清除上一段流式文字再追加。最终持久消息保留最后一段非空答复，空错误收尾不覆盖已生成文字。正在执行 submit 的 worker 对外显示 running；持久 submit_started 仍保留未知结果保护，崩溃恢复或真实观测不确定时才显示 unknown，不猜测重发。

0.1.45 进展细节：`request.progress` 的可选 `workId` 仅在工具明确指向且核对属于当前会话时提供，原生文件工具沿已激活作品归属；`start_work` 完成后使用真实返回的作品 ID。`steps` 保留最近八次真实工具执行的当前状态，后续阶段和重连帧继续携带，终态随当前请求暂态进展一起清除。没有可证实的作品归属时省略，不从工具正文推测。

0.1.46 认可历史：`GET /works/{workId}/groups/{groupId}/items/{itemId}/approvals` 只读当前身份下准确事项的真实认可记录，每页最多 20 条，按创建序列倒序。游标固定初次读取水位并绑定作品、组和事项；翻页期间的新认可不混入旧页面。记录包含准确来源、认可动作和时间，不把普通修订历史当作认可，不补写或变更当前 draft/approved。前端在同一画布打开准确旧版本；认可与继续使用两个明确动作，认可成功不自动发送意见草稿或继续制作。

0.1.47 执行记录：原始用户请求消息的可选 execution 保存开始时间、结束时间和有界的最近真实进展；刷新与重启可读取，终态按消息 state 判断。SSE request.progress 仍不推进业务游标，终态清除的是活动流，不再丢弃消息上的执行记录。运行中未取得新帧时可用已保存的进展；终态中遗留 running 的步骤表示结束前未取得完成回执，不能显示成功。旧历史无记录时不编造。

新完成回合的 execution 会附带可选的 completionReason。自然完成、回合时限、工具调用上限分别记录为 finished、timeout、tool_limit。定位旧消息或刷新后沿此字段展示对应结果。历史记录缺值时展示本轮已结束。失败和停止继续按消息状态判断。

0.1.48 在业务事务内保留修订创建与用户消息的先后次序。作品库选材和免费配音完成后发送现有的 `artifact.delivered`。事件历史裁剪后仍可认可此前的准确稿件。作品库游标可顺序翻完新旧定稿。

0.1.49 的 Blob 读取按归属鉴权。媒体原件支持私有的 24 小时不可变缓存、ETag 和字节范围；`?download=1` 下载原件。工程文件作为附件，脚本按纯文本返回。Blob 路由设置 `nosniff` 和 `default-src 'none'; sandbox`。一次性工程执行只接收本轮选中的输入文件，只读目录为 `/inputs`；原有相对路径仍可使用。

0.1.50 中，Skill 的本地目录在 Pi 安装前核验，远程 Git 通过公共 HTTPS。Skill 可在 frontmatter 的 `metadata.frame.requires` 下提供 `bins` 和 `pythonModules` 字符串列表。工作台分别显示发现状态和实际沙箱的依赖检查结果。工作台登录、登出与业务写入共用已配置的页面 Origin 及 `x-video-factory-request: studio` 校验。登录与登出也校验公开入口的 Host。

0.1.51 中，用户带入的选材列在用户消息下。助手消息只列本轮正式交付或制作输出。已失去运行窗口的 steer 返回 409 REQUEST_NOT_RUNNING，消息、事件与命令回执均不落库。

0.1.52 增加当前用户的空间统计和过期媒体清理命令。定稿、已认可、在用媒体及有效制作输入会保留。已归档修订提供 archivedAt，下载返回 410 MEDIA_ARCHIVED。公开 /api/health 分别报告进程、数据库和创作宿主状态，供应商密钥仅在服务端执行边界解密。

0.1.53 开放 Pi 原生 Anthropic Messages 与 OpenAI 兼容 Chat Completions。连接保存只持久化配置。手动检查才向已保存的目录地址发送认证读取。普通 SSE 事件按实体版本合并，读回失败和断流恢复可重新取得快照。

0.1.54 的四种内置合成支持逐段画幅适配与静帧运动。准备阶段可省略成对宽高，按视觉来源继承，受理快照保存实际规格。工程文件可分段读取与单独下载；批次内视频的预览须验证所有者且不登记采用。

0.1.55 上传命令以文件摘要和版本核对重放。素材修订保存探测事实与用户权利声明，图片可通过 Pi 原生图片输入随消息提交。视频生成按槽位冻结首尾帧或有序参考图。

视频操作单独支持 31 个输入槽。Seedance 2.5 参考图最多 30 张，首尾帧采用首帧画幅，MiniMax H3 参考图最多 9 张，万相 3.0 最多 10 张。

0.1.56 新增基于来源边界的字幕审阅、导出与同一审阅事项的零费用本地微调。

0.1.57 新增冻结工程与非编时间线 ZIP、团队账号与预算，实际用量和逐笔对账事实。跨账号的作品库游标、来源视频和导出均返回 404 NOT_FOUND。

0.1.58 新增成员启停、角色调整与密码重置。成员列表修订递增，修改携带原修订与命令 ID。停用、重置密码或更换角色使该成员的旧登录失效。创作者通过 `GET /profile/budget` 读取个人和共享空间的预算用量，可附带自己的会话 ID。预算日、月按工作空间时区切分，在途预留跨期占用。附件响应包含 `nosniff` 和私有禁缓存头。

0.1.59 新增 `GET /settings/services` 目录快照：一条响应按固定顺序返回全部 15 项免费服务的当前配置，设置页挂载单次读取；单服务读取保留给重试与保存后回读。

0.1.60 新增 `ProviderConnection.protocol=colab` 原生视频通道，与方舟、MiniMax、万相在视频模型选择体系中共存；Colab 计算单元（`colab_cu`）、Flow 视频积分（`flow_video_credits`）、Flow Music 积分（`flow_music_credits`）、实际显卡、模型修订、权重缓存来源与分阶段耗时记录在 `ProviderUsage` 可选字段中，与厂商人民币 `Finance`/`BillingFact` 分开核算，账户余额差值仅作为观测值（`observedBalanceDelta`）标记，不伪造逐笔人民币扣费。Colab 的可选 `ProviderUsage.colab` 区分请求/分配卡档、拒绝原因、已证明挂载/复用/释放与测量来源；`RunOperation.usage` 只公开用量，不公开内部端点收据。`Run.colabTiming` 以受理和产物发布事实计算，分别报告首镜、全批所有镜头及成片可播放时间；缺测不补零。可选 `colab.driveWeightCache` 由已挂载版本化目录的权重回执给出；`drive_download` 与完整命中不同，旧 `drive_cache` 无证据时不得推断命中。可选 `colab.vaeVariant`、`colab.quantization`（`none` 即 BF16）、`colab.vramGiB` 与 `colab.hostRamTotalGiB` 只来自远端 worker 实测，数值单位 GiB；主机内存不是显存，缺测即省略，不按卡档推断显存，也不据此宣称画质或速度。

0.1.61 升级图片、视频、配音为同类多活模型池并统一制作前确认：`ModelEntry` 可选携带所属连接显示名、计费口径、算力单位、可选音色与能力边界；`ProductionSpec` 可选冻结准备当时的原默认快照（`defaultsAtPrepare`）、脱敏展示名（`modelLabels`）与操作选择来源（`selectionSources`），`AcceptanceBlocker` 新增 `MODEL_SELECTION_REQUIRED`（无默认且未明确指定型号时须先选型方可受理）；新增 `POST /proposals/{proposalId}/rebind` 在单事务内按准确原摘要确定性更换指定媒体操作的模型绑定与音色、重算报价并更新摘要；免费新配音（`edge-tts`）纳入同一提案确认与后台执行路径，保留音频、词级边界与字幕生成。

0.1.62 新增 `ProviderConnection.protocol=flow-browser` 云端浏览器会员执行通道与独立 `music` 音乐模型/操作类别（`MusicParameters`、`ExternalMembershipQuote`、`FlowExecutionEvidence`）：通过本机受限 Unix Socket 对接北京云端浏览器侧车，不伪造 API Key 或静态假报价，视频与音乐分别以 `flow_video_credits` / `flow_music_credits` 实时核价、冻结进提案摘要并严格独立核算；独立音乐不冒充 `speech` 旁白配音、不触发字幕生成，产物经 `ProductionBlobs` 登记为可播放、可混音的音频修订；未配置侧车 socket 的普通部署保持兼容照常启动。
