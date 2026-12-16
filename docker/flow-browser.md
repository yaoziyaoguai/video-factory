# Frame 隔离 Linux Flow 浏览器侧车与受限 UDS 执行桥指南

本指南说明北京云端**单账号隔离 Linux 浏览器侧车**与 **Frame 正式网页受限 UDS 执行桥**的部署、持久登录、按需人工接入及故障恢复流程。在 Mac 关机、无桌面常驻的前提下，侧车在北京服务端独立持有同一个原生 Chromium 会话（`1002:1002`、正常 sandbox、`0700` `cloud-1` profile、会话 D-Bus + `gnome-keyring` Secret Service 加密落盘、零公网/TCP 监听），并通过隔离卷上的本机 Unix Domain Socket（`/run/frame-flow-api/flow.sock`）为 Frame 主站提供实时网页核价、按 `attemptId` 幂等单次生成、原回执查询及成品流回传。

> [!IMPORTANT]
> **生命周期解耦与真实网页边界**
> - **登录态与 Mac 完全解耦**：远端 Chromium 由北京侧车常驻守护持有；关闭本机屏幕共享、断开 SSH 隧道或 Mac 关机均**不会**退出远端 Chromium，只有侧车容器停机时才由入口脚本向 Chromium 主进程发送 `SIGHUP`（触发上游 `chrome::AttemptExit()` 正常刷盘退出，`exit_type: "Normal"`）后再关闭密钥环与虚拟显示。
> - **何时需要本人人工接入验证**：仅在首次部署登录、Google 要求本人二次验证/人机核验（返回 `AUTH_REQUIRED`），或首次在 Flow Music 勾选启用 **Google One benefits** 时，才需通过 `attach` 或双击助手临时接入现有窗口；侧车绝不自动点击登录挑战、绝不规避风控或复制外部 Cookie。
> - **通过官方可见控件核价**。视频与音乐生成仅通过官方可见页面（`https://flow.google.com/`、`https://www.flowmusic.app/`）及其提示框设置弹层完成模型核实（如视频经两级「选择模型系列」菜单显式选中 `Omni 1.2 Flash`，在创作设置内核对视频模式、`720p`、时长滑块和实际显示的秒数，勿把素材库的「视频」筛选当作创作模式，拒绝退役的 `Veo 3.1`/`Omni 1.1` 及 `Lite`/停用标记冒充；音乐核实当前 `Lyria` 模型）与整次操作实时总积分读取（严禁用套餐“约 6000 首”折算单价；缺少总价时返回 `QUOTE_UNAVAILABLE`，只有符合下文会员条件且经用户确认的 Flow Music 允许单次扣点未知）。当页面因网络原因出现 reCAPTCHA 服务断连横幅时，核价（`POST /quote`）与提交（`POST /tasks`）均不预先拦截，正常点击「开始生成」由官方 Flow 决定成败（仅在本机 `ui_attempts` 与 `stderr` 记录 `flow_submit_recaptcha_unreachable=1`，绝不经 UDS 泄露网页原文）；若点击后新卡片或页面新增报错提示出现验证失败/生成失败，则如实归类为 `failed`（`PROVIDER_REJECTED`/`GENERATION_FAILED`），不伪造 `creditsSpent`。

---

## 1. 上游 `umutkocak/studiowright` 审计结论（`v0.2.13` / `4f260a1`）

- **经内部私有端点（是）**：`src/studiowright/studio.py:63-83,186-210` 与 `src/studiowright/flow/batchexecute.py:17-66` 提取 `WIZ_global_data` CSRF 并直接发送未公开 `batchexecute` RPC `jHPbke`；其余生成/下载解析内部 `batchexecute` 与 `flowmusic.app /__api/*` 载荷。
- **依赖规避服务保护（是）**：`src/studiowright/chrome.py:3-11` 与 `docs/notes/flow.md:9-12,26-28` 避开正常自动化接口、以外部 Chrome + 环回 `--remote-debugging-port` 附着规避检测。
- **平台限制**：仅在 Windows 11 测试；Linux 忽略 Debian `chromium` 且吞掉浏览器错误输出。
- **本项目处理**：严禁安装或调用 `studiowright` 的私有 RPC、CDP 端口或规避脚本；侧车仅使用原生有头 Chromium + Linux AT-SPI2 无障碍树与 X11 可见控件驱动真实页面，并复用 [ultra_media_common.py](../scripts/ultra_media_common.py) 做账本与 `ffprobe` 校验。

