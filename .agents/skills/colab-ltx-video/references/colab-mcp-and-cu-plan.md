# Colab 网页执行、CU 与速度验收

## 网页走哪条链路

在 Frame「模型配置 → 连接配置」启用 Google Colab / `Lightricks/LTX-2.5-distilled`。对话点名 Colab，使用同一作品的已确认首帧和提示词准备提案。多镜头需放在同一份提案；在网页点击「确认制作」才从现有 Frame 应用服务器调度。Studio 的 `ProductionWorker` → `ColabLtxVideoPort` → `colab_ltx.py` 使用镜像固定的官方 `colab` CLI；客户端、Mac 和退役的 GCP 调度机不参与后台执行。已有的 Google Colab OAuth 和 Hugging Face 权限需在 Frame 服务器独立准备。

新网页任务冻结 720p / 5 秒、原画幅和声音设置、LTX 权重修订 `69ecadd4932572caf956135d41cbcdbd697aa442` 和显卡/缓存/质量策略。默认 H100（高内存主机，指主机 RAM 而非显存）、DiffVAE、BF16（`--quantization none`）；只有官方 CLI 明确返回 400 拒卡或 412 未分配，才按候选顺序尝试 A100，绝不退到低精度。超时、连接中断或没有回执时只核对原分配，不切卡、不重发、不接管匿名实例。显式设置 `COLAB_LTX_GPU` 时只用指定卡；要允许备选，另设 `COLAB_LTX_GPU_FALLBACKS`。T4 不支持 DiffVAE + BF16，列入任一项时配置期直接报错，不分配实例。旧已授权提案仍用保存时的绑定（无质量字段的旧绑定按 conv VAE + fp8-cast 执行）。一个批次共用一个运行时，发布的每镜保持独立可查，最后一镜或批次终结时核对释放。

### 持久权重缓存

`COLAB_LTX_MOUNT_DRIVE=1` 仅在用户明确允许 Drive、且已用正确的 Colab 账号人工完成所需同意后开启。服务器零额度预检只核对 CLI/Colab 连通与授权、令牌存在和可选余额；开启 Drive 的预检返回 `drive_mount: not_checked`。它不分配 GPU，也不挂盘或替用户同意。实际任务挂载后核验 `/content/drive` 和 `MyDrive`；未授权、未确认挂载时失败并回收本批次，不把临时目录冒充持久缓存。

默认根目录是 `/content/drive/MyDrive/video-factory-cache/ltx-2.5`，可用 `COLAB_LTX_DRIVE_CACHE_ROOT` 指定专用测试根。worker 在 `<root>/revisions/<resolved_sha40>/` 管理版本清单与权重。页面「Drive 已挂载」只证明挂载成功。完整命中必须有该版本目录的权重回执（复用 5、下载 0）；旧 `drive_cache` 若缺回执，只显示未证实。`drive_download` 表示在空或部分缓存上下载了权重，应独立记录。`warm_memory` 证明同运行时驻留管线有复用。

## 离线回归（不申请 GPU）

需要 Node 22、Python 3.11 和 `ffmpeg`/`ffprobe`。在集成了 E1/E2/E3 的工作树运行：

```sh
python3.11 -m venv .local/ultra-tests
. .local/ultra-tests/bin/activate
python -m pip install jsonschema==4.25.1 numpy==2.2.6
npm ci
npm run test:ultra
npm run contracts:check
npm run typecheck
node --import tsx --test --test-concurrency=1 --test-timeout=300000 apps/studio/test/agent-colab-ltx-video.test.ts
```

`npm test` 同样包含 `test:ultra`。NumPy 仅装在验证环境，不进生产应用依赖。独立的调度器测试可用 `python3 -m unittest scripts.test_colab_web_executor`。离线样片和模拟 provider/worker 可验证网页受理、分配/释放协议、入库以及 HTTP Range 播放，不证明真实 GPU、Drive 命中、画质、时间或 CU。

## 实测对照（另行授权后，走正常网页入口）

先核对 Frame 宿主的 OAuth 与配额，记录本次授权的预算；测试不借用其他账号、手动停其他实例或清空已有缓存。使用同一组首帧字节、提示词、画幅、声音及 720p / 5 秒，记录实际 GPU 型号和权重修订；比较缓存前后时保持实际 GPU 相同。若默认 H100 未获分配，保留拒卡和实际卡型，不将 A100 数据填作 H100。

| 样本 | 如何准备 | 记录什么 |
| --- | --- | --- |
| `uncached` | 关闭 Drive，新 GPU 上单镜；如需历史策略对照，可显式选 T4 并单独标卡型 | 冷环境/权重、首镜可播放、实际显卡、释放；不是持久缓存目标样本 |
| `empty-drive` | 开启已授权的 Drive，使用新的专用空缓存根，单镜 | 首次下载并写缓存的耗时，单列，不与缓存命中 SLA 合并 |
| `persistent-first` | 沿用刚验证的根和版本，确认上一实例释放，再发新单镜 | 新 GPU 上成功挂载，版本化权重回执复用 5／下载 0，受理至首次可播放 ≤ 5 分钟 |
| `warm-three` | 一份提案确认三镜，需合成时加同一份提案的本地合成步骤 | 首镜时刻、三镜均可播放和最终成片时刻、后两镜 `warm_memory`、最后释放；整批 ≤ 9 分钟 |

在浏览器核验首镜及最终产物可播放，再从已登录页面保存 `GET /api/agent/v1/runs/<runId>` 的 JSON（不保存认证请求头）。使用本地文件生成对照报告；不联网、不新建实例：

```sh
python3 .agents/skills/colab-ltx-video/scripts/colab_ltx.py benchmark-compare --evidence frame-web \
  --run-json uncached=uncached.json --run-json empty-drive=empty-drive.json \
  --run-json persistent-first=drive-hit.json --run-json warm-three=three.json
```

默认 `--evidence offline` 不判速度达标。即使标记 `frame-web`，也会排除 mock GPU、样片、老记录缺来源、缺实际规格或缺可播放证明的输入；该标记不是对手写 JSON 的真实性认证。前两个冷跑样本不判达标。页面 `colabTiming` 以「受理 → Frame 校验并发布可播放文件」为准，不包含浏览器网络或解码耗时。分阶段查看调度／分配、远端准备、环境、权重校验／取回、管线构造、生成、编码、本地取回校验及释放。LTX v1.6.3 的 `modelLoadMs` 只测管线构造，懒加载和传输留在 `inferenceMs`（生成）里，不把接近零的构造时间当作权重全量加载。锁定的上游代码提交是 `c3a7efb18256cba2d76cc32f5b47811d7c9ad642`。

阶段估算 CU 是已测时长乘规划费率，不含拒卡等待和两镜间的空闲；有完整阶段时才给估算。`observedBalanceDelta` 是一个实例（整批共用时为整批）的账户余额前减后；可能受其他任务、充值或计量延迟影响，不是逐镜账单。缺失保留缺失，余额实测无变化与未观测不是一回事。历史样例不是这台服务器的基线；不要用它们替代生产实测。
