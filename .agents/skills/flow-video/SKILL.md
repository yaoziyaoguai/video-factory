---
name: flow-video
description: >-
  Generate and ingest MP4 video clips from Google Flow into Frame. On Frame cloud servers
  (default P0 path, Mac powered off), use the isolated single-account Linux browser sidecar
  (`cloud-1`) over a private SSH tunnel with official visible Flow web UI, manual quote/receipt
  confirmation, and controlled HTTP ingestion via `scripts/flow_browser_p0.py` (no private RPCs
  or dual-account rotation). Retains legacy local-Mac manual tooling as an optional non-default path.
---

# Google Flow 视频生成技能（Frame 云端单账号隔离侧车默认入口）

> [!IMPORTANT]
> **Frame 云端服务默认入口与 P0 边界**
> - 在 Mac 关机、云端独立运行的前提下，**Frame 云服务默认入口是单账号隔离 Linux 浏览器侧车**（[flow-browser.md](../../../docker/flow-browser.md)、[flow_browser_login.sh](../../../scripts/flow_browser_login.sh)、[flow_browser_p0.py](../../../scripts/flow_browser_p0.py)），固定使用非 root `1002:1002`、`0700` 单账号 `cloud-1` 持久 profile、正常 Chromium sandbox、零公网暴露、零 CDP。
> - **严禁引导 Frame 网页端或云服务调用旧 StudioWright (`sw`) 私有 `batchexecute` RPC、`navigator.webdriver` 规避路径或双账号（`ultra-1`/`ultra-2`）轮转**。
> - 当前 P0 阶段 Frame 网页对话**不具备**自动触发 Flow 视频生成的后端执行端口；云端 P0 须由操作员经私有 SSH 隧道进入原生可见网页 `https://flow.google.com/` 完成官方授权登录、核实真实会员报价与人工点选生成，再通过受控 HTTP 接口（或网页手动上传附件）将已校验 MP4 送入 Frame 会话参与合成。

---

## 1. Frame 云服务默认流程（P0 单账号侧车 + 原生可见网页）

完整容器部署、沙箱 seccomp、私有 SSH 登录与主/备 HTTP 回流步骤见 [flow-browser.md](../../../docker/flow-browser.md)。核心操作顺序：

1. **零积分运行态自检**（仅核验隔离与 `0700` profile stat，不等同于自动会员检测）：
   ```bash
   docker compose -f docker/flow-browser.compose.yml up -d
   docker exec frame_flow_browser python3 /opt/frame-flow/scripts/flow_browser_p0.py preflight
   ```
2. **私有 SSH 环回人工登录与原生网页核价**（无公网 VNC、无 CDP）：
   ```bash
   # 本地电脑建环回隧道：ssh -L 127.0.0.1:5901:127.0.0.1:5901 <user>@<server>
   # 服务器拉起单持有登录容器，打开原生 https://flow.google.com/
   bash scripts/flow_browser_login.sh
   ```
   在原生页面人工确认单账号登录态、地区支持、会员层级、积分余额及最小视频报价。
3. **人工观测门控登记与防重复扣费回执**（`--auth-state`/`--region-state`/`--capability-state` 默认 `unknown` 阻断；积分单位严格记录为 `flow_video_credits`）：
   ```bash
   docker exec frame_flow_browser python3 /opt/frame-flow/scripts/flow_browser_p0.py begin \
     --channel flow_video \
     --prompt "Slow push-in on sunlit ceramic mug" \
     --auth-state signed_in --region-state supported --capability-state available \
     --observed-quote 12 --max-credits 15 --observed-balance 980 --membership-plan "Google AI Ultra" \
     --mark-submitted --conversation-id "<conv_id>"
   ```
   若页面中途断开，必须先用 `record-receipt --task-id <fvid-...> --external-id <页面回执 ID> --status timeout_unknown` 登记回执，禁止重复点击生成。
4. **受控 HTTP 回流 Frame**（复用既有 Frame 正式 HTTPS `AGENT_UI_ORIGIN` 作为 `FRAME_BASE_URL`/`FRAME_UI_ORIGIN`，先在同一容器内用普通 `/api/health` 确认 `product=frame`，仅按变量名透传已私下导出的凭据环境，严禁把密码写入命令行 argv）：
   ```bash
   # 1) 对显式正式 HTTPS 反代做普通只读探活（确认 HTTP 200 且 product=frame）
   docker exec -e FRAME_BASE_URL frame_flow_browser sh -c 'curl -fsS "${FRAME_BASE_URL}/api/health"'

   # 2) 按变量名透传已私下导出的环境回流已校验 MP4（安全录入与清理步骤见 docker/flow-browser.md 第 4 节）
   docker exec -e FRAME_BASE_URL -e FRAME_UI_ORIGIN -e FRAME_USERNAME -e FRAME_PASSWORD \
     frame_flow_browser python3 /opt/frame-flow/scripts/flow_browser_p0.py ingest \
     --channel flow_video --task-id "<fvid-...>" \
     --file /var/lib/frame-flow/downloads/<clip>.mp4 --observed-credits-delta 12
   ```

---

## 2. 离线草稿与手动导入兼容（零积分，无浏览器自动化）

若仅需在本地保存零积分提示词草稿，并在人工下载 MP4 后手动校验导回 Frame，可继续使用 [flow_video.py](./scripts/flow_video.py) 的纯离线子命令：

```bash
python3 .agents/skills/flow-video/scripts/flow_video.py draft --prompt "..." --conversation-id "<conv_id>"
python3 .agents/skills/flow-video/scripts/flow_video.py ingest-manual --task-id "<fvid-...>" --file /path/to/clip.mp4
```

---

## 3. 可选遗留：本地 Mac 手工脚本（非 Frame 云服务默认路径）

> [!WARNING]
> **仅限操作员在自有本地 Mac 手动使用，不得作为 Frame 云端服务或网页端执行入口。**
> 经核查，上游 `umutkocak/studiowright` (`sw`) 依赖未公开 `batchexecute` RPC 与 `navigator.webdriver` 规避路径，且仅在 Windows 测试、未获云端生产背书。

保留原有 [flow_video.py](./scripts/flow_video.py) 在本地 Mac 上的手工/SSH 辅助命令以维持向后兼容（仅当操作员明确在本地 Mac 维护已登录环境时手动运行）：

- `--prompt`、`--start-frame` / `--frame-blob-id`、`--end-frame` / `--ref`、`--model`（`omni-flash-1.2` / `veo-*`）、`--duration`、`--resolution`、`--dry-run`、`--max-credits`、`--conversation-id`
- 超时严禁直接 `--force-new`，应先通过 `recover --task-id <fvid-...>` 零积分取回已有媒体。
- 输出 JSON 包含 `task_id`、`external_id`、`local_file`、`file_sha256`、`frame_receipt`。