---

## 2. 交付结构与隔离边界

| 文件 | 作用 |
| --- | --- |
| [flow-browser.Dockerfile](./flow-browser.Dockerfile) | Debian 13 + 原生 `chromium`（`amd64` 可选 `chrome`）+ `tigervnc-standalone-server` + `dbus-daemon` + `gnome-keyring` + `libsecret-1-0` + `at-spi2-core` + `python3-pyatspi` + `xdotool` + `xclip` + `openbox` + `ffmpeg` + 非 root `1002:1002` |
| [flow-browser-seccomp.json](./flow-browser-seccomp.json) | 仅容器范围的最小 seccomp（基于 Moby `v27.5.1/profiles/seccomp/default.json`，保留 `SCMP_ACT_ERRNO` 默认拒绝与 `mount`/`bpf`/`ptrace`/`reboot` 拦截，仅放行 Chromium 非特权 userns 沙箱所需的 `chroot`/`clone`/`clone3`/`setns`/`unshare`） |
| [flow-browser.compose.yml](./flow-browser.compose.yml) | 独立单容器编排：零 `ports:`、零 TCP 监听；分离挂载 `flow_profile`（`/var/lib/frame-flow`）、`flow_vnc`（`/run/flow-vnc`）、`flow_api`（`/run/frame-flow-api`）及长语法只读绑定宿主机密钥环口令（`create_host_path: false` 防缺失文件静默创建同名目录） |
| [flow-browser-entrypoint.sh](./flow-browser-entrypoint.sh) | 非 root 校验、单持有 `flock` 互斥、会话 D-Bus + 解锁 `gnome-keyring` Secret Service（严禁 `basic`）、启动本机受限 UDS 服务、常驻 Chromium（`--force-renderer-accessibility`）、停机先关 UDS 再向 Chromium 发 `SIGHUP` 等待 `NetworkService` 刷盘退出（超时强杀明确报 `FORCED_KILL` 并返回非零） |
| [flow_browser_login.sh](../scripts/flow_browser_login.sh) | 宿主机 `init-host` 原子幂等密钥初始化（已有非空密钥原样保留绝不覆盖）与 `attach` / `detach` 按需私有 VNC Unix socket 接入助手（不停远端 Chromium） |
| [flow_browser_api.py](../scripts/flow_browser_api.py) | 本机受限 UDS HTTP/1.1 服务（`GET /health`、`POST /quote`、`POST /tasks`、`GET /tasks/{attemptId}`、`POST /tasks/{attemptId}/cancel`、`GET /tasks/{attemptId}/media`），含双渠道单账号串行锁、点击前 `submitting` 落账与防双扣幂等恢复 |
| [flow_browser_ui.py](../scripts/flow_browser_ui.py) | 官方可见网页驱动：经 AT-SPI2 + X11 操作提示框 `Settings` 核实模型与实时总价、单次点击生成、按原回执 `card_id`/`task_id` 独立归入 `req.output_dir` 下载校验（绝不用 `~/Downloads` 最近文件代替原回执） |
| [flow_browser_p0.py](../scripts/flow_browser_p0.py) | 运行态健康检查（`healthcheck`、`preflight`、`graceful-close-browser`）及人工观测兜底回流 CLI（`begin`、`record-receipt`、`ingest`、`status`） |
| [test_flow_browser_p0.py](../scripts/test_flow_browser_p0.py) | 侧车隔离契约、`SIGHUP` 优雅退出/`FORCED_KILL` 区分、驱动类型契约统一、模型/报价门控与回执绑定离线单测 |
| [smoke-flow-browser-container.py](../scripts/smoke-flow-browser-container.py) | 真实 Linux Docker 生命周期验证（幂等宿主密钥、VncAuth 握手、断线同 PID、快停/长停 `v11` 加密持久 Cookie 跨容器保持及自控网页端到端 UDS 回归） |

不挂载 `/data/factory`、`/var/run/docker.sock`、`/run/frame-creative/runner.sock`；Frame 主站仅以只读方式挂载独立卷 `frame_flow_browser_api`（`/run/frame-flow-api:ro`），与浏览器 profile 和 VNC socket 彻底隔离。

---

## 3. 部署、持久密钥初始化与按需人工接入（北京 ECS）

