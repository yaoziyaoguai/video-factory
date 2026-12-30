# Frame Agent v1 接口索引

工作台 API 前缀是 `/api/agent/v1`。当前契约修订 **0.1.77**；HTTP 操作以 [OpenAPI](openapi.json) 为准，HTTP、SSE、Pi 工具和领域对象的结构以 [JSON Schema](contracts.schema.json) 为准。

**0.1.77** 扩容分发票据资产上限（`SocialPublishAsset.ordinal` 上限 `128`、`SocialPublishDispatch.assets` 与 `SocialPublishDispatchTarget.targetAssetKeys` 上限 `80`）以支撑多配图深度长文；新增异构富文本分段与外链/私域导流合规净化载荷 `SocialPublishArticleSanitizedCounts`、`SocialPublishArticleSegment`（`html` / `image` 交错段）与 `SocialPublishArticleRichPayload`（L1 `fullHtml` 锚点流 + L2 `segments` 交错贴图流）；`SocialPublishPlatformCopy` 新增可选 `alternateTitles`（A/B 多候选标题，最多 5 条）与 `geoSummaryLead`（GEO 核心摘要导语前置开关），`SocialPublishDispatchTarget` 新增可选 `alternateTitles` 与 `articleRich`，点亮百家号 `?type=news`、今日头条图文、B站 Opus 专栏、抖音长文、企鹅号富文本、大鱼号图文、生活号+图文与微博头条文章共 11 台 `article` 矩阵。详见[行为约定](agreement.md)。

**0.1.76** `UploadMime` 新增 `audio/mp4`（`.m4a`），字幕下载 `format` 新增 `lrc`；提案 `operations` 与渲染 `inputs`/`resolvedInputs` 上限升至 `48`，`RenderParameters` 新增 `AudioPodcastParameters`（`assembly: "audio_podcast"`，支持多主播气口、配乐避让与 `-16 LUFS` 标准化）；`DomesticVideoPlatform` 补齐最后 7 个音频与音乐人平台达 **23** 台全满格（小宇宙、喜马拉雅、TME 声播、番茄音频、腾讯音乐人、网易云创作者中心、字节炙热星河 `musician.douyin.com`），`SocialPublishChannel` 新增 `podcast_rss`，新增 `SocialPublishAudioReleaseConfig`、`PodcastShowView` 与 `SavePodcastShowInput`。详见[行为约定](agreement.md)。

**0.1.75** 新增 `ImageAspectRatio`（扩展 `3:4` 与 `4:3`）与有序套图修订 `ImageSetContent`（`format: "image_set"`, `1..35` 张 `ImageSetItem`，复用 `kind === "image"`）；`CodeProjectParameters` 新增 `expectedMediaKind: "image_set"`（单实例沙盒批量产出 `1..35` 张高清卡片），`DeliveryItem` 支持 `image_set` 全量组装与 `replaceItems` 局部单张/多张替换；`DomesticVideoPlatform` 扩至 16 个平台（新增新浪微博 `weibo`）并启用 14 平台 `image_set` 多图卡片矩阵（含微信公众号小绿书 `newspic` 20 图官方草稿直推），`SocialPublishPlatformCopy` 新增 `selectedImageIndices` / `imageCaptions`，`SocialPublishDispatchTarget` 新增 `doubleHashTag` / `targetAssetKeys`，`SocialPublishDraft` / `SocialPublishDispatch` 放行 `image/*` MIME。详见[行为约定](agreement.md)。

**0.1.74** `MarkdownContent` 新增可选 `embeddedMedia`（`MarkdownEmbeddedMediaItem[]`）支持带会话配图的深度长文主稿（`frame-media://<slotKey>`）；`DomesticVideoPlatform` 扩至 15 个平台（新增 `wechat_mp` 微信公众号、`zhihu` 知乎专栏、`baidu_wenku` 百度文库，并为 `penguin` 企鹅号启用图文模态）；新增 `SocialPublishChannel`（`browser_extension` / `server_api`）、`SocialPublishDispatchTarget.externalDraftId`，放宽 `SocialPublishDraft` / `SocialPublishDispatch` 支持 `article` 模态（`blobId: null`、`text/markdown` 与 `.docx`/`.pdf` MIME、空 `videoUrl`/`posterUrl`）；新增微信公众号只写密钥连接类型 `WechatMpConnectionView`、`SaveWechatMpConnectionInput`、`DeleteWechatMpConnectionInput`。详见[行为约定](agreement.md)。

