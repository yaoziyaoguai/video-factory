# Frame 隔离 Linux Flow 浏览器容器与 P0 实测验证指南

本指南对应 **E3_P0_SCOPE** 最小交付：在 Mac 关机、GCP 下线的前提下，为现有 Frame 服务器提供**独立于主站应用与禁网创作 runner 的单账号隔离 Linux 浏览器容器**与最小 P0 验证入口，待现场合规网络出口稳定且账号/会员条件具备后，经私有 SSH 隧道供操作员一次登录、原生页面核实会员报价、按最小额度完成 1 次视频 + 1 次音乐并防重回流 Frame。

> [!IMPORTANT]
> **本地验证与远端实测的边界（保留真实登录与会员/报价 P0 门槛）**
> - 本工作树内可跑并已实测的是：离线单测、Compose/Dockerfile 安全与 tmpfs 契约、真实 Linux Docker 容器启动、非 root 1002 可写 tmpfs、Chromium 正常 sandbox、单持有 `flock` 互斥、私有 `127.0.0.1` `Xvnc` 有头窗口与 `0700` `cloud-1` profile 重启持久化。
> - 主控已在北京 ECS 1 核 / 2 GiB 零卷零端口受限临时容器内使用本仓 [flow-browser-seccomp.json](./flow-browser-seccomp.json) 实测真实 Chromium 156：`chrome://sandbox` 显示 `Layer 1 Namespace` / `PID namespaces Yes` / `Network namespaces Yes` / `Seccomp-BPF Yes / TSYNC Yes` / `adequately sandboxed`，并经既有 `tun0` 免登录打开 Flow 视频主页（3.7s）与 Flow Music 主页（18.1s，显示 `Log in / Get started`）；本交付不新增代理、不指定外部网络、不改 VPN。
> - **Mock、本地容器验证与免登录网页打开均不等于线上付费实测**。Google 账号登录、会员资格、真实页面报价及最小扣费出片仍作为未过门的远端 P0 门槛，由主控在条件具备后协调实测。

---

## 1. 上游 `umutkocak/studiowright` 审计结论（`v0.2.13` / `4f260a1`）

- **经内部私有端点（是）**：`src/studiowright/studio.py:63-83,186-210` 与 `src/studiowright/flow/batchexecute.py:17-66` 提取 `WIZ_global_data` CSRF 并直接发送未公开 `batchexecute` RPC `jHPbke`；其余生成/下载解析内部 `batchexecute` 与 `flowmusic.app /__api/*` 载荷。
- **依赖规避服务保护（是）**：`src/studiowright/chrome.py:3-11` 与 `docs/notes/flow.md:9-12,26-28` 避开 Playwright 正常启动、以外部 Chrome + 环回 `--remote-debugging-port` 附着，专门保持 `navigator.webdriver=false` 以应对 reCAPTCHA Enterprise。
- **平台限制**：`README.md:616-617` 仅在 Windows 11 测试；Linux 仅查找 `google-chrome`/`google-chrome-stable`（忽略 Debian `chromium`），且吞掉 Chrome stderr。
- **P0 处理**：不安装、不扩展 `studiowright` 的私有 RPC 或 `navigator.webdriver` 规避路径，不在未见真实页面前编写猜测性 DOM 自动化；仅复用仓库单账号目录规范（`$STUDIOWRIGHT_HOME/profiles/cloud-1`，`0700`）与 [ultra_media_common.py](../scripts/ultra_media_common.py)。

---

## 2. 交付结构与隔离边界

