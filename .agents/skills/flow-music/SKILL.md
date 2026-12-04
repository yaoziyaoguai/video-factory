---
name: flow-music
description: >-
  Generate and ingest WAV (48kHz) or MP3 soundtracks from Google Flow Music into Frame. On Frame
  cloud servers (Mac powered off), Frame executes directly through the local restricted Unix Domain
  Socket (`AGENT_FLOW_BROWSER_SOCKET=/run/frame-flow-api/flow.sock`) backed by the persistent
  isolated single-account Linux browser sidecar (`cloud-1`), verifying live Lyria UI total credits
  (`flow_music_credits`, never dividing monthly song estimates), enforcing single-click `attemptId`
  idempotency, and streaming verified mix-ready WAV/MP3 files back to Frame.
---

# Google Flow Music 配乐生成技能（Frame 云端常驻侧车 + 受限 UDS 正式网页入口）

> [!IMPORTANT]
> **Frame 云端正式入口与持久会话边界**
> - **Mac 关机独立运行（正式网页入口）**：Frame 主站通过只读挂载的本机受限 Unix Domain Socket（`AGENT_FLOW_BROWSER_SOCKET=/run/frame-flow-api/flow.sock`）调用北京隔离 Linux 浏览器侧车（[flow-browser.md](../../../docker/flow-browser.md)、[flow_browser_api.py](../../../scripts/flow_browser_api.py)、[flow_browser_ui.py](../../../scripts/flow_browser_ui.py)），固定非 root `1002:1002`、`0700` `cloud-1` 持久 profile、正常 Chromium sandbox、会话 D-Bus + `gnome-keyring` 加密密钥环、零公网/TCP 端口、零 CDP。
> - **登录不会随 Mac 退出**：远端 Chromium 在北京侧车内常驻运行；关闭 Mac 屏幕共享或断开 SSH 不会中止远端浏览器，容器停机时通过 `SIGHUP` 正常刷盘退出。仅在首次登录、首次按 [Google 官方帮助](https://support.google.com/flow/answer/17083868?hl=en) 勾选启用 **Google One benefits**，或页面返回 `AUTH_REQUIRED` 时，才需通过 [flow_browser_login.sh](../../../scripts/flow_browser_login.sh) `attach`/`detach` 或 `北京-Flow-登录.command` 临时接入现有窗口。
> - **真实 Lyria 模型与整次操作实价（严禁月度套餐约数折算）**：严禁调用旧 `studiowright` 私有 `/__api/*` / `batchexecute` RPC 或双账号轮转。必须在 `https://www.flowmusic.app/` 可见界面核实当前 `Lyria` 模型与整次点击真实总积分（`flow_music_credits`，与视频积分严格独立；若页面一次固定产出多份则如实返回份数与总价，严禁用套餐“约 6000 首”除算单价，无明确总价时返回 `QUOTE_UNAVAILABLE`）。

---

## 1. Frame 网页正式执行与运维接入流程

完整架构、seccomp、持久密钥初始化与故障恢复说明见 [flow-browser.md](../../../docker/flow-browser.md)：

1. **Frame 网页直接发起（常态零人工介入）**：
   - 在已配置 `AGENT_FLOW_BROWSER_SOCKET=/run/frame-flow-api/flow.sock` 的 Frame 网页对话中直接发起独立配乐生成（`wav` 或 `mp3`，不走旁白字幕通道）；
   - 用户在确认卡批准实时 `flow_music_credits` 总价与产出份数后，侧车在点击前原子落盘 `attemptId`，同账号与视频渠道严格串行，仅从原回执卡下载选定曲目，经 `ffprobe` 混音可用性与 SHA-256 校验后自动入库 `ProductionBlobs`；断线轮询只查 `GET /tasks/{attemptId}`，绝不双扣。
   - 只有官方网页显示本次操作总价时，Frame 才能创建提案。`MEMBER` 仅表示会员身份，套餐估算和事后余额差均不能作为下次报价。
   - 若页面未显示总价，只有用户单独明确授权一次金额未知的原生网页试曲时，才可执行该次试曲。下载音频后，可通过常规外部音频上传将其导入同一 Frame 对话，来源显示为 `user_upload`。后续订单须重新核价并取得授权。
2. **仅在首次启用权益或 `AUTH_REQUIRED` 时按需私有接入/断开**：
   ```bash
   # 首次部署初始化宿主机密钥环（已有密钥原样保留，绝不覆盖）
   sudo bash scripts/flow_browser_login.sh init-host
   docker compose -f docker/flow-browser.compose.yml up -d
   docker exec frame_flow_browser python3 /opt/frame-flow/scripts/flow_browser_p0.py preflight

   # 需要人工核验登录或首次勾选启用 Google One benefits 时接入现有窗口（本机用 15901 或 15902）
   bash scripts/flow_browser_login.sh attach
   # 完成后直接关闭本机屏幕共享（切勿关闭远端 Chromium），再作废口令：
   bash scripts/flow_browser_login.sh detach
   ```
3. **备用人工 HTTP 回流 CLI**（仅用于未接入 UDS 的手工排障场景，使用 [flow_browser_p0.py](../../../scripts/flow_browser_p0.py) 先经 `/api/health` 确认 `product=frame` 后导回）：
   ```bash
   docker exec -e FRAME_BASE_URL frame_flow_browser sh -c 'curl -fsS "${FRAME_BASE_URL}/api/health"'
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
> **仅限操作员在自有本地 Mac 手动使用，不得作为 Frame 云服务或网页端执行入口。**

保留原有 [flow_music.py](./scripts/flow_music.py) 与历史参考文档 [mac-dual-ultra-setup.md](./references/mac-dual-ultra-setup.md) 仅用于本地 Mac 兼容（`--sound`、`--lyrics`、`--format`、`--model lyria-3.5`、`recover --task-id`），输出 JSON 含 `task_id`、`external_id`、`local_file`、`file_sha256`、`frame_receipt`。