在 Flow Music 和 Flow 视频两个标签页同时运行时，为浏览器、音视频临时文件及校验进程预留内存。独立侧车默认上限为 1792 MiB。可通过 `FLOW_BROWSER_MEM_LIMIT` 覆盖。若主机可用内存不足，应先核算主站和创作容器并发峰值。主站、创作容器和浏览器分别受限。

若下载已完成但入库变慢，检查浏览器容器的健康状态、`memory.events` 和 `memory.pressure`。即使 `oom_kill` 为零，持续的内存回收也可能使 `ffprobe` 长时间等待。

Flow 侧车对单次 `ffprobe` 校验默认等待 30 秒。超时后任务保留为 `unknown`，已下载的文件留在原任务目录。恢复资源后查询原单，驱动会核对任务、路径、格式和文件摘要，再次校验。不需要重新生成或再次购买高清重塑。切回音乐会话时，若当前标签有草稿、附件或正在生成的歌曲，先等当前操作结束。

### 3.1 宿主机密钥安全初始化与侧车启动

```bash
# 1) 构建侧车镜像（北京阿里云主机可传 DEBIAN_MIRROR=mirrors.cloud.aliyuncs.com）
docker build -f docker/flow-browser.Dockerfile \
  --build-arg DEBIAN_MIRROR=mirrors.cloud.aliyuncs.com \
  --build-arg FLOW_BROWSER_CHANNEL=chromium \
  -t frame-flow-browser:p0 .

# 2) 安全幂等初始化卷外密钥环口令（属主 1002:1002、权限 0400；若文件已存在且非空则原样保留，绝不覆盖现有密钥；若误为目录或空文件则以退出码 2 拒绝）
sudo bash scripts/flow_browser_login.sh init-host

# 3) 启动常驻侧车容器（0 TCP 端口；VNC 与 Frame API 均仅监听各自独立卷内的 Unix socket）
docker compose -f docker/flow-browser.compose.yml up -d
docker exec frame_flow_browser python3 /opt/frame-flow/scripts/flow_browser_p0.py healthcheck
docker exec frame_flow_browser python3 /opt/frame-flow/scripts/flow_browser_p0.py preflight
```

#### 可选侧车 DNS

北京现场用同一镜像、经既有 `tun0` 取同一份 Google 官方公开 JS，默认 DNS 下 TLS 握手超时，使用 VPN 提供的 DNS 后通过系统证书校验并取回文件。基础 Compose 默认使用 Docker 的 DNS。可选覆盖只设置 `flow-browser` 的 DNS 上游，出口与代理由既有部署管理，主站和 runner 使用各自的网络配置。账号验证与使用资格由 Google 判定。

等侧车空闲后，在原发布目录的 Bash 中沿用现有侧车配置。若使用自定义容器名，确认 `FLOW_BROWSER_CONTAINER` 是现役容器名。输入侧车可达的单个 VPN DNS IP。

```bash
read -r -p 'VPN DNS IP> ' FLOW_BROWSER_DNS
export FLOW_BROWSER_DNS
sidecar=${FLOW_BROWSER_CONTAINER:-frame_flow_browser}
project=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$sidecar")
running_id=$(docker inspect -f '{{.Image}}' "$sidecar")
FLOW_BROWSER_IMAGE=$(docker inspect -f '{{.Config.Image}}' "$sidecar")
export FLOW_BROWSER_IMAGE
# 如原发布还有其他 Compose 参数，按原顺序保留在 base 数组中。
base=(docker compose -p "${project:?缺少现役侧车的 Compose 项目名}" -f docker/flow-browser.compose.yml)
with_dns=("${base[@]}" -f docker/flow-browser.dns.compose.yml)

docker inspect -f 'dns={{json .HostConfig.Dns}} mounts={{json .Mounts}}' "$sidecar"
"${with_dns[@]}" config
```

核对 `config` 中 `flow_profile`、`flow_vnc`、`flow_api` 的实际卷名及密钥文件的绑定路径。它们分别由 `FLOW_PROFILE_VOLUME`、`FLOW_VNC_VOLUME`、`FLOW_BROWSER_API_VOLUME` 和 `FLOW_KEYRING_SECRET_FILE` 选择，应与现役挂载逐项一致。下面的命令仅在本地镜像引用仍指向运行中的镜像 ID 时重建侧车。若标签已移动，先把 `FLOW_BROWSER_IMAGE` 设为本地仍指向该 ID 的标签或仓库摘要。

```bash
test "$(docker image inspect -f '{{.Id}}' "$FLOW_BROWSER_IMAGE")" = "$running_id" &&
  "${with_dns[@]}" up -d --no-deps --no-build --pull never --force-recreate flow-browser
```