| 文件 | 作用 |
| --- | --- |
| [flow-browser.Dockerfile](./flow-browser.Dockerfile) | Debian 13 + 原生 `chromium`（`amd64` 可选 `chrome`）+ `tigervnc-standalone-server` + `openbox` + `ffmpeg` + 非 root `1002:1002`（无 Playwright/StudioWright） |
| [flow-browser-seccomp.json](./flow-browser-seccomp.json) | 仅容器范围的最小 seccomp（基于 Moby `v27.5.1/profiles/seccomp/default.json`，保留 `SCMP_ACT_ERRNO` 默认拒绝与 `mount`/`bpf`/`ptrace`/`reboot` 拦截，仅放行 Chromium 非特权 userns 沙箱在 `--cap-drop=ALL` 下所需的 `chroot`/`clone`/`clone3`/`setns`/`unshare`） |
| [flow-browser.compose.yml](./flow-browser.compose.yml) | 独立单容器编排：零 `ports:`、`ipc: private`、`shm_size: 512m`、`/run/flow-browser` tmpfs 显式 `uid=1002,gid=1002,mode=0700`、`mem_limit: 1536m`（适配北京 4 核 / 4.3 GiB 可用内存）、保留正常 Chromium sandbox（不新增代理或指定外部网络） |
| [flow-browser-entrypoint.sh](./flow-browser-entrypoint.sh) | 非 root 校验、tmpfs 实际可写检查、持久卷 `flock` 单持有互斥、`daemon`（零 TCP 监听）与 `login`（一次性随机密码私有 `Xvnc` + 原生无 CDP Chromium） |
| [flow_browser_login.sh](../scripts/flow_browser_login.sh) | 私有 SSH 环回登录助手：先停常态容器释放 `cloud-1` 锁，加载同一 [flow-browser-seccomp.json](./flow-browser-seccomp.json) 与 `--ipc=private`，仅绑 `127.0.0.1:5901:5900` 拉起 `login` 容器，关窗即销毁并恢复常态容器 |
| [flow_browser_p0.py](../scripts/flow_browser_p0.py) | 极简纯标准库 P0 CLI：`healthcheck`、`preflight`、`audit-upstream`、`begin`（门控+报价+防重复扣费）、`record-receipt`、`ingest`（复用 `FrameClient`，有会话导入时要求显式 `--frame-url`/`FRAME_BASE_URL`，拒绝静默回退 `localhost:4318`）、`status` |
| [test_flow_browser_p0.py](../scripts/test_flow_browser_p0.py) | 专用离线测试（隔离契约、seccomp/私有 IPC、未认证/缺条件停住、回执防重与 Frame 导入） |
| [smoke-flow-browser-container.py](../scripts/smoke-flow-browser-container.py) | 真实 Linux Docker 容器、tmpfs 属主、单锁互斥、私有 `Xvnc` 有头窗口与正常 sandbox Chromium 启动验证 |

不挂载 `/data/factory`、`/var/run/docker.sock`、`/run/frame-creative/runner.sock`，不改动 Colab、共享 `package.json`、`scripts/test_ultra_media_skills.py` 或主站契约/UI。

---

## 3. 构建、启动与私有 SSH 登录（北京 ECS）

### 3.1 构建镜像与启动常态容器

```bash
# 默认 Debian 13 chromium（amd64/arm64 通用；国内主机可传 DEBIAN_MIRROR=mirrors.tuna.tsinghua.edu.cn）
docker build -f docker/flow-browser.Dockerfile -t frame-flow-browser:p0 .

# 若生产 amd64 需官方 Google Chrome Stable：
docker build -f docker/flow-browser.Dockerfile --build-arg FLOW_BROWSER_CHANNEL=chrome -t frame-flow-browser:p0 .

# 启动独立常态容器（零公网/环回端口暴露、ipc: private、挂载仅容器范围最小 seccomp）
docker compose -f docker/flow-browser.compose.yml up -d
docker exec frame_flow_browser python3 /opt/frame-flow/scripts/flow_browser_p0.py preflight
```

