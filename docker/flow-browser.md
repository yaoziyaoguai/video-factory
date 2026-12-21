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
| [flow_browser_api.py](../scripts/flow_browser_api.py) | 本机受限 UDS HTTP/1.1 服务（`GET /health`、`POST /quote`、`POST /quotes/batch`、`POST /tasks`、`GET /tasks/{attemptId}`、`POST /tasks/{attemptId}/cancel`、`GET /tasks/{attemptId}/media`），含双渠道单账号串行锁、同提案同规格纯文本 `flow_video` x1 单次网页实测批核价、点击前 `submitting` 落账与防双扣幂等恢复 |
| [flow_browser_ui.py](../scripts/flow_browser_ui.py) | 官方可见网页驱动：经 AT-SPI2 + X11 操作提示框 `Settings` 核实模型与实时总价、单次点击生成、按原回执 `card_id`/`task_id` 独立归入 `req.output_dir` 下载校验（绝不用 `~/Downloads` 最近文件代替原回执） |
| [flow_browser_p0.py](../scripts/flow_browser_p0.py) | 运行态健康检查（`healthcheck`、`preflight`、`graceful-close-browser`）及人工观测兜底回流 CLI（`begin`、`record-receipt`、`ingest`、`status`） |
| [test_flow_browser_p0.py](../scripts/test_flow_browser_p0.py) | 侧车隔离契约、`SIGHUP` 优雅退出/`FORCED_KILL` 区分、驱动类型契约统一、模型/报价门控与回执绑定离线单测 |
| [test_flow_media_inputs.py](../scripts/test_flow_media_inputs.py) | 参考图/首尾帧槽位身份校验、原生 GTK 文件选择器 AT-SPI 辅助、源视频可见编辑器 edit/extend、历史恢复与 1080p 防冒充、x1 固定多份拦截离线单测 |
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

浏览器能读取报价只说明当前页面可以核价。请分别核对任务回执、文件下载和媒体校验结果。Flow 视频支持纯文本、1–3 张参考图（`reference`）、首帧或首尾帧（`first_frame` / `last_frame`，不与参考图混用）以及单条授权既有 MP4（`<= 15.1 秒`）的可见编辑器 `edit` / `extend`；图片与源视频绝不混用，且全部通过官方可见控件与容器内原生 GTK 文件选择器（AT-SPI2 + X11 `Ctrl+L`，零 CDP / 零私有接口）完成挂载与选后复核，无法验证具体槽位与文件对应关系时拒绝点击生成。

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

