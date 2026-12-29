# 帧间 Frame

把实拍、素材库里的画面和 AI 生成的镜头剪成一支片子。Frame 是可自托管的对话式视频工作台，支持配音、配乐、字幕和工程导出。

[快速开始](#快速开始) · [怎么剪](#从原片到成片) · [架构](#系统架构) · [实测](#实测记录) · [部署](#部署与验证) · [手册](docs/guides/workbench.md)

![雾林山谷中的红色缆车穿过两片透明光学玻璃，左侧有白色 Frame 字样。](docs/images/readme/frame-director.jpg)

工作台左边对话、中间播片、右边对照待审与已确认版本。新生成画面或声音前会列出模型、数量和费用条件，等你点头再做。

![Frame 真实工作台，左侧已受理提案，中间播放手冲咖啡片段，右侧待审显示 v1。](docs/images/readme/coffee-review.png)

[模型配置](docs/guides/workbench.md#多作品与模型配置) · [审片与导出](docs/guides/workbench.md#审片作品库与专业交付)

## 从原片到成片

以一支雾林红缆车旅行短片为例，实拍、免费素材和 AI 镜头可以混在同一件作品里。

- **「用 Flow 做一条 20 秒的雾林红缆车视频。」**　确认总积分后先交两条 15 秒原片，回看后再决定怎么剪。
- **「人物都用我拍的，蓝外套和结尾台词不变，只缺 3 秒松林空镜，先从免费素材找。」**　先用已有素材并搜开放图库，采用后留出处。没有合适画面时，只建议补拍或生成缺的镜头。
- **「用 Flow 做 20 秒缆车短片，出好后直接帮我合并成完整成片。」**　提案写明自动剪合范围，原片就绪后用这批素材本地混剪。过程仍会调用对话模型，新增付费生成、换供应商、扩大外发与定稿均需确认。
- **「把第 4 到 6 秒换成我上传的缆车俯拍，旁白和配乐都留着。」**　只换中段画面，保留原音轨，新旧版本都可回放与下载。
- **「看一下第 4 到 6 秒，导游的外套跟前后镜头不一样。用同一批里穿蓝外套的备选换掉，别动声音和字幕。」**　Frame 可以按时间检查画面，在原对话里找候选；直接说清查看授权、成片排期与「不用再发文字方案」也可连续推进，只想听建议或只看局部时加一句「先别剪」或限定具体秒数。
- **「先只做一条完整配音和配套同步字幕供我核对，先不渲染。」**　只起草纯配音提案，确认报价或免费配音条件后产出配音和同步字幕草稿，不会趁机触发渲染。

多源混剪获准看帧后，可按去重画面与已授权对白辅助选镜，并在本地对已授权主题曲做节拍缩编和对白避让。人物出镜口播遵循「先定台词、再做视频」，确认定稿台词后由 Google Flow 等原生带声音与同步口型的云端视频生成（或据参考素材重生成），不做本地后期贴嘴或改口型；仅用已有素材换新旁白时静音原轨、保留原片干净嘴部并用授权空镜衔接。明确委托成片及回看时会先本地解码再按授权抽帧局改复校并保留版本，没把握直接说明，也不擅自新增付费或扩大外发。

![三张横排山景胶片中，中间一格正换成俯拍红缆车镜头，下方是一条连续音频波形。](docs/images/readme/frame-recut.jpg)

### 自动剪辑

> 把活动通知剪到十秒，删掉闲聊，保留时间、地点和要带的物品。

拖进口播或实拍后，服务端先在本地标出保留段和删减原因。点「预览这版」即可顺播、试听接点、锁必留句或恢复停顿。

![口播选段卡演示截图，显示两句原声时间码、必留锁、试听接点、恢复停顿与确认剪辑按钮。](docs/images/readme/edit-suggestions.png)

支持 MP4、WebM、MOV（单文件上限 1024 MiB），输出最长 120 秒，合并连续区间后最多 24 段，可导出 MP4、`SRT / VTT`、FCPXML、OTIO、剪映草稿与工程 ZIP。

本地初筛只在服务端读片，不外发原音视频。对话本身仍发往所选文本模型，模型精选前会列出待发字幕或缩略图范围，由你单独勾选。[剪辑与授权](docs/guides/workbench.md#用自己的素材剪片) · [导出实现](apps/studio/src/server/agent/export-bundle.ts)

## 系统架构

看图可按从上到下四层理解，工作台负责对话与确认，主站调度并锁定预算，四条通道分别执行，结果写入账本与媒体文件，各环节验证范围见[实测](#本地验证)。

![Frame 系统架构总览，展示工作台、Frame Server、四条执行路径与 SQLite、持久文件分层。](docs/images/readme/frame-architecture.svg)

- **从对话到制作**　前端用 HTTP 发指令和读文件、用 SSE 收进度与交付通知，前后端共用[接口类型](apps/studio/src/shared/agent/generated/contracts.ts)。Pi 负责对话与起草提案，确认后服务端在 SQLite 事务内锁版本、模型与预算再交后台执行。
- **防重与超时恢复**　[路由](apps/studio/src/server/agent/routes.ts)和[制作服务](apps/studio/src/server/agent/production-service.ts)用 `commandId` 防重复点击并返回原回执，[后台执行器](apps/studio/src/server/agent/production-worker.ts)凭[尝试记录](apps/studio/src/server/agent/production-store.ts)在超时后查原单，不重复下单。
- **本地合成与存储**　[FFmpeg 渲染器](apps/studio/src/server/agent/local-render.ts)按[累计切点](apps/studio/src/server/agent/cut-clock.ts)对齐帧边界和 48 kHz 采样，账本入 SQLite，媒体独立落盘。

主站不挂载浏览器资料卷或 Docker 控制套接字。它通过 [`flow.sock`](docker/flow-browser.md) 连接保留登录态的 Flow 浏览器，通过 [`runner.sock`](scripts/creative-runner-host.mjs) 请求创作宿主启动禁网沙盒。沙盒使用只读根文件系统，当前工程卷和临时目录可写，默认上限为 2 核、1 GiB。

![进程隔离概念图，Flow Browser、Frame 与 Creative Runner 呈三座玻璃模型，左右分别以 flow.sock 与 runner.sock 相连。](docs/images/readme/frame-process-isolation.jpg)

<details>
<summary>展开看一次确认后的交付时序</summary>

![一次确认后的交付时序图，含 commandId 防重、超时查原单、通过 SSE 通知可取回原片，以及明确委托后触发本地混剪。](docs/images/readme/production-sequence.svg)

</details>

## 实测记录

上传咖啡首帧并要求缓推，Frame 在 Colab L4 用 LTX-2.5 Distilled 生成 5 秒竖屏短片（720 × 1280、24 fps、121 帧，校验后释放实例）。下图每 30 帧取样并附冷启动耗时。

![真实取帧与耗时，画面从河畔全景推向滤杯，冷启动总耗时 15 分 51.3 秒。](docs/images/readme/colab-trace.jpg)

<details>
<summary>展开看 Colab L4 权重复用对照与出处</summary>

| L4 同卡缓存对照 | 生成耗时 | 输出核对 |
| --- | ---: | --- |
| 两阶段分别加载 | 476.875 秒 | 基准 MP4 |
| 镜内复用主权重 | 374.984 秒 | 逐字节一致 |

同卡同首帧同种子、权重已缓存时缩短约 102 秒（21.4%）。上方五帧任务在优化前完成，冷启动耗时仍受显卡供给与下载速度影响。[实测台账](docs/agent/audit-execution-progress.md) · [调度脚本](.agents/skills/colab-ltx-video/scripts/colab_ltx.py) · [权重策略](.agents/skills/colab-ltx-video/scripts/ltx25_remote_worker.py)

</details>

### 本地验证

以下记录各项能力的本地验证范围。剪合接续通过本地回放验证，音乐和高清下载用真实账号，不代表线上运行状态或全部能力均已实测。

- **12 秒样本改镜**　用咖啡原片、公版图、免费配音、配乐和字卡剪出 12 秒成片。第 2 版只换中段 2.5 秒，两版声道采样一致，来源随画面更新。
- **用原片继续创作**　对话中可指定参考图、首尾帧，或选择一条 MP4 要求修改、延伸。主站与侧车用本地测试文件核对输入、回执和下载，网页使用测试替身。[查看用法与限制](docs/guides/workbench.md#多作品与模型配置)
- **先交原片与委托剪合**　20 秒 Flow 先交两条 15 秒原片，明确委托完整成片并确认后才自动本地混剪。过程仍会调用对话模型，新增付费生成、换供应商、扩大外发与定稿均需确认。
- **Flow 1080p 重塑**　15 秒原片原生 720p，授权内优先官方 1080p（1920 × 1080、H.264 与 AAC），每段另留 5 点预算，保留原片且旧请求仍用 720p。
- **Flow Music 聊天与恢复**　官方 Producer 聊天请求 15 秒器乐实得 15.339 秒 48 kHz 双声道 MP3，断线后按原单找回 30.120 秒 WAV。未知单价先提示，探测超时保留暂存文件供复查，切换会话时遇到未发送的草稿会先停下。

## 快速开始

准备 Node.js 22、npm、FFmpeg 和 ffprobe（原生依赖可能还需 Python 3 与 C++ 构建工具），在根目录运行。

```sh
npm ci
npm run studio:build
STUDIO_HOST=127.0.0.1 STUDIO_PORT=4478 STUDIO_DEV=1 npm run studio:start
```

打开 [本机工作台](http://127.0.0.1:4478/agent)（仅限本机访问）。在「模型配置」添加或编辑模型连接，再为文本、图片、视频、配音、音乐选常用型号并设默认。对话中可说「这次用 Gemini 4 Carbon 写片头」「后面用 Astra」或「恢复默认」（需当前连接支持），点名 Google Flow / Colab 等媒体通道不会触发聊天文本换模，视频、音乐与配音（含先只做配音与同步字幕）仍经提案确认型号与报价。使用默认文本模型时，如果遇到限流或额度不足，Frame 会在可安全转交的情况下，从已启用的其他供应商中继续同一条请求。点名的模型保持不变。已输出、已调用工具或携带私人素材的请求不会自动换供应商重发。详见[工作台手册](docs/guides/workbench.md#创作与确认闭环)。代码动画与口播转写另需[创作宿主](docs/guides/deployment.md#创作宿主服务与稳定工作卷)和[离线识音](docs/guides/deployment.md#字幕转录与工程导出)。

- **自有素材**　本地剪辑不另购新媒体，仍会调用对话模型并消耗服务器算力，新增付费生成、换供应商或扩大外发需另行确认。
- **商业 API 与 Colab**　商业接口先显估算与上限，与实付账单分开记录。Colab 按显卡和时长计 CU。
- **Google Flow**　视频按段读实时网页积分，先交 720p 原片（本地验证中的 1080p 每段另留 5 点）。音乐单独计点，未知单价先提示。

[模型设置](docs/guides/workbench.md#默认模型与制作前确认) · [Colab 通道](docs/guides/deployment.md#google-colabltx-25可选视频通道) · [Flow 侧车](docker/flow-browser.md)

## 部署与验证

生产环境配合 HTTPS、登录鉴权、凭据主密钥与持久卷运行，详见[部署手册](docs/guides/deployment.md)。

| 命令 | 用途 |
| --- | --- |
| `npm run contracts:check` | 核对接口契约、样例与生成类型 |
| `npm test` | 本机默认串行执行类型检查、Python 执行器、前后端测试与构建（CI 按五路矩阵并行并核验同 SHA 全集） |
| `npm run perf:frame` | 构建后在本机采样首屏加载和发送耗时 |

[工作台手册](docs/guides/workbench.md) · [产品设计](docs/agent/product-design.md) · [界面规范](DESIGN.md) · [架构设计](docs/agent/architecture.md) · [数据模型](docs/guides/workbench.md#数据模型) · [OpenAPI](contracts/agent/v1/openapi.json) · [JSON Schema](contracts/agent/v1/contracts.schema.json)

---

封面、局部换镜与进程隔离三张概念图由 Gemini App 生成，架构图与时序图为系统示意，咖啡工作台与五帧取样来自真实任务，口播选段卡截自本地演示环境。