> [!NOTE]
> **容器级最小沙箱 seccomp 说明（不关 sandbox、不加 `--privileged`、不改宿主机）**
> - Docker 默认 seccomp 在 `--cap-drop=ALL` + `no-new-privileges:true` 下会以 `EPERM` 拦截 `unshare`/`clone(CLONE_NEWUSER)`/`chroot`，导致非 root Chromium 156 报 `No usable sandbox`。
> - Playwright 官方 `v1.64.1/utils/docker/seccomp_profile.json`（`sha256=cc3e61ca...`）把 `chroot` 绑定在 `CAP_SYS_CHROOT` 能力上，在 `--cap-drop=ALL` 下会触发 Zygote `Check failed: sys_chroot("/proc/self/fdinfo/") == 0`（退出码 `134`）。
> - [flow-browser-seccomp.json](./flow-browser-seccomp.json)（`sha256=2470be2f73612a76df7f4ccf033e253f1f8ece025de8d8b4540467e6517131d5`）基于 Moby `v27.5.1/profiles/seccomp/default.json` 保留 `SCMP_ACT_ERRNO` 默认拒绝策略，仅放行非特权 userns 沙箱所需的 `chroot`/`clone`/`clone3`/`setns`/`unshare`（`mount`/`umount2`/`bpf`/`ptrace`/`init_module`/`reboot` 仍被拦截）。北京 ECS 已实测 `chrome://sandbox`：`Layer 1 Namespace`、`PID namespaces Yes`、`Network namespaces Yes`、`Seccomp-BPF Yes / TSYNC Yes`、`adequately sandboxed`。

### 3.2 私有 SSH 可视人工登录 / 会话失效恢复

无需 XQuartz，无公网端口暴露：

1. 在本地电脑建环回 SSH 隧道登录北京 ECS：
   ```bash
   ssh -L 127.0.0.1:5901:127.0.0.1:5901 <user>@<ecs>
   ```
2. 在 ECS 仓库目录运行私有登录入口（会自动暂停常态容器释放 `cloud-1` 锁）：
   ```bash
   bash scripts/flow_browser_login.sh
   ```
   终端会打印**一次性随机 VNC 口令**（仅存容器私有 `0600` tmpfs，退出即毁）。
