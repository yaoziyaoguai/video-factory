---
name: flow-video
description: >-
  Generate and ingest MP4 video clips from Google Flow into Frame. On Frame cloud servers
  (Mac powered off), Frame executes directly through the local restricted Unix Domain Socket
  (`AGENT_FLOW_BROWSER_SOCKET=/run/frame-flow-api/flow.sock`) backed by the persistent isolated
  single-account Linux browser sidecar (`cloud-1`), verifying live `Omni Flash 1.2` Settings
  pricing (`flow_video_credits`), enforcing single-click `attemptId` idempotency, and streaming
  verified MP4 outputs back to Frame without private RPCs or Mac dependency.
---

# Google Flow 视频生成技能（Frame 云端常驻侧车 + 受限 UDS 正式网页入口）

> [!IMPORTANT]
> **Frame 云端正式入口与持久会话边界**
> - **Mac 关机独立运行（正式网页入口）**：Frame 主站通过只读挂载的本机受限 Unix Domain Socket（`AGENT_FLOW_BROWSER_SOCKET=/run/frame-flow-api/flow.sock`）调用北京隔离 Linux 浏览器侧车（[flow-browser.md](../../../docker/flow-browser.md)、[flow_browser_api.py](../../../scripts/flow_browser_api.py)、[flow_browser_ui.py](../../../scripts/flow_browser_ui.py)），固定非 root `1002:1002`、`0700` `cloud-1` 持久 profile、正常 Chromium sandbox、会话 D-Bus + `gnome-keyring` 加密密钥环、零公网/TCP 端口、零 CDP。
> - **登录不会随 Mac 退出**：远端 Chromium 在北京侧车内常驻运行，复用持久资料卷中的登录状态；关闭 Mac 屏幕共享或断开 SSH 不会中止远端浏览器，容器停机时通过 `SIGHUP` 正常刷盘退出。仅在首次登录、会话过期或 Google 要求核验时，才需通过 [flow_browser_login.sh](../../../scripts/flow_browser_login.sh) `attach`/`detach` 或 `北京-Flow-登录.command` 临时接入现有窗口。
> - **真实模型与实时总价（严禁私有 RPC 或假报价）**：严禁调用旧 `studiowright` 私有 `batchexecute` RPC、`navigator.webdriver` 规避或双账号轮转。按 [Google Flow 官方模型与积分说明](https://support.google.com/flow/answer/16526234?hl=en)，在提示框 `Settings` 中显式核实并选中当前可用模型（`Omni Flash 1.2`，原生 720p、新镜头优先 [模型最长 15 秒](https://blog.google/innovation-and-ai/technology/developers-tools/introducing-gemini-omni-1-2-flash/)，支持 `16:9` 或 `9:16`，不得替换型号），以页面实际显示的整次总积分（`flow_video_credits`）生成确认卡。目标长度只决定分镜数量。20 秒先生成两条完整的 15 秒原片供用户查看，生成到此停止，等用户另行要求剪辑或合并后再用原片处理。单段默认 1 份。通过官方菜单优先下载「1080p 已高清重塑」。生成报价与高清预算分开确认，15 秒每镜高清最多另用 5 点。无高清积分授权的旧单仅允许明确零点、免费或已含的高清选项。不可用时取 720p。不要用静态积分或套餐估算替代实时报价。

---

## 1. Frame 网页正式执行与运维接入流程

完整架构、seccomp、持久密钥初始化与故障恢复说明见 [flow-browser.md](../../../docker/flow-browser.md)：

1. **Frame 网页直接发起（常态零人工介入）**：
   - 先区分文生、参考图、首尾帧、编辑原镜和延伸。人物、商品或场景参考图可用 1 到 3 张，另一种方式是指定首帧或一对首尾帧。两种方式不可混用。只能使用已就绪的素材，按顺序绑定角色与文件摘要。不接受仅有尾帧、未声明角色或与提案不符的文件。
   - 修改或延伸已有镜头时，在第 0 个输入放原 MP4，第 1 个输入放提示词，指定 `sourceVideoSlot: 0`，并将 `videoMode` 设为 `edit` 或 `extend`。视频限单镜、不超过 15.1 秒，含元数据的提交包至多 64 MiB。先把长片中的目标镜头单独取出。不在同一次原片编辑中叠加图片输入。编辑和延伸的提案使用原片实测时长，按最接近的整数秒取 1–15。编辑保留原片时长，延伸按返回文件的实测时长交付。高清授权上限按提案中的原片秒数计算，超过 10 秒的部分每秒至多另用 1 点，不因延伸而追加预算。
   - 先核对提案中的来源，再由侧车核对可见的挂载与模式。无法确认时停止并说明缺少哪项证据。禁止移除引用后以纯文本重试。已经发出的任务只查询原回执。
   - 在已配置 `AGENT_FLOW_BROWSER_SOCKET=/run/frame-flow-api/flow.sock` 的 Frame 网页对话中直接生成提案：侧车自动在 `https://flow.google.com/` 读取所选模型与参数的实时总积分及实际产出份数；
   - 用户在网页确认提案后，侧车在点击前原子落盘 `attemptId`，同账号与音乐渠道严格串行，完成卡改名后仍按原任务在原项目中核对成片，唯一匹配后下载，经 `ffprobe` 与 SHA-256 校验再回传至 `ProductionBlobs` 供播放与合成。匹配有歧义时保持待核对（`unknown`）；断线轮询只查 `GET /tasks/{attemptId}`，绝不重复扣费。
2. **仅在 `AUTH_REQUIRED` 时按需私有接入/断开**：
   ```bash
   # 首次部署初始化宿主机密钥环（已有密钥原样保留，绝不覆盖）
   sudo bash scripts/flow_browser_login.sh init-host
   docker compose -f docker/flow-browser.compose.yml up -d
   docker exec frame_flow_browser python3 /opt/frame-flow/scripts/flow_browser_p0.py preflight

   # 需要人工核验 Google 登录态时轮换一次性口令并经 SSH 转发 VNC Unix socket（本机用 15901 或 15902）
   bash scripts/flow_browser_login.sh attach
   # 验证完成后直接关闭本机屏幕共享（切勿关闭远端 Chromium），再作废口令：
   bash scripts/flow_browser_login.sh detach
   ```
3. **备用人工 HTTP 回流 CLI**（仅用于未接入 UDS 的手工排障场景，使用 [flow_browser_p0.py](../../../scripts/flow_browser_p0.py) 先经 `/api/health` 确认 `product=frame` 后导回）：
   ```bash
   docker exec -e FRAME_BASE_URL frame_flow_browser sh -c 'curl -fsS "${FRAME_BASE_URL}/api/health"'
   docker exec -e FRAME_BASE_URL -e FRAME_UI_ORIGIN -e FRAME_USERNAME -e FRAME_PASSWORD \
     frame_flow_browser python3 /opt/frame-flow/scripts/flow_browser_p0.py ingest \
     --channel flow_video --task-id "<fvid-...>" \
     --file /var/lib/frame-flow/downloads/<clip>.mp4 --observed-credits-delta "<实际观察到的积分差额>"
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

保留原有 [flow_video.py](./scripts/flow_video.py) 在本地 Mac 上的手工辅助参数兼容（`--prompt`、`--model omni-flash-1.2`、`--duration`、`--resolution`、`recover --task-id`），输出 JSON 含 `task_id`、`external_id`、`local_file`、`file_sha256`、`frame_receipt`。
