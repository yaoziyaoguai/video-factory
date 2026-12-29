# 发布 Frame 到服务器

`main` 是 Frame 的正式分支。[旧版](https://github.com/yaoziyaoguai/video-factory/tree/legacy/pre-video-agent)保留原工作台及其完整部署方式。个人会话、模型 Key、媒体文件及本地执行报告都不随 Git 发布。

## 从 main 到线上

[CI/CD 工作流](../../.github/workflows/ci-cd.yml)在功能分支手动触发或面向 main 的 PR 中验证完整候选，合入 main 后对最终 SHA 再验证并部署。原有契约、测试与依赖检查保留；系统与字体依赖收敛为按内容哈希标签的[稳定基础镜像](../../docker/base.Dockerfile)，仅可信 `main` 在配置 ACR 时只读拉取远端已有标签复用，PR 全程不接触部署或 ACR 凭据。`images` 作业在其上构建 `video-factory:release-<SHA>` 与 `frame-creative:release-<SHA>` 两个 Linux amd64 镜像，写入 `frame-release.json`，完成正式应用、原生 UDS 与恢复预演，并经[镜像归档脚本](../../scripts/frame-image-archive.sh)以 `docker save | zstd -T2 -3` 原子产出 `frame-images.tar.zst`（仅可信 `main` 启用 ACR 且本地新建基础镜像时一并打入 `frame-base:<hash>`，不携带创作固定别名）。

CI 将五路测试矩阵（1 个 `core` runner 与 4 个独立分片 runner，`core` 同时执行审计、契约、含 `scripts/test-frame-image-archive.sh` 的脚本检查与构建）与 `images` 并行运行。`verify` 汇总门禁需等待全部通过，核对四份分片回执的同一 SHA 与测试全集，并核对镜像清单 `frame-release.json` 的 SHA-256、架构与双镜像 ID 后，才放行 ACR 推送与生产部署。本机 `npm test` 仍按原顺序全量串行，不放宽时限。

配置 `ACR_REGISTRY`、`ACR_NAMESPACE`、`ACR_USERNAME`、`ACR_PASSWORD` 四个 secret 后启用[阿里云 ACR](https://www.alibabacloud.com/product/container-registry) 分层运输：`verify` 门禁通过后先按摘要经 `scripts/frame-image-archive.sh load` 导入 `frame-images.tar.zst` 并复核镜像 ID、标签与 `revision`，再推送基础（仅本地新建时）、app 与 creative 镜像；`deploy` 仅经 scp 传同 SHA Git bundle、清单与 0600 密码文件到 ECS，由[拉取脚本](../../scripts/acr-pull-frame.sh)按层拉取并还原本地发布标签，密码不进命令行且结束即清理。四个 secret 缺任一个时退回归档模式（ECS 需预先安装 `zstd`）：`deploy` 核对清单与归档摘要后，将 bundle、清单与 `.tar.zst` 合并为一次 scp 传至 ECS（不含密码文件），远端按摘要执行 `scripts/frame-image-archive.sh load` 解压导入。两种方式均不在 ECS 安装 npm 或构建，随后照旧核对 `frame-release.json` 镜像 ID 并完成原子切换。

GitHub 的 `production` 环境使用既有 `SERVER_HOST`、`SERVER_USER`、`SSH_PRIVATE_KEY`、`PROJECT_PATH` 和 `PUBLIC_HEALTH_URL`。健康地址应为站点的公开 HTTPS 地址，例如 `https://video.example.com/api/health`。服务器已有 Git 工作副本、Docker Compose、反向代理和站点证书；首次安装另需创建 `video-factory_video_factory_workspace` 卷和 `video-factory-trends` 外部网络，卷根应可由 uid/gid 1001 写入。外部只暴露反向代理，应用端口绑定 127.0.0.1:4317。代理需要对 SSE 禁用响应缓冲。

服务器的 `$PROJECT_PATH/.env.docker.prod`（权限 0600）保存登录配置；变量名见 [环境示例](../../.env.docker.prod.example)。模型与免费服务在已登录的设置页配置，数据持久化在卷内 `/data/factory/agent`。不要把本机 loopback、真实服务 Key 或工作站数据库提交进 Git。

国内选题榜单按需使用 NewsNow。可复用已有实例；如需同机运行，用 `make setup-local-trends` 启动，生产容器在同一 Docker 网络时填写 `http://vf-newsnow:4444`。宿主机运行的 Frame 可填 `http://127.0.0.1:4444`，独立服务器则填它自己的可达地址。在「免费服务 → 视频选题」选择榜单并允许 Agent 使用。该命令只管理 NewsNow，不会拉起旧抓取服务；正式发布不会自动开启、替换或覆盖这个配置。

NewsNow 出网默认拒绝环回、内网与云元数据地址。同网（`http://vf-newsnow:4444`）或宿主机（`http://127.0.0.1:4444`）这类私网 origin 需运维在 Web 进程环境显式授权：`.env.docker.prod` 设置 `NEWSNOW_ALLOWED_ORIGINS=http://vf-newsnow:4444`（多个用逗号分隔，条目必须是纯 http(s) origin）。保存配置与实际请求共用这份授权目标；未列出的地址维持原有私网限制。本机联调也可用 `STUDIO_DEV=1` 整体放行。

## 切换、验证与恢复

[发布脚本](../../scripts/deploy-frame.sh)在既有远端 release lock 内核对清单的 SHA、架构、双 image ID 和标签，检查宿主与 Compose 配置。每次部署使用包含 `DEPLOY_RUN` 的独立 Compose 项目名；即使 SHA 相同，也不会由旧项目标签接管被保留的原容器。

首次安装或升级站点配置时，将维护片段与安全响应头片段分别安装为 `/etc/nginx/snippets/frame-release-maintenance.conf` 和 `/etc/nginx/snippets/frame-security-headers.conf`，权限均为 0644。站点模板已连接两个片段与 Certbot 证书路径。按实际域名和证书路径配置，运行 `nginx -t` 并重载一次。常态 HTTP 跳转 HTTPS；HTTPS 站点模板中的上传 `location` 同时覆盖 `/uploads` 与 `/upload-sessions(?:/.*)?`，保留 `client_max_body_size 1025m` 与 `proxy_request_buffering off`（用于分片请求直通写盘），而 SSE 路由依赖生效的 `proxy_buffering off`（可在 `server` 顶层或命中的 `location` 中设置，如 `location /`）。[站点模板](../../deploy/nginx/video.wangjinkun333.me.conf) · [维护配置](../../docker/frame-maintenance.nginx.conf) · [安全响应头](../../deploy/nginx/snippets/frame-security-headers.conf)

仓库模板更新**不会**自动修改宿主机 `/etc/nginx/sites-enabled/*`，且仅执行 `nginx -t` 只校验语法、不证明分片上传与 SSE 路由已生效。部署脚本内置只读路由检查，按 Nginx `ngx_http_core_module` 优先级（`=` > 最长 `^~` > 首个匹配正则 `~`/`~*` > 最长普通前缀）与 `server` 级继承分别核对 5 条探针（`sse_events`、`upload_legacy`、`upload_init`、`upload_chunk_put`、`upload_complete`），仅输出结构化的探针与指令诊断，**绝不打印原始配置行、统一 diff 或 `proxy_set_header` 内容**。常态发布漂移仅告警不阻断；获准变更线上站点前/后可执行独立只读严格核对（任一探针不满足返回非零）：

```sh
FRAME_NGINX_CHECK_ONLY=1 FRAME_NGINX_SITE=/etc/nginx/sites-enabled/video.wangjinkun333.me \
  bash scripts/deploy-frame.sh
```

线上站点如确需调整上传 `location`，须在单独获准的变更窗口内操作：先备份活跃站点文件 → 仅同步上传 `location`（`uploads|upload-sessions(?:/.*)?`、`client_max_body_size 1025m`、`proxy_request_buffering off`）与必要超时/脱敏日志（禁止记录查询串、文件名、正文、账号、密钥或摘要）→ `nginx -t` 通过后平滑 `systemctl reload nginx` → 用 `nginx -T` 与上述只读检查复核生效配置 → 用限速小样本核对流式收流、取消清理、磁盘与 5xx（同网络前后实测对比，不把关闭请求缓冲本身当作提速结论；此外注意 HTTP/1.1 复用连接在未收到响应即断链时，Chromium 网络层可能触发一次底层重放，生产入口建议保持 HTTPS/HTTP2 并以服务端幂等分片核对兜底）；任一步异常立即还原备份并平滑重载。线上站点配置与应用版本各自独立回滚。

每次发布只切换 `/run/video-factory/frame.maintenance`。标记存在时两个入口的业务请求返回 503，`/api/health` 继续转发到真实应用。脚本核实 POST 被隔离、没有 queued/running 请求与制作，再正常停止旧应用，并用只读挂载原卷的短进程复核：将停机后的 `agent.db` 与现存 WAL 复制到该容器的私有 tmpfs，再读取队列。SQLite 可以在副本旁重建 WAL 辅助文件，原卷始终只读，尚在 WAL 中的排队记录仍参与检查。活动任务不会被部署脚本取消。无写入后才备份持久卷、保存原 runner 配置、实际运行 image ID、固定别名和成功标记；创作卷记录完整清单，本轮仅新探针工程会写入，不复制无关历史工程。

随后安装同 SHA host runner/服务、受控切换创作别名、加载生产 Compose 与 creative overlay，启动候选并按现有迁移升级数据。恢复 trap 仍生效时，从**正在运行的正式 app**调用编译后的 `CreativeRunner` 和 Pi Operations，核实真实写读、PNG、两秒 MP4 解码及隔离；不启动第二个 main，不调用模型或媒体供应商，也不写正式对话库。只有正式 app 的镜像、UID、真实 socket 配置与只读挂载、runner image ID、数据库版本与候选镜像迁移定义一致（迁移定义见 `apps/studio/src/server/agent/db.ts` 的 MIGRATIONS）、本地/公开 health、通过回环入口读取的匿名设置 401 和工作台静态入口全部通过，才提交成功标记并恢复外部写入。探针新卷按本次准确清单清理。登录后 UI、模型配置与实际供应商效果分别验证，不能用健康200代替。

```sh
curl -fsS https://video.example.com/api/health
docker ps --filter name=video_factory_prod
```

发布失败会保留私有备份在 `/var/backups/video-factory/frame-<run>-<attempt>/`。恢复时先停候选，移走失败的 Agent 目录后从完整快照还原本次实际写入的 `agent` 范围；保留的旧容器以原 ID 和原 health 条件重开。runner 脚本、unit、active/enabled 和固定别名分别恢复：若原运行 ID 与原别名不同，先按原运行 ID 启动并核对回执，再还原别名；原本没有 runner 则撤销本次新增服务和别名。备份尚未完成不覆盖数据，恢复任一步失败保留入口隔离并明确报错。成功标记提交后的入口恢复故障只修入口，不再用旧快照覆盖新版数据。SSH 排查先核对 Actions 失败步骤和私有备份；不公开环境文件或用户内容。

CI 在独占可销毁 Linux VM 中调用同一个发布脚本，经真实 HTTPS 转发验证成功切换和单次验收失败后的恢复。旧发布源码镜像真实建立 schema18，再迁移到候选定义的最新版本后恢复旧快照，证明对应旧源码的数据兼容性；这不代表重建镜像与原线上镜像逐字节相同。同 SHA 补线和已有 runner 恢复另有场景，不能用同一镜像改标签充当跨版本证明。

若在运行一段时间后决定手动回退，先停新写入并另作一次备份，再选择要恢复的版本与数据时间点；直接恢复旧数据库会丢掉上线后的新创作。仅重新启动旧代码不能撤销数据迁移。

## 创作宿主服务与稳定工作卷

宿主默认最多保留四个温热文件操作容器。可在 frame-creative 的 systemd 单元环境中设置正整数 `FRAME_CREATIVE_MAX_POOL`，更改后重启该服务。

主应用始终以 uid/gid1001 运行，仅通过 `/run/frame-creative/runner.sock` 访问窄创作接口，没有 Docker socket。宿主的 [frame-creative.service](../../docker/frame-creative.service) 只管理既有 [creative-runner-host.mjs](../../scripts/creative-runner-host.mjs)，采用已核实的1001服务身份和 Docker socket 组，使用 Node22、Docker CLI 的实际绝对路径。生产缺少 Node22 时先独立安装受支持版本，不替换无关系统运行时；1001被无关账号占用时停止切换，不改账号、不放宽权限。

默认安装脚本为 `/opt/frame-creative/creative-runner-host.mjs`，工程根为 `/var/lib/frame-creative`，宿主 socket 父目录为 `/var/lib/frame-creative/runtime`（1001:1001、0700），socket为0600。该父目录持久保留，由部署安装准备，systemd 不创建或删除它；重启 runner 后原应用 bind mount 仍可连接。Compose 使用 [creative overlay](../../docker/creative.compose.yml)，只读挂载已存在的父目录，`create_host_path: false`。

原 runner 存在时沿用其真实 `workspaceRoot`；卷 namespace 始终为 `frame-creative-<sha256(realpath(workspaceRoot))前12位>`，不能随发布 SHA 或临时目录变动。runner 在启动时捕获固定创作别名 `frame-creative:pi-1.5-v1` 的实际 ID，后续容器按该 ID 执行；改标签本身不代表 runner 已升级。创作容器仍禁网、只读根、非 root，且没有模型 Key、应用数据或 Docker socket。

如实际路径不同，可在部署进程中显式指定 `FRAME_CREATIVE_NODE`、`FRAME_CREATIVE_WORKSPACE_ROOT`、`FRAME_CREATIVE_SOCKET_DIRECTORY`、`FRAME_CREATIVE_DOCKER_SOCKET`；`FRAME_NGINX_SITE` 指向本应用现有 Nginx 配置。默认 User/Group 为 `frame-creative`；`FRAME_CREATIVE_USER/GROUP` 仅用于已核实合适的1001服务身份，CI 显式复用其临时 VM 的1001身份，不修改 Actions runner 账号。以上是宿主安装参数，不把完整应用环境传给创作 runner。

## 免费配音运行环境

正式镜像在构建时依据 [edge-tts-requirements.txt](../../docker/edge-tts-requirements.txt) 安装维护版 `edge-tts==7.3.1` 到 `/opt/frame-tts`，镜像 PATH 中的 `python3` 指向该 venv。运行时仍为 uid/gid 1001、只读根文件系统；客户端不在运行时安装。在线配音在可信应用宿主执行，不将网络、密钥或 Docker socket 交给 Skill 的创作容器。

本地使用同一安装定义，在仓库根目录建立独立环境：

```sh
python3 -m venv .local/edge-tts
.local/edge-tts/bin/python3 -m pip install -r docker/edge-tts-requirements.txt
.local/edge-tts/bin/python3 -I -c 'import edge_tts; import importlib.metadata; print(importlib.metadata.version("edge-tts"))'
```

管理员在应用环境文件（生产为 `.env.docker.prod`）设置 `FRAME_EDGE_TTS_PYTHON` 为容器内解释器的绝对路径。Compose 将它注入应用的 `AGENT_EDGE_TTS_PYTHON`；直接启动应用时使用后一个变量。也可将该 venv 的 `bin` 加入应用 PATH 以使用默认的 `python3`。这里是可执行文件名/路径，不是带参数的 shell 命令；实际启动为 `pythonCommand -I -c <内嵌驱动>`，不能依赖用户 site-packages。不要迁移开发机绝对路径。保存与启用只登记配置，不会联网合成；缺依赖或调用失败会明确报错，不转用付费配音。

驱动通过客户端公开 `proxy` 参数沿 `HTTPS_PROXY → https_proxy → HTTP_PROXY → http_proxy` 选路，`NO_PROXY` 优先于 `no_proxy`，命中客户端实际目标主机时直连。只设 `HTTPS_PROXY` 也适用于语音 WebSocket；不能仅凭客户端的 `trust_env` 推断这一点。未配置代理变量时走宿主默认路由，此状态不证明服务器 VPN 出口可用。客户端依赖与隔离启动、代理参数消费、真实外部合成和试听效果应分别验证；免费在线服务没有官方 SLA。对话中新发起的 `Edge 免费配音` 与付费配音共用提案确认门（`¥0.00` 授权，可在「模型配置 → 配音」与付费语音互设默认或留空），确认执行后落盘 MP3 并自动登记词级 `tts_word` 字幕轨。

### Google Colab（LTX-2.5）可选视频通道

正式应用镜像在独立构建阶段基于 Python 3.12 与 [colab-cli-requirements.txt](../../docker/colab-cli-requirements.txt) 安装官方 `google-colab-cli`（Apache-2.0，固定提交 `5cafdfaef456cfc7b3e218638c506df8f7088997`）与 `keyrings.alt==5.0.2` 到 `/opt/frame-colab/venv/bin/colab`（仅进入 `video-factory` 应用镜像，不进入禁网 `frame-creative` 镜像；构建与容器冒烟阶段均做不申请 GPU、无外网的 `colab --help` 启动核验），同时内置 `ColabLtxVideoPort`、受控执行器 `.agents/skills/colab-ltx-video/scripts/colab_ltx.py`、远端内核脚本 `ltx25_remote_worker.py`、引导脚本 `scripts/ultra_config.py` 以及内置技能 `video-generation`、`colab-ltx-video`。`PATH` 末尾追加 `/opt/frame-colab/venv/bin` 且 `docker-compose.prod.yml` 默认将 `COLAB_CLI_BIN` 设为 `/opt/frame-colab/venv/bin/colab`，无需保留旧版手工安装 CLI，也不遮蔽 `/opt/frame-tts/bin/python3` 默认免费配音解释器。

线上启用 Colab `LTX-2.5` 视频通道（`720p`、`5` 秒、单张首帧图、`16:9` 或 `9:16`）前，仅需完成生产环境自身的账号授权：先确认境外出口可达 `colab.research.google.com`、`*.googleapis.com` 与 `huggingface.co`，执行 `docker exec video_factory_prod python3 scripts/ultra_config.py google-auth-url` 并在浏览器完成授权后，运行 `docker exec -it video_factory_prod python3 scripts/ultra_config.py google-auth-code` 按隐藏输入提示粘贴授权码，将刷新令牌以 `0600` 权限写入持久数据卷 `/data/factory/.local/share/python_keyring/keyring_pass.cfg`（后续滚动发布自动沿用）；随后登录网页「模型配置 → 连接配置」添加 `Google Colab (LTX-2.5)` 连接并勾选启用 `Lightricks/LTX-2.5-distilled`，API Key 可直接填入加密存储的 Hugging Face Read Token（`hf_...`）或复用持久卷凭据的 `host` 占位值。模型权重（约 64 GiB）仅在 Colab 云端 GPU 侧下载，不落盘应用服务器；未完成账号授权时，厂商 API 与免费配音照常运行，选中 Colab 会在申请 GPU 前以 `¥0.00` 明确返回未授权提示。Colab 任务按 `CU` 与厂商人民币账单分开展示，真实 GPU 运行保留 `CU` 用量证据，不写入虚假人民币零元账单。

新网页提案使用 H100 高内存主机（主机 RAM，非显存）+ DiffVAE + BF16 的高质量策略；只有明确拒绝分配才尝试 A100，不降精度。`COLAB_LTX_GPU` 显式固定卡型，`COLAB_LTX_GPU_FALLBACKS` 可明确列出备选；T4 不支持该配置，列入时配置期报错。策略、质量参数与模型权重 SHA 随不可变绑定保存，旧已批准任务不改写。已取得同账号 Drive 授权才设置 `COLAB_LTX_MOUNT_DRIVE=1`（默认 `0`）；可用 `COLAB_LTX_DRIVE_CACHE_ROOT` 指定 `/content/drive/MyDrive/` 下专用缓存根。普通预检不挂盘，不替用户同意。网页从现有应用服务器执行，无需开启 Mac 或旧 GCP 调度机；当前北京两轮独立实测均因 Colab 上游分配返回 A100 503、未获分配实例（0 实例），故此处不宣称已实测提速数据。见 [离线回归、真实网页路径与测速验收](../../.agents/skills/colab-ltx-video/references/colab-mcp-and-cu-plan.md)。

### Google Flow（视频 + 音乐）可选云端浏览器通道

主站 [生产 Compose](../../docker/docker-compose.prod.yml) 预留可选环境变量 `AGENT_FLOW_BROWSER_SOCKET`（默认留空，未开启 Flow 的部署照常启动）以及与浏览器配置卷、VNC 卷彻底分离的只读 UDS 卷挂点 `flow_api:/run/frame-flow-api:ro`（默认卷名 `frame_flow_browser_api`，可通过 `FLOW_BROWSER_API_VOLUME` 覆盖）。开启时先按 [Flow 隔离浏览器手册](../../docker/flow-browser.md) 在北京宿主启动独立侧车，在 `.env.docker.prod` 设置 `AGENT_FLOW_BROWSER_SOCKET=/run/frame-flow-api/flow.sock`，并在网页「模型配置」添加 `Google Flow (云端浏览器)` 连接（不填 API Key）显式启用 `Omni Flash 1.2`（`omni-flash-1.2`，原生 `720p`，`flow_video_credits`）与 `Flow Music (Lyria)`（`flow-lyria`，`flow_music_credits`）。需要 Google 登录或权益核查时，使用 [`scripts/flow_browser_login.sh`](../../scripts/flow_browser_login.sh) 经本机 VNC Unix socket 临时接入完成登录并及时断开，Mac 断开后由北京服务端独立持有任务；遇未登录或无明确网页报价时直接阻断，不回退公开计费 API。

## 阿里云出口：按真实目标分流

现有 ECS 的 OpenVPN 隧道在宿主机，容器使用宿主路由。生产环境的 `FRAME_HTTP_PROXY`、`FRAME_HTTPS_PROXY` 默认留空，不把所有请求交给同一个 HTTP 代理。

应用在加载 Pi SDK 后按 `HTTP_PROXY` / `HTTPS_PROXY`（兼容小写）初始化 HTTP 代理，并遵循 `NO_PROXY`。只设置 `NODE_USE_ENV_PROXY=1` 不足以保留代理，因为 Pi 的网络依赖会替换 Node 的初始 dispatcher。代理变量留空时仍由宿主路由出网，无需为 ECS 填入开发电脑的代理地址。

| 实际目的地 | 路径 |
| --- | --- |
| OpenAI API（文本、图片、语音、Web Search）、Google Colab 控制面（`colab.research.google.com`、`*.googleapis.com`）、Google Flow 云端浏览器（`flow.google.com`、`www.flowmusic.app`，仅隔离侧车访问）、Hugging Face（`huggingface.co`）、Pexels、Wikimedia、FreeToUse、Incompetech | 境外出口。OpenAI 的流式请求及语音 WebSocket 使用同一 API 域名；Colab 权重由云端 GPU 实例拉取，应用侧仅传输控制指令、首帧图与成片 MP4；Flow 仅经本机 UDS 与隔离浏览器侧车通信。 |
| 火山方舟北京、百炼大陆、MiniMax 中国站，以及已核实的国内媒体下载域名 | 阿里云物理出口直连。不要把同一品牌的国际站一起归为国内。 |
| 同机 NewsNow 等热点服务 | `video-factory-trends` 内网，用配置的服务地址。 |
| 抖音与 TikTok 榜单 | 按实际榜源路由：Frame 访问 DataXAPI 和 Kabo；中文榜单不表示请求一定发往国内平台服务器。 |

接口和媒体下载可能使用不同 CDN。现有国内域名清单在 [domestic-service-hosts.txt](../../scripts/domestic-service-hosts.txt)，宿主定时用 [刷新脚本](../../scripts/refresh-domestic-routes.py)补充解析结果。对新下载域名，先从容器确认域名、由宿主按容器来源核实出口，再决定是否加入清单；不要将所有阿里云 OSS、国际 CDN 或整个供应商品牌硬编码成一条线路。VPN 配置、节点、凭据不进入仓库。未带 Key 的探测能证实连通性，不能证实模型额度或一次真实生成。

### 凭据、备份与媒体留存

生产环境在宿主的 `.env.docker.prod` 设置 `FRAME_CREDENTIAL_SECRET`，可用 `openssl rand -hex 32` 生成。首次启动会事务化迁移五类已有设置，擦除旧数据库页并截短 WAL。请在密码管理器中保管主密钥。轮换时先停止所有访问该库的服务，向同一版本构建的 `node scripts/rotate-frame-credentials.mjs` 提供 `AGENT_DATA_DIR`、旧主密钥和 `FRAME_NEXT_CREDENTIAL_SECRET`，成功后更新服务环境再启动。历史备份使用备份当时的数据库主密钥。

发布脚本直接将数据卷的压缩流写入加密归档，目录权限 0700，归档和应用环境文件 0600。备份压缩仅把 `pigz` 作为可选加速依赖：宿主机存在 `pigz` 时使用 `pigz -p 2 -1`（回读校验用 `pigz -dc -p 2`），缺少时自动退回 `gzip -1`（回读用 `gzip -dc`）；已选用 `pigz` 后运行期失败即中止，不静默降级。产出仍为标准 gzip 流封装的加密归档，默认用 OpenSSL CMS AES-256-GCM，首次发布在应用宿主目录的 `.frame-backup-keys/` 创建独立恢复身份（请离线保管，移机恢复需配合对应数据库主密钥），也可通过 `FRAME_BACKUP_OPENSSL_CERT`、`FRAME_BACKUP_OPENSSL_KEY` 指定已有身份或通过 `FRAME_BACKUP_AGE_RECIPIENT`、`FRAME_BACKUP_AGE_IDENTITY` 使用 age。归档格式、解密与 `tar` 双验及回滚流程不变：实际解密并校验 tar 后才切换应用，回滚读取同一归档。

使用 CMS 时，发布和恢复主机需要 Python 3.10 或更高版本以及支持 AES-256-GCM 的 OpenSSL。新版 `workspace.tar.gz.cms` 仍是一个文件。压缩流每 8 MiB 交给 OpenSSL 独立加密。恢复时先核对整份密文的顺序、长度和摘要，再逐块认证解密。这样发布所需的校验内存随分块大小变化，素材增多只会增加块数。解密入口同时支持旧版单个 CMS 文件，读取旧文件仍需按整份归档大小预留内存。`age` 归档保持原格式。

离线恢复需保留 [备份脚本](../../scripts/frame-workspace-backup.sh)、[分块读写程序](../../scripts/frame-backup-cms.py) 和原恢复身份。新版文件请用 `frame_backup_decode` 读取。以下命令在仓库根目录执行，`IDENTITY` 指向原恢复身份的离线副本，`ARCHIVE` 指向待核对的 CMS 文件。示例只校验目录，不向生产卷写入。

```bash
(
  set -euo pipefail
  export FRAME_BACKUP_OPENSSL_CERT="$IDENTITY/recovery.crt"
  export FRAME_BACKUP_OPENSSL_KEY="$IDENTITY/recovery.key"
  source scripts/frame-workspace-backup.sh
  frame_backup_prepare "$IDENTITY"
  frame_backup_decode "$ARCHIVE" | tar tzf - >/dev/null
)
```

发布成功并提交标记后，[发布脚本](../../scripts/deploy-frame.sh)会自动清理历史遗留的 `video_factory_before_*` 与 `video_factory_failed_*` 容器、`/var/backups/video-factory/frame-*` 加密备份目录及未被引用的旧版 `release-*` 镜像，并始终保留本次切换前容器、本次备份、当前版本及在用或受保护镜像。本机直接执行时默认按低存储保留 `FRAME_KEEP_BEFORE_CONTAINERS=1`、`FRAME_KEEP_BACKUPS=2`、`FRAME_KEEP_RELEASE_IMAGES=2`，[CI/CD 生产发布](../../.github/workflows/ci-cd.yml)在远端调用同一脚本时显式覆盖为 `2`、`5`、`3`，以保留更多线上历史备份与镜像。

`GET /api/health` 返回进程活性、SQLite 是否可取写锁和已配置创作 socket 的连接状态。数据库忙或 socket 中断时返回 503。可通过 `FRAME_MEDIA_RETENTION_DAYS` 调整历史草稿保留天数，默认 30 天。个人设置中可查看定稿、草稿与可清理字节。
### 团队账号、预算与账单

首次启动时，用 `VIDEO_FACTORY_AUTH_USERNAME` 和环境密码摘要创建初始管理员。升级已有实例时使用原管理员名称，原会话和作品按原有身份读取。后续成员密码与角色以持久化账号为准，管理员在「我的 → 成员与预算」管理成员和额度。停用、改角色或重置密码会使该成员已有的登录 Cookie 失效。工作空间始终保留至少一名启用的管理员。

额度以人民币分保存，0 表示禁止新的付费授权，留空表示该项无上限。每次受理同时核对会话、自然日与自然月上限。工作空间默认用 `Asia/Shanghai` 划分自然日和月，可通过 `FRAME_BUDGET_TZ` 指定 IANA 时区。未结算款项跨期占用额度。创作者可从「我的」和待确认的付费提案读取可用额度。

生产 worker 定期读取供应商逐笔结算明细。Compose 默认读取数据卷中的 `/data/factory/agent/billing-statements.ndjson`。也可通过 `FRAME_BILLING_STATEMENT_SOURCE` 指定容器可读文件或可直连的公共 HTTPS 账单源。远端直连使用核验过的 DNS 地址、原域名证书及禁止重定向的请求。需要经内部服务转运账单的实例应使用本地文件入口。文件由账单数据提供方完整写入后原子替换，每行是一条 UTF-8 JSON 记录。HTTP 端返回相同的 NDJSON。可以重复提供同一笔明细。

```json
{"providerId":"ark","connectionId":"team-video","providerTaskId":"实际供应商任务号","fact":{"kind":"authoritative","billingFactId":"实际账单行号","sourceRevision":"1","netAmount":{"currency":"CNY","amountMinor":51},"final":true,"evidenceId":"可追查的原始明细编号"}}
```

连接 ID 必须等于受理时冻结的连接。来源提供请求身份时可填写 `requestIdentity`；同时提供两种身份时，二者必须指向同一次尝试。更正保留原 `billingFactId`，递增数字形式的 `sourceRevision`，填写新的累计净额。账单只提供模型、API Key 或时间段汇总时，界面继续显示「待对账」。这类汇总无法给出某个创作任务实际支付的金额。[方舟任务用量](https://docs.volcengine.com/docs/ark/get-video-generation-task-api?lang=zh) · [阿里云百炼账单粒度](https://www.alibabacloud.com/help/en/model-studio/bill-query-and-cost-management)

### 字幕转录与工程导出

应用镜像从稳定基础镜像继承本地 CPU 转录环境。构建基础镜像时安装固定版本的 faster-whisper 与 Systran base 权重，运行时以 int8 解码。普通业务镜像构建复用该层。构建基础镜像可传入 `HF_ENDPOINT`；自定义远程权重同时设置 `FRAME_ASR_MODEL_ID`、`FRAME_ASR_MODEL_REVISION` 和 `FRAME_ASR_MODEL_SHA256`。

裸机运行 `sh scripts/install-frame-asr.sh /opt/frame-asr`；使用已有的权重文件时设置 `FRAME_ASR_MODEL_DIR` 指向包含四个模型文件的目录。指定其他安装位置后通过 `FRAME_ASR_HOME` 指向该位置。留空 `FRAME_ASR_LANGUAGE` 时按首个有语音的分片锁定语种；主要创作中文视频的实例可设为 `zh`。识音线程数 `FRAME_ASR_THREADS` 留空用 2，与 2 核容器匹配。转录读取本机模型与音轨。[Systran 模型说明](https://huggingface.co/Systran/faster-whisper-base)

工程 ZIP 的 `README-RUN.md` 给出该修订的冻结镜像和启动命令。把该镜像保存在原宿主或载入目标 Docker，再解压运行。FCPXML 解压后打开 `Frame.fcpxmld`，OTIO 打开 `Frame.otio`，剪映草稿保留 `draft_content.json` 及同目录 `media/`。包内的 `Frame-timeline.json` 保存原切点、音量、淡入淡出及旁白压低音乐的开关，便于核对各剪辑软件的混音。

本地合成使用冻结的镜头、旁白和音乐生成独立剪辑轨道。供应商直接生成的视频和自定义代码渲染只有成片级时间线，因此导出为一段完整素材；自定义代码的内部编辑可以从对应工程 ZIP 开始。