1. **提案准备（实时核价 `POST /quote` 与同规格批核价 `POST /quotes/batch`）**：用户在 Frame 网页对话发起 Flow 视频（`flow_video_credits`，`Omni 1.2 Flash` 原生 `720p`，新镜头使用最长 `15 秒`，兼容已冻结的 `8 秒` 任务，源视频 `edit`/`extend` 支持 `<= 15 秒` 单镜。北京实测滑块从位置 5 调至 12 后，页面从 8 秒 24 点变为 15 秒 60 点。该数字仅为一次观测）或 Flow Music（`flow_music_credits`，作曲面板或 Producer 聊天，WAV/MP3）需求时，Frame 经本机 UDS 请求侧车在真实可见网页读取同次操作总积分、真实产出份数与账号面板余额（`POST /quote` 与 `POST /quotes/batch` 仅传参数摘要，不传图片或视频字节；纯文本和音乐不附带新增媒体字段；多候选由主站拆分为独立已批准的 `x1` 任务分别归档，若新 `x1` 视频核价观察到页面无 `x1` 切换组且固定报 `x2+`，侧车直接报 `CAPABILITY_UNAVAILABLE` 停止，绝不静默丢弃第二份成片；缺明确总价报 `QUOTE_UNAVAILABLE`，需登录核查报 `AUTH_REQUIRED`；仅 reCAPTCHA 服务断连时核价仍可返回真实点数与余额）。
   - **同提案批量核价契约（`POST /quotes/batch`）**：
     - **适用范围（严格限定）**：仅限**同一提案内** `>= 2` 镜、**纯文本 `flow_video` `x1`**（无 `imageInputs`、无 `videoMode`/`sourceVideoSha256`、无遗留图标志，且 `channel`/`modelId`/`outputCount` 与全部标准化 `parameters` 含 `durationSeconds`、`aspectRatio`、`resolution`、`audioMode`、`hdMaxCredits` 完全一致）。单镜、异规格、含图片/源视频/视频模式、非 `x1` 及全部 `flow_music` 操作均不复用，仍各自独立执行网页实测。
     - **零跨提案缓存与独立冻结**：页面核价本身不填写提示词，侧车在单次 `POST /quotes/batch`（`Content-Type: application/json`，上限 `512 KiB`、`1..64` 项，请求体 `{items: [{itemId, channel, modelId, prompt, parameters, outputCount}]}`）内先全量校验全部入参（任一项非法即整批拒绝且 0 次读价），再于单账号串行锁内对同规格纯文本 `flow_video` `x1` 仅执行一次真实网页读价（仅当实测返回明确 `credits`、`outputCount=1` 且核心参数一致时才在本次请求栈内共享，请求结束即丢弃，绝不跨提案缓存）。侧车在单个事务中为每镜写入独立 `flow_quotes` 行，按原顺序返回 `{quotes: [{itemId, inputDigest, channel, quoteId, credits, unit, outputCount, parameters, expiresAt, observedBalance?}], diagnostics: {itemCount, groupCount, driverCalls, sharedHits, durationMs}}`——每镜持有独立 `inputDigest`、冻结价格、有效期与不可复用的唯一 `quoteId`，`POST /tasks` 单次认领、冲突拦截（`CONFLICT` / `QUOTE_MISMATCH`）、预算上限与点击生成前原有实时复验均保持不变。
     - **客户端校验与老侧车兼容**：Frame 主站按全部参数/型号分组，并将单批请求体控制在 `<= 56 KiB`（低于老侧车 `64 KiB` 未知路由排空上限）以兼容旧部署；仅当 `POST /quotes/batch` 明确返回 `404`/`405`/`501`（非业务错误）时才回退逐项调用 `POST /quote`，其余任何错误（`400`/`401`/`403`/`422`/`429`/`500`/`503`、断连、超时、畸形响应、数量不符、错序、`itemId`/`inputDigest`/参数不匹配、重复 `quoteId`、缺失有效期或静态价）均立即拒绝且绝不吞错。主站与侧车仅输出固定计数与毫秒耗时的脱敏单行诊断（`[flow-browser-api] quote_batch ...` / `[flow-browser-quote] ...`），严禁打印 `prompt`、网页原文或凭据。
   - **媒体参数与 UDS 传输边界**：
     - **图片输入（JSON `POST /tasks`）**：`parameters.imageInputs` 按顺序声明 `[{role, sha256}]`（小写 64 位 SHA-256；1–3 张 `reference`，或 `first_frame` / `first_frame`+`last_frame`，禁止混用与孤立 `last_frame`），`payload.images` 传 `[{role, mimeType, dataBase64}]`（解码总原始大小 `<= 40 MiB`，整包 `<= 64 MiB`），并与 `POST /quote` 的 `inputDigest` 一致绑定。若当前官方页面暂未暴露首帧/首尾帧槽位但参考图入口可用，侧车在 `CAPABILITY_UNAVAILABLE`（`notSubmitted=true`）响应中仅透传白名单提示 `capabilityHint: "first_frame_slot_unavailable"`：主站核价报错面向编导内部提示改用 `referenceImageSlots` 重新核价，提交前运行态提示面向终端用户展示简明中文说明（不暴露内部变量名）。提交前通过原生 GTK 文件选择器写入并回读精确路径；参考图选择器忽略网格旧卡/无关行的全局上传词干扰，经 AT-SPI2 现场核验同项目、精确文件名（含随机后缀）及图片类型、视口坐标与前序 `素材` chip 连续性，同时兼容“点击即关层挂片”和“`focused`（无 `selected`）后点唯一「添加到提示」”两条路径；仅在证实目标行未获焦点（如焦点留在旧视频）且无任何歧义时允许至多 1 次 live bbox 安全重定位（并留足兼容 3.9–7 秒慢快照的选图与确认窗口），歧义/漂移即停止。点击生成前再次复核已粘贴提示词散列/正文、设置触发器摘要与挂图证据，结束后清理受控 `inputs/` 临时文件。
     - **源视频编辑/延伸（二进制 `POST /tasks`）**：`parameters.videoMode` 取 `'edit'` 或 `'extend'` 并配套 `parameters.sourceVideoSha256`（与图片互斥），仅此类提交使用 `Content-Type: application/octet-stream`、`Content-Length`（`<= 64 MiB`）、`X-Frame-Metadata-Length`（`1..256 KiB`），正文为 UTF-8 JSON 元数据（不含 `images`、本地路径或视频字节字段）紧接原始 MP4 字节（`<= 15.1 秒`，严禁 Base64）。请求 `durationSeconds` 按源片首视频轨实测时长四舍五入夹到 `1..15` 秒（视频轨与容器时长均不得超过 `15100ms`），`hdMaxCredits` 授权上限为 `max(0, 请求秒 - 10)`，并在 UDS 入站与提交前用真实源片 `ffprobe` 核准一致（普通文生/图生仍保持 `15 秒` 与兼容旧 `8 秒` 不变）。侧车流式写盘并增量校验 SHA-256 与 `ffprobe`，上传后按本次唯一源文件名精确绑定新片段并核验编辑页标题一致（核实「描述如何编辑此视频…」/「添加片段」/「完成场景编辑」/「开始生成」等可见控件并复核实时报价），点击后立即删除临时源视频，容器异常重启启动时自动清扫残留 `.staging/`；取片时严格排除原上传片段 `source_asset_id` 与原网格卡，`edit` 核验成片画面与容器分别对源视频轨在 `±250ms` 内，`extend` 核验画面与容器均严格大于源视频轨 `+250ms`、不超过 `30250ms` 且彼此误差 `<= 250ms`（不要求等于 15 秒，绝不冒领同长/短片）并保留 `ffprobe` 实测时长。
   - Flow Music 优先读取生成按钮总价。未标明单次点数时，只在会员、正余额、单份产出和官方入口均可验证时返回 `credits: null`。作曲面板需确认 Lyria 与 Generate，聊天需确认官方 Producer 和可用的新会话。聊天未展示底层型号时，`flow-lyria` 仅表示通道。确认卡提示扣点未知，确认后显式发送 `maxCredits: null`。缺字段、零和 null 分别处理。价格状态变化时作废确认。
