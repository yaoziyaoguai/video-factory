# Frame 工作台图解与配置手册

[返回项目首页](../../README.md) · [剪辑上传素材](#用自己的素材剪片) · [配置模型](#默认模型与制作前确认) · [部署服务](deployment.md)

这里保留了工作台的操作步骤、模型配置、数据表和部署说明。命令从仓库根目录运行。图集中包含早期版本的浅色界面、演示环境和概念图，当前选段卡与真实生成记录见[首页实例](../../README.md#实测记录)。模型、价格、可用选项以当前连接的确认卡为准，线上版本以实际发布记录为准。

![帧间 Frame：浏览器里的云端视频创作工作台，展示三支真实成片取帧与先看稿、过确认门、冻结制作并定稿入库的创作脉络](../images/readme/hero-showcase.jpg)

> 封面右栏取自阿里云正式环境三支真实成片：《我们真正看见的宇宙》（90 秒太空纪录短片，62 秒处取帧，影像署名 [NASA、ESA、CSA、STScI · Webb 船底座星云](https://science.nasa.gov/asset/webb/cosmic-cliffs-in-the-carina-nebula-nircam-image/)）、《5 秒咖啡特写》（火山方舟 `doubao-seedance-2-5-260628` 生成镜头，2.35 秒处取帧）、《从土壤到餐桌》（10 秒实拍剪辑短片，8.3 秒处取帧，素材署名 [David Roberts / Pexels](https://www.pexels.com/video/time-lapse-of-seedlings-8522207/)）。

## 目录

- [它能做什么](#它能做什么) · [四大创作引擎](#四大创作引擎) · [用自己的素材剪片](#用自己的素材剪片) · [创作与确认闭环](#创作与确认闭环)
- [界面一览](#界面一览) · [多作品与模型配置](#多作品与模型配置) · [审片、作品库与专业交付](#审片作品库与专业交付)
- [架构](#架构) · [系统总览](#系统总览) · [一次对话的生命周期](#一次对话的生命周期) · [从认可到成片（五路如实结算）](#从认可到成片五路如实结算) · [代码执行隔离](#代码执行隔离) · [云端浏览器侧车隔离](#云端浏览器侧车隔离) · [数据模型](#数据模型) · [仓库结构](#仓库结构)
- [自托管与本地运行](#自托管与本地运行) · [默认模型与制作前确认](#默认模型与制作前确认)
- [发布与部署](#发布与部署) · [生产拓扑与原子切换](#生产拓扑与原子切换) · [备份与恢复](#备份与恢复)
- [文档与验证](#文档与验证)

## 它能做什么

![创作者在环工作流概念图：从对话构思与分镜草稿、绿色审阅确认门到多轨成片与音轨交付](../images/readme/creator-loop-banner.jpg)

![阿里云正式环境产出的三类真实成片：模型生成镜头、代码排版渲染与实拍素材剪辑](../images/readme/real-works-triptych.jpg)

*上图成片及第三方素材出处：《5 秒咖啡特写》（0.6 秒与 4.15 秒取帧，Frame 经火山方舟 `Seedance 2.5` 生成）；《我们真正看见的宇宙》（31.5 秒与 83 秒取帧，Frame 渲染章节标题与字幕，观测素材署名 [NASA/JPL-Caltech PIA25406](https://images.nasa.gov/details/PIA25406) 及 [NASA ISS 4K Crew Earth Observations / Wikimedia Commons](https://commons.wikimedia.org/wiki/File:ISS_4K_Crew_Earth_Observations.webm)）；《从土壤到餐桌》（5 秒与 8.3 秒取帧，Frame 服务端编排剪辑，实拍素材署名 [adege / Pixabay](https://pixabay.com/videos/id-22983/) 及 [David Roberts / Pexels](https://www.pexels.com/video/time-lapse-of-seedlings-8522207/)）。*

### 四大创作引擎

![Frame 四大异构创作引擎与统一时间线：01 AI 多源生图生视频生音乐、02 禁网代码排版动画、03 开放版权实拍与曲库热榜、04 明确确认门与成片归档](../images/readme/multimodal-channels-banner.jpg)

| 引擎 | 核心能力 | 典型接入 |
| --- | --- | --- |
| **01 · 模型选择** | 文本、图片、视频、音乐、配音各有一个默认选项。可在对话中点名，制作提案支持按镜头调整 | Gemini 4、OpenAI（GPT-6 / Image / Realtime）、火山方舟、阿里云百炼、MiniMax、Google Colab（`LTX-2.5`）、Google Flow（`Omni 1.2 Flash` / `Lyria`） |
| **02 · 禁网代码渲染** | 用自定义脚本绘制数据图表、片头字幕、动效转场，在无外网、无密钥的隔离容器中渲染输出 | `frame-creative` 温热池 + 一次性容器（`--network none`、只读根、1 GB / 2 核） |
| **03 · 开放素材与免付费服务** | 检索高清实拍、馆藏公版影像、免费背景音乐、热点选题与免外部计费中文配音，采用时保留作者与许可信息 | Pexels、Pixabay、Unsplash、Wikimedia Commons、NASA、The Met、Cleveland Museum、Internet Archive、FreeToUse、Incompetech、NewsNow、Edge 免费配音 |
| **04 · 确认门与专业交付** | 新生成媒体需先确认提案和费用条件。成片支持词级字幕直出与主流非编工程导出 | `MP4`、`SRT / VTT`（优先复用 TTS 词级边界，回退离线 Whisper ASR）、`FCPXML`、`OTIO`、剪映草稿包、离线可复现工程 `ZIP` |

### 用自己的素材剪片

在新对话里把视频拖到作品区，或点「选择素材」。手机上可直接用输入框旁的「上传素材」。写下想保留的内容和时长，例如「剪成十秒内的活动通知，删掉闲聊，保留集合时间、集合地点和要带的物品」。只想去掉片头时直接说「剪掉开头三秒，保留原声」。

确认素材使用权后就能边上传边写要求。上传通过分片会话推进，按文件如实展示排队、上传中、服务端核对、合并中、已就绪、已取消与失败重试阶段；浏览器收到网络错误导致回执未知时先与服务端核对已落盘分片，避免应用层重复上传已收分片（在本地 HTTP/1.1 复用连接未收响应即断链时，浏览器网络栈可能底层自动重发该次请求，属传输层限制，并非“任何断链绝对零重传”；HTTPS/HTTP2 下流或会话断开会上报协议错误并由前端先核对再续传），主动取消不会留下幽灵状态或刷新复活。上传期间切换到设置页或作品库再返回，草稿与在途上传均保持不中断。点「上传完成后自动发送」会等这一批素材全部就绪再发送一次，也可以取消预约自己点「发送」。如果其他标签页改了首页草稿，先核对文字和附件再重试。

输入框可以直接添加有权使用的 MP4、WebM 或 MOV，单个视频最多 512 MiB，一条消息最多 24 件附件。只上传不会开剪，仍可以先问问题。**本地剪辑**由运行 Frame 的服务端读写媒体。原件和必要的兼容预览在同一工作空间分开保存。手机 HEVC 需要服务端可解码；HDR 暂请从相册导出 SDR 副本。

- 明确范围：「保留 03:10–03:22 的原声」「删掉这版成片的 8–10 秒」。源片可以超过两分钟；本版输出至多 120 秒，合并连续同源区间后最多 24 段。直接交草稿，不购买生成媒体。改成片时明确按成片时间线定位，旧版仍可独立查看。
- 自动剪辑会先给建议。在对话中点「预览这版 · <时长>」（有待核事项时为「定位核对」，进度条为「查看选段」）进入统一剪辑工作区（窄屏不主动展开聊天抽屉或唤起输入键盘），按合并后的连续物理段顺序预演，并在同一视图对照原片总长、本版预计时长、每段来源范围与未选/删去原因（不暴露内部候选编号），按需展开「调整片段」或「查看删减」。未定位时可以点「改用字幕原词」，识音有误就先校对字幕，再点「用校对稿重新选段」。点「核对并剪辑」展开核对确认区，只有核对完毕并点 **确认剪辑 · <时长>**（如「确认剪辑 · 37 秒」）才开始渲染。
- 多段实拍有对白时，先核对要发送的缩略图和本地识音文字，再选择整版「画面+对白」精选。两人接话时，下一镜开头若有一段还没人开口的反应画面，Frame 可以先切过去，继续播放上一句原声。短追问也能这样保留，减少删去一段动作后道具突然出现的情况。片尾有人物反应时会结合目标和剩余时长决定是否保留。如果最后一句说完就要切断，可以在原话里说明「说完立刻结束」。如果最后一条原片没有指定必留时段，末句又离剪点太近，初筛会在后面还有动作、没有新对白且时长允许时多留一点时间。是否保留整个退场动作仍由整片选段决定。
- 这些处理随方案一起预演和确认。节奏紧凑时，会在词句前留出余量，适当缩短空白。预计时长已扣除重叠和缩短的部分。想看原始画面，仍可查看原片。手动改选或拆分后请再看一遍接点，旧版自动衔接不会直接套在新顺序上。

- 出片后与改稿分离：同作品存在多版成片时按修订号与时长清晰区分（如 `v1 · 37 秒` / `v2 · 52 秒`）。点「播放成片」一键直达对应成片播放；点「继续修改」直接打开并聚焦可操作调整区（不擅自派生新任务），可选择「基于当前成片微调」或「回到原片调整」。需要找回未入选的原素材时，点「回到原片调整」（旧版为「基于 <版本> 回到原片调整」）会基于所选历史方案派生一份新的待确认草稿，保留全部未选片段与硬性必留约束并重置外发、字幕与回听许可，既不改写旧任务与旧成片，也不影响已认可或已定稿入库的记录。
- 核对事项按真实分析依据分类提示：仅在执行口播转写分析时标注「识音存疑」；实拍模式下，无本地对白依据时仅提示剪点边界或画面复核（不把合并后的内部窗或未选片段虚计为剪点），检出本地对白、人工分割后缺对白摘录或无声精选未保全对白时则额外提示对白待回听核对并支持一键恢复。口播模式下，识音存疑、重复、数字、金额、批准和否定句（含跨 6 秒否定）会提示回听；点「回听第几处」可逐个检查原声和当前字幕。首次扫描取消后，回到同一张卡重新分析原片；字幕加载中断时点「重新读取字幕」，已完成的分析可以保留。
- 例如「剪成十秒，讲清天气、路线和安全」。在「比较两版与调整要求」核对提取出的事项，可手动改成最多 12 项。系统按转写文字找对应原句，未提及、说法不一致或放不下时需要回听。保全版是满足当前锁定和已识别事项的短候选，可能超过十秒，仍受 120 秒和 24 段限制。手动锁定、改字幕后按新依据比较，单纯调序不丢掉保全候选。
- 实拍镜头可按原片秒数分割（两侧各留至少 0.25 秒），再分别删去或恢复。分割后播放头会留在切点附近并标明新切点未经模型重新分析；若原段含本地对白，两半不会复制旧台词，请回听核对。超过 66 段实拍或 528 段口播时按原序分批授权，合并后标为「局部模型精选」，记得核对整片顺序与时长。
- 口播依赖镜像内的本地识音与语音活动检测。「听原片前后」可听上下文；「试听剪后接点」可听接点两侧各最多一秒预览原声（未混音）；烧录字幕需支持 `ass` 滤镜的 FFmpeg，缺少时可改选软字幕。多段带对白的实拍短剧或同场戏（有声总长不超过 2 分钟）会在本地辅助识别对白以避开句内硬切与误删，不生成字幕稿；审片区区分「本地初筛」与「模型精选」，点「按目标精选（模型）」即可授权。默认「仅画面」只发每段 3 张缩略图，不附原媒体、文件名字段或本地对白摘录（剪辑目标指令文本仍会随请求发送，请避免在目标中填写隐私）；需要模型结合台词取舍时，可在授权卡切到「画面缩略图 + 本范围对白文字」，预览准确文字、张数与费用说明并重新勾选后再发起。切换方式、范围或换版后勾选会自动清空；若无视觉模型，直接手工选段即可。

**试用边界**　中文识音可能误识数字、同音词和否定，请回听核对。Flow 网页回传的视频如果带原声，Frame 会按确认的无声规格只保留视频轨，历史文件不变。取回较慢时可继续聊天，无需再次下单。详见[现场复核与已知限制](../agent/audit-execution-progress.md)。遇到回复慢，建议记录发送、首个可见文字、首个完整句、最长停顿、完整回答和任务出片各自的时间，附会话内请求编号即可。请勿粘贴密钥、登录信息或原始请求头。

对话请求发给本条消息实际选用的文本连接；图片和按需读取的画面可能作为视觉输入。本地候选分析不主动向外发送视频、转写稿或代理帧。点选「允许本次发送与分析」并发起后，按发起这次分析时锁定的连接提交剪辑目标指令文本、候选时间和所选授权内容（口播为范围内字幕文本；实拍缺省仅发每段 3 张缩略图，主动选择并重新勾选「画面+对白」联合精选时才附带范围内预览过的本地对白摘录，且受单次字数上限约束）；不附原媒体文件、文件名字段及未授权的本地对白摘录，但剪辑目标指令文本会随请求发送，请避免在目标中填写隐私。授权一次只用于生成新建议，最多 12 个模型请求，不代表同意渲染或付费生成媒体，服务重启或失败不会自动重发。只使用有权处理的材料。原生剪辑不消耗 Flow 积分、Colab CU 或生成媒体费用；对话模型、存储和本地算力仍可能有成本。

### 从几种来源做一条视频

1. 把实拍放进当前作品，说明角色、衣着、对白和必须保留的片段。比如「人都用原片，蓝外套保持不变，结尾保留那句早安。只缺窗外的雨景，先找免费素材」。模型会参考这件作品的约束和已有镜头。要核对实际画面，可以先做一镜小样。写进提示词的设定仍要对照画面检查。
2. 新镜头要用哪个来源，可以在对话里直接指定。免费素材也要留意许可和用途。遇到某个服务不可用，可以先看现有素材，或明确说「改用我上传的音乐」。指定来源不会因为失败就切到另一个付费模型。
3. 只想先看原片，说「用 Flow 做 20 秒」即可。要它出片后继续剪，明确说「出好后直接合并成 20 秒完整成片，剪辑交给你」。看清提案里的范围再确认。接续期间，当前对话模型可能分几次读取结果和安排剪辑，按实际调用计费。它只使用原委托范围内的素材做本地剪辑。另付费生成、外发给其他服务、主观选段确认和最终定稿各有自己的确认步骤。
4. 审片时先暂停，再说「这里换成窗外那条，保留人声和音乐」。也可以直接给出成片秒数。点「局部修改」会把当前版本和时间带到输入框，可以改完再发送。换画面后核对两个版本的剪点和声音。只想换音乐时，说清用哪一首、要不要保留现场声。只换已有素材不会重新购买镜头。
5. 导出前核对实际时长、分辨率、字幕和配乐署名。文件通过解码与声画检查，也请看一遍人物、动作、对白和关键数字。需要在手机看时，打开对应版本下载 MP4。

### 在原对话里改一个镜头

播放时暂停并点「引用」，或直接在对话里说出时间和想保留的内容。换画、核对和重新生成可以分别提出。

| 你想做什么 | 可以怎么说 | 回看时留意 |
| --- | --- | --- |
| 先定位问题 | 看看第 12 到 16 秒，跟前后镜头对比一下背包颜色。只看，先别剪。 | 看过哪些时刻，是否有足够的对照画面 |
| 沿用拍过的镜头 | 把这段换成上次拍的雪山远景，保留讲解、字幕和音乐。 | 有多个可能的文件或版本时，在作品库选中要用的那一条 |
| 调整说话节奏 | 讲到集合地点时画面慢了，尽量让停顿对齐，别改配音。 | 脸部动作、停顿和镜头接点，特别是人名与数字 |
| 修正画面文字 | 这块牌子上的地名错了，用我上传的正确图样盖住，镜头移动时要跟着走。 | 标牌开始和结束的位置，是否挡住人物或字幕 |

本地检查可标出黑帧、静止、静音和疑似重复的时间。明确要求对照画面时，支持看图的对话模型可以查看指定范围内的抽帧。要比较邻近镜头，请在同一句里说明。明确要求只用本地时，不把这些画面和识音摘录发给模型。聊天文字仍会发给当前对话模型。

调整画面节奏可以移动动作和停顿，无法凭空补出原片缺少的发音口型。独立 MP4 已经压进画面的字幕也不能像工程里的独立字幕轨那样自动恢复。优先在原作品里修改，回看新旧两版后再定稿。

### 创作与确认闭环

1. **对话与多版本草稿。** 给出目标，和 Agent 讨论内容。每一步产出的脚本、画面与声音方案、首帧、片段或成片都先进入草稿区，保留 `v1 / v2` 修订供对比和按时间码提意见；单回合取消 32 步硬顶，改为同因无进展防重试保护（仅在同一操作、同一实质参数且同一确定性失败原因连续无新进展达 3 次时中止，不限制正常长回合、轮询等待或有进展的推进）。文本模型遇到上游 `HTTP 429 / 401 / 404 / 5xx` 异常时给出明确脱敏分类提示，并在消息下方提供原地「重试本轮」与「切换文本模型」入口（进入「模型配置」后点「返回对话」或「返回当前对话」会回到原会话并保留已上传素材与草稿）。当上游明确提示当前供应商余额不足时，因同一供应商下的其他型号共用额度，服务端按本轮冻结配置核实其他真实服务域的唯一可选型号，并在固定系统通知末尾按白名单追加 `可改用「MODEL_ID」。`（无法安全确认则无推荐）；前端仅依据该系统通知并核对当前可用文本模型唯一性后提供一键预填 `切换到 MODEL_ID`（不自动发送、不改动默认模型池、不丢失已有草稿、不从历史或当前默认猜测、过期或不可用不建议）。
2. **分项认可，不自动扣费。** 只有你点过「认可」的具体版本进入确认区；认可只是保留成果，可以暂不制作，后续改稿也不会覆盖这一版。
3. **服务端直执与外部调用分流。** 免外部模型计费的服务端剪辑与隔离代码渲染按你明确提出的范围直接执行；凡涉及新生成图片、视频、独立音乐或配音（含免费配音），先在制作提案卡里展示具体连接、型号、音色、产出数量与分列费用（厂商人民币估价、Google Colab `CU`、Google Flow 实时网页积分 `flow_video_credits` / `flow_music_credits` 或 `¥0.00` 免费配音），你可一键沿用默认，也可在卡内整批或逐镜切换型号后再授权执行。
4. **冻结运行、智能字幕与定稿入库。** 受理时锁定本版输入与模型连接修订，继续聊天或改默认都不会改写这次任务。生成的视频先回到草稿区供审片；若成片绑定了唯一带词边界的 TTS 配音，生成字幕直接复用词级时间戳（无需重复跑 Whisper ASR）并防止产生重复未确认字幕项。对本用户本会话本作品中无词边界的已完成付费配音（如 MiniMax / OpenAI），生成字幕时按真实本地 ASR 词/段边界定时，并在完整跨度、首尾锚点对齐、无缺段且无否定偏离时直接映射冻结原稿，同时将既有配音与字幕草稿一并收入「配音与字幕」审阅组；若局部出现 ASR 数字或重度同音/专名差异，审阅条会标出具体句号、时间段与对照风险提示供重点核听（绝不自动认可，也不声称系统已核听读音），遇到首尾截断、缺段或否定偏离则保守保留真实转写。应用升级后对旧的本作品已完成配音重校字幕时，会优先复用已有未手改同源草稿的 `track.words` 直接升版，无需重做付费配音、不覆盖用户手工校对稿、也不改动已认可版本。满意后明确「定稿并入库」，成片、对应文稿、实际采用的素材版本与制作工程包一起归档，随时可带回新对话复用。

![从对话构思、草稿审阅、认可保留到服务端直执或提案确认门、后台冻结制作与定稿入库的完整闭环](../images/readme/creative-workflow.jpg)

以仍为当前稿的同类产物为基准，再次由服务端合成会在同一事项中接续版本。旧稿、认可和定稿记录仍可查看。代码工程的已知输入文件过大时，会在开工前提示换用较小文件。

## 界面一览

### 多作品与模型配置

**暗房双片头登录入口（线上实机）。** 采用定制暗房胶片放映机与审片调色台双场景视觉静帧（随应用静态打包，零外部图片请求），支持 `01 / 02` 片头场景切换、静音缓动播放控制、密码显隐切换与移动端自适应排版。

![暗房双片头登录入口：投影试片与调色台双场景切换（桌面与移动端实机界面）](../images/readme/login-atelier-showcase.jpg)

**作品总览（演示环境）。** 同一段对话里的多支作品按行对齐「未确认」与「已确认」，输入框底部常驻当前配置的默认模型摘要，点「审阅」逐项看稿。

![本次对话的多作品对齐总览](../images/readme/works-overview.jpg)

**默认模型与连接管理（演示环境）。** 顶部能看到各用途的默认型号。已有连接可直接编辑或查看目录。同一个连接可用于不同用途，无需重复添加。

![默认模型与连接管理，含文本、图片、视频、音乐和配音五种用途](../images/readme/model-pool-settings.jpg)

**制作前确认与按镜换模（演示环境）。** 提案卡常显本次涉及的连接、型号、音色与分列费用；以真实初帧发起多镜试拍提案时，既可一键沿用默认，也可只将单个镜头切换为池内的 Google Colab `LTX-2.5`（`CU` 与人民币估价分开核算）。

![制作提案确认与单镜切换模型演示](../images/readme/proposal-model-confirm.jpg)

### 审片、作品库与专业交付

**审片与定稿工作台（演示环境）。** 左侧继续对话，中间按时间码播放并审阅成片版本，右侧常驻未确认与已确认双区；认可后可直接审阅下一项，或以当前认可版本定稿并入库。

![审片工作台：左侧对话，中间播放成片，右侧并列展示未确认与已确认及定稿入口](../images/readme/workbench-review.jpg)

**找回原片，继续做下一版**

1. 在左侧或输入框旁打开「作品库」。选「成片」查看定稿视频及实际采用的素材和工程文件。选「素材」按名称、来源或类型查原片。即便从未定稿，也能预览已有的视频、音频和图片。
2. 可以直接问「找一下昨天用 Flow 做的展厅镜头」。助手先查名称、日期和来源等文字信息。选中想用的版本，带入对话，随新消息发送。Frame 会核对文件、版本和归属，引用原文件。搜索和预览都不会把画面发给外部模型。
3. 在对话里直接复用历史素材时，单条复用与同源多候选比选按不同范围核验：
   - **单条明确复用**：点名具体标题或唯一线索（如「复用昨天那条展厅空镜拿来用」）时，仅在当前账号全量作品库唯一命中且版本明确时引入；重名、跨作品或多版本未指定一律拒绝，可先确认或从「作品库 → 素材」选入。
   - **同源多候选比选**：当明确要求从某个具体项目的历史备选中比对选用并直接复用（如「在作品库里找上次做展厅导览时拍好的同场景口播备选，直接复用」），或在上一轮助手刚列出确切条数的候选后直接回指（如「你刚找到的这两条口播都可以直接取用」）时，Frame 仅在锁定的单一来源作品内（无作品归属的旧记录仅限唯一源会话），按精确引用逐项本地引入独立单版本候选（不按 4 条硬顶截断）；纯泛词、跨作品、条数不符、跨轮串话、第三方转述或未指定多版本均会拦截。
   - **同作不同候选的授权区别**：本地引入某条历史候选只把文件带入本轮会话，不自动授予模型看画面或转写对白的权限，也不会放开同一作品下其他未引入条目的查看范围；只有明确允许把对应候选的画面或对白交给当前模型比对时，才仅对本轮确切引入的候选放行相应检查。
4. 如果只需要一帧，说「把这条原片第 3 秒截成图片，留作下次的参考图」。图片在本地保存，记录来源与时间点。之后用它生成新镜头时，再核对制作提案。
5. 有原工程时，可以说「只换第 3 镜画面，保留旁白、原声、音乐、字幕和字卡，旧版也留着」。如果只上传了合成好的 MP4，请指定区间，例如「用第二条的开头替换第一条的第 8 到 11 秒，保留第一条的声音」。这会生成新草稿。已压进画面的文字和已混在一起的人声、音乐无法从合成文件里还原成独立轨道。

通过 Frame 生成并成功入库的外部原片，包括未选用的候选和部分失败批次里已成功的片段，受到清理保护。单独在其他网页完成的镜头需要先导入。已经被清理且没有可核对原件的记录无法用素材搜索恢复。

**作品库真实封面墙（线上实机）。** 已定稿成片按真实首帧封面与时长角标网格呈现，支持按准确修订版本一键带回新对话继续二创，并保留完整素材来源与许可清单。

![作品库真实视频封面墙：展示已定稿成片的真实首帧缩略图、版本号与时长角标](../images/readme/work-library-posters.jpg)

**多格式专业剪辑线与可复现工程交付。** 审阅或定稿成片支持浏览器原生一键下载多类后期文件：带精确词级/ASR 时间轴的 `SRT / VTT` 字幕、面向专业非编软件的 `Final Cut Pro XML (.fcpxml)` 与 `OpenTimelineIO (.otio)`、剪映草稿包，以及含 `README-RUN.md` 与 `ATTRIBUTION.txt` 的离线可复现工程 `ZIP`。

遇到分段变速、水平镜像、跟随画面移动的遮罩或贴片时，导出的 FCPXML、OTIO 和剪映草稿用已渲染的成片作为主轨，保留原素材，并附上 `EXPORT-LIMITATIONS.txt`。要单独调整这些效果，请在 Frame 原作品里继续修改。没有这些效果的工程沿用原有的分轨方式。

![专业后期交付生态示意：母版成片分流导出 SRT/VTT 字幕、FCPXML/OTIO 多轨剪辑线、剪映草稿包与离线可复现工程 ZIP](../images/readme/delivery-ecosystem-banner.jpg)

> 上述「作品总览 / 默认模型与连接管理 / 提案确认 / 审片工作台」截自隔离演示环境（载入三支真实成片帧与示例连接以展示交互，不发起外部扣费）；「暗房双片头登录入口」与「作品库真实封面墙」截自生产版本实机界面（不含任何密钥或个人凭据）。

## 架构

Frame 服务端是一个 Node.js 应用：Fastify 负责 HTTP 与 SSE，SQLite 与内容寻址文件卷负责持久化，前端是在浏览器里运行的 React 单页工作台。对话由 Pi 运行时驱动，Frame 把受控业务能力做成工具交给它调用；**Pi 无权直接触发付费媒体生成。** `ProductionService` 核验授权、冻结输入并预占额度，随后由 `ProductionWorker` 调用媒体通道和保存结果。

### 系统总览

![云端浏览器工作台、Pi 对话草稿侧、创作者确认冻结门与授权后 ProductionWorker 执行侧的架构边界](../images/readme/system-architecture.jpg)

- **对话与草稿侧**：承接聊天推理（Gemini 4、OpenAI GPT-6 等）、免费实拍与热点检索（Pexels、Pixabay、Unsplash、Wikimedia Commons、NASA、The Met、Cleveland、Internet Archive、FreeToUse、Incompetech、NewsNow），并通过宿主机窄接口调用禁网创作沙盒运行自定义渲染代码。
- **确认与冻结门**：校验用户明确授权，在同一数据库事务内锁定输入修订、四字段 `ModelBinding` 与预算占用。
- **授权后制作执行侧**：`ProductionWorker` 独立轮询并拆解镜头操作，经媒体执行网关调用厂商 API（OpenAI、火山方舟、阿里云百炼、MiniMax）、Google Colab（`Lightricks/LTX-2.5-distilled`，按 `CU` 独立记账）或 Google Flow 隔离浏览器侧车（`Omni 1.2 Flash` / `Lyria`，经只读 UDS 实时核价与回执取片），以及在云端应用容器内执行服务端媒体合成（FFmpeg 混剪、TTS 词级边界直出字幕 / 离线 Whisper ASR、受确认门保护的 Edge 免费配音）。关闭浏览器后制作任务继续运行，可在制作记录中查看结果或失败原因。

- **HTTP 路由**　鉴权、载荷校验、快照与 SSE。

  [`routes.ts`](../../apps/studio/src/server/agent/routes.ts)
- **AgentService 与执行器**　受理、会话串行排队、随时停止、上游错误脱敏分类与回执。

  [`agent-service.ts`](../../apps/studio/src/server/agent/agent-service.ts) · [`executor.ts`](../../apps/studio/src/server/agent/executor.ts)
- **Pi 运行时与工具**　上下文管理、Skill 加载、把业务能力交给模型调用。

  [`pi-runtime.ts`](../../apps/studio/src/server/agent/pi-runtime.ts) · [`pi-tools.ts`](../../apps/studio/src/server/agent/pi-tools.ts)
- **领域与授权服务**　草稿修订、认可、提案、确定性换绑重算、授权冻结、作品库。

  [`artifact-store.ts`](../../apps/studio/src/server/agent/artifact-store.ts) · [`creative-work.ts`](../../apps/studio/src/server/agent/creative-work.ts) · [`production-service.ts`](../../apps/studio/src/server/agent/production-service.ts)
- **ProductionWorker**　外部通道请求、异步轮询、五路账单与算力/积分事实登记。

  [`production-worker.ts`](../../apps/studio/src/server/agent/production-worker.ts) · [`production-store.ts`](../../apps/studio/src/server/agent/production-store.ts)
- **媒体执行网关**　图片、视频、音乐、配音各自的请求、实时核价与回执解析。

  [`image-generation.ts`](../../apps/studio/src/server/agent/image-generation.ts) · [`ark-media.ts`](../../apps/studio/src/server/agent/ark-media.ts) · [`wan-video.ts`](../../apps/studio/src/server/agent/wan-video.ts) · [`minimax-video.ts`](../../apps/studio/src/server/agent/minimax-video.ts) · [`colab-ltx-video.ts`](../../apps/studio/src/server/agent/colab-ltx-video.ts) · [`flow-browser-media.ts`](../../apps/studio/src/server/agent/flow-browser-media.ts) · [`minimax-speech.ts`](../../apps/studio/src/server/agent/minimax-speech.ts) · [`openai-speech.ts`](../../apps/studio/src/server/agent/openai-speech.ts) · [`edge-speech.ts`](../../apps/studio/src/server/agent/edge-speech.ts)
- **服务端媒体合成与导出**　云端容器内 FFmpeg 渲染、TTS 词级/ASR 字幕、FCPXML/OTIO/剪映/工程包导出。

  [`local-render.ts`](../../apps/studio/src/server/agent/local-render.ts) · [`subtitle-service.ts`](../../apps/studio/src/server/agent/subtitle-service.ts) · [`export-bundle.ts`](../../apps/studio/src/server/agent/export-bundle.ts)
- **免费服务与素材**　管理免费配音，检索素材、音乐和选题。

  [`free-service-settings.ts`](../../apps/studio/src/server/agent/free-service-settings.ts) · [`stock-providers.ts`](../../apps/studio/src/server/agent/stock-providers.ts)
- **隔离执行客户端**　经 Unix 域套接字调用宿主机创作宿主。

  [`creative-runner.ts`](../../apps/studio/src/server/agent/creative-runner.ts)
- **数据库**　表结构与迁移。

  [`db.ts`](../../apps/studio/src/server/agent/db.ts)

### 一次对话的生命周期

浏览器发出消息后收到 `202` 与命令回执。服务端按会话顺序执行回合，进度与产物通过 SSE 推回页面。

- **写命令可重放。** 创建会话、发消息、停止请求、换绑提案、受理制作、取消运行均携带幂等 `commandId`，重复提交返回同一张回执；基于过期修订号的操作返回 `409 STALE_REVISION`。
- **断线续订。** 每次状态写入在同一事务内追加一条有序事件（`message.changed`、`artifact.delivered`、`proposal.changed`、`run.changed`、`conversation.changed`）。页面重连先读完整快照，再按游标续订增量流。
- **停止与恢复。** 进行中的模型回合可随时中断；排队或运行中的制作任务可随时发起取消，进入 `cancel_requested` 由 Worker 安全收尾。上游文本模型若发生 `429`（区分免费层未开结算与频率限流）、`401/403`、`404` 或 `5xx`，前端直接展示分类建议并提供原地重试与模型切换入口。

### 从认可到成片（五路如实结算）

新生成媒体的制作从一份 `ready` 提案开始。设置页切换或清空全局默认只影响后续新提案，只要池内所用连接仍启用，已生成的待确认提案保持有效；仅当输入修订变化、所用连接停用或更换密钥，或提案超时，旧提案才转为 `stale / expired` 作废。在提案卡内整批或按单镜切换型号、调整音色时，服务端通过 `/rebind` 确定性重算报价并刷新摘要，无需重新唤醒文本大模型。

![提案卡换模重算、受理双冻结与五路如实结算流程](../images/readme/proposal-and-settlement.jpg)

确认开始后，运行拆成具体操作与逐次尝试（`Attempt`）；当供应商状态暂时无法确认时记为 `unknown` 留存原尝试，查明后再恢复或进入终态（`succeeded`、`failed`、`cancelled`）。超时后不会据此重复下单。费用、算力与会员积分按真实凭据分五路结算：

- **人民币权威结算**：逐笔外部账单明细匹配冻结连接与任务号，按实际净额结算。
- **未核实暂占额度**：厂商随结果先报用量而逐笔账单未到（或仅有无法对应单笔任务的汇总账单）时，继续跨期占用人民币额度并标为「待对账」，Worker 轮询账单核销后转为权威结算。
- **Colab 算力独立留证**：已实际发起云端 GPU 分配或运行的尝试记录卡型与 `CU` 用量证据，与厂商人民币账单分列披露，绝不伪造零元人民币账单。
- **Google Flow 网页积分独立核验**。视频必须有明确报价。Flow Music 在会员未标单价时显示余额与未知扣点提示，需确认后才提交，完成后展示可取得的账户余额差。音乐和视频积分分开记录，余额差可能包含其他消费或充值。
- **零元当场释放**：申请 GPU 前因缺凭据/参数被拦截，或采用免外部计费的 Edge 免费配音及本地合成时，当场记零元结算并释放预占额度。

额度以人民币「分」保存，每次受理同时核对会话、自然日、自然月三个上限；管理员在「我的 → 成员与预算」管理团队成员与额度。

### 代码执行隔离

Skill 中的自定义排版、数据动画与素材处理代码不在主应用容器内运行。主应用容器以非特权身份（`uid 1001`、只读根文件系统）运行且拿不到 Docker socket，仅能经只读挂载的 Unix 域套接字（`/run/frame-creative/runner.sock`）向宿主机上的 `frame-creative` 守护服务发起受限动作：

- **温热容器池**（默认最多 4 个，空闲 60 秒回收）承接读文件、列目录等轻量操作；**一次性容器**承接代码执行、导入导出与 Skill 同步，用完即删。
- 所有创作容器统一启用硬隔离：**禁网（`--network none`）、只读根文件系统、丢弃全部 capability、禁止提权、1 GB 内存 / 2 核 / 128 进程上限**。容器内没有模型密钥、业务数据库与宿主控制接口，仅挂载当前工程命名卷（7 天未用自动回收）。

### 云端浏览器侧车隔离

可选的 Google Flow（视频 + 音乐）通道运行在完全独立的容器 `frame_flow_browser` 中，与主站 `video_factory_prod` 和禁网创作沙盒实行进程、用户与卷级三层硬隔离：

![Google Flow 隔离浏览器侧车与三卷安全边界：主站 uid 1001 仅经只读 UDS flow.sock 通信，侧车 uid 1002 零 TCP 监听、三卷分离](../images/readme/flow-sidecar-isolation.jpg)

- **身份与权限分离**：侧车使用独立非 root 身份（`uid 1002`、`cap_drop: ALL`、`read_only: true`、最小 `userns` seccomp 策略），零公网端口、零 TCP 监听、零 CDP 端口。
- **三卷物理分离**：`flow_profile`（`0700`，配合会话 D-Bus + `gnome-keyring` 加密落盘 Cookie，口令由卷外宿主机 `0400 :ro` 挂载）、`flow_vnc`（仅在人工首次登录或二次核验时由 `scripts/flow_browser_login.sh attach` 经一次性口令 + SSH 转发接入）、`flow_api`（主站只读挂载套接字目录，经 `/run/frame-flow-api/flow.sock` 通信，彻底接触不到登录态与 VNC）。
- **幂等防双扣与滞留自愈**：所有提交按 `attemptId` 串行落账，点击后断线不重发；视频下载完自动退出详情页回到项目主网格采集扣后余额，即便旧会话停在 `/edit/<asset_id>` 场景页也会在下次核价前自动退回主工作台。

### 数据模型

核心外键链路：`conversations` 汇聚 `messages`、`works`（含 `work_review_confirmations`）与 `artifacts` → `artifact_revisions`（经 `revision_blob_links` 关联媒体）；`proposals` 经用户 `authorizations` 受理为 `production_runs` → `production_operations` → `production_attempts`，每次尝试关联产出 `production_blobs`、费用事实 `ledger_observations` 与待对账项 `pending_reconciliation`。完整定义见 `apps/studio/src/server/agent/db.ts`。

- **对话与命令**　`conversations`、`messages`、`requests`、`request_deliveries`、`events`、`command_receipts`、`tool_invocations`
- **作品与草稿**　`works`、`artifacts`、`artifact_revisions`、`revision_blob_links`、`work_review_confirmations`、`work_stage_confirmations`
- **提案与授权**　`proposals`、`authorizations`、`user_actions`
- **制作**　`production_runs`、`production_operations`、`production_attempts`、`production_attempt_outputs`、`production_input_locks`、`production_snapshots`
- **媒体与素材**　`production_blobs`、`material_candidates`、`material_blob_sources`、`material_search_batches`、`library_input_preparations`
- **账单与额度**　`ledger_observations`、`pending_reconciliation`、`budget_policies`
- **模型与服务设置**　`provider_connections`、`provider_connection_settings`、`text_model_settings`、`text_model_entries`、`text_model_versions`、`free_service_settings`、`additional_media_settings`、`additional_media_versions`、`ark_video_settings`、`ark_video_configuration_versions`、`credential_encryption_state`
- **账号与运维**　`studio_users`、`studio_account_settings`、`user_profiles`、`storage_cleanups`、`agent_schema_migrations`

### 仓库结构

- [`apps/studio/src/server`](../../apps/studio/src/server)　服务端，`agent/` 下是路由、领域服务、供应商端口、Worker 与数据库
- [`apps/studio/src/client`](../../apps/studio/src/client)　浏览器端 React 工作台
- [`apps/studio/src/shared`](../../apps/studio/src/shared)　由契约生成的类型与校验代码
- [`apps/studio/test`](../../apps/studio/test)　服务端与界面测试，全部使用替身，不需要真实凭据
- [`contracts/agent/v1`](../../contracts/agent/v1)　HTTP、事件流与工具契约：OpenAPI、JSON Schema、样例和离线校验
- [`docker/`](../../docker/)　基础镜像、应用镜像、创作镜像、Flow 浏览器侧车、生产 Compose 与 systemd 单元
- [`deploy/`](../../deploy/)　Nginx 站点模板、安全响应头、出口路由相关配置
- [`scripts/`](../../scripts/)　发布脚本与预演、创作宿主、Flow 浏览器驱动与 UDS API、备份与凭据轮换、离线识别安装
- [`perf/bench`](../../perf/bench)　首屏与发送性能的采样和棘轮
- [`docs/`](../../docs/)　架构、产品设计、部署手册、执行进度与 README 图集
- [`examples/briefs`](../../examples/briefs)　示例创作简报

## 自托管与本地运行

日常使用只需通过浏览器访问已部署的云端工作台；如需在本机开发或自托管运行服务端，需要 **Node.js 22.23.1**（或兼容的 Node.js 22 版本）、npm，服务端媒体处理使用 `ffmpeg` 和 `ffprobe`。首次安装原生依赖时可能需要 Python 3 与 C++ 构建工具。

```sh
npm ci
npm run studio:build
STUDIO_HOST=127.0.0.1 \
STUDIO_PORT=4478 STUDIO_DEV=1 \
npm run studio:start
```

浏览器打开 [本机工作台](http://127.0.0.1:4478/agent)。从左侧导航进入「模型配置」「免费服务」「Skill 管理」「个人设置」或「作品库」时，工作台会先呈现可操作的页头、返回对话按钮与加载反馈，并在当前登录与权限范围内合并并发读取（不缓存密钥、不自动试连供应商）；返回对话时保留原有输入框草稿与在途上传。首次使用请先添加文本连接并设定默认模型。可在「免费服务」启用免费配音、素材、音乐和选题来源，在「Skill 管理」查看内置的 `video-generation`、`colab-ltx-video`、`flow-video`、`flow-music`、`travel-prompt-kit` 或安装扩展。聊天需要已配置的文本模型；新生成媒体需要可用的对应型号并经提案确认。空数据库不会带入任何人的密钥、会话或素材。

### 默认模型与制作前确认

1. **在「模型配置」选择默认型号**
   - **连接管理**。要改密钥、接口地址或连接状态，找到原来的供应商，点同一行的「编辑连接」。从未添加过的账号才需要「添加连接」。更换默认值不会改写已经排队的请求或已确认的制作。
   - **挑选常用型号**。每种用途的模型池里可以放来自不同连接的型号。先选用途，再打开连接的目录，搜索名称或 ID，把需要的型号加入池中。平时只在池里选一个默认型号。单独添加不会替换已有默认，加入时也可以直接设为默认。
   - **查看供应商目录**。打开目录时优先列出适合当前用途的型号。切到全部可查看其他用途和暂未适配的型号。没有账户目录接口的供应商会显示本地支持的型号。实际调用还受账号权限与余额限制。
   - **对话中换文本模型**。把指令写在开头。比如「这次用 Gemini 4 Carbon 写片头」只影响本条消息。「后面用 Astra」或「切换到 Astra」仅影响当前对话。单独发送「恢复默认」即可清除选择。其他对话和团队默认保持原样。示例名称以连接实际支持的型号为准。简称对应多个型号时，请用完整 ID。目录暂时读不到时，先看网络和供应商返回的具体错误，已有选择不会被清空。
   - **没有默认文本模型时**，已选定可用型号的对话仍可继续。其他对话可以直接点名，例如「用 Luna 改写这段文案」。忘记点名时，输入框会保留原稿。
   - **可用范围**。已启用的文本型号可以直接点名。未事先登记的型号仅限单用户或团队管理员，在可唯一匹配、已启用且能核实精确能力的官方连接上按需查询。普通成员只用团队已启用的型号。纯切换不会向模型提问。指定视频、图片、音乐和配音时使用对应的已启用型号。
   - **图片、视频、音乐、配音**。每类至多一个默认型号，也可以取消默认，在提案里再选。说「用 Flow 做一条 8 秒视频」时，先在提案核对型号和费用。即使目标只有 8 秒，也会先交付完整的 15 秒原片。已启用的其他型号仍可指定。独立音乐可播放或混音。配音可在「免费服务」开启 Edge，与付费配音一起选择。
   - **同一作品仍有制作在进行**。打开提案的「查看制作记录」核对旧任务。即使供应商的结果待确认，仍需等它结束，原提案才可再次确认。报价过期时请重新核价。
   - **三类 Google 会员/算力网页通道（均需经提案卡显式确认，与人民币 API 账单严格分列，均不自动回退公开付费 API）**：
     1. **Google Colab（`LTX-2.5` 视频）**：在「模型配置 → 连接管理」选择或添加协议为 `Google Colab (LTX-2.5)` 的连接并勾选启用 `Lightricks/LTX-2.5-distilled`（适配规格：**单张冻结首帧图 + 动作提示词、`720p`、固定 `5` 秒、`16:9` 或 `9:16`、`native` 或 `none` 音频**；同批多镜复用实例，结束或取消时释放）。按显卡与实际运行时长消耗 Colab 计算单元（`CU`），人民币 API 费用为 `¥0.00`。API Key 填已同意 [`Lightricks/LTX-2.5`](https://huggingface.co/Lightricks/LTX-2.5) 门控协议的 Hugging Face Read Token（`hf_...`），或填 `host` 复用服务器凭据。首次启动检查缓存，并行下载缺失的权重。尽量一次说明同一批镜头，减少重复启动。分配结果未确认时先核对原任务，勿重复发起。
     2. **Google Flow 视频（`omni-flash-1.2`）**。在「模型配置 → 连接管理」选择或添加 `Google Flow (云端浏览器)` 连接，无需填写 API Key。在「视频模型」启用 Omni 1.2 Flash。对话里可以直接说「用 Flow 做 20 秒田野里的纸风车，横屏，保留原声」。这个例子会先生成两条 15 秒原片，各自可预览。默认等你发出剪辑指令。如果明确委托剪合，请先核对提案里写明的接续范围。目标时长支持 1 到 120 秒，没指定时默认生成一条。
        - 一张制作卡列出各段和所需会员积分。只需确认一次。单段使用 `16:9` 或 `9:16`，生成规格为 `720p`。确认卡把生成积分与高清预算分开。按 [Google 公布的费率](https://support.google.com/flow/answer/16526234?hl=en)，每条 15 秒原片升级到 1080p 最多另用 5 点，两条共预留 10 点。超出预算或不满足下载条件时优先保留原生 720p。最终清晰度按回传文件实测。
        - 预览两条原片后，可以说「按原目标合并成 20 秒，保留原声」。想精确控制剪点时，也可以说「第一段保留 12 秒，接第二段开头 8 秒，保留原声」。询问进度或查看原片不会发起剪辑。剪辑已有素材时只使用选中的片段。需要新画面时再单独指定要生成的镜头。
        - 想沿用同一位人物或同一件商品，可以选 1 到 3 张参考图，再说「用这些图做横屏走入展厅的镜头」。想指定构图，可以只选首帧，或分别指定首帧和尾帧。两种方式分开使用。图片支持 PNG、JPEG 和 WebP，合计最多 40 MiB。
        - 想改一个已有镜头，选一条 MP4 原片，说「只把外套换成浅蓝西装，去掉耳机，保留人物和背景」。想续拍，说「从这条原片的结尾继续拍」。一次选一个镜头，最长 15.1 秒，传输包连同文字最多 64 MiB。原片编辑和延伸暂不同时附加图片。整片超过限制时，先定位并剪出需要改的那一段。
        - 新镜头按最长 15 秒生成。编辑 10 秒原片时保留这 10 秒。延伸的结果以取回的视频为准，不承诺增加固定秒数。若高清版超出你确认的预算，保留可下载的 720p 原版。
        - 想在同一镜头里挑版本，可以说「这个镜头出两个版本供我选，先别剪」。一次支持 2 到 4 版，每版单独生成、计点和保留。例如，给新镜头出两个版本，每版都是 15 秒，回看后再选用哪一版。
        - 到制作提案里核对来源和操作。若网页无法确认已挂对素材，任务会停下，原件保留。提交状态不明时先查原单。在制作记录里预览结果后，再决定是否替换到原来的时间线上。
     3. **Google Flow Music（`flow-lyria`）**。在音乐模型中启用 Flow Music。在对话里可以说「用 Flow Music 给日出短片写一段 30 秒纯音乐，钢琴开头，最后一拍收住，交付 MP3」。Frame 支持官方作曲面板和 [Producer 聊天](https://support.google.com/flow/answer/17084348?hl=en)，会为聊天生成使用空白会话。网页显示总价时按报价确认。未标价时，Frame 核对当前入口、会员与可用积分，显示「本次扣点未知」。点「接受音乐扣点未知并开始制作」后，每项操作仅提交一次。若价格状态变化，请重新确认。时长是创作目标，网页可能返回完整曲目。制作记录显示回传音频的实际时长。下载后可直接试听和混音。
   - **需要登录或核查 Google 账号时的操作**：
     - **Colab OAuth 过期或未授权**：不发起 GPU 申请，按下方容器内 `ultra_config.py` 命令重新完成本人浏览器授权即可。
     - **Flow 视频恢复**：已提交的视频沿原任务号查询。即使完成卡改名，也须在原项目中唯一核对成片，再下载、校验并回传 MP4。匹配有歧义时保持待核对（`unknown`），不重新提交。
     - **Flow 登录与报价**：隔离浏览器复用持久资料卷中的登录状态。首次登录、会话过期或 Google 要求核验时，账号持有人按运维说明用 `scripts/flow_browser_login.sh attach` 接入已有窗口，完成后执行 `detach`。本机断开后，云端浏览器仍可独立运行。遇到 `AUTH_REQUIRED` 或 `QUOTE_UNAVAILABLE` 时，Frame 阻止新提案，不扣费。[Flow 浏览器运维说明](../../docker/flow-browser.md)

2. **在对话与制作确认卡选择厂商或具体模型**
   - **提前查看与对话点名**：对话输入框底部常驻只读「当前配置默认」摘要；你在消息中明确点名连接名、厂商或选用 `colab-ltx-video` / `flow-video` 等技能时，提案会优先绑定对应通道（若该通道未启用或缺少单张首帧等必要条件，Agent 会如实说明并列出池内可用项，绝不暗自替换成其他厂商）。
   - **一键沿用默认**：收到制作提案卡后，首屏无展开下拉框，直接展示本次涉及类别的 `连接名 · 型号名`、`默认` 标识、配音音色、产出数量以及分开核算的费用（厂商人民币估价、Google Colab `CU`、Google Flow 实时网页积分 `flow_video_credits` / `flow_music_credits` 或 `¥0.00` 免费配音），核对无误后按卡片提示确认。音乐若未标价，需要单独接受本次扣点未知。
   - **按类或单镜临时换型**：点击「**调整模型**」可整批切换某类别的连接/型号或配音音色；展开「**查看制作范围**」可针对单个镜头独立改用具体 Colab 连接或其他厂商（不满足该镜参数边界的型号会置灰注明原因，收起后仍常显单镜例外与「方案原默认」）。每次调整由服务端确定性重算报价并刷新按钮为「**按本次选择开始制作**」，也可随时点「**恢复本方案默认**」。

3. **生产服务器（Docker 容器）使用前需要的配置**
   - **常规厂商 API 与免费配音**：线上部署就绪后无需改动宿主机环境，直接登录网页在「模型配置」添加连接、启用池内型号并设置默认值即可（连接密钥由服务器 `$PROJECT_PATH/.env.docker.prod` 中的 `FRAME_CREDENTIAL_SECRET` 加密保存在持久卷 `/data/factory/agent`）；在「免费服务」开启 `Edge 免费配音` 即可直接使用镜像内置的 `/opt/frame-tts`。
   - **线上启用 Google Colab（`LTX-2.5`）视频通道**：生产镜像 `video-factory` 已内置独立 Python 3.12 环境下的官方 `google-colab-cli`（固定提交 `5cafdfaef456cfc7b3e218638c506df8f7088997`，位于 `/opt/frame-colab/venv/bin/colab`，已加入 `PATH` 且 `COLAB_CLI_BIN` 默认指向该路径，无需手工安装 CLI）、`ColabLtxVideoPort` 适配器、`.agents/skills/colab-ltx-video/scripts/{colab_ltx.py,ltx25_remote_worker.py}` 及 `scripts/{ultra_media_common.py,ultra_config.py}`；模型权重仍在云端 Colab GPU 侧拉取。线上首次使用前仅需完成本人的账号授权：
     1. 确认服务器境外出口可达 `colab.research.google.com`、`*.googleapis.com` 与 `huggingface.co`，在应用容器中将一次 Google OAuth 刷新令牌写入持久数据卷 `/data/factory`（滚动发布自动保留）：
        ```sh
        docker exec video_factory_prod python3 scripts/ultra_config.py google-auth-url
        # 在个人电脑浏览器打开输出的 URL 完成 Google 账号授权，再按隐藏输入提示写回容器持久卷：
        docker exec -it video_factory_prod python3 scripts/ultra_config.py google-auth-code
        ```
     2. 登录网页「模型配置 → 连接管理」选择或添加 `Google Colab (LTX-2.5)` 连接并勾选启用 `Lightricks/LTX-2.5-distilled`，API Key 填入已同意门控协议的 Hugging Face Read Token（`hf_...`，服务端加密存储；也可经 `docker exec -i video_factory_prod python3 scripts/ultra_config.py set-hf --stdin` 写入持久卷后在网页填 `host`）。未完成账号授权前，线上厂商 API 与免费配音完全不受影响，仅在选中 Colab 时于申请 GPU 前以 `¥0.00` 明确提示未授权。
   - **线上启用可选的 Google Flow（视频 + 音乐）云端浏览器侧车**：主站 [`docker/docker-compose.prod.yml`](../../docker/docker-compose.prod.yml) 默认将 `AGENT_FLOW_BROWSER_SOCKET` 留空，未启用侧车的普通部署可照常启动且不受影响。需要接入时，按 [`docker/flow-browser.md`](../../docker/flow-browser.md) 启动独立的隔离浏览器侧车，将仅含受限 UDS 套接字的共享卷 `frame_flow_browser_api`（与浏览器配置卷 `flow_profile`、人工登录卷 `flow_vnc` 彻底隔离，零公网/TCP 端口）以只读 `:ro` 挂入主站 `/run/frame-flow-api`，并在主站环境变量配置 `AGENT_FLOW_BROWSER_SOCKET=/run/frame-flow-api/flow.sock`；随后在网页「模型配置」添加 `Google Flow (云端浏览器)` 连接（不填 API Key）并分别在「视频模型」「音乐模型」勾选启用即可。

     侧车默认使用 Docker 的 DNS。需要使用既有 VPN 的解析器时，在侧车发布环境设置 `FLOW_BROWSER_DNS`，每次发布都在基础文件之后加载 `docker/flow-browser.dns.compose.yml`。[侧车 DNS 的启用、检查与回滚](../../docker/flow-browser.md#可选侧车-dns)

想看最近适合拍什么，可在「免费服务 → 视频选题」配置国内平台榜单：填入可访问的 NewsNow 地址，选用抖音、快手和 B 站预设并保存。自托管本机联调榜单服务时，先启动 Docker，再运行 `make setup-local-trends`，本机 Frame 可使用 `http://127.0.0.1:4444`（私网地址需 `STUDIO_DEV=1` 或 `NEWSNOW_ALLOW_PRIVATE_NETWORK=1` 显式放行）。只聊选题不会开始制作。

默认数据目录是 `workspace/factory/agent/`，设置 `AGENT_DATA_DIR` 可指定其他持久目录。开发模式仅限本机联调；服务器部署启用登录鉴权与 HTTPS。

#### 服务端环境变量

- `AGENT_EDGE_TTS_PYTHON`：免费配音客户端的 Python 解释器命令，默认 `python3`；容器镜像内已指向专用虚拟环境。
- `AGENT_FLOW_BROWSER_SOCKET`：可选；指向隔离 Google Flow 云端浏览器侧车的本机 Unix Domain Socket 绝对路径（如 `/run/frame-flow-api/flow.sock`）。默认留空，未配置时普通部署照常运行，Flow 通道不可用且绝不回退公开计费 API。
- `COLAB_CLI_BIN` / `COLAB_CLI_AUTH`：可选；生产镜像默认指向 `/opt/frame-colab/venv/bin/colab`，裸机自托管时可指定其他路径或认证模式（如 `oauth2`、`adc`）。
- `NEWSNOW_ALLOW_PRIVATE_NETWORK=1`：允许 NewsNow 地址指向环回或私网段（仅本机联调使用）。
- `STUDIO_DEV=1`：开发模式，放行上述私网地址并启用本机开发入口行为。
- `STUDIO_TRUST_PROXY`：受信任反向代理地址（IP 或 CIDR，逗号分隔），生产编排默认放行 `172.16.0.0/12` 以采信宿主 Nginx 转发的真实客户端 IP。

## 发布与部署

### 生产拓扑与原子切换

![云服务器最小权限三平面隔离拓扑、国内外目标分流出网与零强杀加密备份切换门](../images/readme/production-deployment.jpg)

面向 `main` 的 PR 仅跑契约、测试与隔离恢复预演；[合入或推送 `main`](../../.github/workflows/ci-cd.yml) 后，GitHub Actions 基于内容哈希复用的 `frame-base` 构建同一提交的 `video-factory` 与 `frame-creative` 双镜像，经阿里云 ACR 按层增量传输至 ECS（未配置仓库凭据时自动回退归档传输），服务器直接加载已验证的镜像。

ECS 对外只暴露 Nginx HTTPS 入口，主应用绑定 `127.0.0.1:4317`，以只读根文件系统与非 root 身份（`uid 1001`）运行；可选的 `frame_flow_browser` 侧车（`uid 1002`）独立部署并仅通过只读 UDS 向主站供桥，主站发布与侧车升级分开进行。生产服务的出网策略由宿主机配置。

### 备份与恢复

发布脚本先预检队列，进入维护后复检，发现排队或在途任务就中止发布并恢复入口。切换容器期间，首页可能短暂返回 `503`，`/api/health` 也可能暂时不可用。确认静默后，先使用 OpenSSL CMS `AES-256-GCM`（或 `age`）加密备份整个数据卷并实际解密校验通过，再启动新版本完成数据库迁移与同版本创作宿主切换，并从正式应用内经真实 UDS 自检读写、PNG、2 秒 MP4 解码、隔离身份与匿名 `401`。任一步未通过，立即从加密快照还原数据并重开原容器；离线恢复身份须妥善保管，跨迁移版本回退需先另作备份并选定数据时间点。

```sh
curl -fsS https://video.example.com/api/health
docker ps --filter name=video_factory_prod
```

生产配置、凭据轮换、账单源与回滚细节见[部署手册](deployment.md)。

## 文档与验证

| 我想了解 | 入口 |
| --- | --- |
| 对话、草稿、确认与作品库如何配合 | [产品与交互设计](../agent/product-design.md) · [界面规范](../../DESIGN.md) |
| Pi 与业务服务的职责、存储和制作流程 | [架构设计](../agent/architecture.md) |
| Google Flow 云端浏览器侧车部署与登录维护 | [Flow 浏览器运维说明](../../docker/flow-browser.md) |
| HTTP、事件流、类型和工具边界 | [接口索引](../../contracts/agent/v1/IMPORT.md) · [OpenAPI](../../contracts/agent/v1/openapi.json) · [JSON Schema](../../contracts/agent/v1/contracts.schema.json) |
| GitHub Actions、生产配置、备份与回滚 | [部署手册](deployment.md) |
| 历次修复的取舍与门禁结果 | [执行进度](../agent/audit-execution-progress.md) |
| 查询已退役的 Video Factory 架构 | [历史架构存档](https://github.com/yaoziyaoguai/video-factory/tree/74a4580eff12e3a62ad78f8613cfb8efa0f4ee83/docs/过期文档) |

`npm run contracts:check` 离线检查接口、样例与生成类型。`npm test` 运行仓库测试（含 `typecheck`、Python 侧车与 Colab 套件 `test:ultra`、Vitest 界面测试、服务端集成测试与生产构建）；只验工作台可在构建后运行 `npm run test:agent --workspace @video-factory/studio`。这些测试不需要真实模型凭据。

构建后运行 `npm run perf:frame` 可在环回离线服务上对原始与 Brotli 静态资源交替采样首屏（10 对）与发送性能（40 对），结果与截图保存在 `perf/.local/`。
