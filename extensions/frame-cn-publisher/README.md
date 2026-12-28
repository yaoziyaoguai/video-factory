# Frame 国内多平台分发助手 (`frame-cn-publisher`)

`frame-cn-publisher` 是与 Frame (`video-factory`) 工作台配套的开源自用 Chrome / Microsoft Edge 扩展（Manifest V3，原生零构建可直接加载），用于将已定稿成片及各平台专属文案安全桥接至**用户本人已登录**的五大国内官方创作者后台。

## 支持平台

| 平台标识 | 平台名称 | 官方创作者上传页 | 关键适配能力 |
| --- | --- | --- | --- |
| `douyin` | 抖音 | `https://creator.douyin.com/creator-micro/content/upload` | 成片与封面注入、1–30 字标题、正文 + 最多 5 个 `#话题`、北京时间定时发布 |
| `weixin_channels` | 微信视频号 | `https://channels.weixin.qq.com/platform/post/create` | 穿透 `wujie-app` `shadowRoot`、6–16 字合规短标题、描述 + `#话题` 回车胶囊、原创声明勾选、北京时间定时发表 |
| `xiaohongshu` | 小红书 | `https://creator.xiaohongshu.com/publish/publish?source=official` | 成片注入、≤ 20 字标题、富文本正文 + `#话题`、北京时间定时发布 |
| `bilibili` | 哔哩哔哩 | `https://member.bilibili.com/platform/upload/video/frame` | 成片注入、自制/转载切换、分区选择、≤ 80 字标题、逐标签回车创建、简介、北京时间定时投稿 |
| `kuaishou` | 快手 | `https://cp.kuaishou.com/article/publish/video` | 成片注入、标题与作品描述组合 + 最多 4 个 `#话题`、北京时间定时发布 |

## 云端 HTTPS / 局域网自托管工作台一键授权

扩展默认保持**零通配符最小权限**（仅默认启用 `127.0.0.1`、`localhost` 与五大官方创作者域名）。如果你的 Frame 工作台部署在云端 HTTPS 域名（如 `https://frame.example.com`）或局域网主机：

1. 在浏览器中打开你的自托管 Frame 工作台页面；
2. 点击浏览器右上角工具栏中的「Frame 国内多平台分发助手」扩展图标打开弹窗；
3. 点击弹窗顶部的 **「授权连接当前 Frame 工作台（`<你的域名>`）」** 并允许浏览器权限提示；
4. 扩展会持久化注册该域名的桥接脚本并立即注入当前标签页（无需刷新网页，直接在工作台分发抽屉点击「重新检测」即可连上）；后续也可随时在弹窗内点击「撤销该域名授权」。

## 安全与合规底线

1. **零反风控 / 零绕过**：绝不篡改浏览器特征，绝不触碰任何登录框、扫码组件、短信验证或验证码/人机挑战。若检测到创作者标签页未登录或跳转登录页，立即如实回传 `failed` 并提示用户在标签页内自行扫码登录。
2. **严格同源防 SSRF**：`background.js` 强制校验 `videoUrl` 与 `posterUrl` 的 `origin` 必须与发起 `DISPATCH` 的 Frame 工作台标签页 `origin` 完全一致，且禁止重定向跨源跳转；`creatorUploadUrl` 强制匹配五大官方创作者 HTTPS 域名白名单。
3. **诚实回执与 `prefill_review` 铁律门控**：当分发模式为 `prefill_review`（预填核对）时，无论是否设置了 `scheduledPublishAt` 定时时间，扩展**绝对不会点击**任何平台的最终「发布 / 发表 / 立即投稿」按钮；若目标页面未能自动注入封面，回执 `note` 会如实提示用户手动确认封面。
4. **统一北京时间（`UTC+8`）**：所有定时发布时间在弹窗与创作者后台表单内均固定按北京时间（`UTC+8`）格式化为 `YYYY-MM-DD HH:mm`，不受运行机器本地时区影响。

## 4 MiB 分块滑动窗口流式媒体桥接架构

1. `background.js` 在扩展特权上下文通过全局流并发信号量（`MAX_CONCURRENT_MEDIA_STREAMS = 2`）控制并发拉流；
2. 按单块原始字节 `<= 3 MiB`（Base64 编码及 JSON 包络总大小严格 `<= 4 MiB`）流式切块，并通过 `MEDIA_CHUNK` / `MEDIA_CHUNK_ACK` 滑动窗口（在途未确认分块 `<= 2` 块）实施背压控制；
3. 支持创作者后台首次打开时的同域 SSO 刷新重连容错（15 秒宽限期，最多重连 2 次）以及 `content-creators.js` 每 10 秒 `HEARTBEAT` 保活，防止 MV3 Service Worker 在大视频上传等待期休眠断联。

## 安装方式（Chrome / Edge）

1. 打开 `chrome://extensions` 或 `edge://extensions`；
2. 开启右上角「开发者模式」；
3. 点击「加载已解压的扩展程序」，选择本仓库下的 `extensions/frame-cn-publisher` 目录即可生效（无需任何打包或构建命令）。

## 自动化验证

在仓库根目录执行：

```bash
node --import tsx --test apps/studio/test/frame-cn-publisher-extension.test.ts
```