2. **确认后单次幂等执行（`POST /tasks` + `GET /tasks/{attemptId}`）**：侧车在点击生成按钮前再次核实两级模型菜单、有总价时不超过已批准上限，未标价音乐按上述例外再次检查，先将 `attemptId` 原子写入 `tasks.db`（`submitting`）与本机尝试记录（含点击前文本快照用于识别点击后新增报错），再正常点击「开始生成」（若页面存在 reCAPTCHA 断连横幅，仅在 `stderr` 记 `flow_submit_recaptcha_unreachable=1` 并在本机 meta 标记，由 Flow 自行裁决）；双渠道同账号由文件锁与线程锁严格串行；遇断连或超时绝不重发点击，仅通过 `GET /tasks/{attemptId}` 查询原回执卡或点击后新增失败提示。
   - **已验证视频阶段信号（`flowVideoStage`）**：仅在**本次新观测**（`POST /tasks` 提交回执或 `GET /tasks/{attemptId}` 实时查询，不含取消路径与终态缓存）、`channel == "flow_video"`、`state == "submitted"`、本次观测带有与账本一致的真实不透明 `taskId` 且无错误码/未提交冲突时，才按白名单将驱动显式给出的 `flow_video_stage` 经 API `reply.flowVideoStage` → `FlowBrowserUdsClient` → `FlowMediaPort` 透传至 `ExecutionObservation.flowVideoStage`（仅允许 `"generating_bound"` 或 `"download_pending"`）。阶段信号**绝不写入账本**、不沿用历史过期标记、不靠文案猜测；未知值、无信号或老侧车维持原兼容；当 `flowVideoStage == "download_pending"` 时 `ExecutionObservation.message` 明确展示下载等待进度（worker 仅在前镜为 `"generating_bound"` 时交错第二镜，HD/下载等待期间不切镜）。
   - **多镜在途交叠余额隔离（`balanceOverlap`）**：同一积分池（`flow_video` 与 `flow_music` 余额池严格独立，互不跨池污染）多镜交错在途时，账户余额差包含多笔消费，不能当作单镜已扣。侧车在账号锁内复用 `TaskLedger` 建账后，于点击生成前的同一 SQLite `BEGIN IMMEDIATE` 事务中置 `status='submitting'`，并无截断（不带 `LIMIT`）查询**同一 `kind`** 且处于可靠活跃在途态（`status IN ('submitting', 'queued', 'submitted')`，涵盖正在提交及本轮已确认的 `generating_bound`/`download_pending`）的他单；命中时原子给双方持久化写入 `balanceOverlap: true` 并仅清除遗留的单笔 `observedBalanceDelta`/`creditsSpent`，即使交错期间任一方转 `unknown` 或容器崩溃重启也保留标记。历史无标记长期 `unknown` 单既不重置、不重发、不在启动时回写，也不污染后续新单（不依赖年龄阈值解锁）。被标 `balanceOverlap: true` 的任务在侧车与 TS 端均**不删原始观测**（完整保留 `observedBalanceBefore`/`downloadBalanceBefore`/`observedBalanceAfter`、真实独立报价 `creditsQuoted`、`downloadOption` 及既有额度门禁），仅抑制单笔 `observedBalanceDelta`/推算花费（TS 落盘同步用 `json_remove` 清除 `production_attempts.usage_json` 中遗留旧差）；非重叠单笔任务与历史终态账本保持原样不受影响。