3. 在本地电脑连接 `127.0.0.1:5901`（macOS 直接 `open vnc://127.0.0.1:5901`，Linux/Windows 用任意 VNC 客户端），输入一次性口令：
   - 在原生无 CDP Chromium 窗口完成单账号 Google 登录；
   - 分别打开 `https://flow.google.com/` 与 `https://www.flowmusic.app/`：**首次登录 Flow Music 时，按 Google 官方帮助 [Flow Music / Google One benefits](https://support.google.com/flow/answer/17083868?hl=en) 手动勾选启用 Google One benefits，才可使用 Google AI Ultra 会员权益**；随后核实地区状态、会员层级、可用积分余额及最小视频/音乐真实页面报价；
   - 若直接进行 P0 最小生成，下载文件落在持久卷（`/var/lib/frame-flow/downloads` 或 `/var/lib/frame-flow/home/Downloads`）；完成后关闭 Chromium 窗口，登录容器自动销毁、常态容器自动恢复。

---

## 4. P0 最小视频 + 音乐核价、防重回执与受控 HTTP 回流 Frame

操作员在原生浏览器页面看到真实会员状态与页面报价后，用极简 P0 CLI 登记门控/防重账本并回流 Frame（`--auth-state`/`--region-state`/`--capability-state` 默认均为 `unknown`，缺失或未达标、缺报价或超额均以退出码 `2` 明确停住；成功登记的结果显式标注 `verification_source=manual_operator_observation` 与 `automated_entitlement_check=false`，与未登录 `preflight` 明确区分）。

> [!NOTE]
> **P0 边界与受控 HTTP 回传路径（复用既有 Frame 正式 HTTPS 反代，不新增端口/网络/密钥读取）**
> - 当前 P0 阶段 Frame 网页端不具备 Flow 自动生成端口（未接入 `MediaExecutionPort`）；Flow 积分账本留在 sidecar `tasks.db`，回流后作为对话上传附件参与网页端合成。
> - 独立 sidecar 位于隔离默认网桥，容器内 `localhost:4318` 不可连 Frame；当 `ingest` 需要向会话执行 HTTP 导入时，必须显式传入 `--frame-url` 或环境变量 `FRAME_BASE_URL`（设为既有 Frame 正式 HTTPS `AGENT_UI_ORIGIN`，配套 `FRAME_UI_ORIGIN` 同值；非环回仅允许 `https://`），缺失则以 `FRAME_URL_REQUIRED`（退出码 `2`）明确失败。
> - 仅做本地校验落盘（不传 `--conversation-id` 且任务未绑定会话）或直接经 Frame 网页对话手工上传附件均照常兼容。

```bash
# 0) 在操作者本地终端私下录入既有 Frame 正式 HTTPS 地址（AGENT_UI_ORIGIN）与凭据（绝不把密码写进命令行 argv）
read -r -p "Frame Base URL (AGENT_UI_ORIGIN, https://...): " FRAME_BASE_URL
FRAME_UI_ORIGIN="${FRAME_BASE_URL}"
read -r -p "Frame Username: " FRAME_USERNAME
read -r -s -p "Frame Password: " FRAME_PASSWORD; echo
export FRAME_BASE_URL FRAME_UI_ORIGIN FRAME_USERNAME FRAME_PASSWORD

# 在同一 sidecar 容器内先对显式正式 HTTPS 做一次普通只读 /api/health 探活（核对 HTTP 200 且 product=frame）
docker exec -e FRAME_BASE_URL frame_flow_browser sh -c 'curl -fsS "${FRAME_BASE_URL}/api/health"'

# 1) 登记一次最小视频报价与提交（若已提交未完成，重复执行会以 RECEIPT_PENDING_RECOVERY 拦住防重复扣费）
docker exec frame_flow_browser python3 /opt/frame-flow/scripts/flow_browser_p0.py begin \
  --channel flow_video \
  --prompt "Slow push-in on sunlit ceramic mug" \
  --auth-state signed_in --region-state supported --capability-state available \
  --observed-quote 12 --max-credits 15 --observed-balance 980 --membership-plan "Google AI Ultra" \
  --mark-submitted --conversation-id "<conv_id>"

# （若中途断开，记录页面已生成的 media/project 回执，禁止二次点击生成）
docker exec frame_flow_browser python3 /opt/frame-flow/scripts/flow_browser_p0.py record-receipt \
  --task-id "<fvid-...>" --external-id "<页面回执 ID>" --status timeout_unknown

# 2) 下载 MP4 后校验完整性并经既有正式 HTTPS 反代回流 Frame（仅按变量名透传已导出环境，自动按 commandId 幂等并处理 409 重试）
docker exec -e FRAME_BASE_URL -e FRAME_UI_ORIGIN -e FRAME_USERNAME -e FRAME_PASSWORD \
  frame_flow_browser python3 /opt/frame-flow/scripts/flow_browser_p0.py ingest \
  --channel flow_video --task-id "<fvid-...>" \
  --file /var/lib/frame-flow/downloads/<clip>.mp4 --observed-credits-delta 12

# 3) 对一次最小 Flow Music（WAV 48kHz 或 MP3）重复同样步骤（credit_unit 严格记为 flow_music_credits）
docker exec frame_flow_browser python3 /opt/frame-flow/scripts/flow_browser_p0.py begin \
  --channel flow_music \
  --prompt "Warm minimal acoustic piano underscore" \
  --auth-state signed_in --region-state supported --capability-state available \
  --observed-quote 5 --max-credits 10 --observed-balance 450 --membership-plan "Google AI Ultra" \
  --mark-submitted --conversation-id "<conv_id>"

docker exec -e FRAME_BASE_URL -e FRAME_UI_ORIGIN -e FRAME_USERNAME -e FRAME_PASSWORD \
  frame_flow_browser python3 /opt/frame-flow/scripts/flow_browser_p0.py ingest \
  --channel flow_music --task-id "<fmus-...>" \
  --file /var/lib/frame-flow/downloads/<track>.wav --observed-credits-delta 5

# 4) 回流结束后立即清理当前终端会话中的凭据环境变量
unset FRAME_PASSWORD FRAME_USERNAME FRAME_UI_ORIGIN FRAME_BASE_URL
```