**0.1.73** `MixedConcatAudioMix` 新增可选 `audioBitrateKbps`（`192/256/320`）与 `audioCodec`（`aac/alac`），`MixedConcatMusic.playDurationMs` 上限升至 `30 分钟`（`1,800,000 ms`），`mixed_concat` 片段与渲染输入槽上限升至 `36`；`DomesticVideoPlatform` 扩至 12 个视频平台（新增今日头条、西瓜视频、百家号、企鹅号、大鱼号、淘宝光合、支付宝生活号+）并补齐 B站音乐细分叶子分区；新增多模态通用分发票据结构 `SocialPublishModality`、`SocialPublishAsset` 与 `GET /social-publish/tickets/{ticket}/asset`（向后兼容保留 `videoUrl`/`posterUrl`）。详见[行为约定](agreement.md)。

**0.1.72** 单视频上传与事实记录上限由 `512 MiB` 扩展至 `1024 MiB`（`1,073,741,824` 字节），分片上传会话最大分片数扩展至 `4096`（序号 `0..4095`）；本地 `mixed_concat`/`edit_video` 时间轴上限扩展至 `30 分钟`（`1,800,000 ms`）并新增 `VisualPatchKind.delogo_mask`；国内分发新增 `SocialPublishDispatchTarget.customPoster` 与票据直写回执端点 `POST /social-publish/tickets/{ticket}/receipts`。详见[行为约定](agreement.md)。

**0.1.71** 新增免会话权威投递参数回源端点 `GET /social-publish/tickets/{ticket}/dispatch`（仅接受未过期的视频票据，返回 `{ dispatch }`），补齐票据端点 `410`/`416`/`503` 及 `video/*` 媒体类型声明，并加固 B站叶子分区校验、票据哈希存储、日志脱敏、停用账号拦截与限流。详见[行为约定](agreement.md)。

**0.1.70** 新增国内五平台（抖音、微信视频号、小红书、B站、快手）视频分发准备与投递契约：`GET /artifacts/{artifactId}/revisions/{revisionId}/social-publish`、`POST /artifacts/{artifactId}/revisions/{revisionId}/social-publish/draft`、`POST /artifacts/{artifactId}/revisions/{revisionId}/social-publish/dispatches`、`POST /social-publish/dispatches/{dispatchId}/receipts`，以及经显式外发确认后签发的 15 分钟短效只读媒体票据 `GET /social-publish/tickets/{ticket}/video` 与 `GET /social-publish/tickets/{ticket}/poster`。详见[行为约定](agreement.md)。

**0.1.69** 新增本地只读 `GET /settings/model-connections/text-capability`。已保存条目可附 `textCapability` 和 `textExecution`，目录可附 `textCapability`。保存命令沿用既有结构。详见[行为约定](agreement.md)。

**0.1.68** 在 `ReviewContext` 中用 `itemId` 和 `source` 绑定“用这版继续”的具体稿件，支持用 `supersedesCommandId` 取代尚未受理的旧命令。新增只读 `GET /conversations/{conversationId}/messages/commands/{commandId}` 返回已受理请求的当前状态。自动剪合区分已结束、失败和停止原因，字幕回执可带 `cueCount`。详见[行为约定](agreement.md)。

**0.1.67 实拍对话衔接。** 完整的画面与对白联合精选可返回 `EditDecision.assembly`。客户端以该版 `durationMs` 为成片时长，按 [行为约定](agreement.md) 处理画面与声音来自不同原片的区间。原有授权和确认命令不变。

**0.1.66 会员音乐未标价。** 仅 Flow Music 会员在可核对正余额且生成按钮未标价时，允许一次操作的提案显式携带 `credits: null` 和 `maxCredits: null`。提案须显示扣点未知，确认后单次提交。报价模式发生变化需重做提案。执行证据 `creditsQuoted: null` 时不填预估金额，账户差额单列，不当作逐笔实扣。视频仍必须有数字报价。

