# 帧间 Frame

**可自托管的对话式视频工作台。** 上传素材，让 Agent 挑镜头、剪口播、对字幕。也可以从一个想法开始，在对话里写脚本、生成镜头、配乐，再导出成片和剪辑工程。

[快速开始](#快速开始) · [剪辑](#自动剪辑) · [实测](#实测记录) · [架构](#系统架构) · [部署](#部署与验证) · [手册](docs/guides/workbench.md)

![Frame Video Agent。湖上小舟的画面、地形网格和音频波形分布在四层光学玻璃上。](docs/images/readme/frame-optics.jpg)

## 界面一览

在左侧与 Agent 对话，中间播放当前版本，右侧对照待确认和已确认的内容。同一段对话可以推进几支片子，也可以只改某个镜头，保留已经认可的脚本和声音。

![Frame 真实工作台。左侧是已受理的制作提案，中间播放取回的竖版手冲咖啡片段，右侧待审列表显示 v1。](docs/images/readme/coffee-review.png)

| 素材 | 可以直接这样说 | 交付结果 |
| --- | --- | --- |
| 口播 | 剪掉开头三秒，保留原声。 | 按指定区间剪出的新草稿，原件保留 |
| 实拍 | 找出空镜、小舟和日落，先给我看选段。 | 带时间码的建议，可回放、锁定和调序 |
| 数据 | 做一段柱状图动画，结尾停两秒。 | 在禁网沙盒中运行绘图代码，交付动画草稿 |
| 首帧 | 镜头缓慢推近，生成 5 秒竖版预览。 | 先核对模型与费用，确认后生成可审阅的片段 |
| 成片 | 把第 8 到 10 秒删掉，其他部分不动。 | 按成片时间线回剪出新版本，旧版仍可查看 |

**认可草稿只保留选中的版本。** 新生成图片、视频、音乐或配音前，工作台会列出模型、数量和费用条件。可以按镜头换模型，再决定是否授权制作。满意后定稿入库，日后可在新对话中复用。

[模型配置](docs/guides/workbench.md#多作品与模型配置) · [审片与导出](docs/guides/workbench.md#审片作品库与专业交付) · [作品取帧](docs/guides/workbench.md#它能做什么)

## 自动剪辑

> 把活动通知剪到十秒，删掉闲聊。集合时间、地点和要带的物品都得留。如果放不下，先告诉我会漏掉什么。

Frame 先在服务端分析原片，给出保留区间、预计成片时长和建议删去的部分。口播按原声和转写定位，实拍在服务端结合画质、运动、重复度与本地音频线索初筛（不因画面相似自动删去台词不同的片段，也绝不主动外发原始音视频或转写）。需要模型判断画面内容或挑选关键事实时，可以先核对发送范围，再单独授权。

![选段概念图。七个候选镜头中，湖面、小舟和日落被选中，按顺序拼成下方三个镜头。](docs/images/readme/frame-edit.jpg)

上图演示如何把七个候选镜头剪成三个。在工作台点「预览这版 · <时长>」（有待核事项时为「定位核对」，或从进度条点「查看选段」），即可在同一工作区按合并后的连续片段顺序预演，核对原长、成片时长与未选原因，展开「调整片段」或「查看删减」锁定必留内容、试听接点。

多段对话可以直接说「把这场戏剪紧凑，保留原声和每句不同的对白，最后留一点人物反应」。在整版实拍精选中授权**画面＋对白**后，Frame 会尝试让听者的反应先出现，上一句原声继续说完。预演满意后按原流程确认剪辑。

口播如果超时，可以把十秒版和尽量保留已识别事项的短版放在一起比较。数字听不清或找不到对应原句时，先回听和校对。选好后点「核对并剪辑」，核对确认后点「确认剪辑 · <时长>」开始渲染；成片按修订号与时长区分，支持一键「播放成片」、点「继续修改」进入「基于当前成片微调」，或通过「回到原片调整」从原方案派生新草稿找回未入选素材，且旧版成片与定稿记录保持不变。

<details>
<summary>看一个口播剪辑实例 · 原片 6 秒，去掉中间 2 秒停顿</summary>

在工作台的演示数据里，开场「我们沿山径出发」在 0–2 秒，结尾「不必赶路」在 4–6 秒。保留两句后预计 4 秒。如果接点太急，点「恢复」就能把停顿加回来。

![选段卡局部截图，显示两句原声的时间码、必留锁、试听剪后接点、恢复停顿及确认剪辑按钮。](docs/images/readme/edit-suggestions.png)

</details>

- **素材与时长**　支持 MP4、WebM、MOV，单个视频上限 512 MiB，经分片上传会话支持弱网核对续传与可靠取消。可从较长原片取段，剪辑输出最长 120 秒，同源连续区间合并后最多 24 段。
- **素材外发**　选段分析默认在 Frame 服务端完成。授权模型精选后，按范围发送转写文字或每段三张代理帧等信息。对话和主动读图使用所配置的模型连接。[了解授权范围和格式限制](docs/guides/workbench.md#用自己的素材剪片)
- **成片交付**　可下载 MP4、SRT / VTT 字幕，或导出 Final Cut Pro XML、OpenTimelineIO、剪映草稿和离线工程包。[导出实现](apps/studio/src/server/agent/export-bundle.ts)

## 实测记录

### 从一张照片到 5 秒竖屏短片

在网页上传一张手冲咖啡的图片作为首帧，要求镜头缓慢推近。Frame 在 Colab 获得一张 NVIDIA L4，用 LTX-2.5 Distilled 生成竖版片段。下图从下载的 MP4 中每隔 30 帧取一帧，时间条来自同一次任务的制作记录。

![真实取帧及耗时。画面从河畔全景推向滤杯，五帧对应 0、1.25、2.5、3.75、5 秒。权重校验与下载 216.8 秒，生成与按需加载 530.8 秒，其他环节 203.7 秒。](docs/images/readme/colab-trace.jpg)

这次冷启动从确认到可播放共 **15 分 51.3 秒**。输出为 H.264，720 × 1280，24 fps，共 121 帧。文件完整解码通过，下载文件的 SHA-256 与服务端记录一致。实例已释放。

**复用主模型权重。** 两阶段推理原本会重复读取主模型。在符合条件的 CPU 卸载模式下，执行器会保留主权重，第二阶段直接复用，镜头完成后释放。

| L4 真机对照 | 生成阶段耗时 | 输出核对 |
| --- | ---: | --- |
| 两个阶段分别加载 | 476.875 秒 | 基准 MP4 |
| 镜内复用主权重 | 374.984 秒 | 与基准逐字节相同 |

对照使用同一张卡、相同的首帧、提示词、种子和画质，权重已缓存。这次测得**生成阶段节省约 102 秒，缩短 21.4%**。上图的网页任务在优化上线前完成，完整耗时还受显卡供给、下载速度与环境准备影响。

[实测及边界](docs/agent/audit-execution-progress.md) · [调度与实例回收](.agents/skills/colab-ltx-video/scripts/colab_ltx.py) · [权重加载策略](.agents/skills/colab-ltx-video/scripts/ltx25_remote_worker.py)

### 配乐的目标时长与实际时长

为这条短片向 Flow Music 请求 30 秒纯音乐，网页实际返回了 **169.6 秒**的完整曲目。Frame 在提案中标明目标时长，在制作记录中显示实长。会员页没有标单次价格，接受扣点未知的提示后，Frame 提交了一次。

## 系统架构

工作台和 Node.js 服务端用 TypeScript 编写，共享[接口类型](apps/studio/src/shared/agent/generated/contracts.ts)。React 负责交互，Fastify 接收命令并通过 SSE 推送事件。Pi 负责对话和工具调用，可以准备制作提案。用户确认后，Frame 在一个 SQLite 事务中记录授权、冻结输入修订与模型配置、占用额度并创建任务。后台 `ProductionWorker` 负责执行和回传。

![生成媒体的时序。Pi 提出方案，用户确认后服务端返回 202，后台执行，取回并校验媒体，再通过 SSE 通知工作台。](docs/images/readme/production-sequence.svg)

**重复点击确认会怎样？** [路由](apps/studio/src/server/agent/routes.ts)和[制作服务](apps/studio/src/server/agent/production-service.ts)用 `commandId` 识别同一条命令并返回原回执。页面重连先取快照，再按游标续订。

**提交后超时怎么办？** [后台执行器](apps/studio/src/server/agent/production-worker.ts)保留[原始尝试记录](apps/studio/src/server/agent/production-store.ts)。超时后沿原任务核对结果，避免重复下单。

**怎样减少拼接时的帧误差？** [切点算法](apps/studio/src/server/agent/cut-clock.ts)把累计时间换算成帧边界。[FFmpeg 渲染器](apps/studio/src/server/agent/local-render.ts)按相邻边界的差值分配帧数，音频按 48 kHz 采样点对齐。

<details>
<summary>逐帧核对 · 3 段各 350 毫秒的视频，在 24 fps 下应该有多少帧？</summary>

每段单独取整会得到 8 + 8 + 8，共 24 帧。按累计切点计算，0、350、700、1050 毫秒对应第 0、8、17、25 帧。三个片段分别占 **8、9、8 帧**，总计 25 帧。每段原声对应 16,800 个采样点。

```js
const cuts = [0, 350, 700, 1050];
const boundaries = cuts.map(ms => Math.round(ms * 24 / 1000));
const frames = boundaries.slice(1).map((end, i) => end - boundaries[i]);
console.log(frames); // [8, 9, 8]
```

</details>

### 浏览器与创作沙盒如何隔离

![进程隔离概念图。Flow Browser、Frame 主站、Creative Runner 各自独立，主站分别连接左右两端。](docs/images/readme/frame-isolation.jpg)

主站通过两条独立的 Unix 域套接字与两侧通信。Flow 浏览器保存登录状态，创作沙盒执行排版与动效代码。主站不挂载浏览器资料卷，也不持有 Docker 控制套接字。

| 边界 | 组件职责 | 接口 |
| --- | --- | --- |
| Flow Browser | 在隔离浏览器中核验会员、提交任务、找回视频或音乐 | [`flow.sock`](docker/flow-browser.md) |
| Frame | 校验请求、保存版本、管理授权与用量，让关闭页面后的任务继续运行 | [HTTP / SSE](contracts/agent/v1/IMPORT.md) |
| Creative Runner | 在禁网、只读根文件系统的容器内执行代码。仅挂载当前工程卷，限制为 2 核、1 GB 内存。 | [`runner.sock`](scripts/creative-runner-host.mjs) |

## 快速开始

本机准备 Node.js 22、npm、FFmpeg 和 ffprobe。原生依赖可能还需要 Python 3 和 C++ 构建工具。在仓库根目录运行以下命令。

```sh
npm ci
npm run studio:build
STUDIO_HOST=127.0.0.1 \
STUDIO_PORT=4478 STUDIO_DEV=1 \
npm run studio:start
```

打开[本机工作台](http://127.0.0.1:4478/agent)。开发入口仅供本机使用。在「模型配置」里添加或编辑连接。按文本、图片、视频、配音、音乐分别挑选常用型号，再在各自的模型池里设默认。读取目录不会把账户下的全部型号加入模型池。

临时换文本模型可以直接说「这次用 Gemini 4 Carbon 写片头」。说「后面用 Astra」会沿用到当前对话结束，发「恢复默认」可随时换回。示例中的型号需由你的连接支持。指定视频或配音型号时，在制作提案中核对型号、费用和素材后确认。

上面的命令启动工作台。运行代码动画还需配置[创作宿主](docs/guides/deployment.md#创作宿主服务与稳定工作卷)，口播自动转写依赖[离线识音环境](docs/guides/deployment.md#字幕转录与工程导出)。

| 通道 | 如何核对费用 |
| --- | --- |
| 自有素材剪辑与合成 | 不产生新媒体生成费用。对话模型和服务器仍有成本。 |
| 厂商 API | 制作前显示估算与授权额度。实际账单和待对账金额分开记录。 |
| Google Colab | 核对账号授权、模型访问权限、首帧与画幅。按显卡和运行时长消耗计算单元（CU）。 |
| Flow 视频 | Omni 1.2 Flash 每段取满 15 秒。做 20 秒短片时，一次确认两镜的总积分，先看两条完整原片。等你说「剪」或「合并」再用原片制作成片。优先下载 Flow 提供的 1080p 高清重塑版本。 |
| Flow Music | 音乐积分单独记录。若未标价，需核实会员与余额并明确接受未知扣点。余额差不能代替逐笔账单。 |

[模型设置](docs/guides/workbench.md#默认模型与制作前确认) · [Colab 部署](docs/guides/deployment.md#google-colabltx-25可选视频通道) · [Flow 登录与维护](docker/flow-browser.md)

## 部署与验证

生产部署使用 HTTPS、登录鉴权与持久卷。[发布流程](.github/workflows/ci-cd.yml)验证应用与创作镜像，在切换前检查在途任务并校验加密备份；`scripts/deploy-frame.sh` 同时支持以只读模式（`FRAME_NGINX_CHECK_ONLY=1`）核对站点的 SSE 与分片上传代理规则（不自动修改线上 `/etc/nginx`）。切换容器期间有短暂维护窗口，请先阅读[部署与恢复手册](docs/guides/deployment.md)。

| 命令 | 检查内容 |
| --- | --- |
| `npm run contracts:check` | 离线核对接口契约、样例和生成类型 |
| `npm test` | 类型检查、Python 执行器、界面与服务端测试、生产构建 |
| `npm run perf:frame` | 构建后在本机采样首屏、静态资源与发送耗时 |

[产品设计](docs/agent/product-design.md) · [界面规范](DESIGN.md) · [架构设计](docs/agent/architecture.md) · [数据模型](docs/guides/workbench.md#数据模型) · [OpenAPI](contracts/agent/v1/openapi.json) · [JSON Schema](contracts/agent/v1/contracts.schema.json)

---

封面、选段胶片和组件隔离图由 Google Gemini 生成。咖啡工作台截图与五帧取样来自同一条真实任务，口播选段卡截自本地演示环境。
