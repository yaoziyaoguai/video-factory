# Frame 国内多平台分发助手 (`frame-cn-publisher`)

`frame-cn-publisher` 是与 Frame (`video-factory`) 工作台配套的开源自用 Chrome / Microsoft Edge 扩展（Manifest V3，原生零构建可直接加载），用于将已定稿成片及各平台专属文案安全桥接至**用户本人已登录**的五大国内官方创作者后台。

## 支持平台

| 平台标识 | 平台名称 | 官方创作者上传页 | 关键适配能力 |
| --- | --- | --- | --- |
| `douyin` | 抖音 | `https://creator.douyin.com/creator-micro/content/upload` | 成片与封面注入、1–30 字标题、正文 + 最多 5 个 `#话题`、北京时间定时发布与回读核验 |
| `weixin_channels` | 微信视频号 | `https://channels.weixin.qq.com/platform/post/create` | 穿透 `wujie-app` `shadowRoot`、6–16 字合规短标题、描述 + `#话题` 回车胶囊、原创声明受控确认（预填模式绝不代勾法律协议）、北京时间定时发表 |
| `xiaohongshu` | 小红书 | `https://creator.xiaohongshu.com/publish/publish?source=official` | 成片注入、≤ 20 字标题、富文本正文 + `#话题`、北京时间定时发布与回读核验 |
| `bilibili` | 哔哩哔哩 | `https://member.bilibili.com/platform/upload/video/frame` | 成片注入、自制/转载切换、分区选择、≤ 80 字标题、逐标签回车创建、简介、北京时间定时投稿（定时场景严禁点击「立即投稿」） |
| `kuaishou` | 快手 | `https://cp.kuaishou.com/article/publish/video` | 成片注入、标题与作品描述组合 + 最多 4 个 `#话题`、北京时间定时发布与回读核验 |

## 精确来源白名单与自托管工作台一键授权

扩展默认保持**最小权限与端口级精确白名单**：
- 静态内置受信任工作台仅限 `http://127.0.0.1:4317`、`http://localhost:4317` 与 `https://video.wangjinkun333.me`（不再匹配本机任意端口）。
- 若你的 Frame 工作台部署在云端自托管域名（如 `https://frame.example.com`）或本机其他端口（如 `http://127.0.0.1:4318`）：
  1. 在浏览器中打开该 Frame 工作台标签页；
  2. 点击扩展图标打开弹窗，点击 **「授权连接当前 Frame 工作台（`<精确来源含端口>`）」** 并允许浏览器权限提示；
  3. 扩展会将精确来源（含端口）写入 `chrome.storage.local` 的 `authorizedOrigins` 并仅针对该精确来源注册桥接脚本（绝不降级放开整机通配端口），并立即注入当前标签页；后续可随时在弹窗点击「撤销该域名授权」。

## 安全与可靠性底线

1. **服务端权威分发单与严格票据路径校验**：
   - `background.js` 仅接受来自内置或 `authorizedOrigins` 白名单的顶层标签页分发请求，并校验顶层 `bridgeToken`（回推每条进度消息均原样回显）。
   - `videoUrl` 强制匹配 `^/api/agent/v1/social-publish/tickets/([A-Za-z0-9_-]{32,256})/video$`，封面 `posterUrl` 强制匹配对应 `/poster` 票据路径。
   - 扩展使用 `credentials: "omit"`、`redirect: "error"` 向工作台拉取 `GET /api/agent/v1/social-publish/tickets/<ticket>/dispatch`，丢弃页面传来的 `mode`、定时时间、文案、标签与目标列表副本，完全以服务端权威响应为准。
2. **扩展侧独立 `auto_submit` 弹窗确认**：
   - 当服务端分发单为 `auto_submit` 时，扩展**绝不会**直接打开创作者页面点击发布，而是弹出扩展自有确认窗口（`confirm.html`），展示发起工作台地址、目标平台、标题预览及立即/北京定时时间，供用户明确选择：
     - **确认自动发布**（`approve_auto_submit`）
     - **改为仅预填**（`downgrade_prefill`，安全降级为 `prefill_review`）
     - **取消**（`cancel`，不打开任何创作者标签页）
   - 关闭确认窗口或超过 2 分钟未操作默认按取消（fail-closed）处理。
3. **定时发布 Fail-Closed 与防重复发布**：
   - 设了 `scheduledPublishAt` 时，适配器必须确认开启定时开关、写入北京时间 `YYYY-MM-DD HH:mm` 并**回读输入框核验完全一致**；任意一步失败都会安全停在预填页（`prefilled`），绝不降级为立即公开发布。B站定时发布仅匹配「定时投稿 / 定时发布」，绝不匹配「立即投稿」。
   - 同一 `dispatchId` 重复投递具备幂等保护，不会重开标签页。点击发布前先将 `submitAttemptedAt` 持久化至 `chrome.storage.local`，并在任务超过 20 分钟 / 票据过期后自动失效，防止页面刷新或 Service Worker 重启导致重复发布。
4. **高置信度选择器与人工终态确认**：
   - `auto_submit` 模式仅使用高置信度平台选择器，禁止回落到泛化选择器；视频号预填模式绝不自动勾选原创法律声明，弹窗确认严格限定在包含「原创」字样的活动弹窗容器内。
   - 媒体拉流全程 `credentials: "omit"`、`redirect: "error"`，校验 `Content-Type`（`video/*` / `image/*`）与 2 GiB 上限（超过 512 MiB 自动切换单标签页串行传输防内存溢出）；批次所有目标到达终态后自动清理持久化存储中的 `videoUrl`、`posterUrl` 与 `bridgeToken`。
   - 扩展绝不触碰登录框、扫码或验证码；即使在 `auto_submit` 模式点击了发布按钮，回执也会诚实提示你在创作者页自行确认平台终态（如验证码或审核提示）。

## 安装方式（Chrome / Edge）

1. 打开 `chrome://extensions` 或 `edge://extensions`；
2. 开启右上角「开发者模式」；
3. 点击「加载已解压的扩展程序」，选择本仓库下的 `extensions/frame-cn-publisher` 目录即可生效（无需任何打包或构建命令）。

## 自动化验证

在 `apps/studio` 目录执行：

```bash
node --import tsx --test --test-concurrency=1 test/frame-cn-publisher-extension.test.ts
```