| 文件 | 用途 |
| --- | --- |
| [agreement.md](agreement.md) | 请求、交付、授权、快照与事件的语义 |
| [openapi.json](openapi.json) | 各路由的方法、参数、状态码与响应引用 |
| [contracts.schema.json](contracts.schema.json) | 领域对象、命令、错误与工具输入输出 |
| [examples.json](examples.json) | 合法与拒绝的固定示例（合成数据） |
| [consumer-example.ts](consumer-example.ts) | 使用派生类型的示例 |
| [ports.ts](../../../apps/studio/src/shared/agent/ports.ts) | TypeScript 端口与调用边界 |

在**仓库根目录**运行 `npm run contracts:check`。改动 Schema 后运行 `npm run contracts:generate`，提交权威文件和 [派生类型及运行时 Schema](../../../apps/studio/src/shared/agent/generated/)；不要直接编辑生成文件。检查是离线的，不验证真实供应商的帐号或计费。

**0.1.65** 新客户端读取选段的 `coverage`、`variant`、`budgetMs`、`complete` 与画布。缺字段按历史未核对处理。选方案、改事项、改画布沿用 `EditCommand`。接点试听走 `GET /conversations/{conversationId}/edits/{jobId}/join`，查询参数为 `revision` 和 `right`。定稿引用采用 `LibrarySelectionSource.finalized_video`。逐轮正文间隔、分析时长分项均可缺省，保留零值和 null 的区别。详见行为约定。

**0.1.63**：所有工作台写操作要求同源 `Origin` 和 `x-video-factory-request: studio`；生产新消息另带 `x-frame-draft-send: 1`。缺失或过旧返回 409 `STALE_REVISION`，已受理同单同正文重放仍为 202。`x-internal` 标记的归档、分片、计时、诊断和选段只供登录工作台使用，不是公开接口。`GET /health` 是单独注册的例外。`edit_video` 不具有授权传输、确认剪辑或付款能力。`analyze_content` 和 `confirm` 仅从鉴权工作台提交，不能互相替代。上传支持 MOV，兼容预览引用为 `UploadFacts.previewBlobId`，下载始终取原件。

日常操作先读 `GET /bootstrap`，再读取会话快照。设置、素材、作品库和制作记录各有独立操作，订阅则使用会话的 `/events`。登录走 `/api/auth/session` 和 `/api/auth/login`；部署探针走 `/api/health`，不属于此业务协议。

本次跨边界类型均从同一个 Schema 派生：

| 边界 | 导出类型与含义 |
| --- | --- |
| 审阅事实 | `Work`、`ReviewGroup`、`ReviewItem`、`ReviewConfirmation`；新写入不再携带 stage/stages |
| 来源绑定 | `CreationBinding`、`ReviewInput`、`ReviewInputInput`、`CreationPurpose`；实际输入与必要认可分开 |
| 交付与目标 | `ToolDelivery`、`LocalOutputInput`、`ReviewGroupTarget`、`ReviewItemTarget`、`ReviewTarget`、`FrozenReviewTarget`；同次分配新身份 |
| 工程工具 | `CreativeProjectContent`、`ProjectFile`、`ToolPublishProject`、`CodeProjectParameters`、`ToolRenderProject`、`LocalCreationReceipt` |
| 运行与快照 | `RunOrigin`、`ProductionSpec`、`LocalCreationSpec`、`ExecutionSnapshotSpec`、`StoredExecutionSnapshot`、`ExecutionInput`；本地财务为 null |
| 作品库引用 | `LibraryVideo`、`LibraryMaterial`、`LibraryAsset`、`LibraryAssetPage`、`LibrarySelection`、`LibrarySelectionSource`、`ToolListLibraryAssets`、`LibraryAssetSearchResult`；Message 持久回传准确选材 |
| 可操作状态 | `SkillPackage.runtimeStatus/runtimeMissing`、`Proposal.acceptanceBlocker` 与 `AcceptanceBlocker` |
| 免费配音 | `ToolDubFree`、`DubFreeResult`、`DubbedSpeechMeta`、`SpeechBoundary`；准确音频修订保存原文、生成参数与源时间边界 |

