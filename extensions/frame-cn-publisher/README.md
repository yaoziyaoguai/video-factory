# Frame 国内多平台分发助手 (`frame-cn-publisher` v1.5.0)

`frame-cn-publisher` 是与 Frame (`video-factory`) 工作台配套的开源自用 Chrome / Microsoft Edge 扩展（Manifest V3，原生零构建可直接加载），配合 Frame 服务端官方微信公众号草稿箱直推与自托管 iTunes Podcast RSS 2.0 订阅源，实现**视频、多图卡片、带配图深度长文、播客单集、商业音乐发行五大体裁覆盖国内全部 23 大活跃内容与音乐平台全模态满格**。

## 五大体裁与 23 大平台完整支持矩阵

### 一、高清视频矩阵（13 大平台：`modality: "video"`）
- **静态内置 5 大主力视频台（老版本升级零停用风险）**：抖音 (`creator.douyin.com`)、微信视频号 (`channels.weixin.qq.com`)、小红书 (`creator.xiaohongshu.com`)、哔哩哔哩 (`member.bilibili.com`，含两级 Cascader 分区与 Hi-Res `ALAC` 音乐视频)、快手 (`cp.kuaishou.com`)。
- **按需手势授权 8 大扩展视频台**：今日头条 (`mp.toutiao.com`)、西瓜视频 (`studio.ixigua.com`)、百家号 (`baijiahao.baidu.com` 横竖双封面消歧)、企鹅号 (`om.qq.com`)、大鱼号 (`mp.dayu.com` 横竖分流)、淘宝光合 (`creator.guanghe.taobao.com`)、支付宝生活号+ (`s/c/b.alipay.com`)、新浪微博 (`weibo.com/upload/channel` `#话题#` 双井号)。

### 二、杂志多图卡片矩阵（14 大阵地：`modality: "image_set"`）
- **服务端直推**：微信公众号“小绿书”（`article_type: "newspic"`，最多 20 图，`channel: "server_api"` 扩展自动跳过）。
- **浏览器双模保序（`batch` / `sequential`）与单次拉流 `targetAssetKeys` 扇出（13 台）**：小红书（18 图）、抖音图文（35 图，20 字标题）、B站图文动态（`t.bilibili.com` 按需授权，18 图，`#话题#`）、微信视频号图文（9 图，穿透 `wujie-app` Shadow DOM）、新浪微博（9 图串行保序，`#话题#`）、快手图文（9 图，未灰度图文 Tab 严格 Fail-Closed 防塞入视频框）、今日头条微头条（9 图）、知乎想法（`www.zhihu.com` 9 图串行）、百家号动态（9 图，`#话题#`）、淘宝光合图文（9 图）、支付宝生活号+图集（9 图）、大鱼号图集（2–25 图）、企鹅号组图（3–30 图 + 逐行图注）。

### 三、深度带图长文与搜索/AI GEO 矩阵（11 大阵地：`modality: "article"`）
- **官方 API 直推（1 台）**：微信公众号（`server_api` 官方 `draft/add` 白名单内联样式 HTML 直推草稿箱，扩展自动跳过）。
- **原生 `.docx` / `.pdf` 文档导入（2 台）**：知乎专栏（`zhuanlan.zhihu.com/write` 原生 `.docx` 带配图导入，`targetAssetKeys` 仅拉取文档与封面）、百度文库（`wenku.baidu.com` `.docx/.pdf` 上传）。
- **异构富文本编辑器 L2 交错粘贴 + L1 Shadow DOM 悬浮托盘双层无损预填（8 台）**：
  - **支持阵地**：百度百家号（`baijiahao.baidu.com/builder/rc/edit?type=news` UEditor 主文档/同源 `iframe` + 双标题 A/B + 搜索/文心 GEO 合规外链净化）、今日头条（`mp.toutiao.com/profile_v4/graphic/publish` ProseMirror + 最多 6 标题 A/B + 外链导流净化）、B站 Opus 专栏（`member.bilibili.com/platform/upload/text/edit` Quill/Opus 静态免额外索权）、抖音 8000 字长文（`creator.douyin.com/creator-micro/content/post/article` `≤30` 图，静态免额外索权）、腾讯企鹅号（`om.qq.com` 富文本带本地多图自动升级 + 无图兼容原生 Markdown）、阿里大鱼号（`mp.dayu.com` UEditor/富文本 `≤200` 字摘要）、支付宝生活号+（`s/c/b.alipay.com` 发文章 `≤300` 字摘要）、新浪微博头条文章（`card.weibo.com/article/v3/editor` 按需授权，`16:9` 头图 + 导语）。
  - **双层高可靠引擎**：`inline:0..K-1` 原图在后台仅执行 1 次 HTTP 拉流并内存扇出至各富文本标签页；L2 逐段交错粘贴并等待编辑器回填正式 `https://` 图床 CDN URL（严格拒绝 `blob:` / `data:` / `frame-media://`）；若中途第 `k` 张超时，严格保留前 `1..k-1` 张已成功 CDN 图不清空，仅将剩余段落降级为 `【插图 k..N】` 锚点并弹出 `attachShadow({ mode: "open" })` 隔离悬浮托盘（支持一键复制 PNG 原图与收起/关闭释放 `URL.revokeObjectURL`），且存在待粘贴插图时强制阻断 `auto_submit` 停在 `prefilled`。