3. **原回执成品流回传（`GET /tasks/{attemptId}/media`）**：仅从绑定的原回执卡片或同会话的唯一曲名菜单触发下载并归入任务专属 `raw/` 目录，经 `ffprobe` 解码与全量 SHA-256 校验后流式交回 Frame 登记为当前会话 `ProductionBlobs` 成品，直接用于网页播放与混音合成。

同一提案生成多镜时，每一镜有自己的报价、尝试编号和回执。确认时仍有效的后续镜头，若排队时过期，只有在尚未发送或侧车明确返回 `QUOTE_EXPIRED` 且 `notSubmitted=true` 时才可重新核价一次。输入、份数、计价单位和原授权上限仍须逐项复核。回执不明时只查询原任务。

点击前先检查项目中是否已有同提示的冲突卡片。无法唯一识别新片时，停止提交。若生成中的卡片在完成后改名，恢复时只读检查同项目新增卡片的 `flow-editor-history-panel`，在内存中核对原始完整提示。只有原项目、成片、提示和请求时长相符时才可重新绑定；单份 `x1` 任务在网格出现多个未绑定新候选且无精确 `bound_id` 命中、或全局设置/文件对话框打开时，停止点击并保持 `unknown`，绝不按“最近一张”或相似标题冒领他人/他单卡片。缺少原提示或匹配有歧义时保持 `unknown`，不重发生成或点击收费项。

历史任务恢复遵循分层只读复用：已有终态记录且 `output.mp4` 校验完整时，`GET /tasks/{attemptId}` 与相同 `attemptId` 重放直接返回 `200`（零浏览器交互）；若重启后 `output.mp4` 丢失但受控 `raw/` 暂存文件完整且与历史 `tasks.db` SHA-256 一致，只读复原 `output.mp4`，摘要不符则报 `unknown` + `MEDIA_UNAVAILABLE` 绝不覆盖；若已完成下载的暂存文件同样丢失，则报 `unknown` + `MEDIA_UNAVAILABLE` 且绝不重新点击下载菜单，防止二次扣点；若重启中断了下载搬运或 `ffprobe` 校验，按 `pending_video_download.json` 与 `pending_probe_media_path` 续接；未登记任务明确返回 `404 TASK_NOT_FOUND`。