0.1.44 增加显式继续按钮的 `ReviewContext.intent=continue`：同一作品/组已有排队或运行中的继续请求时返回原回执，普通文字指令不合并；准确的 `approve_and_continue` 同样防重。SSE 增加暂态 `request.progress`（实际步骤、更新时间），`TextDelta.replace` 标明新的答复替换先前流式答复。不新增数据库迁移。

0.1.43 将确认动作区分为原作品项确认、独立文稿认可（`StandaloneArtifactConfirmation`）与预览采用定稿（`AdoptPreviewConfirmation`）。消息保留原始 `reviewConfirmation`，`start_work.adoptContent` 可采用已有文稿，`CreationBinding.adoptedFrom` 保留同字节采用的来源。纯本地制作沿 `render_project`，作品库可选择准确 `run_input` 原始素材；本地错误保留有界执行输出。具体语义见 [行为约定](agreement.md)。内部 migration23/24 保存确认事实及准确操作产出关联，不新增公共 HTTP 路由。

0.1.42 付费制作意图与快照增加可选 nullable `outputTarget`（`ReviewTarget`）：新的最终视频提案必须显式声明交付到的组/事项，受理时冻结为 `frozen_target_json`；消息增加可选 nullable `reviewContext`（`ReviewContext { workId, groupId }`）表达本条消息指向的创作与审阅组，与 `reviewConfirmation`/`proposalRef`/artifact `target` 互斥。仅新增 `messages.review_context_json` 一列。

0.1.41 修正 `ToolDubFree.rate` 为完整匹配，与 `DubbedSpeechMeta.rate` 一致：`+0%`、`+10%`、`-10%` 保持合法，`+10%extra` 在工具入口拒绝；不新增字段或 migration。

新回合使用 `confirm_review`、`publish_project`、`render_project`。`ToolConfirmStage` 等旧类型仅用于历史读取，工具映射不注册旧确认名；`LegacyProductionSpec` 保留无 type 的历史快照原形，`PaidProductionSnapshot` 允许提案回看旧快照，新的 `ProductionSpec` 必须有 `type=paid_production`。`LegacyMessageInput`、`LegacyToolDelivery`、`LegacyPrepareProposal` 等固定样例只检验历史可读性，不是新 HTTP/工具入口的兼容分支。

`examples.json` 使用外部 JSON 形状覆盖精确单项确认、局部试做、工程三种媒体、本地无财务、源文件/素材复用与拒绝案例。`consumer-example.ts` 同时检验消费方静态类型。离线检查不等于真实 provider、迁移、隔离执行或端到端验收；这些证据由对应实现测试提供。

0.1.45：`RequestProgress` 可选携带经同会话归属核对的 `workId` 和最多八条真实 `steps`。`RequestProgressStep` 只包含步骤 ID、受控标签、running/completed/failed、时间与可选作品归属，不含原始参数或工具输出。重连回放沿用原暂态帧，不制造历史持久事件。

0.1.47：Message.execution 可选携带原始用户请求的持久执行记录（开始/结束时间及最新 RequestProgress，最多八个实际工具步骤）。旧消息没有记录时为空，不回填推测步骤。SSE仍是无游标暂态流；终态消息的正常版本事件携带记录，不追加每步业务事件。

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

0.1.61 新增 `POST /proposals/{proposalId}/rebind`（`RebindProposal`）、`ProposalDefaultsSnapshot`、`ProposalModelLabel`、`OperationSelectionSource` 与 `AcceptanceBlocker` 的 `MODEL_SELECTION_REQUIRED` 分支，`ModelEntry` 可选携带连接别名、音色清单、计费口径与能力摘要。

0.1.62 新增 `ProviderConnection.protocol=flow-browser`、`kind=music`、`MusicParameters`、`ExternalMembershipQuote` 与 `FlowExecutionEvidence`；`flow_video_credits` 与 `flow_music_credits` 实时网页核价冻结进提案摘要且严格独立，音乐与配音分离。