### 四、播客单集与有声矩阵（8 大阵地：`modality: "podcast_episode"`）
- **自托管 Podcast RSS 2.0 一源四同步（`channel: "podcast_rss"`，扩展严格跳过不开标签页、不索权）**：
  - `xiaoyuzhou`（小宇宙播客）、`ximalaya`（喜马拉雅）、`xiaohongshu`（小红书播客 RSS 同步）、`weibo`（微博播客 RSS 同步）。
- **闭环播客音频 Web 扩展预填（`channel: "browser_extension"`，按需手势授权，严格分离音频框与封面图框）**：
  - `tme_podcast`（TME 声播 / QQ音乐·酷狗·酷我播客 `https://mp.tencentmusic.com`）
  - `netease_creator`（网易云音乐创作者中心播客声音 `https://creator.music.163.com`）
  - `tomato_audio`（字节番茄音频 `https://www.novelfm.com/creator/dashboard`）
  - `wechat_mp`（微信公众号 PC Web 独立音频发表页 `https://mp.weixin.qq.com`，校验 `≤ 200 MiB`）

### 五、商业音乐发行矩阵（3 大官方音乐人后台：`modality: "music_release"`）

采用**基于 `accept` 属性 + 隔离祖先容器语义标签的四槽位无错位注入器**，无论页面 DOM 顺序如何均确保 100% 精准归位、绝不串槽，且**绝不自动代勾实名授权、版权承诺或 AIGC 声明，绝不自动点击提交**：

| 平台标识 | 平台名称 | 官方发行域名 | 四槽位与元数据预填 |
| --- | --- | --- | --- |
| `tencent_musician` | 腾讯音乐人 | `https://y.tencent.com` / `https://y.qq.com` | ① 主母带 WAV/MP3/M4A 槽 ② 伴奏音轨槽 ③ `3000×3000` 专辑封面槽 ④ `.lrc` 时间轴歌词文件槽（及文本框歌词双兼容）+ 歌名/简介/作词/作曲/编曲/演唱/曲风 |
| `netease_creator` | 网易音乐人 | `https://creator.music.163.com` / `https://musician.163.com` | 同上四槽位无错位注入 + 词曲编唱曲风预填（与播客声音双模态智能路由） |
| `douyin_musician` | 抖音音乐人（炙热星河） | `https://musician.douyin.com`（严格锁定字节官方炙热星河发行域，拒绝任何非官方 C 端播放子域） | 同上四槽位无错位注入（同步汽水音乐与抖音曲库）+ 词曲编唱曲风预填 |

## 零升级停用红线与三通道隔离

1. `manifest.json`（`v1.5.0`）静态 `host_permissions` 与静态 `content_scripts` **一字不改锁定最初 5 大创作者域名 + 3 个工作台来源**；其余全部域名（含微博头条文章 `https://card.weibo.com/*`）均列于 `optional_host_permissions`，经 `confirm.html` / `popup.html` 用户点击手势按需授权并由 `registerOptionalCreatorOrigins` 独立挂载 `["adapters.js", "content-creators.js"]`。
2. `background.js` 严格仅执行 `channel === "browser_extension"` 目标，自动跳过 `server_api` 与 `podcast_rss` 目标。

## 自动化验证

```bash
node --import tsx --test --test-concurrency=1 apps/studio/test/frame-cn-publisher-extension.test.ts
```