新视频提案分别冻结生成报价和每镜高清预算。按 [Omni Flash 1.2 官方积分说明](https://support.google.com/flow/answer/16526234?hl=en)，前 10 秒升 1080p 不另扣点，后续每秒 1 点。普通文生/图生 15 秒镜头的 `parameters.hdMaxCredits` 默认是 5（兼容旧 8 秒为 0）；源视频 `edit`/`extend` 的 `parameters.hdMaxCredits` 上限为 `max(0, 请求秒 - 10)`。显式零预算不能花额外积分，旧提案没有此字段时仅下载明确零点、免费或已含的高清项。原生生成规格仍为 720p。

取片时只检查绑定镜头的 1080p 选项，支持直达「下载媒体内容」按钮以及「更多 → 悬停下载 → 1080p/720p」级联子菜单（弹出坐标偏移时按新 live bbox 至多再悬停一次，AT-SPI 活体复核按现场 `choice["index"]` 容忍菜单重排，同时保持全部预算/余额/时长/名称/4K 拒绝门禁），高清菜单重读窗口 `18 秒`（单次快照下限适配 3.9–7 秒慢快照，动态标题详情载入等待 `16 秒` 且等待空「可编辑文本」就绪），浏览器单次下载默认等待 `90 秒`。选择与 AT-SPI 活体复核统一使用实测输出时长、源时长与已授权预算，页面显示的积分价格优先。普通镜头与 `<= 15 秒` `edit` 在已授权且无明码标价时仅限已知型号、时长与标准重塑项；`16..30 秒` 延伸成片在网页明码标价且未超原授权与余额时可选 `1080p_credits`，超价或无可靠明码标价时绝不猜测，必须回退 `720p_original` 且绝不额外授权或自动重发。绝不选 4K。点击前持久化本次下载归属，结果不明时只查原单，防止二次扣点。关键阶段向 `stderr` 输出严格脱敏的 `[flow-browser-ui] stage=...` 枚举与耗时诊断（绝不打印提示词、原始文件名、URL 或网页原文）。原片保留在官方项目。Frame 交付一个已验证文件，`downloadOption` 表示实际选择，`1080p_credits` 表示使用了积分授权。成片尺寸取自 `ffprobe` 媒体探测：若点击 `1080p_*` 但实测短边不足 `1080`（如实际回传 `720p`），驱动绝不标称 `1080p_*`，按实测诚实降记为 `720p_original` 并保留原尝试记录；短边不足 `720` 直接拒收 `MEDIA_UNAVAILABLE`。`downloadBalanceBefore` 与后续余额之差仅供对账，不能当作逐单费用。

> [!NOTE]
> **容器能力与真机未实证项**
> 容器镜像（[flow-browser.Dockerfile](./flow-browser.Dockerfile)）与入口脚本（[flow-browser-entrypoint.sh](./flow-browser-entrypoint.sh)）已内置 `at-spi2-core`、`python3-pyatspi`、`GTK_MODULES=gail:atk-bridge`、`GNOME_ACCESSIBILITY=1`、`xdotool`、`xclip`、`openbox` 与 `ffmpeg`/`ffprobe`，支持在无桌面常驻环境下通过 AT-SPI2 + X11 驱动原生 GTK 文件选择器。上述新增的参考图/首尾帧槽位名称、GTK 文件选择器在真实北京 Linux Chromium 上的焦点与回传时序、源视频上传进入真实 Flow 编辑器后 `edit`/`extend` 报价刷新与新片段路由，尚需上线部署后在真实 `cloud-1` 会话中只读实证核对；未命中明确实名控件时驱动均按 `notSubmitted=true` 失败关闭。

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