**检查**时，核对镜像 ID、项目名和 `HostConfig.Dns`。容器内的 `resolv.conf` 可能显示 Docker 内置解析器。待侧车健康后，用同一个公开 JS 做 HTTPS GET。预期 `curl` 以 0 退出且显示 `HTTP 200 TLS 0`，其中 `TLS 0` 表示系统证书校验通过。

```bash
docker inspect -f 'image={{.Image}} project={{index .Config.Labels "com.docker.compose.project"}} dns={{json .HostConfig.Dns}}' "$sidecar"
docker exec "$sidecar" python3 /opt/frame-flow/scripts/flow_browser_p0.py healthcheck
read -rp '输入现场对照使用的官方公开 JS 完整 HTTPS URL：' js_url
docker exec "$sidecar" curl -q --proto '=https' --cacert /etc/ssl/certs/ca-certificates.crt -fsS --max-time 20 -o /dev/null \
  -w 'HTTP %{http_code} TLS %{ssl_verify_result}\n' "$js_url"
```

**后续发布**时，在侧车发布命令中保留同一项目名、部署环境和卷，按基础文件在前、DNS 覆盖在后的顺序传入两个 `-f`，镜像按当次发布版本选择。**回滚 DNS** 时，从发布命令移除 DNS 覆盖。若已换版，先按上文重新核对当前镜像、项目和卷。重建后确认 `dns` 恢复为启用前的值（仅使用基础文件时为空），并复查健康状态。

```bash
test "$(docker image inspect -f '{{.Id}}' "$FLOW_BROWSER_IMAGE")" = "$running_id" &&
  "${base[@]}" up -d --no-deps --no-build --pull never --force-recreate flow-browser
docker inspect -f 'dns={{json .HostConfig.Dns}}' "$sidecar"
docker exec "$sidecar" python3 /opt/frame-flow/scripts/flow_browser_p0.py healthcheck
```

### 3.2 按需人工登录 / 验证接入与断开（关闭查看器不会退出远端 Chromium）

视频项目页出现「本网站受 reCAPTCHA 保护」等页脚声明，仍可能处于正常登录状态。核价前，驱动先确认当前项目和可见控件，在能够确定页面状态时退出账号面板、智能体设置或空白的智能体输入区，回到普通视频创作页。若有草稿或控件归属不明确，请先在原项目中核对并保留自己的输入。遇到登录要求、验证挑战或地区限制时会停止。仅出现验证服务断连横幅时，即使能读到报价，提交后也可能被拒绝。

浏览器能读取报价只说明当前页面可以核价。请分别核对任务回执、文件下载和媒体校验结果。Flow 视频目前仅支持纯文本输入。需要保留人物照片、首帧或尾帧时，请选择明确支持对应图片槽位的通道。

当且仅当首次登录或 Frame 网页提示 `AUTH_REQUIRED`（账号掉线、Google 本人核验、首次开启 Flow Music 的 Google One benefits）时接入：

1. **方式 A：Mac 双击助手（推荐）**
   双击运行新版 `北京-Flow-登录.command`：自动在本机选取空闲端口 `15901` 或 `15902` 建立 `-o ControlMaster=no -o ControlPath=none` 的 SSH Unix socket 隧道（一次性口令仅驻留内存与剪贴板，不写盘、不写日志），直达北京现有 Chromium 窗口。完成验证后直接关闭「屏幕共享」并按回车结束脚本，脚本自动执行远端 `detach` 作废一次性口令，**远端 Chromium 继续常驻运行**。
