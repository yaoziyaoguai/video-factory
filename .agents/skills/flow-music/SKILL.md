---
name: flow-music
description: >-
  Generate and ingest WAV (48kHz) or MP3 soundtracks from Google Flow Music into Frame. On Frame
  cloud servers (default P0 path, Mac powered off), use the isolated single-account Linux browser
  sidecar (`cloud-1`) over a private SSH tunnel with official visible Flow Music web UI (including
  first-login Google One benefits opt-in), manual quote/receipt confirmation, and controlled HTTP
  ingestion via `scripts/flow_browser_p0.py` (no private RPCs or dual-account rotation). Retains
  legacy local-Mac manual tooling as an optional non-default path.
---

# Google Flow Music 配乐生成技能（Frame 云端单账号隔离侧车默认入口）

> [!IMPORTANT]
> **Frame 云端服务默认入口与 P0 边界**
> - 在 Mac 关机、云端独立运行的前提下，**Frame 云服务默认入口是单账号隔离 Linux 浏览器侧车**（[flow-browser.md](../../../docker/flow-browser.md)、[flow_browser_login.sh](../../../scripts/flow_browser_login.sh)、[flow_browser_p0.py](../../../scripts/flow_browser_p0.py)），固定使用非 root `1002:1002`、`0700` 单账号 `cloud-1` 持久 profile、正常 Chromium sandbox、零公网暴露、零 CDP。
> - **严禁引导 Frame 网页端或云服务调用旧 StudioWright (`sw music`) 私有 `/__api/*` / `batchexecute` RPC、`navigator.webdriver` 规避路径或双账号（`ultra-1`/`ultra-2`）轮转**。
> - 当前 P0 阶段 Frame 网页对话**不具备**自动触发 Flow Music 生成的后端执行端口；云端 P0 须由操作员经私有 SSH 隧道进入原生可见网页 `https://www.flowmusic.app/` 完成官方授权登录（首次登录按 [Google 官方帮助](https://support.google.com/flow/answer/17083868?hl=en) 手动勾选启用 **Google One benefits** 才可使用 Ultra 权益）、核实真实会员报价与人工点选生成，再通过受控 HTTP 接口（或网页手动上传附件）将已校验 `48kHz WAV` / `MP3` 送入 Frame 会话参与混音合成。

---

## 1. Frame 云服务默认流程（P0 单账号侧车 + 原生可见网页）

完整容器部署、沙箱 seccomp、私有 SSH 登录与主/备 HTTP 回流步骤见 [flow-browser.md](../../../docker/flow-browser.md)。核心操作顺序：

1. **零积分运行态自检**（仅核验隔离与 `0700` profile stat，不等同于自动会员检测）：
   ```bash
   docker compose -f docker/flow-browser.compose.yml up -d
   docker exec frame_flow_browser python3 /opt/frame-flow/scripts/flow_browser_p0.py preflight
   ```
2. **私有 SSH 环回人工登录、首次勾选 Google One benefits 与原生网页核价**（无公网 VNC、无 CDP）：
   ```bash
   # 本地电脑建环回隧道：ssh -L 127.0.0.1:5901:127.0.0.1:5901 <user>@<server>
   # 服务器拉起单持有登录容器，打开原生 https://www.flowmusic.app/
   bash scripts/flow_browser_login.sh
   ```
   - 首次登录 Flow Music 时，按 Google 官方文档 [Flow Music / Google One benefits](https://support.google.com/flow/answer/17083868?hl=en) 手动勾选启用 **Google One benefits**，使 Google AI Ultra 会员权益生效。
   - 在原生页面人工确认地区支持、会员层级、可用积分余额及最小音频报价（优先导出 `48kHz WAV` 或 `MP3` 供 Frame 直接混音）。
3. **人工观测门控登记与防重复扣费回执**（`--auth-state`/`--region-state`/`--capability-state` 默认 `unknown` 阻断；积分单位严格记录为 `flow_music_credits`，与视频积分独立记账）：
   ```bash
   docker exec frame_flow_browser python3 /opt/frame-flow/scripts/flow_browser_p0.py begin \
     --channel flow_music \
     --prompt "Warm minimal acoustic piano underscore" \
     --auth-state signed_in --region-state supported --capability-state available \
     --observed-quote 5 --max-credits 10 --observed-balance 450 --membership-plan "Google AI Ultra" \
     --mark-submitted --conversation-id "<conv_id>"
   ```
   若页面中途断开，必须先用 `record-receipt --task-id <fmus-...> --external-id <页面回执 ID> --status timeout_unknown` 登记回执，禁止重复点击生成。
4. **受控 HTTP 回流 Frame**（复用既有 Frame 正式 HTTPS `AGENT_UI_ORIGIN` 作为 `FRAME_BASE_URL`/`FRAME_UI_ORIGIN`，先在同一容器内用普通 `/api/health` 确认 `product=frame`，仅按变量名透传已私下导出的凭据环境，严禁把密码写入命令行 argv）：
   ```bash
   # 1) 对显式正式 HTTPS 反代做普通只读探活（确认 HTTP 200 且 product=frame）
   docker exec -e FRAME_BASE_URL frame_flow_browser sh -c 'curl -fsS "${FRAME_BASE_URL}/api/health"'

   # 2) 按变量名透传已私下导出的环境回流已校验 WAV/MP3（安全录入与清理步骤见 docker/flow-browser.md 第 4 节）
   docker exec -e FRAME_BASE_URL -e FRAME_UI_ORIGIN -e FRAME_USERNAME -e FRAME_PASSWORD \
     frame_flow_browser python3 /opt/frame-flow/scripts/flow_browser_p0.py ingest \
     --channel flow_music --task-id "<fmus-...>" \
     --file /var/lib/frame-flow/downloads/<track>.wav --observed-credits-delta 5
   ```

---

## 2. 离线草稿与手动导入兼容（零积分，无浏览器自动化）

若仅需在本地保存零积分曲风/歌词草稿，并在人工导出 WAV/MP3 后校验混音可用性再导入 Frame，可继续使用 [flow_music.py](./scripts/flow_music.py) 的纯离线子命令：

```bash
python3 .agents/skills/flow-music/scripts/flow_music.py draft --sound "Warm acoustic piano" --format wav --conversation-id "<conv_id>"
python3 .agents/skills/flow-music/scripts/flow_music.py ingest-manual --task-id "<fmus-...>" --file /path/to/track.wav
```

---

## 3. 可选遗留：本地 Mac 手工脚本（非 Frame 云服务默认路径）

> [!WARNING]
> **仅限操作员在自有本地 Mac 手动使用，不得作为 Frame 云端服务或网页端执行入口。**
> 经核查，上游 `umutkocak/studiowright` (`sw music`) 依赖未公开内部接口与 `navigator.webdriver` 规避路径，且仅在 Windows 测试、未获云端生产背书。

保留原有 [flow_music.py](./scripts/flow_music.py) 与历史参考文档 [mac-dual-ultra-setup.md](./references/mac-dual-ultra-setup.md) 仅用于本地 Mac 兼容：

- `--sound`、`--lyrics` / `--lyrics-file`、`--format`（`wav` / `mp3`）、`--length`、`--bpm` / `--seed`、`--model`（`lyria-3.5` / `lyria-3-pro`）、`--conversation-id`
- 超时严禁直接重交，应先通过 `recover --task-id <fmus-...>` 零积分取回已生成曲目。
- 输出 JSON 包含 `task_id`、`external_id`、`local_file`、`file_sha256`、`frame_receipt`。