2. **方式 B：命令行手动 `attach` / `detach`**
   ```bash
   # 在北京服务器轮换一次性 VNC 口令并打印宿主机 VNC Unix socket 路径
   bash scripts/flow_browser_login.sh attach

   # 在本地 Mac 转发远端 Unix socket（15901 被占用时改用 15902）并打开屏幕共享
   ssh -N -o ControlMaster=no -o ControlPath=none -o ExitOnForwardFailure=yes \
     -L 127.0.0.1:15901:/var/lib/docker/volumes/frame_flow_browser_vnc/_data/vnc.sock <user>@<ecs>
   open vnc://127.0.0.1:15901

   # 核验完后直接关掉本地屏幕共享窗口（切勿关闭远端 Chromium 窗口），并在服务器作废口令：
   bash scripts/flow_browser_login.sh detach
   ```
   首次使用 Flow Music 须按 [Google 官方说明](https://support.google.com/flow/answer/17083868?hl=en) 在页面中勾选启用 **Google One benefits**，并在 Flow 视频提示框设置弹层（参考 [Flow 模型与积分说明](https://support.google.com/flow/answer/16526234?hl=en)）确认「选择模型系列」中可选中 `Omni 1.2 Flash`（`720p`，按[官方时长说明](https://blog.google/innovation-and-ai/technology/developers-tools/introducing-gemini-omni-1-2-flash/)每段最长 15 秒）及可见实时点数。

---

## 4. Frame 正式网页入口（默认路径：本机受限 UDS）

Frame 主站（`docker/docker-compose.prod.yml`）通过只读挂载 `flow_api:/run/frame-flow-api:ro` 并设置环境变量：

```text
AGENT_FLOW_BROWSER_SOCKET=/run/frame-flow-api/flow.sock
```

启用网页端独立执行链路（Mac 关机可独立运行，未配置该变量时旧部署照常启动）：

1. **提案准备（实时核价 `POST /quote`）**：用户在 Frame 网页对话发起 Flow 视频（`flow_video_credits`，`Omni 1.2 Flash` 原生 `720p`，新镜头使用最长 `15 秒`，兼容已冻结的 `8 秒` 任务。北京实测滑块从位置 5 调至 12 后，页面从 8 秒 24 点变为 15 秒 60 点。该数字仅为一次观测）或 Flow Music（`flow_music_credits`，作曲面板或 Producer 聊天，WAV/MP3）需求时，Frame 经本机 UDS 请求侧车在真实可见网页读取同次操作总积分、真实产出份数与账号面板余额（若页面一次固定产出多份，确认卡如实冻结总价与份数；缺明确总价报 `QUOTE_UNAVAILABLE`，需登录核查报 `AUTH_REQUIRED`；仅 reCAPTCHA 服务断连时核价仍可返回真实点数与余额）。
   - Flow Music 优先读取生成按钮总价。未标明单次点数时，只在会员、正余额、单份产出和官方入口均可验证时返回 `credits: null`。作曲面板需确认 Lyria 与 Generate，聊天需确认官方 Producer 和可用的新会话。聊天未展示底层型号时，`flow-lyria` 仅表示通道。确认卡提示扣点未知，确认后显式发送 `maxCredits: null`。缺字段、零和 null 分别处理。价格状态变化时作废确认。
2. **确认后单次幂等执行（`POST /tasks` + `GET /tasks/{attemptId}`）**：侧车在点击生成按钮前再次核实两级模型菜单、有总价时不超过已批准上限，未标价音乐按上述例外再次检查，先将 `attemptId` 原子写入 `tasks.db`（`submitting`）与本机尝试记录（含点击前文本快照用于识别点击后新增报错），再正常点击「开始生成」（若页面存在 reCAPTCHA 断连横幅，仅在 `stderr` 记 `flow_submit_recaptcha_unreachable=1` 并在本机 meta 标记，由 Flow 自行裁决）；双渠道同账号由文件锁与线程锁严格串行；遇断连或超时绝不重发点击，仅通过 `GET /tasks/{attemptId}` 查询原回执卡或点击后新增失败提示。
3. **原回执成品流回传（`GET /tasks/{attemptId}/media`）**：仅从绑定的原回执卡片或同会话的唯一曲名菜单触发下载并归入任务专属 `raw/` 目录，经 `ffprobe` 解码与全量 SHA-256 校验后流式交回 Frame 登记为当前会话 `ProductionBlobs` 成品，直接用于网页播放与混音合成。

同一提案生成多镜时，每一镜有自己的报价、尝试编号和回执。确认时仍有效的后续镜头，若排队时过期，只有在尚未发送或侧车明确返回 `QUOTE_EXPIRED` 且 `notSubmitted=true` 时才可重新核价一次。输入、份数、计价单位和原授权上限仍须逐项复核。回执不明时只查询原任务。

点击前先检查项目中是否已有同提示的冲突卡片。无法唯一识别新片时，停止提交。若生成中的卡片在完成后改名，恢复时只读检查同项目新增卡片的 `flow-editor-history-panel`，在内存中核对原始完整提示。只有原项目、成片、提示和请求时长相符时才可重新绑定。缺少原提示或匹配有歧义时保持 `unknown`，不重发生成或点击收费项。

新视频提案分别冻结生成报价和每镜高清预算。按 [Omni Flash 1.2 官方积分说明](https://support.google.com/flow/answer/16526234?hl=en)，前 10 秒升 1080p 不另扣点，后续每秒 1 点。15 秒镜头的 `parameters.hdMaxCredits` 默认是 5。显式零预算不能花额外积分，旧提案没有此字段时仅下载明确零点、免费或已含的高清项。原生生成规格仍为 720p。

取片时只检查绑定镜头的 1080p 选项，页面显示的积分价格优先。已授权且没有明码标价时，仅限已知型号、时长和标准重塑项。超预算、余额不足、要求购买或无法识别时，优先保留 720p。绝不选 4K。点击前持久化本次下载归属，结果不明时只查原单，防止二次扣点。原片保留在官方项目。Frame 交付一个已验证文件，`downloadOption` 表示实际选择，`1080p_credits` 表示使用了积分授权。成片尺寸取自媒体探测。`downloadBalanceBefore` 与后续余额之差仅供对账，不能当作逐单费用。

各镜头独立入库。默认等用户看过后再按指令剪辑。明确委托完整成片且提案已披露接续范围时，原片就绪后由 Pi 在同一作品内发起本地剪辑。浏览器不承担合成，也不会为剪辑重新生成镜头。

[Flow Music 聊天](https://support.google.com/flow/answer/17084348?hl=en) 使用空白会话。核价时不发送消息。提交时保留旧草稿与歌曲，在新会话写入本次专用曲名、用途和目标时长。只发送一次，不使用「再生成一首」。恢复时仅查询原会话，从本次歌曲行的菜单选择 MP3 或 WAV。底部播放器、聊天回复文字和不明来源的文件均不能当作新产物。旧作曲面板继续通过 Details 写入专用曲名。

同一已核对的详情页多次下载超时且目录无变化时，侧车最多刷新一次原详情页。刷新前再次核对项目、成片、回执、完整提示和时长。有临时下载、活动菜单、正在编辑或页面仍提示下载中时跳过刷新。下一次查询仍须核对归属，不采用目录中碰巧已有的文件。返回项目后，若出现已识别的双按钮更新公告，仅按 Esc 关闭，再尝试读余额。缺少实际扣费凭据时保留未知，不能将余额变化当成账单。

---

## 5. 备用人工 CLI 回流路径（兼容无 UDS 环境的手工校验导回）

若在未启用 `AGENT_FLOW_BROWSER_SOCKET` 的独立排障场景下需将人工生成的本地媒体通过 Frame 正式 HTTPS 反代导回会话，仍可使用 [flow_browser_p0.py](../scripts/flow_browser_p0.py)（显式要求 `FRAME_BASE_URL` 指向正式 HTTPS `AGENT_UI_ORIGIN` 并配套 `FRAME_UI_ORIGIN`，先用 `/api/health` 核对 `product=frame`，严禁把密码写入命令行参数）：

```bash
read -r -p "Frame Base URL (AGENT_UI_ORIGIN, https://...): " FRAME_BASE_URL
FRAME_UI_ORIGIN="${FRAME_BASE_URL}"
read -r -p "Frame Username: " FRAME_USERNAME
read -r -s -p "Frame Password: " FRAME_PASSWORD; echo
export FRAME_BASE_URL FRAME_UI_ORIGIN FRAME_USERNAME FRAME_PASSWORD

docker exec -e FRAME_BASE_URL frame_flow_browser sh -c 'curl -fsS "${FRAME_BASE_URL}/api/health"'

docker exec frame_flow_browser python3 /opt/frame-flow/scripts/flow_browser_p0.py begin \
  --channel flow_video \
  --prompt "Slow push-in on sunlit ceramic mug" \
  --auth-state signed_in --region-state supported --capability-state available \
  --observed-quote 12 --max-credits 15 --observed-balance 980 --membership-plan "Google AI Ultra" \
  --mark-submitted --conversation-id "<conv_id>"

docker exec -e FRAME_BASE_URL -e FRAME_UI_ORIGIN -e FRAME_USERNAME -e FRAME_PASSWORD \
  frame_flow_browser python3 /opt/frame-flow/scripts/flow_browser_p0.py ingest \
  --channel flow_video --task-id "<fvid-...>" \
  --file /var/lib/frame-flow/downloads/<clip>.mp4 --observed-credits-delta 12

unset FRAME_PASSWORD FRAME_USERNAME FRAME_UI_ORIGIN FRAME_BASE_URL
```
