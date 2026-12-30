/**
 * Frame 国内多平台分发助手 — 分块编解码器、滑动窗口流控与五大官方创作者后台 DOM 适配器
 *
 * 设计约束：
 * 1. 纯标准 JavaScript（无构建依赖），同时兼容 Chrome/Edge MV3 Service Worker、
 *    Isolated World Content Script 以及 Node + JSDOM 离线自动化单测；
 * 2. 绝不注入任何反风控或抹除浏览器特征的灰产逻辑，
 *    绝不自动操作登录框、二维码或任何验证码/人机挑战；
 * 3. prefill_review 模式下（无论是否包含定时时间）绝对禁止点击任何平台的最终发布按钮，
 *    也绝不替用户勾选原创声明法律协议；
 * 4. auto_submit 模式下仅使用高置信度平台选择器、强制定时回读核验（fail-closed）与提交前持久化锁。
 */
(function (root) {
  "use strict";

  const FRAME_CN_PUBLISHER_CHANNEL = "frame-cn-publisher";
  const FRAME_CN_PUBLISHER_VERSION = "1.5.0";
  const MEDIA_STREAM_PORT_NAME = "frame-cn-media-stream";
  const ARTICLE_IMAGE_TRAY_HOST_ID = "frame-cn-article-image-tray-host";

  /** Chrome MV3 Port JSON 单消息上限控制在 4 MiB（4,194,304 字节）以内。 */
  const MAX_WIRE_CHUNK_BYTES = 4 * 1024 * 1024;
  /**
   * 原始二进制切块上限：3,144,960 字节（3 的整数倍，小于 3 MiB）。
   * Base64 编码后长度为 4,193,280 字节，加上 JSON 包络总长度约 4,193,345 字节 <= 4 MiB。
   */
  const RAW_MEDIA_CHUNK_BYTES = 3 * 1024 * 1024 - 768;
  /** 默认单连接在途未确认 MEDIA_CHUNK 滑动窗口上限（<= 2 块，即在途 Base64 <= 8 MiB）。 */
  const DEFAULT_MAX_IN_FLIGHT_CHUNKS = 2;
  /** 默认视频流字节上限：2 GiB（配合 > 512 MiB 自动单标签页串行传输，防止多标签页同时拼装大文件 OOM）。 */
  const MAX_VIDEO_STREAM_BYTES = 2 * 1024 * 1024 * 1024;
  /** 大视频串行传输阈值：超过 512 MiB 时后台自动切换为单标签页串行流式注入。 */
  const LARGE_VIDEO_SERIAL_THRESHOLD_BYTES = 512 * 1024 * 1024;
  /** 默认封面与单张套图/内嵌配图资产流字节上限：32 MiB（覆盖服务端 30 MiB 高清图片上传上限）。 */
  const MAX_POSTER_STREAM_BYTES = 32 * 1024 * 1024;

  const BEIJING_UTC_OFFSET_MS = 8 * 3600 * 1000;

  const LOGIN_REQUIRED_NOTE = "检测到该平台尚未登录或未进入上传页，请在该标签页扫码登录后重试。";
  const PREFILLED_REVIEW_NOTE = "已填入视频与专属文案，请核对无误后点击发布。";
  const AUTO_SUBMITTED_NOTE = "已点击发布按钮，请在创作者页确认平台终态（如验证码或审核提示）。";
  const SUBMIT_TIMEOUT_FALLBACK_NOTE =
    "视频仍在上传或发布按钮尚未就绪，已保留全部预填内容，请待上传完成后手动点击发布。";
  const SCHEDULE_VERIFY_FAILED_NOTE =
    "定时发布未能可靠设置并核验，已安全停在预填页供人工确认，未自动点击发布。";
  const POST_SUBMIT_UNCONFIRMED_NOTE =
    "已点击发布按钮但未检测到页面跳转或成功提示，请在创作者页确认是否提交成功，勿重复发布。";
  const UPLOAD_FAILED_NOTE =
    "检测到视频上传或处理失败提示，已停止自动提交，请在创作者页检查后重试。";
  const ORIGINAL_DECLARATION_FAILED_NOTE =
    "原创声明未能可靠确认或页面存在其他弹窗遮挡，已安全停在预填页供人工确认，未自动点击发布。";
  const BILIBILI_METADATA_FAILED_NOTE =
    "B站稿件版权或分区未能可靠生效，已安全停在预填页供人工确认，未自动点击投稿。";
  const COVER_REQUIRED_FAILED_NOTE =
    "自定义封面未能自动注入，已安全停在预填页供人工确认封面，未自动点击发布。";
  const STRICT_SELECTOR_DOWNGRADE_NOTE =
    "未匹配到高置信度平台表单控件，已安全降级为预填核对模式，未自动点击发布。";
  const DUPLICATE_SUBMIT_GUARD_NOTE =
    "已触发过提交但页面刷新/后台重启，请在该平台作品管理页核实，避免重复发布。";
  const COVER_NOT_INJECTED_SUFFIX = "（封面未自动注入，请在页面内确认封面）";
  const COVER_CROP_PENDING_SUFFIX = "（请在页面弹窗内确认完成封面裁剪）";
  const EXTENDED_PREFILLED_REVIEW_NOTE =
    "已填入视频与专属文案，请核对内容并手动勾选原创/AIGC 声明后点击发布。";
  const ARTICLE_PREFILLED_REVIEW_NOTE =
    "已填入长文内容与元数据，请核对排版配图并手动勾选原创/AIGC 声明后点击发布。";
  const IMAGE_SET_PREFILLED_REVIEW_NOTE =
    "已按序注入套图卡片与专属文案，请核对图片顺序并手动勾选原创/AIGC 声明后点击发布。";
  const PODCAST_PREFILLED_REVIEW_NOTE =
    "已注入播客音频、封面与时间轴 Shownotes，请核对单集信息并手动确认声明后点击发布。";
  const MUSIC_RELEASE_PREFILLED_REVIEW_NOTE =
    "已精准注入音乐发行四件套与词曲信息，请本人核对实名授权、版权承诺及 AIGC 声明后手动提交审核。";
  const KUAISHOU_IMAGE_TAB_UNAVAILABLE_NOTE =
    "当前账号 Web 端未开放图文入口，已安全拦截，未向视频上传框注入图片。";
  const EXTENDED_SCHEDULE_FALLBACK_NOTE =
    "定时发布未能自动生效，已安全停在预填页，请手动设置定时发布时间并勾选原创/AIGC 声明后发布。";

  const PRIMARY_DOMESTIC_PLATFORMS = Object.freeze([
    "douyin",
    "weixin_channels",
    "xiaohongshu",
    "bilibili",
    "kuaishou",
  ]);

  const EXTENDED_DOMESTIC_PLATFORMS = Object.freeze([
    "toutiao",
    "ixigua",
    "baijiahao",
    "penguin",
    "dayu",
    "taobao_guanghe",
    "alipay_life",
    "weibo",
  ]);

  const DOMESTIC_PLATFORM_ORDER = Object.freeze([
    ...PRIMARY_DOMESTIC_PLATFORMS,
    ...EXTENDED_DOMESTIC_PLATFORMS,
  ]);

  const IMAGE_SET_BROWSER_PLATFORMS = Object.freeze([
    "xiaohongshu",
    "douyin",
    "bilibili",
    "weixin_channels",
    "weibo",
    "kuaishou",
    "toutiao",
    "zhihu",
    "baijiahao",
    "taobao_guanghe",
    "alipay_life",
    "dayu",
    "penguin",
  ]);

  const ARTICLE_BROWSER_PLATFORMS = Object.freeze([
    "zhihu",
    "baijiahao",
    "toutiao",
    "bilibili",
    "douyin",
    "penguin",
    "dayu",
    "alipay_life",
    "weibo",
    "baidu_wenku",
  ]);

  const PODCAST_RSS_PLATFORMS = Object.freeze(new Set([
    "xiaoyuzhou",
    "ximalaya",
  ]));

  const PODCAST_BROWSER_PLATFORMS = Object.freeze([
    "tme_podcast",
    "netease_creator",
    "tomato_audio",
    "wechat_mp",
  ]);

  const MUSIC_BROWSER_PLATFORMS = Object.freeze([
    "tencent_musician",
    "netease_creator",
    "douyin_musician",
  ]);

  /** 需通过 optional_host_permissions 动态授权的纯浏览器扩展创作者平台（排除默认 server_api 的 wechat_mp 与默认 podcast_rss 的小宇宙/喜马拉雅）。 */
  const OPTIONAL_CREATOR_PLATFORMS = Object.freeze([
    ...EXTENDED_DOMESTIC_PLATFORMS,
    "zhihu",
    "baidu_wenku",
    "tme_podcast",
    "tomato_audio",
    "tencent_musician",
    "netease_creator",
    "douyin_musician",
  ]);

  /** 默认走 Frame 服务端官方 API 直推的平台（注：wechat_mp 在 podcast_episode 模态下例外切换为 browser_extension）。 */
  const SERVER_API_PLATFORMS = Object.freeze(new Set(["wechat_mp"]));

  const EXTENDED_PLATFORM_SET = Object.freeze(new Set(OPTIONAL_CREATOR_PLATFORMS));

  /** manifest.json 静态声明的 5 个主力创作者域名（升级零停用红线：仅这 5 个免动态授权）。 */
  const STATIC_CREATOR_ORIGINS = Object.freeze([
    "https://creator.douyin.com",
    "https://channels.weixin.qq.com",
    "https://creator.xiaohongshu.com",
    "https://member.bilibili.com",
    "https://cp.kuaishou.com",
  ]);

  const PLATFORM_LABELS = Object.freeze({
    douyin: "抖音",
    weixin_channels: "微信视频号",
    xiaohongshu: "小红书",
    bilibili: "哔哩哔哩",
    kuaishou: "快手",
    toutiao: "今日头条",
    ixigua: "西瓜视频",
    baijiahao: "百家号",
    penguin: "企鹅号",
    dayu: "大鱼号",
    taobao_guanghe: "淘宝光合",
    alipay_life: "支付宝生活号+",
    weibo: "新浪微博",
    wechat_mp: "微信公众号",
    zhihu: "知乎专栏",
    baidu_wenku: "百度文库",
    xiaoyuzhou: "小宇宙播客",
    ximalaya: "喜马拉雅",
    tme_podcast: "TME 声播（QQ音乐播客）",
    tomato_audio: "番茄音频",
    tencent_musician: "腾讯音乐人",
    netease_creator: "网易云音乐创作者中心",
    douyin_musician: "抖音音乐人（炙热星河）",
  });

  const CREATOR_ORIGIN_LIST_BY_PLATFORM = Object.freeze({
    douyin: Object.freeze(["https://creator.douyin.com"]),
    weixin_channels: Object.freeze(["https://channels.weixin.qq.com"]),
    xiaohongshu: Object.freeze(["https://creator.xiaohongshu.com", "https://podcaster.xiaohongshu.com"]),
    bilibili: Object.freeze(["https://member.bilibili.com", "https://t.bilibili.com"]),
    kuaishou: Object.freeze(["https://cp.kuaishou.com"]),
    toutiao: Object.freeze(["https://mp.toutiao.com"]),
    ixigua: Object.freeze(["https://studio.ixigua.com"]),
    baijiahao: Object.freeze(["https://baijiahao.baidu.com"]),
    penguin: Object.freeze(["https://om.qq.com"]),
    dayu: Object.freeze(["https://mp.dayu.com", "https://mp.youku.com"]),
    taobao_guanghe: Object.freeze(["https://creator.guanghe.taobao.com", "https://guanghe.taobao.com"]),
    alipay_life: Object.freeze(["https://s.alipay.com", "https://c.alipay.com", "https://b.alipay.com"]),
    weibo: Object.freeze(["https://weibo.com", "https://d.weibo.com", "https://card.weibo.com"]),
    wechat_mp: Object.freeze(["https://mp.weixin.qq.com"]),
    zhihu: Object.freeze(["https://zhuanlan.zhihu.com", "https://www.zhihu.com"]),
    baidu_wenku: Object.freeze(["https://wenku.baidu.com", "https://cp.baidu.com"]),
    xiaoyuzhou: Object.freeze(["https://podcaster.xiaoyuzhoufm.com"]),
    ximalaya: Object.freeze(["https://studio.ximalaya.com", "https://www.ximalaya.com"]),
    tme_podcast: Object.freeze(["https://mp.tencentmusic.com"]),
    tomato_audio: Object.freeze(["https://www.novelfm.com"]),
    tencent_musician: Object.freeze(["https://y.tencent.com", "https://y.qq.com"]),
    netease_creator: Object.freeze(["https://creator.music.163.com", "https://musician.163.com"]),
    // 铁律：字节音乐人发行后台严格限定为炙热星河 https://musician.douyin.com，严禁 C 端域名！
    douyin_musician: Object.freeze(["https://musician.douyin.com"]),
  });

  const CREATOR_ORIGINS_BY_PLATFORM = Object.freeze({
    douyin: "https://creator.douyin.com",
    weixin_channels: "https://channels.weixin.qq.com",
    xiaohongshu: "https://creator.xiaohongshu.com",
    bilibili: "https://member.bilibili.com",
    kuaishou: "https://cp.kuaishou.com",
    toutiao: "https://mp.toutiao.com",
    ixigua: "https://studio.ixigua.com",
    baijiahao: "https://baijiahao.baidu.com",
    penguin: "https://om.qq.com",
    dayu: "https://mp.dayu.com",
    taobao_guanghe: "https://creator.guanghe.taobao.com",
    alipay_life: "https://s.alipay.com",
    weibo: "https://weibo.com",
    wechat_mp: "https://mp.weixin.qq.com",
    zhihu: "https://zhuanlan.zhihu.com",
    baidu_wenku: "https://wenku.baidu.com",
    xiaoyuzhou: "https://podcaster.xiaoyuzhoufm.com",
    ximalaya: "https://studio.ximalaya.com",
    tme_podcast: "https://mp.tencentmusic.com",
    tomato_audio: "https://www.novelfm.com",
    tencent_musician: "https://y.tencent.com",
    netease_creator: "https://creator.music.163.com",
    douyin_musician: "https://musician.douyin.com",
  });

  const ALLOWED_CREATOR_ORIGINS = Object.freeze([
    ...new Set(
      Object.values(CREATOR_ORIGIN_LIST_BY_PLATFORM).reduce((acc, list) => acc.concat(list), []),
    ),
  ]);

  const PLATFORM_LIMITS = Object.freeze({
    douyin: { titleMin: 1, titleMax: 30, imageTitleMax: 20, articleTitleMin: 1, articleTitleMax: 30, descMax: 1000, imageDescMax: 1000, articleDescMax: 500, maxTags: 5, tagMax: 20, maxImages: 35, articleMaxImages: 30, maxBodyChars: 8000 },
    weixin_channels: { titleMin: 6, titleMax: 16, imageTitleMax: 16, descMax: 1000, imageDescMax: 1000, maxTags: 5, tagMax: 20, maxImages: 9 },
    xiaohongshu: { titleMin: 1, titleMax: 20, imageTitleMax: 20, descMax: 1000, imageDescMax: 1000, maxTags: 10, tagMax: 20, maxImages: 18 },
    bilibili: { titleMin: 1, titleMax: 80, imageTitleMax: 40, articleTitleMin: 1, articleTitleMax: 40, descMax: 2000, imageDescMax: 1000, articleDescMax: 1000, maxTags: 10, tagMax: 20, maxImages: 18, imageDoubleHashTag: true, maxBodyChars: 100000 },
    kuaishou: { titleMin: 0, titleMax: 50, imageTitleMax: 30, descMax: 500, imageDescMax: 500, maxTags: 4, tagMax: 20, maxImages: 9 },
    toutiao: { titleMin: 2, titleMax: 30, imageTitleMax: 30, articleTitleMin: 2, articleTitleMax: 30, descMax: 1000, imageDescMax: 2000, articleDescMax: 500, maxTags: 5, tagMax: 20, maxImages: 9, maxAlternateTitles: 5, maxBodyChars: 50000 },
    ixigua: { titleMin: 2, titleMax: 30, descMax: 1000, maxTags: 5, tagMax: 20 },
    baijiahao: { titleMin: 8, titleMax: 30, imageTitleMax: 30, articleTitleMin: 8, articleTitleMax: 30, descMax: 1000, imageDescMax: 1000, articleDescMax: 300, maxTags: 5, tagMax: 20, maxImages: 9, imageDoubleHashTag: true, maxAlternateTitles: 1, maxBodyChars: 20000 },
    penguin: { titleMin: 6, titleMax: 30, imageTitleMax: 30, articleTitleMin: 6, articleTitleMax: 30, descMax: 1000, articleDescMax: 300, imageDescMax: 1000, maxTags: 5, tagMax: 20, minImages: 3, maxImages: 30, captionMax: 200 },
    dayu: { titleMin: 5, titleMax: 50, imageTitleMax: 30, articleTitleMin: 5, articleTitleMax: 50, descMax: 200, imageDescMax: 200, articleDescMax: 200, maxTags: 5, tagMax: 20, minImages: 2, maxImages: 25 },
    taobao_guanghe: { titleMin: 1, titleMax: 30, imageTitleMax: 20, descMax: 1000, imageDescMax: 1000, maxTags: 5, tagMax: 20, maxImages: 9 },
    alipay_life: { titleMin: 5, titleMax: 30, imageTitleMax: 20, articleTitleMin: 1, articleTitleMax: 64, descMax: 300, imageDescMax: 300, articleDescMax: 300, maxTags: 5, tagMax: 20, maxImages: 9 },
    weibo: { titleMin: 0, titleMax: 40, imageTitleMax: 40, articleTitleMin: 1, articleTitleMax: 64, descMax: 2000, imageDescMax: 2000, articleDescMax: 300, maxTags: 5, tagMax: 20, maxImages: 9, doubleHashTag: true, imageDoubleHashTag: true },
    wechat_mp: { titleMin: 1, titleMax: 32, podcastTitleMax: 64, descMax: 120, imageDescMax: 1000, podcastDescMax: 1000, maxTags: 0, tagMax: 20, maxImages: 20, maxPodcastAudioBytes: 200 * 1024 * 1024 },
    zhihu: { titleMin: 1, titleMax: 100, imageTitleMax: 100, descMax: 1000, imageDescMax: 1000, maxTags: 5, tagMax: 20, maxImages: 9 },
    baidu_wenku: { titleMin: 2, titleMax: 50, descMax: 500, maxTags: 5, tagMax: 20 },
    xiaoyuzhou: { titleMin: 1, titleMax: 100, descMax: 10000, maxTags: 5, tagMax: 20 },
    ximalaya: { titleMin: 1, titleMax: 60, descMax: 5000, maxTags: 5, tagMax: 20 },
    tme_podcast: { titleMin: 1, titleMax: 60, descMax: 2000, maxTags: 5, tagMax: 20 },
    tomato_audio: { titleMin: 1, titleMax: 60, descMax: 1000, maxTags: 5, tagMax: 20 },
    tencent_musician: { titleMin: 1, titleMax: 60, descMax: 1000, maxTags: 5, tagMax: 20 },
    netease_creator: { titleMin: 1, titleMax: 60, descMax: 1000, podcastDescMax: 2000, maxTags: 5, tagMax: 20 },
    douyin_musician: { titleMin: 1, titleMax: 60, descMax: 1000, maxTags: 5, tagMax: 20 },
  });

  function resolveEffectiveTargetChannel(platform, modality, explicitChannel) {
    if (
      explicitChannel === "browser_extension"
      || explicitChannel === "server_api"
      || explicitChannel === "podcast_rss"
    ) {
      return explicitChannel;
    }
    if (platform === "wechat_mp") {
      return modality === "podcast_episode" ? "browser_extension" : "server_api";
    }
    if (PODCAST_RSS_PLATFORMS.has(platform)) {
      return "podcast_rss";
    }
    if (modality === "podcast_episode" && (platform === "xiaohongshu" || platform === "weibo")) {
      return "podcast_rss";
    }
    return "browser_extension";
  }

  const BILIBILI_TID_CASCADER_MAP = Object.freeze({
    21: Object.freeze({ primary: "生活", leafCandidates: Object.freeze(["日常"]) }),
    201: Object.freeze({ primary: "知识", leafCandidates: Object.freeze(["科学科普"]) }),
    208: Object.freeze({ primary: "知识", leafCandidates: Object.freeze(["校园学习", "野生技术协会", "技术"]) }),
    228: Object.freeze({ primary: "知识", leafCandidates: Object.freeze(["人文历史"]) }),
    207: Object.freeze({ primary: "知识", leafCandidates: Object.freeze(["财经商业", "财经"]) }),
    95: Object.freeze({ primary: "科技", leafCandidates: Object.freeze(["数码"]) }),
    230: Object.freeze({ primary: "科技", leafCandidates: Object.freeze(["软件应用", "计算机技术", "AI"]) }),
    183: Object.freeze({ primary: "影视", leafCandidates: Object.freeze(["影视剪辑"]) }),
    182: Object.freeze({ primary: "影视", leafCandidates: Object.freeze(["影视杂谈"]) }),
    215: Object.freeze({ primary: "美食", leafCandidates: Object.freeze(["美食记录", "美食制作"]) }),
    250: Object.freeze({ primary: "生活", leafCandidates: Object.freeze(["出行"]) }),
    130: Object.freeze({ primary: "音乐", leafCandidates: Object.freeze(["音乐综合"]) }),
    28: Object.freeze({ primary: "音乐", leafCandidates: Object.freeze(["原创音乐"]) }),
    31: Object.freeze({ primary: "音乐", leafCandidates: Object.freeze(["翻唱"]) }),
    59: Object.freeze({ primary: "音乐", leafCandidates: Object.freeze(["演奏"]) }),
    193: Object.freeze({ primary: "音乐", leafCandidates: Object.freeze(["MV"]) }),
    138: Object.freeze({ primary: "生活", leafCandidates: Object.freeze(["搞笑"]) }),
    17: Object.freeze({ primary: "游戏", leafCandidates: Object.freeze(["单机游戏"]) }),
  });

  // —— 字符串、标签与北京时间（UTC+8）规范化 ——

  function countChars(text) {
    return [...String(text || "")].length;
  }

  function sliceChars(text, maxChars) {
    if (maxChars <= 0) return "";
    const chars = [...String(text || "")];
    return chars.length <= maxChars ? chars.join("") : chars.slice(0, maxChars).join("");
  }

  function sanitizeTopicTag(raw, maxChars = 20) {
    const cleaned = String(raw || "")
      .replace(/[#\r\n\t]/g, "")
      .trim()
      .replace(/\s+/g, " ");
    // 与服务端/前端契约一致：同时满足 Unicode 字符数 <= maxChars（默认 20）与 UTF-16 码元 <= 24
    const maxUtf16 = 24;
    let out = "";
    let count = 0;
    for (const ch of cleaned) {
      if (count >= maxChars) break;
      if (out.length + ch.length > maxUtf16) break;
      out += ch;
      count += 1;
    }
    return out.trim();
  }

  function sanitizeTagList(tags, maxTags, tagMaxChars = 20) {
    if (!Array.isArray(tags) || maxTags <= 0) return [];
    const out = [];
    for (let i = 0; i < tags.length && out.length < maxTags; i++) {
      const cleaned = sanitizeTopicTag(tags[i], tagMaxChars);
      if (cleaned) out.push(cleaned);
    }
    return out;
  }

  function pad2(num) {
    return String(num).padStart(2, "0");
  }

  /**
   * 统一按北京时间（UTC+8，国内五大创作者后台统一时区基准）格式化为 YYYY-MM-DD HH:mm。
   */
  function formatScheduledDateTime(scheduledPublishAt) {
    if (!scheduledPublishAt || typeof scheduledPublishAt !== "string") return null;
    const ms = Date.parse(scheduledPublishAt);
    if (!Number.isFinite(ms)) return null;
    const bj = new Date(ms + BEIJING_UTC_OFFSET_MS);
    return (
      `${bj.getUTCFullYear()}-${pad2(bj.getUTCMonth() + 1)}-${pad2(bj.getUTCDate())} `
      + `${pad2(bj.getUTCHours())}:${pad2(bj.getUTCMinutes())}`
    );
  }

  // —— 高吞吐分块 Base64 编解码器与滑动窗口背压控制器 ——

  function uint8ToBase64Chunk(bytes) {
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError("uint8ToBase64Chunk expects a Uint8Array");
    }
    if (bytes.byteLength === 0) return "";
    const STEP = 0x8000; // 32 KiB 分批转换，避免大数组展开溢出调用栈
    const parts = [];
    for (let offset = 0; offset < bytes.byteLength; offset += STEP) {
      const slice = bytes.subarray(offset, Math.min(offset + STEP, bytes.byteLength));
      parts.push(String.fromCharCode.apply(null, slice));
    }
    return btoa(parts.join(""));
  }

  function base64ChunkToUint8(base64) {
    if (typeof base64 !== "string") {
      throw new TypeError("base64ChunkToUint8 expects a base64 string");
    }
    if (base64.length === 0) return new Uint8Array(0);
    const binary = atob(base64);
    const len = binary.length;
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      out[i] = binary.charCodeAt(i) & 0xff;
    }
    return out;
  }

  /**
   * 创建 MEDIA_CHUNK / MEDIA_CHUNK_ACK 滑动窗口流控器，限制在途未确认分块数量 <= maxInFlightChunks。
   */
  function createChunkFlowController(options) {
    const maxInFlightChunks =
      options && typeof options.maxInFlightChunks === "number" && options.maxInFlightChunks >= 1
        ? Math.floor(options.maxInFlightChunks)
        : DEFAULT_MAX_IN_FLIGHT_CHUNKS;
    const ackTimeoutMs =
      options && typeof options.ackTimeoutMs === "number" && options.ackTimeoutMs > 0
        ? options.ackTimeoutMs
        : 30000;

    const inFlight = new Set();
    const waiters = new Set();
    let aborted = false;
    let abortReason = "媒体分块传输已中止。";
    let peakInFlight = 0;

    function notifyWaiters() {
      for (const wake of [...waiters]) {
        wake();
      }
    }

    function waitCondition(predicate) {
      if (aborted) {
        return Promise.reject(new Error(abortReason));
      }
      if (predicate()) {
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        let timer = null;
        const wake = () => {
          if (aborted) {
            cleanup();
            reject(new Error(abortReason));
            return;
          }
          if (predicate()) {
            cleanup();
            resolve();
          }
        };
        const cleanup = () => {
          waiters.delete(wake);
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
        };
        waiters.add(wake);
        timer = setTimeout(() => {
          cleanup();
          reject(new Error("等待创作者页面媒体分块确认（MEDIA_CHUNK_ACK）超时。"));
        }, ackTimeoutMs);
      });
    }

    return {
      maxInFlightChunks,
      getInFlightCount() {
        return inFlight.size;
      },
      getPeakInFlightCount() {
        return peakInFlight;
      },
      isAborted() {
        return aborted;
      },
      waitForSlot() {
        return waitCondition(() => inFlight.size < maxInFlightChunks);
      },
      markSent(kind, seq) {
        if (aborted) {
          throw new Error(abortReason);
        }
        inFlight.add(`${kind}:${seq}`);
        if (inFlight.size > peakInFlight) {
          peakInFlight = inFlight.size;
        }
      },
      ack(kind, seq) {
        const deleted = inFlight.delete(`${kind}:${seq}`);
        if (deleted) {
          notifyWaiters();
        }
        return deleted;
      },
      waitForKindDrain(kind) {
        const prefix = `${kind}:`;
        return waitCondition(() => {
          for (const key of inFlight) {
            if (key.startsWith(prefix)) return false;
          }
          return true;
        });
      },
      abort(reason) {
        if (aborted) return;
        aborted = true;
        if (typeof reason === "string" && reason.trim()) {
          abortReason = reason.trim();
        }
        notifyWaiters();
      },
    };
  }

  function drainExactBytes(queue, targetLength) {
    const out = new Uint8Array(targetLength);
    let written = 0;
    while (written < targetLength && queue.length > 0) {
      const head = queue[0];
      const need = targetLength - written;
      if (head.byteLength <= need) {
        out.set(head, written);
        written += head.byteLength;
        queue.shift();
      } else {
        out.set(head.subarray(0, need), written);
        queue[0] = head.subarray(need);
        written += need;
      }
    }
    return out;
  }

  /**
   * 从 Fetch Response 或 ReadableStream 按固定上限流式读取并发送 Base64 分块（支持滑动窗口 ACK 背压与总字节上限）。
   */
  async function streamResponseInBase64Chunks(responseOrStream, options) {
    const kind = options.kind;
    const fileName = options.fileName;
    const fallbackMimeType = options.mimeType || "application/octet-stream";
    const onMessage = options.onMessage;
    const shouldAbort = options.shouldAbort;
    const flowController = options.flowController || null;
    const maxRawChunkBytes =
      typeof options.maxRawChunkBytes === "number" && options.maxRawChunkBytes > 0
        ? Math.min(options.maxRawChunkBytes, RAW_MEDIA_CHUNK_BYTES)
        : RAW_MEDIA_CHUNK_BYTES;
    const maxTotalBytes =
      typeof options.maxTotalBytes === "number" && options.maxTotalBytes > 0
        ? Math.floor(options.maxTotalBytes)
        : (kind === "poster" ? MAX_POSTER_STREAM_BYTES : MAX_VIDEO_STREAM_BYTES);

    const checkAborted = () => {
      if (typeof shouldAbort === "function" && shouldAbort()) {
        throw new Error("媒体分块传输已中止。");
      }
      if (flowController && flowController.isAborted()) {
        throw new Error("媒体分块传输已中止。");
      }
    };

    // 先检查响应头 Content-Length，超限时在拉取主体前即刻失败
    if (responseOrStream && responseOrStream.headers && typeof responseOrStream.headers.get === "function") {
      const contentLenRaw = responseOrStream.headers.get("content-length");
      if (contentLenRaw !== null && contentLenRaw !== "") {
        const declaredLen = Number(contentLenRaw);
        if (Number.isFinite(declaredLen) && declaredLen > maxTotalBytes) {
          throw new Error(`媒体体积（${declaredLen} 字节）超出安全上限（${maxTotalBytes} 字节），已拒绝加载。`);
        }
      }
    }

    const emitChunkWithBackpressure = async (slice, seq) => {
      if (flowController) {
        await flowController.waitForSlot();
      }
      checkAborted();
      const base64 = uint8ToBase64Chunk(slice);
      if (flowController) {
        flowController.markSent(kind, seq);
      }
      onMessage({
        type: "MEDIA_CHUNK",
        kind,
        seq,
        base64,
      });
    };

    let stream = null;
    let resolvedMimeType = fallbackMimeType;

    if (responseOrStream && typeof responseOrStream.getReader === "function") {
      stream = responseOrStream;
    } else if (responseOrStream && responseOrStream.body && typeof responseOrStream.body.getReader === "function") {
      stream = responseOrStream.body;
      if (responseOrStream.headers && typeof responseOrStream.headers.get === "function") {
        const headerType = responseOrStream.headers.get("content-type");
        if (headerType && (!options.mimeType || options.preferResponseMimeType)) {
          resolvedMimeType = headerType.split(";")[0].trim() || fallbackMimeType;
        }
      }
    } else if (responseOrStream && typeof responseOrStream.arrayBuffer === "function") {
      const buf = new Uint8Array(await responseOrStream.arrayBuffer());
      if (buf.byteLength > maxTotalBytes) {
        throw new Error(`媒体体积（${buf.byteLength} 字节）超出安全上限（${maxTotalBytes} 字节），已拒绝加载。`);
      }
      let seq = 0;
      for (let offset = 0; offset < buf.byteLength; offset += maxRawChunkBytes) {
        checkAborted();
        const slice = buf.subarray(offset, Math.min(offset + maxRawChunkBytes, buf.byteLength));
        await emitChunkWithBackpressure(slice, seq++);
      }
      if (flowController) {
        await flowController.waitForKindDrain(kind);
      }
      onMessage({
        type: "MEDIA_EOF",
        kind,
        fileName,
        mimeType: resolvedMimeType,
        totalBytes: buf.byteLength,
        ...(typeof options.assetKey === "string" ? { assetKey: options.assetKey } : {}),
        ...(typeof options.role === "string" ? { role: options.role } : {}),
        ...(typeof options.ordinal === "number" ? { ordinal: options.ordinal } : {}),
        ...(options.caption !== undefined ? { caption: options.caption } : {}),
      });
      return buf.byteLength;
    } else {
      throw new Error("无法读取媒体响应流。");
    }

    const reader = stream.getReader();
    const queue = [];
    let bufferedBytes = 0;
    let totalBytes = 0;
    let seq = 0;

    try {
      while (true) {
        // 窗口已满时暂停拉取底层流 reader.read()，实现真正的端到端流控背压
        if (flowController) {
          await flowController.waitForSlot();
        }
        checkAborted();

        const step = await reader.read();
        if (step.done) break;
        const chunk = step.value instanceof Uint8Array
          ? step.value
          : new Uint8Array(step.value);
        if (chunk.byteLength === 0) continue;

        totalBytes += chunk.byteLength;
        if (totalBytes > maxTotalBytes) {
          throw new Error(`媒体流累计读取字节（${totalBytes} 字节）超出安全上限（${maxTotalBytes} 字节），已中止传输。`);
        }

        queue.push(chunk);
        bufferedBytes += chunk.byteLength;

        while (bufferedBytes >= maxRawChunkBytes) {
          checkAborted();
          const exact = drainExactBytes(queue, maxRawChunkBytes);
          bufferedBytes -= exact.byteLength;
          await emitChunkWithBackpressure(exact, seq++);
        }
      }

      if (bufferedBytes > 0) {
        const tail = drainExactBytes(queue, bufferedBytes);
        bufferedBytes = 0;
        await emitChunkWithBackpressure(tail, seq++);
      }

      if (flowController) {
        await flowController.waitForKindDrain(kind);
      }

      onMessage({
        type: "MEDIA_EOF",
        kind,
        fileName,
        mimeType: resolvedMimeType,
        totalBytes,
        ...(typeof options.assetKey === "string" ? { assetKey: options.assetKey } : {}),
        ...(typeof options.role === "string" ? { role: options.role } : {}),
        ...(typeof options.ordinal === "number" ? { ordinal: options.ordinal } : {}),
        ...(options.caption !== undefined ? { caption: options.caption } : {}),
      });
      return totalBytes;
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    } finally {
      try {
        reader.releaseLock();
      } catch (_err) {
        // ignore lock release error
      }
    }
  }

  /**
   * 创作者页面端零冗余拷贝分块重组器：收集 Uint8Array 分片，EOF 时直接构建 Blob -> File。
   * 同时支持传统 ("video" | "poster") 桶名与通用多模态 assetKey（如 "video:0"、"poster:toutiao"、"image:0"）零拷贝别名索引。
   */
  function createMediaChunkAssembler(options) {
    const BlobCtor = (options && options.BlobCtor) || root.Blob;
    const FileCtor = (options && options.FileCtor) || root.File;
    const buckets = new Map();
    const aliases = new Map();
    const finalizedAssets = [];

    function getBucket(kind) {
      let bucket = buckets.get(kind);
      if (!bucket) {
        bucket = {
          chunks: [],
          expectedSeq: 0,
          receivedBytes: 0,
          file: null,
          meta: null,
        };
        buckets.set(kind, bucket);
      }
      return bucket;
    }

    return {
      pushChunk(msg) {
        if (!msg || msg.type !== "MEDIA_CHUNK") {
          throw new Error("无效的媒体分块消息。");
        }
        const bucket = getBucket(msg.kind);
        if (bucket.file) {
          throw new Error(`媒体流 ${msg.kind} 已结束，收到重复分块。`);
        }
        if (msg.seq !== bucket.expectedSeq) {
          throw new Error(`媒体流 ${msg.kind} 分块序号不连续：期望 ${bucket.expectedSeq}，实际 ${msg.seq}。`);
        }
        const bytes = base64ChunkToUint8(msg.base64);
        bucket.chunks.push(bytes);
        bucket.receivedBytes += bytes.byteLength;
        bucket.expectedSeq += 1;
      },

      finalize(msg) {
        if (!msg || msg.type !== "MEDIA_EOF") {
          throw new Error("无效的媒体结束消息。");
        }
        const bucket = getBucket(msg.kind);
        if (typeof msg.totalBytes === "number" && bucket.receivedBytes !== msg.totalBytes) {
          throw new Error(
            `媒体流 ${msg.kind} 字节数校验失败：期望 ${msg.totalBytes}，实际接收 ${bucket.receivedBytes}。`,
          );
        }
        const mimeType = msg.mimeType || "application/octet-stream";
        const fileName = msg.fileName || (msg.kind === "poster" ? "poster.png" : "video.mp4");
        const blob = new BlobCtor(bucket.chunks, { type: mimeType });
        const file = new FileCtor([blob], fileName, { type: mimeType });
        // 立即释放分块数组引用，避免与 Blob/File 重复驻留
        bucket.chunks = [];
        bucket.file = file;

        const assetKey = typeof msg.assetKey === "string" && msg.assetKey.trim()
          ? msg.assetKey.trim()
          : msg.kind;
        const role = typeof msg.role === "string" && msg.role.trim()
          ? msg.role.trim()
          : (msg.kind === "poster" || assetKey.startsWith("poster") ? "poster" : (msg.kind === "video" || assetKey.startsWith("video") ? "video" : "asset"));
        const ordinal = typeof msg.ordinal === "number" && Number.isFinite(msg.ordinal) ? Math.floor(msg.ordinal) : 0;
        const caption = typeof msg.caption === "string" ? msg.caption : null;
        bucket.meta = {
          kind: msg.kind,
          assetKey,
          role,
          ordinal,
          caption,
          fileName,
          mimeType,
          sizeBytes: bucket.receivedBytes,
          file,
        };
        finalizedAssets.push(bucket.meta);

        if (assetKey !== msg.kind && !buckets.has(assetKey)) {
          aliases.set(assetKey, msg.kind);
        }
        if (role === "video" && ordinal === 0 && msg.kind !== "video" && !buckets.has("video") && !aliases.has("video")) {
          aliases.set("video", msg.kind);
        }
        if (role === "poster" && ordinal === 0 && msg.kind !== "poster" && !buckets.has("poster") && !aliases.has("poster")) {
          aliases.set("poster", msg.kind);
        }
        return file;
      },

      getFile(kindOrAssetKey) {
        const direct = buckets.get(kindOrAssetKey);
        if (direct && direct.file) return direct.file;
        const mappedKind = aliases.get(kindOrAssetKey);
        if (mappedKind) {
          const aliased = buckets.get(mappedKind);
          return aliased ? aliased.file : null;
        }
        return null;
      },

      getFilesByRole(role) {
        return finalizedAssets
          .filter((item) => item.role === role && item.file)
          .sort((a, b) => a.ordinal - b.ordinal)
          .map((item) => item.file);
      },

      getAssets() {
        return [...finalizedAssets];
      },

      reset() {
        buckets.clear();
        aliases.clear();
        finalizedAssets.length = 0;
      },
    };
  }

  // —— Shadow DOM / 微前端（wujie-app）穿透查找工具 ——

  function collectSearchRoots(rootNode, visited) {
    const seen = visited || new Set();
    const roots = [];
    if (!rootNode || seen.has(rootNode)) return roots;
    seen.add(rootNode);
    roots.push(rootNode);

    if (typeof rootNode.querySelectorAll !== "function") return roots;
    const elements = rootNode.querySelectorAll("*");
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      if (el.shadowRoot) {
        const nested = collectSearchRoots(el.shadowRoot, seen);
        for (let j = 0; j < nested.length; j++) roots.push(nested[j]);
      }
      if (el.tagName === "IFRAME") {
        try {
          if (el.contentDocument) {
            const frameRoots = collectSearchRoots(el.contentDocument, seen);
            for (let j = 0; j < frameRoots.length; j++) roots.push(frameRoots[j]);
          }
        } catch (_err) {
          // 跨域 iframe 安全跳过
        }
      }
    }
    return roots;
  }

  function queryDeepSelector(rootNode, selectors) {
    const list = Array.isArray(selectors) ? selectors : [selectors];
    const roots = collectSearchRoots(rootNode);
    for (let s = 0; s < list.length; s++) {
      const selector = list[s];
      if (!selector) continue;
      for (let r = 0; r < roots.length; r++) {
        const candidate = roots[r];
        if (typeof candidate.querySelector !== "function") continue;
        try {
          const found = candidate.querySelector(selector);
          if (found) return found;
        } catch (_err) {
          // 忽略个别宿主不支持的选择器语法
        }
      }
    }
    return null;
  }

  function queryDeepSelectorAll(rootNode, selectors) {
    const list = Array.isArray(selectors) ? selectors : [selectors];
    const roots = collectSearchRoots(rootNode);
    const results = [];
    const seen = new Set();
    for (let s = 0; s < list.length; s++) {
      const selector = list[s];
      if (!selector) continue;
      for (let r = 0; r < roots.length; r++) {
        const candidate = roots[r];
        if (typeof candidate.querySelectorAll !== "function") continue;
        try {
          const nodes = candidate.querySelectorAll(selector);
          for (let i = 0; i < nodes.length; i++) {
            if (!seen.has(nodes[i])) {
              seen.add(nodes[i]);
              results.push(nodes[i]);
            }
          }
        } catch (_err) {
          // ignore unsupported selector
        }
      }
    }
    return results;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function waitForDeepElement(rootNode, finderOrSelectors, options) {
    const timeoutMs = options && typeof options.timeoutMs === "number" ? options.timeoutMs : 8000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;
    const finder = typeof finderOrSelectors === "function"
      ? () => finderOrSelectors(rootNode)
      : () => queryDeepSelector(rootNode, finderOrSelectors);

    const immediate = finder();
    if (immediate) return immediate;
    if (timeoutMs <= 0) return null;

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
      const found = finder();
      if (found) return found;
    }
    return finder();
  }

  /**
   * 区分高置信度选择器与宽泛兜底选择器：
   * - auto_submit 模式严禁回落到宽泛选择器（如任意 contenteditable / textarea）；
   * - prefill_review 模式优先匹配高置信度选择器，未命中时再尝试兜底选择器。
   */
  async function waitForScopedField(doc, highConfidenceSelectors, genericFallbackSelectors, isAutoSubmit, waitOpts) {
    const selectors = isAutoSubmit
      ? highConfidenceSelectors
      : [...highConfidenceSelectors, ...(genericFallbackSelectors || [])];
    const element = await waitForDeepElement(doc, selectors, waitOpts);
    return {
      element,
      strictMatched: Boolean(element && queryDeepSelector(doc, highConfidenceSelectors) === element),
    };
  }

  function normalizeText(text) {
    return String(text || "").replace(/\s+/g, "").trim();
  }

  function isElementHidden(el, win) {
    if (!el) return true;
    let curr = el;
    let depth = 0;
    while (curr && depth < 64) {
      depth += 1;
      if (curr.hidden === true) return true;
      if (curr.getAttribute && curr.getAttribute("aria-hidden") === "true") return true;
      if (curr.style) {
        if (curr.style.display === "none" || curr.style.visibility === "hidden") return true;
      }
      if (win && typeof win.getComputedStyle === "function" && curr.nodeType === 1) {
        try {
          const style = win.getComputedStyle(curr);
          if (style && (style.display === "none" || style.visibility === "hidden")) {
            return true;
          }
        } catch (_err) {
          // 忽略脱离文档节点的样式读取异常
        }
      }
      // 存在真实布局盒模型（至少有非零滚动或文档尺寸）时检查零宽高
      if (curr === el && typeof curr.getBoundingClientRect === "function") {
        const docEl = curr.ownerDocument && curr.ownerDocument.documentElement;
        const hasLayout = Boolean(
          docEl
          && (
            (typeof docEl.clientWidth === "number" && docEl.clientWidth > 0)
            || (typeof docEl.clientHeight === "number" && docEl.clientHeight > 0)
          ),
        );
        if (hasLayout) {
          try {
            const rect = curr.getBoundingClientRect();
            if (rect && rect.width === 0 && rect.height === 0 && curr.offsetParent === null) {
              return true;
            }
          } catch (_err) {
            // ignore
          }
        }
      }
      if (curr.parentElement) {
        curr = curr.parentElement;
      } else if (curr.parentNode && curr.parentNode.host) {
        // 穿透 Shadow DOM 宿主继续检查祖先可见性
        curr = curr.parentNode.host;
      } else {
        break;
      }
    }
    return false;
  }

  // —— 登录态与上传控件可见性检测（严禁操作登录框/二维码/验证码） ——

  function isLikelyLoginUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return false;
    try {
      const parsed = new URL(rawUrl);
      const host = parsed.hostname.toLowerCase();
      const pathAndHash = `${parsed.pathname}${parsed.hash}`.toLowerCase();
      if (
        host.startsWith("passport.")
        || host.startsWith("login.")
        || host.startsWith("sso.")
        || host.startsWith("auth.")
        || host.startsWith("authz.")
      ) {
        return true;
      }
      return /(?:^|\/|#)(?:login|signin|passport|sso|auth)(?:\/|\.html|\.htm|\?|$)/i.test(pathAndHash);
    } catch (_err) {
      return false;
    }
  }

  function findVideoFileInput(doc) {
    const inputs = queryDeepSelectorAll(doc, 'input[type="file"]');
    if (inputs.length === 0) return null;

    const isAcceptExplicitlyNonVideo = (rawAccept) => {
      const accept = String(rawAccept || "").trim().toLowerCase();
      if (!accept) return false;
      const tokens = accept.split(",").map((t) => t.trim()).filter(Boolean);
      if (tokens.length === 0) return false;
      const videoLike = (tok) =>
        tok === "*/*"
        || tok.startsWith("video/")
        || tok === "video"
        || /\.(?:mp4|mov|mkv|webm|flv|avi|m4v)$/.test(tok);
      return !tokens.some(videoLike);
    };

    for (let i = 0; i < inputs.length; i++) {
      const accept = String(inputs[i].getAttribute("accept") || "").toLowerCase();
      if (
        accept.includes("video")
        || accept.includes(".mp4")
        || accept.includes(".mov")
        || accept.includes(".mkv")
        || accept.includes(".webm")
      ) {
        return inputs[i];
      }
    }

    for (let i = 0; i < inputs.length; i++) {
      const accept = String(inputs[i].getAttribute("accept") || "").toLowerCase();
      if (!isAcceptExplicitlyNonVideo(accept)) {
        return inputs[i];
      }
    }
    return null;
  }

  function findPosterFileInput(doc, excludeInput) {
    const dedicated = queryDeepSelector(doc, [
      '[data-testid="poster-input"]',
      '.cover-upload input[type="file"]',
      '.poster-upload input[type="file"]',
    ]);
    if (dedicated && dedicated !== excludeInput) return dedicated;

    const inputs = queryDeepSelectorAll(doc, 'input[type="file"]');
    for (let i = 0; i < inputs.length; i++) {
      if (inputs[i] === excludeInput) continue;
      const accept = String(inputs[i].getAttribute("accept") || "").toLowerCase();
      if (accept.includes("image") || accept.includes(".png") || accept.includes(".jpg") || accept.includes(".jpeg")) {
        return inputs[i];
      }
    }
    return null;
  }

  async function waitForCoverFileInput(doc, excludeInput, options) {
    const coverWaitMs =
      options && typeof options.coverWaitMs === "number" ? options.coverWaitMs : 1200;
    const pollIntervalMs =
      options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 40;
    return waitForDeepElement(
      doc,
      () => findPosterFileInput(doc, excludeInput),
      { timeoutMs: coverWaitMs, pollIntervalMs },
    );
  }

  function hasExplicitLoginGateWithoutUpload(doc, win) {
    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return true;
    }
    if (findVideoFileInput(doc)) {
      return false;
    }
    const loginGate = queryDeepSelector(doc, [
      '[data-testid="login-form"]',
      '#login-app',
      '.qrcode-login',
      '.login-qrcode',
      '[class*="login-container"]',
      '[class*="passport-login"]',
    ]);
    return Boolean(loginGate);
  }

  // —— 文件注入、受控输入框与富文本写入 ——

  function createFallbackFileList(file) {
    return createFallbackMultiFileList([file]);
  }

  function createFallbackMultiFileList(files) {
    const list = Array.isArray(files) ? files.filter(Boolean) : [];
    const fileListLike = {
      length: list.length,
      item(index) {
        return Number.isInteger(index) && index >= 0 && index < list.length ? list[index] : null;
      },
      [Symbol.iterator]: function* () {
        for (let i = 0; i < list.length; i++) {
          yield list[i];
        }
      },
    };
    for (let i = 0; i < list.length; i++) {
      fileListLike[i] = list[i];
    }
    return fileListLike;
  }

  function makeEvent(win, type, init) {
    const EventCtor = (win && win.Event) || Event;
    return new EventCtor(type, Object.assign({ bubbles: true, composed: true }, init || {}));
  }

  function makeInputEvent(win, type, data, inputType) {
    const InputEventCtor = win && win.InputEvent;
    if (typeof InputEventCtor === "function") {
      try {
        return new InputEventCtor(type, {
          bubbles: true,
          cancelable: type === "beforeinput",
          composed: true,
          data: data ?? null,
          inputType: inputType || "insertText",
        });
      } catch (_err) {
        // JSDOM / 旧环境回退到普通 Event
      }
    }
    return makeEvent(win, type, { cancelable: type === "beforeinput" });
  }

  function dispatchEnterKey(targetEl, win) {
    const KeyboardEventCtor = (win && win.KeyboardEvent) || root.KeyboardEvent;
    const keyInit = {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      which: 13,
      charCode: 13,
    };
    for (const eventName of ["keydown", "keypress", "keyup"]) {
      let evt;
      if (typeof KeyboardEventCtor === "function") {
        evt = new KeyboardEventCtor(eventName, keyInit);
      } else {
        evt = makeEvent(win, eventName, { cancelable: true });
        evt.key = "Enter";
        evt.code = "Enter";
        evt.keyCode = 13;
        evt.which = 13;
      }
      targetEl.dispatchEvent(evt);
    }
  }

  /**
   * 向 <input type="file"> 注入 File，支持浏览器原生 DataTransfer 与 JSDOM defineProperty 降级。
   */
  function assignFileToInput(inputEl, file, win) {
    if (!inputEl || !file) {
      throw new Error("assignFileToInput 需要有效的 input 元素与 File 实例。");
    }
    return assignFilesToInput(inputEl, [file], win);
  }

  /**
   * 按严格给定的顺序向 <input type="file"> 注入 1..N 个 File（DataTransfer 保序优先，JSDOM FileList 降级）。
   */
  function assignFilesToInput(inputEl, files, win) {
    if (!inputEl || !Array.isArray(files) || files.length === 0 || files.some((f) => !f)) {
      throw new Error("assignFilesToInput 需要有效的 input 元素与非空 File 数组。");
    }
    let assigned = false;
    const DataTransferCtor = (win && win.DataTransfer) || root.DataTransfer;
    if (typeof DataTransferCtor === "function") {
      try {
        const dt = new DataTransferCtor();
        if (dt.items && typeof dt.items.add === "function") {
          for (let i = 0; i < files.length; i++) {
            dt.items.add(files[i]);
          }
          inputEl.files = dt.files;
          assigned = Boolean(
            inputEl.files
            && inputEl.files.length === files.length
            && files.every((file, idx) => inputEl.files[idx] === file),
          );
        }
      } catch (_err) {
        assigned = false;
      }
    }

    if (!assigned) {
      const fallbackFiles = createFallbackMultiFileList(files);
      Object.defineProperty(inputEl, "files", {
        value: fallbackFiles,
        configurable: true,
        writable: true,
      });
    }

    inputEl.dispatchEvent(makeEvent(win, "input"));
    inputEl.dispatchEvent(makeEvent(win, "change"));
    return inputEl.files;
  }

  function findPrototypeValueSetter(el, win) {
    let proto = Object.getPrototypeOf(el);
    while (proto) {
      const desc = Object.getOwnPropertyDescriptor(proto, "value");
      if (desc && typeof desc.set === "function") {
        return desc.set;
      }
      proto = Object.getPrototypeOf(proto);
    }
    const tag = String(el.tagName || "").toUpperCase();
    if (tag === "TEXTAREA" && win && win.HTMLTextAreaElement) {
      const desc = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value");
      if (desc && typeof desc.set === "function") return desc.set;
    }
    if (win && win.HTMLInputElement) {
      const desc = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value");
      if (desc && typeof desc.set === "function") return desc.set;
    }
    return null;
  }

  /**
   * 写入 React / Vue / Semi / Antd 受控 input 或 textarea。
   */
  function setNativeControlValue(el, value, win) {
    if (!el) throw new Error("目标输入控件不存在。");
    const nextValue = String(value ?? "");
    if (typeof el.focus === "function") {
      el.focus();
    }
    const setter = findPrototypeValueSetter(el, win);
    if (setter) {
      setter.call(el, nextValue);
    } else {
      el.value = nextValue;
    }
    el.dispatchEvent(makeInputEvent(win, "input", nextValue, "insertText"));
    el.dispatchEvent(makeEvent(win, "change"));
    el.dispatchEvent(makeEvent(win, "blur", { bubbles: true }));
  }

  function insertSegmentIntoEditable(editorEl, segment, doc, win) {
    if (!segment) return;
    editorEl.dispatchEvent(makeInputEvent(win, "beforeinput", segment, "insertText"));
    const beforeText = editorEl.textContent || "";
    let insertedByCommand = false;
    if (doc && typeof doc.execCommand === "function") {
      try {
        insertedByCommand = Boolean(doc.execCommand("insertText", false, segment));
      } catch (_err) {
        insertedByCommand = false;
      }
    }
    const afterText = editorEl.textContent || "";
    if (!insertedByCommand || afterText === beforeText) {
      editorEl.textContent = beforeText + segment;
    }
    editorEl.dispatchEvent(makeInputEvent(win, "input", segment, "insertText"));
  }

  function formatHashtagToken(cleanTag, useDoubleHash) {
    return useDoubleHash ? `#${cleanTag}#` : `#${cleanTag}`;
  }

  /**
   * 向富文本编辑区（contenteditable="true"）或降级 textarea 填入正文与 #话题（或 #话题# 双井号）胶囊。
   * 插入话题并触发 input 后等待话题建议列表弹出（默认 160ms，单测可配），再触发回车确认胶囊。
   */
  async function fillDescriptionAndTags(editorEl, description, tags, doc, win, options) {
    if (!editorEl) throw new Error("未找到作品描述编辑区。");
    const tag = String(editorEl.tagName || "").toUpperCase();
    const cleanDesc = String(description || "").trim();
    const cleanTags = Array.isArray(tags) ? tags.filter(Boolean) : [];
    const useDoubleHash = Boolean(options && options.doubleHashTag === true);
    const topicSuggestWaitMs =
      options && typeof options.topicSuggestWaitMs === "number" ? options.topicSuggestWaitMs : 160;

    if (tag === "TEXTAREA" || tag === "INPUT") {
      const suffix = cleanTags.map((t) => formatHashtagToken(t, useDoubleHash)).join(" ");
      const combined = [cleanDesc, suffix].filter(Boolean).join(cleanDesc && suffix ? " " : "");
      setNativeControlValue(editorEl, combined, win);
      for (let i = 0; i < cleanTags.length; i++) {
        if (topicSuggestWaitMs > 0) {
          await sleep(topicSuggestWaitMs);
        }
        dispatchEnterKey(editorEl, win);
      }
      return;
    }

    if (typeof editorEl.focus === "function") {
      editorEl.focus();
    }

    editorEl.textContent = "";
    if (cleanDesc) {
      insertSegmentIntoEditable(editorEl, cleanDesc, doc, win);
    }

    for (let i = 0; i < cleanTags.length; i++) {
      const current = editorEl.textContent || "";
      const needsLeadingSpace = current.length > 0 && !/\s$/.test(current);
      const token = `${needsLeadingSpace ? " " : ""}${formatHashtagToken(cleanTags[i], useDoubleHash)}`;
      insertSegmentIntoEditable(editorEl, token, doc, win);
      if (topicSuggestWaitMs > 0) {
        await sleep(topicSuggestWaitMs);
      }
      dispatchEnterKey(editorEl, win);
      const afterEnter = editorEl.textContent || "";
      if (i < cleanTags.length - 1 && !/\s$/.test(afterEnter)) {
        insertSegmentIntoEditable(editorEl, " ", doc, win);
      }
    }

    editorEl.dispatchEvent(makeEvent(win, "change"));
    editorEl.dispatchEvent(makeEvent(win, "blur"));
  }

  // —— 单选框 / 复选框 / 开关 / 定时发布（Fail-Closed 核验） ——

  function isControlDisabled(el) {
    if (!el) return true;
    if (el.disabled === true) return true;
    if (el.getAttribute && el.hasAttribute && el.hasAttribute("disabled")) {
      const attrVal = String(el.getAttribute("disabled") || "").toLowerCase();
      if (attrVal !== "false") return true;
    }
    const ariaDisabled = String(el.getAttribute?.("aria-disabled") || "").toLowerCase();
    if (ariaDisabled === "true") return true;
    return false;
  }

  function hasExactClassToken(el, tokens) {
    if (!el) return false;
    const rawTokens = el.classList
      ? Array.from(el.classList).map((c) => String(c).toLowerCase())
      : String(el.className || "").toLowerCase().split(/\s+/).filter(Boolean);
    const negativeTokens = new Set(["inactive", "unchecked", "off", "disabled", "is-disabled", "not-active"]);
    if (rawTokens.some((t) => negativeTokens.has(t))) return false;
    return rawTokens.some((t) => tokens.has(t));
  }

  const TOGGLE_ACTIVE_CLASS_TOKENS = new Set([
    "active",
    "is-active",
    "checked",
    "is-checked",
    "selected",
    "is-selected",
    "ant-switch-checked",
    "semi-switch-checked",
    "el-switch--checked",
    "weui-desktop-switch_checked",
  ]);

  function isToggleEnabled(el) {
    if (!el) return false;
    const tag = String(el.tagName || "").toUpperCase();
    if (tag === "INPUT") {
      const type = String(el.type || "").toLowerCase();
      if (type === "checkbox" || type === "radio") {
        return el.checked === true;
      }
    }
    if (el.getAttribute && el.hasAttribute && el.hasAttribute("aria-checked")) {
      return el.getAttribute("aria-checked") === "true";
    }
    if (el.getAttribute && el.hasAttribute && el.hasAttribute("aria-selected")) {
      return el.getAttribute("aria-selected") === "true";
    }
    if (el.getAttribute && el.hasAttribute && el.hasAttribute("data-checked")) {
      return el.getAttribute("data-checked") === "true";
    }
    return hasExactClassToken(el, TOGGLE_ACTIVE_CLASS_TOKENS);
  }

  function activateToggleElement(el, win) {
    if (!el || isControlDisabled(el)) return false;
    const tag = String(el.tagName || "").toUpperCase();
    if (tag === "INPUT") {
      const type = String(el.type || "").toLowerCase();
      if (type === "checkbox" || type === "radio") {
        if (!el.checked) {
          if (typeof el.click === "function") {
            el.click();
          }
          if (!el.checked && !isControlDisabled(el)) {
            el.checked = true;
            el.dispatchEvent(makeEvent(win, "input"));
            el.dispatchEvent(makeEvent(win, "change"));
          }
        }
        return el.checked === true;
      }
    }
    if (el.getAttribute && el.getAttribute("aria-checked") === "true") {
      return true;
    }
    if (typeof el.click === "function") {
      el.click();
      return isToggleEnabled(el);
    }
    return false;
  }

  function findAssociatedControl(container, rootDoc) {
    if (!container) return null;
    const tag = String(container.tagName || "").toUpperCase();
    if (tag === "INPUT" || container.getAttribute?.("role") === "switch") {
      return container;
    }
    const nested = container.querySelector?.(
      'input[type="radio"], input[type="checkbox"], [role="switch"], [role="radio"], [role="checkbox"]',
    );
    if (nested) return nested;
    if (tag === "LABEL" && container.htmlFor) {
      const owner = container.getRootNode ? container.getRootNode() : rootDoc;
      if (owner && typeof owner.getElementById === "function") {
        const linked = owner.getElementById(container.htmlFor);
        if (linked) return linked;
      }
    }
    return null;
  }

  function findScheduleToggle(doc) {
    const explicit = queryDeepSelector(doc, [
      '[data-testid="schedule-toggle"]',
      'input[type="radio"][value="schedule"]',
      'input[type="radio"][value="scheduled"]',
      'input[type="checkbox"][name*="schedule" i]',
      '[role="switch"][aria-label*="定时"]',
    ]);
    if (explicit) return explicit;

    const keywords = ["定时发布", "定时发表", "定时投稿"];
    const labelsAndRoles = queryDeepSelectorAll(
      doc,
      'label, [role="radio"], [role="checkbox"], [role="switch"]',
    );
    for (const kw of keywords) {
      for (let i = 0; i < labelsAndRoles.length; i++) {
        const el = labelsAndRoles[i];
        const text = normalizeText(el.textContent);
        if (!text || !text.includes(kw)) continue;
        if (text.includes("立即")) continue;
        const inner = findAssociatedControl(el, doc);
        return inner || el;
      }
    }

    const containers = queryDeepSelectorAll(doc, "div, section, li");
    for (const kw of keywords) {
      for (let i = 0; i < containers.length; i++) {
        const box = containers[i];
        const text = normalizeText(box.textContent);
        if (!text || text.length > 40 || !text.includes(kw)) continue;
        const ctrl = box.querySelector(
          '[role="switch"], input[type="checkbox"], input[type="radio"][value*="schedule" i]',
        );
        if (ctrl) return ctrl;
      }
    }
    return null;
  }

  const SCHEDULE_HIGH_CONFIDENCE_INPUTS = Object.freeze([
    '[data-testid="schedule-input"]',
    'input[type="datetime-local"]',
    'input[placeholder*="选择日期"]',
    'input[placeholder*="日期和时间"]',
    'input[placeholder*="定时"]',
    'input[placeholder*="发布时间"]',
    'input[placeholder*="发表时间"]',
    '.schedule-picker input:not([type="checkbox"]):not([type="radio"])',
    '.ant-picker-input input',
    '.semi-datepicker input',
    '.el-date-editor input',
  ]);

  const SCHEDULE_GENERIC_FALLBACK_INPUTS = Object.freeze([
    'input[placeholder*="时间"]',
    'input[placeholder*="日期"]',
  ]);

  function findScheduleInputs(doc, strictSelectors) {
    // 优先检测分拆的日期 + 时间双输入框
    const dateInput = queryDeepSelector(doc, [
      '[data-testid="schedule-date-input"]',
      'input[type="date"]',
    ]);
    const timeInput = queryDeepSelector(doc, [
      '[data-testid="schedule-time-input"]',
      'input[type="time"]',
    ]);
    if (dateInput && timeInput) {
      return { kind: "split", dateInput, timeInput };
    }

    const selectors = strictSelectors
      ? SCHEDULE_HIGH_CONFIDENCE_INPUTS
      : [...SCHEDULE_HIGH_CONFIDENCE_INPUTS, ...SCHEDULE_GENERIC_FALLBACK_INPUTS];
    const single = queryDeepSelector(doc, selectors);
    if (single) {
      return { kind: "single", input: single };
    }
    return null;
  }

  function normalizeScheduleReadback(rawText) {
    return String(rawText || "")
      .trim()
      .replace(/[年/]/g, "-")
      .replace(/月/g, "-")
      .replace(/日/g, " ")
      .replace(/T/g, " ")
      .replace(/\s+/g, " ");
  }

  function verifyScheduleReadback(readbackText, expectedDate, expectedTime) {
    const normalized = normalizeScheduleReadback(readbackText);
    if (!normalized) return false;
    const dateMatch = normalized.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
    const timeMatch = normalized.match(/(?:^|\s)(\d{1,2}):(\d{2})(?::\d{2})?(?:\s|$)/);
    if (!dateMatch || !timeMatch) return false;
    const actualDate = `${dateMatch[1]}-${pad2(Number(dateMatch[2]))}-${pad2(Number(dateMatch[3]))}`;
    const actualTime = `${pad2(Number(timeMatch[1]))}:${timeMatch[2]}`;
    return actualDate === expectedDate && actualTime === expectedTime;
  }

  function verifyScheduleStateNow(doc, scheduledPublishAt, options) {
    if (!scheduledPublishAt) {
      return { verified: true };
    }
    const formatted = formatScheduledDateTime(scheduledPublishAt);
    if (!formatted) {
      return { verified: false, reason: "定时发布时间格式无效" };
    }
    const [expectedDate, expectedTime] = formatted.split(" ");
    const strictSelectors = Boolean(options && options.strictSelectors);

    const toggle = findScheduleToggle(doc);
    if (!toggle || !toggle.isConnected) {
      return { verified: false, reason: "未找到有效的定时发布开关控件" };
    }
    if (isControlDisabled(toggle)) {
      return { verified: false, reason: "定时控件处于禁用状态" };
    }
    if (!isToggleEnabled(toggle)) {
      return { verified: false, reason: "定时发布开关未处于开启状态" };
    }

    const found = findScheduleInputs(doc, strictSelectors);
    if (!found) {
      return { verified: false, reason: "未找到定时发布时间输入框" };
    }

    let readback = "";
    if (found.kind === "split") {
      if (!found.dateInput.isConnected || !found.timeInput.isConnected) {
        return { verified: false, reason: "定时日期或时间输入框已脱离文档" };
      }
      if (isControlDisabled(found.dateInput) || isControlDisabled(found.timeInput)) {
        return { verified: false, reason: "定时控件处于禁用状态" };
      }
      readback = `${String(found.dateInput.value || "").trim()} ${String(found.timeInput.value || "").trim()}`.trim();
    } else {
      if (!found.input.isConnected) {
        return { verified: false, reason: "定时时间输入框已脱离文档" };
      }
      if (isControlDisabled(found.input)) {
        return { verified: false, reason: "定时控件处于禁用状态" };
      }
      const directVal = String(found.input.value || "").trim();
      const pickerReadout = found.input.getAttribute?.("data-schedule-readback") || "";
      readback = directVal || pickerReadout;
    }

    if (!verifyScheduleReadback(readback, expectedDate, expectedTime)) {
      return {
        verified: false,
        reason: `定时发布时间回读核验失败（期望 ${formatted}，实际 ${readback || "空"}）`,
        readback,
      };
    }

    return { verified: true, readback };
  }

  /**
   * Fail-closed 定时发布设置与回读核验（统一北京时间 UTC+8）：
   * 只有当定时开关可用且已开启、日期时间输入框可用且已写入、回读值精确匹配目标 YYYY-MM-DD 与 HH:mm 时，
   * 才返回 { applied: true, verified: true, readback }。
   */
  async function applyScheduleIfNeeded(doc, win, scheduledPublishAt, options) {
    if (!scheduledPublishAt) {
      return { applied: false, verified: true };
    }

    const formatted = formatScheduledDateTime(scheduledPublishAt);
    if (!formatted) {
      return { applied: false, verified: false, reason: "定时发布时间格式无效" };
    }
    const [expectedDate, expectedTime] = formatted.split(" ");
    const strictSelectors = Boolean(options && options.strictSelectors);
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 40;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 2500;

    // (a) 查找并开启定时发布开关（禁用控件直接拒绝）
    const toggle = findScheduleToggle(doc);
    if (!toggle) {
      return { applied: false, verified: false, reason: "未找到定时发布开关控件" };
    }
    if (isControlDisabled(toggle)) {
      return { applied: false, verified: false, reason: "定时控件处于禁用状态" };
    }
    activateToggleElement(toggle, win);
    if (!isToggleEnabled(toggle)) {
      await sleep(Math.min(pollIntervalMs, 25));
    }
    if (isControlDisabled(toggle)) {
      return { applied: false, verified: false, reason: "定时控件处于禁用状态" };
    }
    if (!isToggleEnabled(toggle)) {
      return { applied: false, verified: false, reason: "定时发布开关未能确认开启" };
    }

    // (b) 查找定时日期/时间输入框（禁用控件直接拒绝）
    const found = await waitForDeepElement(
      doc,
      () => findScheduleInputs(doc, strictSelectors),
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
    );
    if (!found) {
      return { applied: false, verified: false, reason: "未找到定时发布时间输入框" };
    }

    if (found.kind === "split") {
      if (isControlDisabled(found.dateInput) || isControlDisabled(found.timeInput)) {
        return { applied: false, verified: false, reason: "定时控件处于禁用状态" };
      }
      setNativeControlValue(found.dateInput, expectedDate, win);
      setNativeControlValue(found.timeInput, expectedTime, win);
    } else {
      if (isControlDisabled(found.input)) {
        return { applied: false, verified: false, reason: "定时控件处于禁用状态" };
      }
      const inputType = String(found.input.type || "").toLowerCase();
      const valueToSet = inputType === "datetime-local" ? `${expectedDate}T${expectedTime}` : formatted;
      setNativeControlValue(found.input, valueToSet, win);
    }

    // 等待受控组件可能的同步/微任务回写，随后执行统一同步核验
    await sleep(Math.min(pollIntervalMs, 20));

    const check = verifyScheduleStateNow(doc, scheduledPublishAt, { strictSelectors });
    if (!check.verified) {
      return {
        applied: false,
        verified: false,
        reason: check.reason,
        readback: check.readback,
      };
    }

    return {
      applied: true,
      verified: true,
      readback: check.readback,
    };
  }

  // —— 最终发布按钮查找、真实上传态检测、严格门控与封面诚实披露 ——

  function isButtonDisabled(btn) {
    if (!btn) return true;
    if (btn.disabled === true) return true;
    const ariaDisabled = String(btn.getAttribute?.("aria-disabled") || "").toLowerCase();
    if (ariaDisabled === "true") return true;
    const cls = String(btn.className || "").toLowerCase();
    return (
      cls.includes("disabled")
      || cls.includes("is-loading")
      || cls.includes("btn_loading")
      || cls.includes("ant-btn-loading")
      || cls.includes("semi-button-loading")
    );
  }

  function hasUploadFailureSignal(doc, win) {
    const explicitFail = queryDeepSelector(doc, [
      '[data-upload-state="failed"]',
      '[data-upload-state="error"]',
      '[data-testid="upload-failed"]',
    ]);
    if (explicitFail && !isElementHidden(explicitFail, win)) {
      return true;
    }

    const candidates = queryDeepSelectorAll(
      doc,
      'span, div, p, [role="alert"], .semi-toast, .ant-message, .el-message',
    );
    const failRe = /(?:上传失败|转码失败|格式不支持|视频处理失败|请重新上传)/;
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      if (isElementHidden(el, win)) continue;
      if (el.isContentEditable || el.getAttribute?.("contenteditable") === "true") continue;
      if (el.children && el.children.length > 3) continue;
      const text = normalizeText(el.textContent);
      if (!text || text.length > 80) continue;
      if (failRe.test(text)) {
        return true;
      }
    }
    return false;
  }

  function isUploadCompletedText(text) {
    if (!text) return false;
    return /(?:上传完成|上传成功|已完成|处理完成|转码完成)/.test(text);
  }

  function hasPercentageLessThan100(text) {
    if (!text || !text.includes("%")) return false;
    const matches = text.match(/(\d+(?:\.\d+)?)%/g);
    if (!matches) return false;
    for (let i = 0; i < matches.length; i++) {
      const num = Number.parseFloat(matches[i].slice(0, -1));
      if (Number.isFinite(num) && num < 100) {
        return true;
      }
    }
    return false;
  }

  function isInsideUploadContainer(node) {
    if (!node || typeof node.closest !== "function") return false;
    return Boolean(
      node.closest(
        '[class*="upload"], [data-testid*="upload"], [class*="video-uploader"], [class*="file-item"]',
      ),
    );
  }

  function hasActiveUploadIndicator(doc, win) {
    // 1. 显式上传中/未就绪属性（兼容平台标注与单测信号）
    const explicitUploading = queryDeepSelector(doc, [
      '[data-upload-state="uploading"]',
      '[data-testid="upload-in-progress"]',
      '[data-upload-ready="false"]',
    ]);
    if (explicitUploading && !isElementHidden(explicitUploading, win)) {
      return true;
    }

    // 2. 真实创作者页进度条与加载态控件（通用 spinner 仅在上传容器内判定）
    const progressNodes = queryDeepSelectorAll(doc, [
      '[role="progressbar"]',
      'progress',
      '.semi-spin',
      '.ant-spin-spinning',
      '.el-loading-mask',
      '[class*="upload-progress"]',
      '[class*="uploading"]',
      '[class*="progress-bar"]',
    ]);
    for (let i = 0; i < progressNodes.length; i++) {
      const node = progressNodes[i];
      if (isElementHidden(node, win)) continue;
      const cls = String(node.className || "").toLowerCase();
      const isGenericSpinner =
        cls.includes("semi-spin") || cls.includes("ant-spin-spinning") || cls.includes("el-loading-mask");
      if (isGenericSpinner && !isInsideUploadContainer(node)) {
        continue;
      }
      const ariaNow = node.getAttribute?.("aria-valuenow");
      const ariaMax = node.getAttribute?.("aria-valuemax") || "100";
      if (ariaNow !== null && ariaNow !== "" && Number(ariaNow) >= Number(ariaMax)) continue;
      if (String(node.tagName || "").toUpperCase() === "PROGRESS") {
        const val = Number(node.value);
        const max = Number(node.max || 100);
        if (Number.isFinite(val) && Number.isFinite(max) && val >= max) continue;
      }
      if (cls.includes("success") || cls.includes("done") || cls.includes("complete")) continue;
      const text = normalizeText(node.textContent);
      if (isUploadCompletedText(text) || (text.includes("100%") && !hasPercentageLessThan100(text))) {
        continue;
      }
      return true;
    }

    // 3. 真实创作者页可见百分比上传提示文本（优先识别完成词与真实数值 < 100%）
    const statusCandidates = queryDeepSelectorAll(doc, "span, div, p");
    for (let i = 0; i < statusCandidates.length; i++) {
      const el = statusCandidates[i];
      if (isElementHidden(el, win)) continue;
      if (el.isContentEditable || el.getAttribute?.("contenteditable") === "true") continue;
      if (el.children && el.children.length > 3) continue;
      const text = normalizeText(el.textContent);
      if (!text || text.length > 60) continue;
      if (isUploadCompletedText(text) && !hasPercentageLessThan100(text)) continue;
      if (/(?:上传中|正在上传|视频上传|转码中|处理中)/.test(text) && hasPercentageLessThan100(text)) {
        return true;
      }
      if (/^(?:上传中|正在上传|转码中|处理中)\.{0,3}$/.test(text)) {
        return true;
      }
    }

    return false;
  }

  function hasUploadReadySignal(doc, videoInput, win) {
    if (hasUploadFailureSignal(doc, win)) return false;

    const explicitReady = queryDeepSelector(doc, [
      '[data-upload-ready="true"]',
      '[data-upload-state="ready"]',
      '[data-upload-state="done"]',
      '[data-upload-state="completed"]',
    ]);
    if (explicitReady && !isElementHidden(explicitReady, win)) return true;

    const previewOrReupload = queryDeepSelector(doc, [
      'video[src]',
      'video source[src]',
      '[class*="video-preview"]',
      '[class*="upload-success"]',
    ]);
    if (previewOrReupload && !isElementHidden(previewOrReupload, win)) return true;

    // 若已向视频 input 注入文件且页面无活跃上传进度/失败指示，视作可配合已启用的发布按钮继续
    return Boolean(videoInput && videoInput.files && videoInput.files.length > 0 && !hasActiveUploadIndicator(doc, win));
  }

  function hasPostSubmitTransitionSignal(doc, win, initialUrl, submitBtn) {
    if (win && win.location && win.location.href && win.location.href !== initialUrl) {
      return true;
    }
    if (!submitBtn || !submitBtn.isConnected || isButtonDisabled(submitBtn)) {
      return true;
    }
    const toastCandidates = queryDeepSelectorAll(
      doc,
      '[role="alert"], [role="status"], .semi-toast, .ant-message, .el-message, [class*="toast"], [class*="message"]',
    );
    for (let i = 0; i < toastCandidates.length; i++) {
      const node = toastCandidates[i];
      if (isElementHidden(node, win)) continue;
      const text = normalizeText(node.textContent);
      if (/(?:发布成功|投稿成功|发表成功|已提交|审核中|定时发布成功|定时投稿成功)/.test(text)) {
        return true;
      }
    }
    return false;
  }

  function findPrimarySubmitButton(doc, exactLabels, win) {
    const candidates = queryDeepSelectorAll(doc, 'button, [role="button"]');
    for (let l = 0; l < exactLabels.length; l++) {
      const targetText = exactLabels[l];
      for (let i = 0; i < candidates.length; i++) {
        const btn = candidates[i];
        if (isElementHidden(btn, win)) continue;
        if (btn.closest && btn.closest('[role="dialog"], .weui-desktop-dialog')) continue;
        const typeAttr = String(btn.getAttribute?.("type") || "").toLowerCase();
        if (typeAttr === "reset") continue;
        const text = normalizeText(btn.textContent);
        if (text === targetText) {
          return btn;
        }
      }
    }
    return null;
  }

  function decorateNoteWithCoverStatus(baseNote, ctx) {
    if (ctx && ctx.posterExpected && !ctx.posterInjected) {
      return `${baseNote}${COVER_NOT_INJECTED_SUFFIX}`;
    }
    if (ctx && ctx.coverCropPending) {
      return `${baseNote}${COVER_CROP_PENDING_SUFFIX}`;
    }
    return baseNote;
  }

  const COVER_EDITOR_TRIGGER_TEXTS = Object.freeze([
    "上传封面",
    "更换封面",
    "修改封面",
    "编辑封面",
    "设置封面",
    "自定义封面",
    "选择封面",
  ]);

  function openCoverUploadTriggerIfPresent(doc, win) {
    if (!doc) return false;
    const explicit = queryDeepSelector(doc, ['[data-testid="open-cover-editor"]']);
    if (explicit && !isElementHidden(explicit, win) && !isButtonDisabled(explicit)) {
      if (typeof explicit.click === "function") {
        explicit.click();
        return true;
      }
    }
    const candidates = queryDeepSelectorAll(
      doc,
      'button, [role="button"], .cover-edit-btn, [class*="cover-upload"], [class*="upload-cover"]',
    );
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      if (!el || isElementHidden(el, win) || isButtonDisabled(el)) continue;
      if (el.closest && el.closest('[role="dialog"], .weui-desktop-dialog')) continue;
      const text = normalizeText(el.textContent);
      if (COVER_EDITOR_TRIGGER_TEXTS.includes(text) && typeof el.click === "function") {
        el.click();
        return true;
      }
    }
    return false;
  }

  function isCoverCropDialog(dialog) {
    if (!dialog) return false;
    const text = normalizeText(dialog.textContent);
    const ariaLabel = normalizeText(dialog.getAttribute?.("aria-label") || "");
    const testId = String(dialog.getAttribute?.("data-testid") || "").toLowerCase();
    const cls = String(dialog.className || "").toLowerCase();
    const combined = `${ariaLabel} ${text}`;

    // 严禁误点删除、放弃、离开或原创/AIGC 声明弹窗
    if (
      combined.includes("删除")
      || combined.includes("放弃")
      || combined.includes("离开")
      || combined.includes("退出")
      || combined.includes("注销")
      || combined.includes("原创")
      || /aigc|ai生成/i.test(combined)
    ) {
      return false;
    }

    if (
      testId.includes("cover-crop")
      || testId.includes("crop-modal")
      || testId.includes("crop-dialog")
      || cls.includes("crop-modal")
      || cls.includes("cover-crop")
      || cls.includes("cover-modal")
    ) {
      return true;
    }

    if (dialog.querySelector && dialog.querySelector('.cropper-container, [class*="cropper"], [data-testid*="cropper"]')) {
      return true;
    }

    return (
      combined.includes("裁剪封面")
      || combined.includes("封面裁剪")
      || combined.includes("完成裁剪")
      || combined.includes("编辑封面")
      || (combined.includes("封面") && combined.includes("裁剪"))
    );
  }

  function findActiveCoverCropDialog(doc, win) {
    const dialogs = queryDeepSelectorAll(doc, [
      '[data-testid="cover-crop-dialog"]',
      '[data-testid="cover-crop-modal"]',
      '[role="dialog"]',
      '.arco-modal',
      '.byte-modal',
      '.semi-modal',
      '.ant-modal',
      '.cheetah-modal',
      '.next-dialog',
      '[class*="crop-modal"]',
      '[class*="cover-modal"]',
    ]);
    for (let i = 0; i < dialogs.length; i++) {
      const dialog = dialogs[i];
      if (isElementHidden(dialog, win)) continue;
      if (isCoverCropDialog(dialog)) {
        return dialog;
      }
    }
    return null;
  }

  async function tryConfirmCoverCropModal(ctx) {
    if (!ctx || !ctx.doc) return { foundModal: false, confirmed: false };
    const { doc, win, options } = ctx;
    const modalTimeoutMs = options && typeof options.modalTimeoutMs === "number" ? options.modalTimeoutMs : 350;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 30;
    const dialog = await waitForDeepElement(
      doc,
      () => findActiveCoverCropDialog(doc, win),
      { timeoutMs: modalTimeoutMs, pollIntervalMs },
    );
    if (!dialog) {
      return { foundModal: false, confirmed: false };
    }
    const confirmLabels = ["完成裁剪", "确定裁剪", "保存封面", "完成", "确定", "确认"];
    const buttons = dialog.querySelectorAll('button, [role="button"]');
    for (let l = 0; l < confirmLabels.length; l++) {
      const expected = confirmLabels[l];
      for (let i = 0; i < buttons.length; i++) {
        const btn = buttons[i];
        if (isElementHidden(btn, win) || isButtonDisabled(btn)) continue;
        if (normalizeText(btn.textContent) === expected && typeof btn.click === "function") {
          btn.click();
          ctx.coverCropPending = false;
          return { foundModal: true, confirmed: true };
        }
      }
    }
    ctx.coverCropPending = true;
    return { foundModal: true, confirmed: false };
  }

  async function tryEnsureCoverInjected(ctx, videoInput) {
    if (!ctx || ctx.posterInjected || !ctx.posterFile) return;
    const finder = typeof ctx.findCoverInput === "function"
      ? () => ctx.findCoverInput(ctx.doc, videoInput)
      : () => findPosterFileInput(ctx.doc, videoInput);

    const immediate = finder();
    if (immediate) {
      assignFileToInput(immediate, ctx.posterFile, ctx.win);
      ctx.posterInjected = true;
      if (ctx.expectCoverCropModal) {
        await tryConfirmCoverCropModal(ctx);
      }
      return;
    }
    if (ctx.posterExpected) {
      openCoverUploadTriggerIfPresent(ctx.doc, ctx.win);
      const coverWaitMs =
        ctx.options && typeof ctx.options.coverWaitMs === "number" ? ctx.options.coverWaitMs : 1200;
      const pollIntervalMs =
        ctx.options && typeof ctx.options.pollIntervalMs === "number" ? ctx.options.pollIntervalMs : 40;
      const polled = await waitForDeepElement(ctx.doc, finder, { timeoutMs: coverWaitMs, pollIntervalMs });
      if (polled) {
        assignFileToInput(polled, ctx.posterFile, ctx.win);
        ctx.posterInjected = true;
        if (ctx.expectCoverCropModal) {
          await tryConfirmCoverCropModal(ctx);
        }
      }
    }
  }

  async function finalizeByMode(ctx, videoInput, submitLabels, meta) {
    // 表单挂载完成后如封面仍未注入，执行一次短轮询兜底查找封面 input
    await tryEnsureCoverInjected(ctx, videoInput);

    const { doc, win, mode, scheduledPublishAt, options } = ctx;
    const scheduleResult = meta && meta.scheduleResult ? meta.scheduleResult : null;
    const isExtendedPlatform = Boolean(ctx.target && EXTENDED_PLATFORM_SET.has(ctx.target.platform));

    if (mode !== "auto_submit") {
      // 铁律：prefill_review 模式（含定时发布）严禁查找或点击最终发布按钮，也严禁代勾原创/AIGC 声明！
      let baseNote;
      if (scheduledPublishAt && scheduleResult && !scheduleResult.verified) {
        baseNote = isExtendedPlatform ? EXTENDED_SCHEDULE_FALLBACK_NOTE : SCHEDULE_VERIFY_FAILED_NOTE;
      } else {
        baseNote = isExtendedPlatform ? EXTENDED_PREFILLED_REVIEW_NOTE : PREFILLED_REVIEW_NOTE;
      }
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(baseNote, ctx),
      };
    }

    // F26：请求了自定义封面但未成功注入（或封面裁剪弹窗未能自动确认）时，auto_submit 安全降级为 prefilled
    if ((ctx.posterExpected && !ctx.posterInjected) || ctx.coverCropPending) {
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(COVER_REQUIRED_FAILED_NOTE, ctx),
      };
    }

    // F10：检测到显式上传/处理失败提示时，立即中止自动提交
    if (hasUploadFailureSignal(doc, win)) {
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(UPLOAD_FAILED_NOTE, ctx),
      };
    }

    // P0-2 Fail-Closed：请求了定时发布但定时未能设置并回读核验通过，绝对禁止点击发布！
    if (scheduledPublishAt && (!scheduleResult || !scheduleResult.verified)) {
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(SCHEDULE_VERIFY_FAILED_NOTE, ctx),
      };
    }

    const submitTimeoutMs =
      options && typeof options.submitReadyTimeoutMs === "number" ? options.submitReadyTimeoutMs : 45000;
    const pollIntervalMs =
      options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    let uploadFailed = false;
    const readyButton = await waitForDeepElement(
      doc,
      () => {
        if (hasUploadFailureSignal(doc, win)) {
          uploadFailed = true;
          return "__UPLOAD_FAILED__";
        }
        if (hasActiveUploadIndicator(doc, win)) return null;
        if (!hasUploadReadySignal(doc, videoInput, win)) return null;
        const btn = findPrimarySubmitButton(doc, submitLabels, win);
        if (!btn || isButtonDisabled(btn)) return null;
        return btn;
      },
      { timeoutMs: submitTimeoutMs, pollIntervalMs },
    );

    if (uploadFailed || readyButton === "__UPLOAD_FAILED__" || hasUploadFailureSignal(doc, win)) {
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(UPLOAD_FAILED_NOTE, ctx),
      };
    }

    if (!readyButton) {
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(SUBMIT_TIMEOUT_FALLBACK_NOTE, ctx),
      };
    }

    // P1-2：点击发布前必须向后台持久化 submitAttemptedAt，防止页面刷新或后台重启后重复发布
    if (typeof ctx.onBeforeSubmit === "function") {
      const lock = await ctx.onBeforeSubmit();
      if (lock && lock.allowed === false) {
        return {
          status: "prefilled",
          note: decorateNoteWithCoverStatus(lock.reason || DUPLICATE_SUBMIT_GUARD_NOTE, ctx),
        };
      }
    }

    // F01 + F11 + R2-05：获取提交锁后与 click() 之间严禁插入任何 await！同步重新核验定时状态、上传状态、自定义点击前 DOM 门控与按钮可见可用性
    const verifyBeforeClick =
      (meta && typeof meta.verifyBeforeClick === "function" && meta.verifyBeforeClick)
      || (typeof ctx.verifyBeforeClick === "function" && ctx.verifyBeforeClick)
      || null;
    if (verifyBeforeClick) {
      const syncCheck = verifyBeforeClick();
      if (syncCheck && syncCheck.ok === false) {
        return {
          status: "prefilled",
          note: decorateNoteWithCoverStatus(
            syncCheck.note || "提交锁确认后同步复核未通过，已安全中止自动点击发布并停在预填页。",
            ctx,
          ),
        };
      }
    }

    if (scheduledPublishAt) {
      const finalScheduleCheck = verifyScheduleStateNow(doc, scheduledPublishAt, { strictSelectors: true });
      if (!finalScheduleCheck.verified) {
        return {
          status: "prefilled",
          note: decorateNoteWithCoverStatus(
            finalScheduleCheck.reason ? `${SCHEDULE_VERIFY_FAILED_NOTE}（${finalScheduleCheck.reason}）` : SCHEDULE_VERIFY_FAILED_NOTE,
            ctx,
          ),
        };
      }
    }

    if (hasUploadFailureSignal(doc, win)) {
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(UPLOAD_FAILED_NOTE, ctx),
      };
    }

    const finalButton = findPrimarySubmitButton(doc, submitLabels, win);
    if (!finalButton || !finalButton.isConnected || isElementHidden(finalButton, win) || isButtonDisabled(finalButton)) {
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(SUBMIT_TIMEOUT_FALLBACK_NOTE, ctx),
      };
    }

    const initialUrl = win && win.location ? win.location.href : "";
    finalButton.click();

    // F11 + P1-4：点击发布后观测页面跳转 / 成功提示 / 按钮禁用或卸载，只有真实观测到过渡信号才返回 submitted
    const postSubmitWaitMs =
      options && typeof options.postSubmitWaitMs === "number" ? options.postSubmitWaitMs : 1500;
    let sawTransition = hasPostSubmitTransitionSignal(doc, win, initialUrl, finalButton);
    if (!sawTransition && postSubmitWaitMs > 0) {
      const deadline = Date.now() + postSubmitWaitMs;
      while (Date.now() < deadline) {
        await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
        if (hasPostSubmitTransitionSignal(doc, win, initialUrl, finalButton)) {
          sawTransition = true;
          break;
        }
      }
    }

    if (!sawTransition) {
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(POST_SUBMIT_UNCONFIRMED_NOTE, ctx),
      };
    }

    return {
      status: "submitted",
      note: decorateNoteWithCoverStatus(AUTO_SUBMITTED_NOTE, ctx),
    };
  }

  // —— 五大平台具体 DOM 适配器 ——

  async function ensureUploadAndInjectMedia(ctx) {
    const { doc, win, videoFile, posterFile, options } = ctx;
    if (hasExplicitLoginGateWithoutUpload(doc, win)) {
      return { ok: false, result: { status: "failed", note: LOGIN_REQUIRED_NOTE } };
    }

    const uploadInputTimeoutMs =
      options && typeof options.uploadInputTimeoutMs === "number" ? options.uploadInputTimeoutMs : 10000;
    const pollIntervalMs =
      options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    const videoInput = await waitForDeepElement(
      doc,
      () => findVideoFileInput(doc),
      { timeoutMs: uploadInputTimeoutMs, pollIntervalMs },
    );

    if (!videoInput || (win && win.location && isLikelyLoginUrl(win.location.href))) {
      return { ok: false, result: { status: "failed", note: LOGIN_REQUIRED_NOTE } };
    }

    assignFileToInput(videoInput, videoFile, win);

    if (posterFile) {
      const posterInput = findPosterFileInput(doc, videoInput);
      if (posterInput) {
        assignFileToInput(posterInput, posterFile, win);
        ctx.posterInjected = true;
      }
    }

    return { ok: true, videoInput };
  }

  /** 1. 抖音创作者服务平台（creator.douyin.com） */
  async function adaptDouyin(ctx) {
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const mediaStep = await ensureUploadAndInjectMedia(ctx);
    if (!mediaStep.ok) return mediaStep.result;

    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    const titleHigh = [
      '[data-testid="douyin-title-input"]',
      'input[placeholder*="作品标题"]',
      'input[placeholder*="填写作品标题"]',
      '.semi-input[placeholder*="标题"]',
    ];
    const titleFallback = ['input[placeholder*="标题"]'];

    const editorHigh = [
      '[data-testid="douyin-desc-editor"]',
      '.zone-container[contenteditable="true"]',
      '[contenteditable="true"][data-placeholder*="作品简介"]',
      '[contenteditable="true"][data-placeholder*="描述"]',
      '[contenteditable="true"][placeholder*="作品"]',
      'textarea[placeholder*="作品简介"]',
      'textarea[placeholder*="描述"]',
    ];
    const editorFallback = ['[contenteditable="true"]', 'textarea'];

    const titleMatch = await waitForScopedField(doc, titleHigh, titleFallback, isAutoSubmit, {
      timeoutMs: fieldTimeoutMs,
      pollIntervalMs,
    });
    const descMatch = await waitForScopedField(doc, editorHigh, editorFallback, isAutoSubmit, {
      timeoutMs: fieldTimeoutMs,
      pollIntervalMs,
    });

    const titleInput = titleMatch.element;
    const descEditor = descMatch.element;

    if (isAutoSubmit && (!titleInput || !descEditor)) {
      await tryEnsureCoverInjected(ctx, mediaStep.videoInput);
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(STRICT_SELECTOR_DOWNGRADE_NOTE, ctx),
      };
    }
    if (!titleInput && !descEditor) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const title = sliceChars(String(target.title || "").trim(), PLATFORM_LIMITS.douyin.titleMax);
    const description = sliceChars(String(target.description || "").trim(), PLATFORM_LIMITS.douyin.descMax);
    const tags = sanitizeTagList(target.tags, PLATFORM_LIMITS.douyin.maxTags, PLATFORM_LIMITS.douyin.tagMax);

    if (titleInput && title) {
      setNativeControlValue(titleInput, title, win);
    }
    if (descEditor) {
      await fillDescriptionAndTags(descEditor, description, tags, doc, win, options);
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeByMode(ctx, mediaStep.videoInput, ["发布"], { scheduleResult });
  }

  /** 2. 微信视频号助手（channels.weixin.qq.com，含 wujie-app Shadow DOM 穿透） */
  function isOriginalDeclarationDialog(dialog) {
    if (!dialog) return false;
    const text = normalizeText(dialog.textContent);
    const ariaLabel = normalizeText(dialog.getAttribute?.("aria-label") || "");
    const combined = `${ariaLabel} ${text}`;
    // F12：严禁匹配含「删除 / 非原创 / 搬运」的弹窗，防止误点删除原创草稿确认
    if (combined.includes("删除") || combined.includes("非原创") || combined.includes("搬运")) {
      return false;
    }
    return (
      combined.includes("原创声明")
      || combined.includes("声明原创")
      || combined.includes("原创协议")
    );
  }

  function findActiveOriginalDeclarationDialog(doc, win) {
    const dialogs = queryDeepSelectorAll(doc, [
      '[data-testid="original-confirm-dialog"]',
      '[role="dialog"]',
      '.weui-desktop-dialog',
      '.original-proto-dialog',
    ]);
    for (let i = 0; i < dialogs.length; i++) {
      const dialog = dialogs[i];
      if (isElementHidden(dialog, win)) continue;
      if (isOriginalDeclarationDialog(dialog)) {
        return dialog;
      }
    }
    return null;
  }

  function hasBlockingUnrelatedDialog(doc, win) {
    const dialogs = queryDeepSelectorAll(doc, [
      '[role="dialog"]',
      '.weui-desktop-dialog',
      '.ant-modal',
      '.semi-modal',
      '.el-dialog',
    ]);
    for (let i = 0; i < dialogs.length; i++) {
      const dialog = dialogs[i];
      if (isElementHidden(dialog, win)) continue;
      if (!isOriginalDeclarationDialog(dialog)) {
        return true;
      }
    }
    return false;
  }

  async function applyWeixinOriginalDeclaration(doc, win, options, mode) {
    // P1-3：prefill_review 模式下绝不替用户勾选原创声明法律协议或自动确认原创弹窗
    if (mode !== "auto_submit") {
      return false;
    }

    const findOriginalCheckbox = () => {
      const direct = queryDeepSelector(doc, [
        '[data-testid="declare-original"]',
        '.declare-original-checkbox input[type="checkbox"]',
        'input[type="checkbox"][name*="original" i]',
      ]);
      if (direct) return direct;

      const labels = queryDeepSelectorAll(doc, 'label, .original-wrap, .declare-original-wrap, div');
      for (let i = 0; i < labels.length; i++) {
        const node = labels[i];
        if (node.closest && node.closest('[role="dialog"], .weui-desktop-dialog')) continue;
        const text = normalizeText(node.textContent);
        if (!text || text.length > 36) continue;
        if (text.includes("声明原创") || text === "原创") {
          const ctrl = findAssociatedControl(node, doc);
          if (ctrl) return ctrl;
        }
      }
      return null;
    };

    const checkbox = findOriginalCheckbox();
    if (!checkbox || isControlDisabled(checkbox)) return false;

    const alreadyChecked =
      checkbox.checked === true || checkbox.getAttribute?.("aria-checked") === "true";
    if (!alreadyChecked) {
      activateToggleElement(checkbox, win);
    }

    const modalTimeoutMs = options && typeof options.modalTimeoutMs === "number" ? options.modalTimeoutMs : 400;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 30;
    const dialog = await waitForDeepElement(
      doc,
      () => findActiveOriginalDeclarationDialog(doc, win),
      { timeoutMs: modalTimeoutMs, pollIntervalMs },
    );

    if (dialog) {
      // 仅在已确认属于「原创声明」的弹窗容器内部查找勾选框与确认按钮，绝不执行全文档搜索
      const agreeBox = dialog.querySelector('input[type="checkbox"], [role="checkbox"]');
      if (agreeBox) {
        if (!activateToggleElement(agreeBox, win)) {
          return false;
        }
      }
      const buttons = dialog.querySelectorAll('button, [role="button"]');
      const confirmTexts = ["声明原创", "同意并声明", "确定", "确认"];
      let clickedConfirm = false;
      for (let i = 0; i < buttons.length; i++) {
        const btn = buttons[i];
        if (isButtonDisabled(btn)) continue;
        const text = normalizeText(btn.textContent);
        if (confirmTexts.includes(text)) {
          btn.click();
          clickedConfirm = true;
          break;
        }
      }
      if (!clickedConfirm) {
        return false;
      }
    }

    return checkbox.checked === true || checkbox.getAttribute?.("aria-checked") === "true";
  }

  async function adaptWeixinChannels(ctx) {
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const mediaStep = await ensureUploadAndInjectMedia(ctx);
    if (!mediaStep.ok) return mediaStep.result;

    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    const shortTitleHigh = [
      '[data-testid="weixin-short-title"]',
      'input[placeholder*="概括视频主要内容"]',
      'input[placeholder*="短标题"]',
      '.post-short-title-wrap input',
    ];
    const shortTitleFallback = ['input[placeholder*="标题"]'];

    const descHigh = [
      '[data-testid="weixin-desc-editor"]',
      '.input-editor[contenteditable="true"]',
      '[contenteditable="true"][data-placeholder*="添加描述"]',
      '[contenteditable="true"][data-placeholder*="描述"]',
      'textarea[placeholder*="描述"]',
    ];
    const descFallback = ['[data-placeholder*="描述"]', '[contenteditable="true"]'];

    const titleMatch = await waitForScopedField(doc, shortTitleHigh, shortTitleFallback, isAutoSubmit, {
      timeoutMs: fieldTimeoutMs,
      pollIntervalMs,
    });
    const descMatch = await waitForScopedField(doc, descHigh, descFallback, isAutoSubmit, {
      timeoutMs: fieldTimeoutMs,
      pollIntervalMs,
    });

    const shortTitleInput = titleMatch.element;
    const descEditor = descMatch.element;

    if (isAutoSubmit && (!shortTitleInput || !descEditor)) {
      await tryEnsureCoverInjected(ctx, mediaStep.videoInput);
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(STRICT_SELECTOR_DOWNGRADE_NOTE, ctx),
      };
    }
    if (!shortTitleInput && !descEditor) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const shortTitle = sliceChars(
      String(target.title || "").trim(),
      PLATFORM_LIMITS.weixin_channels.titleMax,
    );
    const description = sliceChars(
      String(target.description || "").trim(),
      PLATFORM_LIMITS.weixin_channels.descMax,
    );
    const tags = sanitizeTagList(
      target.tags,
      PLATFORM_LIMITS.weixin_channels.maxTags,
      PLATFORM_LIMITS.weixin_channels.tagMax,
    );

    if (shortTitleInput && shortTitle) {
      setNativeControlValue(shortTitleInput, shortTitle, win);
    }
    if (descEditor) {
      await fillDescriptionAndTags(descEditor, description, tags, doc, win, options);
    }

    let originalOk = true;
    if (target.declareOriginal === true) {
      originalOk = await applyWeixinOriginalDeclaration(doc, win, options, mode);
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    // F12：auto_submit 下若要求原创声明但未能确认，或存在无关遮挡弹窗，则强制降级预填
    if (isAutoSubmit && ((target.declareOriginal === true && !originalOk) || hasBlockingUnrelatedDialog(doc, win))) {
      await tryEnsureCoverInjected(ctx, mediaStep.videoInput);
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(ORIGINAL_DECLARATION_FAILED_NOTE, ctx),
      };
    }

    return finalizeByMode(ctx, mediaStep.videoInput, ["发表", "发布"], { scheduleResult });
  }

  /** 3. 小红书创作者服务平台（creator.xiaohongshu.com） */
  async function adaptXiaohongshu(ctx) {
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const mediaStep = await ensureUploadAndInjectMedia(ctx);
    if (!mediaStep.ok) return mediaStep.result;

    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    const titleHigh = [
      '[data-testid="xhs-title-input"]',
      'input[placeholder*="填写标题"]',
      '.titleInput input',
      '.c-input_inner[placeholder*="标题"]',
    ];
    const titleFallback = ['input[placeholder*="标题"]'];

    const editorHigh = [
      '[data-testid="xhs-desc-editor"]',
      '.ql-editor[contenteditable="true"]',
      '.tiptap.ProseMirror[contenteditable="true"]',
      '#post-textarea',
      '[contenteditable="true"][data-placeholder*="正文"]',
      '[contenteditable="true"][placeholder*="正文"]',
      'textarea[placeholder*="正文"]',
      'textarea[placeholder*="描述"]',
    ];
    const editorFallback = ['[contenteditable="true"]'];

    const titleMatch = await waitForScopedField(doc, titleHigh, titleFallback, isAutoSubmit, {
      timeoutMs: fieldTimeoutMs,
      pollIntervalMs,
    });
    const descMatch = await waitForScopedField(doc, editorHigh, editorFallback, isAutoSubmit, {
      timeoutMs: fieldTimeoutMs,
      pollIntervalMs,
    });

    const titleInput = titleMatch.element;
    const descEditor = descMatch.element;

    if (isAutoSubmit && (!titleInput || !descEditor)) {
      await tryEnsureCoverInjected(ctx, mediaStep.videoInput);
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(STRICT_SELECTOR_DOWNGRADE_NOTE, ctx),
      };
    }
    if (!titleInput && !descEditor) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const title = sliceChars(String(target.title || "").trim(), PLATFORM_LIMITS.xiaohongshu.titleMax);
    const description = sliceChars(String(target.description || "").trim(), PLATFORM_LIMITS.xiaohongshu.descMax);
    const tags = sanitizeTagList(target.tags, PLATFORM_LIMITS.xiaohongshu.maxTags, PLATFORM_LIMITS.xiaohongshu.tagMax);

    if (titleInput && title) {
      setNativeControlValue(titleInput, title, win);
    }
    if (descEditor) {
      await fillDescriptionAndTags(descEditor, description, tags, doc, win, options);
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeByMode(ctx, mediaStep.videoInput, ["发布"], { scheduleResult });
  }

  /** 4. 哔哩哔哩创作中心（member.bilibili.com） */
  function isLikelySearchInput(el) {
    if (!el) return false;
    const type = String(el.getAttribute?.("type") || el.type || "").toLowerCase();
    if (type === "search") return true;
    const placeholder = String(el.getAttribute?.("placeholder") || "").toLowerCase();
    const ariaLabel = String(el.getAttribute?.("aria-label") || "").toLowerCase();
    const nameAttr = String(el.getAttribute?.("name") || "").toLowerCase();
    const cls = String(el.className || "").toLowerCase();
    if (
      placeholder.includes("搜索")
      || ariaLabel.includes("搜索")
      || nameAttr.includes("search")
      || nameAttr === "keyword"
      || cls.includes("search")
    ) {
      return true;
    }
    if (
      typeof el.closest === "function"
      && el.closest('header, nav, [role="search"], .nav-search-box, .header-search, [class*="search-bar"]')
    ) {
      return true;
    }
    return false;
  }

  function findBilibiliTitleInput(doc, isAutoSubmit) {
    const titleHigh = [
      '[data-testid="bili-title-input"]',
      'input[placeholder*="标题"][maxlength="80"]',
      'input[placeholder*="请输入稿件标题"]',
      'input[maxlength="80"]',
    ];
    const titleFallback = ['input[placeholder*="标题"]'];
    const selectors = isAutoSubmit ? titleHigh : [...titleHigh, ...titleFallback];
    const candidates = queryDeepSelectorAll(doc, selectors);
    for (let i = 0; i < candidates.length; i++) {
      if (!isLikelySearchInput(candidates[i])) {
        return candidates[i];
      }
    }
    return null;
  }

  function applyBilibiliCopyright(doc, win, declareOriginal) {
    const wantOriginal = declareOriginal !== false;
    const directSelectors = wantOriginal
      ? ['[data-testid="bili-copyright-original"]', 'input[type="radio"][value="1"]', 'input[type="radio"][value="original"]']
      : ['[data-testid="bili-copyright-repost"]', 'input[type="radio"][value="2"]', 'input[type="radio"][value="repost"]'];

    let ctrl = queryDeepSelector(doc, directSelectors);
    if (!ctrl) {
      const keyword = wantOriginal ? "自制" : "转载";
      const candidates = queryDeepSelectorAll(doc, 'label, [role="radio"], .check-radio-v2-container');
      for (let i = 0; i < candidates.length; i++) {
        const el = candidates[i];
        const text = normalizeText(el.textContent);
        if (text === keyword || text.startsWith(keyword)) {
          ctrl = findAssociatedControl(el, doc) || el;
          break;
        }
      }
    }
    if (!ctrl || isControlDisabled(ctrl)) return false;
    activateToggleElement(ctrl, win);
    return isToggleEnabled(ctrl);
  }

  function clickBilibiliDirectTidOption(doc, tidStr) {
    const optionEl = queryDeepSelector(doc, [
      `[data-tid="${tidStr}"]`,
      `[data-testid="bili-tid-${tidStr}"]`,
    ]);
    if (!optionEl) return null;
    if (isControlDisabled(optionEl)) return false;
    if (typeof optionEl.click === "function") {
      optionEl.click();
    }
    // 若页面使用选中标记（aria-selected / data-selected / active），核验目标节点确实被选中而非停留在其他分区
    const allTidOptions = queryDeepSelectorAll(doc, '[data-tid], [data-testid^="bili-tid-"]');
    const hasSelectionMarker = (el) =>
      el.getAttribute?.("aria-selected") === "true"
      || el.getAttribute?.("aria-checked") === "true"
      || el.getAttribute?.("data-selected") === "true"
      || hasExactClassToken(el, TOGGLE_ACTIVE_CLASS_TOKENS);
    const anyMarked = allTidOptions.some(hasSelectionMarker);
    if (anyMarked && !hasSelectionMarker(optionEl)) {
      return false;
    }
    return true;
  }

  async function applyBilibiliCategoryIfPresent(doc, win, bilibiliTid, options) {
    if (typeof bilibiliTid !== "number" || bilibiliTid < 1) return true;
    const tidStr = String(bilibiliTid);
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 30;

    // 1. 直接匹配带 data-tid 属性的节点
    const directHit = clickBilibiliDirectTidOption(doc, tidStr);
    if (directHit !== null) {
      return directHit;
    }

    // 2. 原生 <select name="tid"> 节点
    const selectEl = queryDeepSelector(doc, ['select[name="tid"]', '[data-testid="bili-tid-select"]']);
    if (selectEl) {
      if (isControlDisabled(selectEl)) return false;
      const selectOpts = selectEl.options ? Array.from(selectEl.options) : [];
      const hasMatchingOption = selectOpts.length === 0 || selectOpts.some((opt) => String(opt.value) === tidStr && !opt.disabled);
      if (!hasMatchingOption) return false;
      setNativeControlValue(selectEl, tidStr, win);
      return String(selectEl.value || "") === tidStr;
    }

    // 3. 现版 B站两级浮层 Cascader（点击分区框 -> 一级主分区 -> 二级可投稿叶子分区）
    const cascaderSpec = BILIBILI_TID_CASCADER_MAP[bilibiliTid];
    if (!cascaderSpec) return false;

    const trigger = queryDeepSelector(doc, [
      '[data-testid="bili-category-trigger"]',
      '.video-type-select .select-controller',
      '.video-type-select',
      '.type-select-box',
      '.bcc-select-input',
      '[class*="category-select"]',
      '[class*="type-select"]',
    ]);
    if (trigger && !isControlDisabled(trigger) && !isElementHidden(trigger, win)) {
      if (typeof trigger.click === "function") {
        trigger.click();
      }
      await sleep(Math.min(pollIntervalMs, 25));
    }

    // 打开浮层后若浮层内渲染了 data-tid 节点，优先精准点击
    const popupDirectHit = clickBilibiliDirectTidOption(doc, tidStr);
    if (popupDirectHit !== null) {
      return popupDirectHit;
    }

    const cascaderCandidateSelectors = [
      '[data-testid="bili-cascader-l1"] li',
      '[data-testid="bili-cascader-l1"] [role="option"]',
      '.drop-cascader-pre-item',
      '.cascader-menu li',
      '[class*="cascader"] li',
      '[class*="cascader"] [class*="item"]',
      '[role="menuitem"]',
      '[role="option"]',
    ];
    const l1Nodes = queryDeepSelectorAll(doc, cascaderCandidateSelectors);
    let clickedPrimary = null;
    for (let i = 0; i < l1Nodes.length; i++) {
      const node = l1Nodes[i];
      if (isElementHidden(node, win) || isControlDisabled(node)) continue;
      const mainTitleEl = node.querySelector && node.querySelector('.item-main, .pre-item-content, .title, span');
      const primaryText = normalizeText(mainTitleEl ? mainTitleEl.textContent : node.textContent);
      const fullText = normalizeText(node.textContent);
      if (
        primaryText === cascaderSpec.primary
        || fullText === cascaderSpec.primary
        || (fullText.startsWith(cascaderSpec.primary) && fullText.length <= cascaderSpec.primary.length + 6)
      ) {
        clickedPrimary = node;
        node.dispatchEvent(makeEvent(win, "mouseenter"));
        if (typeof node.click === "function") {
          node.click();
        }
        break;
      }
    }
    if (!clickedPrimary) {
      return false;
    }

    await sleep(Math.min(pollIntervalMs, 25));

    const popupDirectAfterL1 = clickBilibiliDirectTidOption(doc, tidStr);
    if (popupDirectAfterL1 !== null) {
      return popupDirectAfterL1;
    }

    const l2CandidateSelectors = [
      '[data-testid="bili-cascader-l2"] li',
      '[data-testid="bili-cascader-l2"] [role="option"]',
      '.drop-cascader-list-item',
      '.cascader-sub-menu li',
      '[class*="cascader"] li',
      '[class*="cascader"] [class*="item"]',
      '[role="menuitem"]',
      '[role="option"]',
    ];
    const l2Nodes = queryDeepSelectorAll(doc, l2CandidateSelectors);
    for (let c = 0; c < cascaderSpec.leafCandidates.length; c++) {
      const leaf = normalizeText(cascaderSpec.leafCandidates[c]);
      for (let i = 0; i < l2Nodes.length; i++) {
        const node = l2Nodes[i];
        if (node === clickedPrimary || isElementHidden(node, win) || isControlDisabled(node)) continue;
        const leafMainEl = node.querySelector && node.querySelector('.item-main, .list-item-title, .title, p, span');
        const leafMainText = normalizeText(leafMainEl ? leafMainEl.textContent : "");
        const fullText = normalizeText(node.textContent);
        if (leafMainText === leaf || fullText === leaf || fullText.startsWith(leaf)) {
          if (typeof node.click === "function") {
            node.click();
          }
          return true;
        }
      }
    }
    return false;
  }

  async function adaptBilibili(ctx) {
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const mediaStep = await ensureUploadAndInjectMedia(ctx);
    if (!mediaStep.ok) return mediaStep.result;

    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;
    const tagSettleMs = options && typeof options.tagSettleMs === "number" ? options.tagSettleMs : 80;

    const tagHigh = [
      '[data-testid="bili-tag-input"]',
      'input[placeholder*="按回车键Enter创建标签"]',
      '.tag-input-wrp input',
      'input[placeholder*="标签"]',
    ];
    const tagFallback = ['input[placeholder*="回车"]'];

    const descHigh = [
      '[data-testid="bili-desc-input"]',
      'textarea[placeholder*="填写更全面的相关信息"]',
      'textarea[placeholder*="简介"]',
      '.archive-info-editor [contenteditable="true"]',
      '[contenteditable="true"][placeholder*="简介"]',
    ];
    const descFallback = ['textarea'];

    const titleInput = await waitForDeepElement(
      doc,
      () => findBilibiliTitleInput(doc, isAutoSubmit),
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
    );

    const descInput = queryDeepSelector(doc, isAutoSubmit ? descHigh : [...descHigh, ...descFallback]);
    if (isAutoSubmit && (!titleInput || !descInput)) {
      await tryEnsureCoverInjected(ctx, mediaStep.videoInput);
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(STRICT_SELECTOR_DOWNGRADE_NOTE, ctx),
      };
    }
    if (!titleInput) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const copyrightOk = applyBilibiliCopyright(doc, win, target.declareOriginal);
    const categoryOk = await applyBilibiliCategoryIfPresent(doc, win, target.bilibiliTid, options);

    const title = sliceChars(String(target.title || "").trim(), PLATFORM_LIMITS.bilibili.titleMax);
    const description = sliceChars(String(target.description || "").trim(), PLATFORM_LIMITS.bilibili.descMax);
    const tags = sanitizeTagList(target.tags, PLATFORM_LIMITS.bilibili.maxTags, PLATFORM_LIMITS.bilibili.tagMax);

    if (title) {
      setNativeControlValue(titleInput, title, win);
    }

    const tagInput = queryDeepSelector(doc, isAutoSubmit ? tagHigh : [...tagHigh, ...tagFallback]);
    if (tagInput && tags.length > 0) {
      for (let i = 0; i < tags.length; i++) {
        setNativeControlValue(tagInput, tags[i], win);
        dispatchEnterKey(tagInput, win);
        // 等待 Vue/React 异步状态批处理消费回车事件后，若仍残留当前标签值再清空
        if (tagSettleMs > 0) {
          await sleep(tagSettleMs);
        }
        if (tagInput.value === tags[i]) {
          setNativeControlValue(tagInput, "", win);
        }
      }
    }

    if (descInput && description) {
      const descTag = String(descInput.tagName || "").toUpperCase();
      if (descTag === "TEXTAREA" || descTag === "INPUT") {
        setNativeControlValue(descInput, description, win);
      } else {
        await fillDescriptionAndTags(descInput, description, [], doc, win, options);
      }
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    // F13：auto_submit 下若版权或目标叶子分区未能可靠生效，严禁自动点击投稿
    if (isAutoSubmit && (!copyrightOk || !categoryOk)) {
      await tryEnsureCoverInjected(ctx, mediaStep.videoInput);
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(BILIBILI_METADATA_FAILED_NOTE, ctx),
      };
    }

    // P0-2：B站设了定时发布时只允许匹配「定时投稿 / 定时发布」，绝不点击「立即投稿」！
    const submitLabels = scheduledPublishAt ? ["定时投稿", "定时发布"] : ["立即投稿"];
    return finalizeByMode(ctx, mediaStep.videoInput, submitLabels, { scheduleResult });
  }

  /** 5. 快手创作者服务平台（cp.kuaishou.com） */
  async function adaptKuaishou(ctx) {
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const mediaStep = await ensureUploadAndInjectMedia(ctx);
    if (!mediaStep.ok) return mediaStep.result;

    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    const editorHigh = [
      '[data-testid="kuaishou-desc-editor"]',
      '#work-description-edit',
      '[contenteditable="true"][placeholder*="描述"]',
      '[contenteditable="true"][data-placeholder*="描述"]',
      '[contenteditable="true"][placeholder*="话题"]',
      'textarea[placeholder*="描述"]',
      'textarea[placeholder*="作品"]',
    ];
    const editorFallback = ['[contenteditable="true"]', 'textarea'];

    const descMatch = await waitForScopedField(doc, editorHigh, editorFallback, isAutoSubmit, {
      timeoutMs: fieldTimeoutMs,
      pollIntervalMs,
    });
    const descEditor = descMatch.element;

    if (isAutoSubmit && !descEditor) {
      await tryEnsureCoverInjected(ctx, mediaStep.videoInput);
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(STRICT_SELECTOR_DOWNGRADE_NOTE, ctx),
      };
    }
    if (!descEditor) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const title = sliceChars(String(target.title || "").trim(), PLATFORM_LIMITS.kuaishou.titleMax);
    const rawDesc = String(target.description || "").trim();
    const tags = sanitizeTagList(target.tags, PLATFORM_LIMITS.kuaishou.maxTags, PLATFORM_LIMITS.kuaishou.tagMax);

    const optionalTitleInput = queryDeepSelector(doc, [
      '[data-testid="kuaishou-title-input"]',
      'input[placeholder*="标题"]',
    ]);
    let separateTitleFilled = false;
    if (optionalTitleInput && title) {
      setNativeControlValue(optionalTitleInput, title, win);
      separateTitleFilled = String(optionalTitleInput.value || "").trim().length > 0;
    }

    // F27：存在独立标题框并已填写时，不再将标题重复拼入描述正文，避免截断末尾正文
    const descBody = sliceChars(
      separateTitleFilled ? rawDesc : [title, rawDesc].filter(Boolean).join("\n"),
      PLATFORM_LIMITS.kuaishou.descMax,
    );
    await fillDescriptionAndTags(descEditor, descBody, tags, doc, win, options);

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeByMode(ctx, mediaStep.videoInput, ["发布"], { scheduleResult });
  }

  // —— 视频宽高比探测（MP4 tkhd + 图片头 + DOM + 元数据）与新增 7 大创作者后台适配器 ——

  function readAsciiFourCC(bytes, offset) {
    return String.fromCharCode(
      bytes[offset],
      bytes[offset + 1],
      bytes[offset + 2],
      bytes[offset + 3],
    );
  }

  /**
   * 轻量解析 ISO BMFF / MP4 字节流中的视频轨 tkhd 宽高（含 90°/270° 旋转矩阵修正），
   * 无需浏览器解码器即可在 MV3 与 Node/JSDOM 中 100% 确定性提取真实视频横竖画幅。
   */
  function parseMp4DimensionsFromBytes(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength < 32) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const containerTypes = new Set(["moov", "trak", "mdia", "minf", "stbl"]);

    function scanRange(start, end, depth) {
      if (depth > 6) return null;
      let pos = start;
      while (pos + 8 <= end) {
        const size32 = view.getUint32(pos, false);
        const type = readAsciiFourCC(bytes, pos + 4);
        let headerLen = 8;
        let boxSize = size32;
        if (size32 === 1) {
          if (pos + 16 > end) break;
          const hi = view.getUint32(pos + 8, false);
          const lo = view.getUint32(pos + 12, false);
          boxSize = hi * 0x100000000 + lo;
          headerLen = 16;
        } else if (size32 === 0) {
          boxSize = end - pos;
        }
        if (!Number.isFinite(boxSize) || boxSize < headerLen) break;
        const boxEnd = Math.min(end, pos + boxSize);

        if (type === "tkhd") {
          const payloadStart = pos + headerLen;
          if (payloadStart + 84 <= boxEnd) {
            const version = bytes[payloadStart];
            const matrixOffset = version === 1 ? payloadStart + 52 : payloadStart + 40;
            const widthOffset = version === 1 ? payloadStart + 88 : payloadStart + 76;
            const heightOffset = version === 1 ? payloadStart + 92 : payloadStart + 80;
            if (heightOffset + 4 <= boxEnd) {
              let w = Math.round(view.getUint32(widthOffset, false) / 65536);
              let h = Math.round(view.getUint32(heightOffset, false) / 65536);
              if (w > 0 && h > 0) {
                const a = view.getInt32(matrixOffset, false);
                const b = view.getInt32(matrixOffset + 4, false);
                const c = view.getInt32(matrixOffset + 12, false);
                const d = view.getInt32(matrixOffset + 16, false);
                if (a === 0 && d === 0 && (b !== 0 || c !== 0)) {
                  const tmp = w;
                  w = h;
                  h = tmp;
                }
                return { width: w, height: h };
              }
            }
          }
        } else if (containerTypes.has(type)) {
          const nested = scanRange(pos + headerLen, boxEnd, depth + 1);
          if (nested) return nested;
        }

        if (pos + boxSize <= pos) break;
        pos += boxSize;
      }
      return null;
    }

    return scanRange(0, bytes.byteLength, 0);
  }

  /** 解析 PNG / JPEG / WebP 封面头宽高，作为无 MP4 头测试样本下的辅助画幅信号。 */
  function parseImageDimensionsFromBytes(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength < 24) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // PNG: \x89PNG\r\n\x1a\n + len(4) + IHDR(4) + width(4) + height(4)
    if (
      bytes[0] === 0x89
      && bytes[1] === 0x50
      && bytes[2] === 0x4e
      && bytes[3] === 0x47
      && readAsciiFourCC(bytes, 12) === "IHDR"
    ) {
      const width = view.getUint32(16, false);
      const height = view.getUint32(20, false);
      if (width > 0 && height > 0) return { width, height };
    }
    // JPEG SOF0/SOF1/SOF2
    if (bytes[0] === 0xff && bytes[1] === 0xd8) {
      let pos = 2;
      while (pos + 9 < bytes.byteLength) {
        if (bytes[pos] !== 0xff) {
          pos += 1;
          continue;
        }
        const marker = bytes[pos + 1];
        if (marker === 0xff) {
          pos += 1;
          continue;
        }
        if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
          const height = view.getUint16(pos + 5, false);
          const width = view.getUint16(pos + 7, false);
          if (width > 0 && height > 0) return { width, height };
          break;
        }
        if (marker === 0xd9 || marker === 0xda) break;
        const segLen = view.getUint16(pos + 2, false);
        if (segLen < 2) break;
        pos += 2 + segLen;
      }
    }
    return null;
  }

  async function readBlobSliceUint8(blobLike, start, end) {
    if (!blobLike) return null;
    try {
      const part = typeof blobLike.slice === "function" ? blobLike.slice(start, end) : blobLike;
      if (part && typeof part.arrayBuffer === "function") {
        const ab = await part.arrayBuffer();
        return new Uint8Array(ab);
      }
    } catch (_err) {
      // File/Blob 在极端模拟环境下无法读取切片时安全跳过，继续后续探测源
    }
    return null;
  }

  async function detectVideoDimensions(ctx) {
    const candidates = [
      ctx && ctx.options ? { w: ctx.options.videoWidth, h: ctx.options.videoHeight } : null,
      ctx && ctx.target ? { w: ctx.target.videoWidth, h: ctx.target.videoHeight } : null,
      ctx && ctx.target ? { w: ctx.target.width, h: ctx.target.height } : null,
      ctx && ctx.videoFile ? { w: ctx.videoFile.videoWidth, h: ctx.videoFile.videoHeight } : null,
      ctx && ctx.videoFile ? { w: ctx.videoFile.width, h: ctx.videoFile.height } : null,
    ];
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      if (c && typeof c.w === "number" && c.w > 0 && typeof c.h === "number" && c.h > 0) {
        return {
          width: c.w,
          height: c.h,
          orientation: c.w >= c.h ? "landscape" : "portrait",
        };
      }
    }

    // 读取 MP4 头部（前 1 MiB）与尾部（末 1 MiB，兼容 moov 后置封装）解析 tkhd
    const PROBE_BYTES = 1024 * 1024;
    if (ctx && ctx.videoFile && typeof ctx.videoFile.size === "number" && ctx.videoFile.size >= 32) {
      const headBytes = await readBlobSliceUint8(ctx.videoFile, 0, Math.min(ctx.videoFile.size, PROBE_BYTES));
      const headDim = headBytes ? parseMp4DimensionsFromBytes(headBytes) : null;
      if (headDim) {
        return {
          width: headDim.width,
          height: headDim.height,
          orientation: headDim.width >= headDim.height ? "landscape" : "portrait",
        };
      }
      if (ctx.videoFile.size > PROBE_BYTES) {
        const tailBytes = await readBlobSliceUint8(
          ctx.videoFile,
          Math.max(0, ctx.videoFile.size - PROBE_BYTES),
          ctx.videoFile.size,
        );
        const tailDim = tailBytes ? parseMp4DimensionsFromBytes(tailBytes) : null;
        if (tailDim) {
          return {
            width: tailDim.width,
            height: tailDim.height,
            orientation: tailDim.width >= tailDim.height ? "landscape" : "portrait",
          };
        }
      }
    }

    // 检查页面上已渲染的 <video> 预览元素或显式画幅数据属性
    if (ctx && ctx.doc) {
      const videoEl = queryDeepSelector(ctx.doc, ["video", "[data-video-width][data-video-height]"]);
      if (videoEl) {
        const vw = Number(videoEl.videoWidth || videoEl.getAttribute?.("data-video-width") || 0);
        const vh = Number(videoEl.videoHeight || videoEl.getAttribute?.("data-video-height") || 0);
        if (Number.isFinite(vw) && vw > 0 && Number.isFinite(vh) && vh > 0) {
          return {
            width: vw,
            height: vh,
            orientation: vw >= vh ? "landscape" : "portrait",
          };
        }
      }
    }

    // 尝试从随附封面图片头部提取宽高
    if (ctx && ctx.posterFile) {
      const pWidth = Number(ctx.posterFile.width || 0);
      const pHeight = Number(ctx.posterFile.height || 0);
      if (pWidth > 0 && pHeight > 0) {
        return {
          width: pWidth,
          height: pHeight,
          orientation: pWidth >= pHeight ? "landscape" : "portrait",
        };
      }
      const posterHead = await readBlobSliceUint8(ctx.posterFile, 0, 65536);
      const posterDim = posterHead ? parseImageDimensionsFromBytes(posterHead) : null;
      if (posterDim) {
        return {
          width: posterDim.width,
          height: posterDim.height,
          orientation: posterDim.width >= posterDim.height ? "landscape" : "portrait",
        };
      }
    }

    // 文件名尺寸提示（如 1080x1920 / 9x16 / portrait vs 1920x1080 / 16x9 / landscape）
    const rawName = String((ctx && ctx.videoFile && ctx.videoFile.name) || "").toLowerCase();
    const dimMatch = rawName.match(/(\d{3,4})[x×](\d{3,4})/);
    if (dimMatch) {
      const nw = Number(dimMatch[1]);
      const nh = Number(dimMatch[2]);
      if (nw > 0 && nh > 0) {
        return {
          width: nw,
          height: nh,
          orientation: nw >= nh ? "landscape" : "portrait",
        };
      }
    }
    if (/(?:^|[-_.\s])(?:portrait|vertical|9x16|9-16|3x4|3-4)(?:$|[-_.\s])/.test(rawName)) {
      return { width: 1080, height: 1920, orientation: "portrait" };
    }
    if (/(?:^|[-_.\s])(?:landscape|horizontal|16x9|16-9|4x3)(?:$|[-_.\s])/.test(rawName)) {
      return { width: 1920, height: 1080, orientation: "landscape" };
    }

    return { width: null, height: null, orientation: "unknown" };
  }

  /**
   * 优先选择父容器可见的控件，兼容 0×0 隐藏 <input type="file">，同时避免误命中多 Tab 页面中已隐藏面板内的旧控件。
   */
  function findActivePanelVideoFileInput(doc, win) {
    const inputs = queryDeepSelectorAll(doc, 'input[type="file"]');
    if (inputs.length === 0) return null;

    const isAcceptExplicitlyNonVideo = (rawAccept) => {
      const accept = String(rawAccept || "").trim().toLowerCase();
      if (!accept) return false;
      const tokens = accept.split(",").map((t) => t.trim()).filter(Boolean);
      if (tokens.length === 0) return false;
      const videoLike = (tok) =>
        tok === "*/*"
        || tok.startsWith("video/")
        || tok === "video"
        || /\.(?:mp4|mov|mkv|webm|flv|avi|m4v)$/.test(tok);
      return !tokens.some(videoLike);
    };

    const isAncestorVisible = (input) => !input.parentElement || !isElementHidden(input.parentElement, win);
    const ordered = [
      ...inputs.filter(isAncestorVisible),
      ...inputs.filter((el) => !isAncestorVisible(el)),
    ];

    for (let i = 0; i < ordered.length; i++) {
      const accept = String(ordered[i].getAttribute("accept") || "").toLowerCase();
      if (
        accept.includes("video")
        || accept.includes(".mp4")
        || accept.includes(".mov")
        || accept.includes(".mkv")
        || accept.includes(".webm")
      ) {
        return ordered[i];
      }
    }
    for (let i = 0; i < ordered.length; i++) {
      const accept = String(ordered[i].getAttribute("accept") || "").toLowerCase();
      if (!isAcceptExplicitlyNonVideo(accept)) {
        return ordered[i];
      }
    }
    return null;
  }

  function findActivePanelField(doc, win, selectors, filterFn) {
    const nodes = queryDeepSelectorAll(doc, selectors);
    let fallbackHidden = null;
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (typeof filterFn === "function" && !filterFn(node)) continue;
      if (!isElementHidden(node, win)) return node;
      if (!fallbackHidden) fallbackHidden = node;
    }
    return fallbackHidden;
  }

  async function waitForActiveScopedField(doc, win, highSelectors, fallbackSelectors, isAutoSubmit, waitOpts, filterFn) {
    const selectors = isAutoSubmit
      ? highSelectors
      : [...highSelectors, ...(fallbackSelectors || [])];
    const element = await waitForDeepElement(
      doc,
      () => findActivePanelField(doc, win, selectors, filterFn),
      waitOpts,
    );
    const strictHit = element
      ? findActivePanelField(doc, win, highSelectors, filterFn) === element
      : false;
    return { element, strictMatched: strictHit };
  }

  const FORMAL_SUBMIT_LABEL_SET = Object.freeze(
    new Set([
      "发布",
      "发表",
      "投稿",
      "提交",
      "发送",
      "发布作品",
      "发表作品",
      "立即发布",
      "立即发表",
      "立即投稿",
      "立即提交",
      "立即发行",
      "提交审核",
      "提交文档",
      "提交文章",
      "确认发布",
      "确认发表",
      "确认投稿",
      "确认提交",
      "确认上传",
      "预览并发布",
      "保存并发布",
      "保存并提交",
      "定时发布",
      "定时发表",
      "定时投稿",
    ]),
  );

  function isFormalSubmitControl(el) {
    if (!el) return false;
    const tag = String(el.tagName || "").toUpperCase();
    const role = String(el.getAttribute?.("role") || "").toLowerCase();
    const rawTypeAttr = el.hasAttribute?.("type") ? String(el.getAttribute("type") || "").toLowerCase() : "";
    if (rawTypeAttr === "submit") return true;
    if (tag === "INPUT" && String(el.type || "").toLowerCase() === "submit") return true;
    // HTML 规范：<form> 内未显式声明 type 的 <button> 默认即为 type="submit"
    if (tag === "BUTTON" && !rawTypeAttr && Boolean(el.closest && el.closest("form"))) {
      return true;
    }
    const text = normalizeText(el.textContent);
    if (text && FORMAL_SUBMIT_LABEL_SET.has(text)) {
      return true;
    }
    if (role !== "tab") {
      const attrSig = [
        el.getAttribute?.("data-testid") || "",
        el.id || "",
        el.getAttribute?.("name") || "",
        typeof el.className === "string" ? el.className : "",
      ].join(" ").toLowerCase();
      if (/(?:^|[-_\s])(?:submit|submit-btn|btn-submit|publish-btn|btn-publish|pub-btn|post-submit)(?:$|[-_\s])/.test(attrSig)) {
        return true;
      }
    }
    return false;
  }

  function isNavigationOrTabElement(el, pageHasMountedUploadInputs) {
    if (!el || isFormalSubmitControl(el)) return false;
    const tag = String(el.tagName || "").toUpperCase();
    const role = String(el.getAttribute?.("role") || "").toLowerCase();
    if (tag === "A" || role === "tab" || role === "menuitem") {
      return true;
    }
    if (
      el.matches?.(
        '.ant-tabs-tab, .next-tabs-tab, .semi-tabs-tab, .arco-tabs-header-title, .el-tabs__item, [class*="tab-item"], [class*="nav-item"], [class*="menu-item"], [class*="publish-entry"]',
      )
    ) {
      return true;
    }
    const inNavContainer = Boolean(
      el.closest?.(
        'nav, aside, [role="tablist"], [role="navigation"], [role="menubar"], .ant-tabs, .next-tabs, .semi-tabs, .arco-tabs, .el-tabs, [class*="sidebar"], [class*="sider"], [class*="creator-nav"], [class*="tabs-nav"], [class*="tab-bar"], [class*="nav-list"], [class*="menu-list"]',
      ),
    );
    if (inNavContainer) {
      return true;
    }
    // R2-04：当页面已存在上传控件（含 disabled 状态）或控件位于 <form> 表单内时，严禁点击普通按钮充当导航入口！
    if (pageHasMountedUploadInputs) {
      return false;
    }
    if (el.closest && el.closest("form")) {
      return false;
    }
    return true;
  }

  /**
   * 点击入口页签/链接或工具栏展开控件：
   * - R2-04：任何场景下严禁点击 button[type="submit"] 或匹配正式提交语义的按钮（如「发布作品」「立即发布」「提交审核」「确认发布」「发布」等）；
   * - 默认导航模式（kind !== "toolbar"）：当页面已挂载上传控件（即使处于 disabled 状态）时，严格仅允许点击 a / [role="tab"] / 侧边栏与页签菜单项，绝不盲点表单按钮。
   */
  async function clickEntryOrSubTabIfPresent(doc, win, explicitSelectors, exactLabels, pollIntervalMs, clickOpts) {
    const isToolbarAction = Boolean(clickOpts && clickOpts.kind === "toolbar");
    const pageHasMountedUploadInputs = !isToolbarAction && queryDeepSelectorAll(doc, 'input[type="file"]').length > 0;

    if (explicitSelectors && explicitSelectors.length > 0) {
      const explicitCandidates = queryDeepSelectorAll(doc, explicitSelectors);
      for (let i = 0; i < explicitCandidates.length; i++) {
        const explicitEl = explicitCandidates[i];
        if (!explicitEl || isElementHidden(explicitEl, win) || isControlDisabled(explicitEl)) continue;
        if (isFormalSubmitControl(explicitEl)) continue;
        if (!isToolbarAction && !isNavigationOrTabElement(explicitEl, pageHasMountedUploadInputs)) continue;
        if (typeof explicitEl.click === "function") {
          explicitEl.click();
          await sleep(Math.min(pollIntervalMs || 30, 25));
          return true;
        }
      }
    }

    const candidateSelector = isToolbarAction
      ? 'button, [role="button"], [role="menuitem"], [role="tab"], a, .ant-tabs-tab, .next-tabs-tab, [class*="toolbar"] span'
      : '[role="tab"], [role="menuitem"], a, .ant-tabs-tab, .next-tabs-tab, .semi-tabs-tab, .arco-tabs-header-title, .el-tabs__item, [class*="tab-item"], [class*="nav-item"], [class*="publish-entry"], button, [role="button"], li';
    const candidates = queryDeepSelectorAll(doc, candidateSelector);
    for (let l = 0; l < exactLabels.length; l++) {
      const targetLabel = normalizeText(exactLabels[l]);
      if (!targetLabel || FORMAL_SUBMIT_LABEL_SET.has(targetLabel)) continue;
      for (let i = 0; i < candidates.length; i++) {
        const el = candidates[i];
        if (isElementHidden(el, win) || isControlDisabled(el)) continue;
        if (el.closest && el.closest('[role="dialog"], .weui-desktop-dialog') && doc && !doc.matches?.('[role="dialog"]')) {
          continue;
        }
        if (isFormalSubmitControl(el)) continue;
        if (!isToolbarAction && !isNavigationOrTabElement(el, pageHasMountedUploadInputs)) continue;
        const text = normalizeText(el.textContent);
        if (text === targetLabel && typeof el.click === "function") {
          el.click();
          await sleep(Math.min(pollIntervalMs || 30, 25));
          return true;
        }
      }
    }
    return false;
  }

  /**
   * 在严格总字数预算内拟合简介与 #话题（专门保障大鱼号 <=200 字、支付宝生活号+ <=300 字不因追加 #话题 溢出）。
   */
  function fitTagsWithinDescBudget(rawDescription, tags, maxDescChars, options) {
    const cleanDesc = sliceChars(String(rawDescription || "").trim(), maxDescChars);
    const cleanTags = Array.isArray(tags) ? tags.filter(Boolean) : [];
    const hashOverhead = options && options.doubleHashTag === true ? 2 : 1;
    if (cleanTags.length === 0) {
      return { description: cleanDesc, tags: [] };
    }
    let used = countChars(cleanDesc);
    const fitted = [];
    for (let i = 0; i < cleanTags.length; i++) {
      const tag = cleanTags[i];
      // 预留前导空格（若已有文本）+ "#" (+ 可选尾 "#") + tag
      const extra = (used > 0 ? 1 : 0) + hashOverhead + countChars(tag);
      if (used + extra > maxDescChars) break;
      used += extra;
      fitted.push(tag);
    }
    return { description: cleanDesc, tags: fitted };
  }

  async function fillSeparateTagInput(tagInput, tags, win, options) {
    if (!tagInput || !Array.isArray(tags) || tags.length === 0) return false;
    const tagSettleMs = options && typeof options.tagSettleMs === "number" ? options.tagSettleMs : 60;
    for (let i = 0; i < tags.length; i++) {
      setNativeControlValue(tagInput, tags[i], win);
      dispatchEnterKey(tagInput, win);
      if (tagSettleMs > 0) {
        await sleep(tagSettleMs);
      }
      if (tagInput.value === tags[i]) {
        setNativeControlValue(tagInput, "", win);
      }
    }
    return true;
  }

  /** 6 & 7. 今日头条（mp.toutiao.com）与西瓜视频（studio.ixigua.com） */
  async function adaptByteVideoStudio(ctx, platformKey) {
    ctx.expectCoverCropModal = true;
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const limits = PLATFORM_LIMITS[platformKey];

    const mediaStep = await ensureUploadAndInjectMedia(ctx);
    if (!mediaStep.ok) return mediaStep.result;
    if (ctx.posterInjected) {
      await tryConfirmCoverCropModal(ctx);
    }

    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    const titleHigh = [
      `[data-testid="${platformKey}-title-input"]`,
      '[data-testid="toutiao-title-input"]',
      '[data-testid="ixigua-title-input"]',
      'input[placeholder*="视频标题"]',
      'input[placeholder*="请输入标题"]',
      'input[placeholder*="填写标题"]',
      '.byte-input[placeholder*="标题"]',
      '.arco-input[placeholder*="标题"]',
      '.semi-input[placeholder*="标题"]',
      '.xigua-input input[placeholder*="标题"]',
    ];
    const titleFallback = ['input[placeholder*="标题"]'];

    const editorHigh = [
      `[data-testid="${platformKey}-desc-editor"]`,
      '[data-testid="toutiao-desc-editor"]',
      '[data-testid="ixigua-desc-editor"]',
      'textarea[placeholder*="视频简介"]',
      'textarea[placeholder*="请输入视频简介"]',
      'textarea[placeholder*="简介"]',
      '[contenteditable="true"][data-placeholder*="简介"]',
      '[contenteditable="true"][placeholder*="简介"]',
      '.video-desc-editor [contenteditable="true"]',
      '.arco-textarea[placeholder*="简介"]',
      '.byte-textarea[placeholder*="简介"]',
    ];
    const editorFallback = ['textarea', '[contenteditable="true"]'];

    const titleMatch = await waitForActiveScopedField(
      doc,
      win,
      titleHigh,
      titleFallback,
      isAutoSubmit,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
      (el) => !isLikelySearchInput(el),
    );
    const descMatch = await waitForActiveScopedField(
      doc,
      win,
      editorHigh,
      editorFallback,
      isAutoSubmit,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
    );

    const titleInput = titleMatch.element;
    const descEditor = descMatch.element;

    if (isAutoSubmit && (!titleInput || !descEditor)) {
      await tryEnsureCoverInjected(ctx, mediaStep.videoInput);
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(STRICT_SELECTOR_DOWNGRADE_NOTE, ctx),
      };
    }
    if (!titleInput && !descEditor) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const title = sliceChars(String(target.title || "").trim(), limits.titleMax);
    const rawDesc = sliceChars(String(target.description || "").trim(), limits.descMax);
    const tags = sanitizeTagList(target.tags, limits.maxTags, limits.tagMax);

    if (titleInput && title) {
      setNativeControlValue(titleInput, title, win);
    }

    const tagInput = findActivePanelField(doc, win, [
      `[data-testid="${platformKey}-tag-input"]`,
      'input[placeholder*="回车键生成标签"]',
      'input[placeholder*="输入标签"]',
      'input[placeholder*="添加标签"]',
    ]);
    if (tagInput && tags.length > 0) {
      if (descEditor && rawDesc) {
        const descTag = String(descEditor.tagName || "").toUpperCase();
        if (descTag === "TEXTAREA" || descTag === "INPUT") {
          setNativeControlValue(descEditor, rawDesc, win);
        } else {
          await fillDescriptionAndTags(descEditor, rawDesc, [], doc, win, options);
        }
      }
      await fillSeparateTagInput(tagInput, tags, win, options);
    } else if (descEditor) {
      const fitted = fitTagsWithinDescBudget(rawDesc, tags, limits.descMax);
      await fillDescriptionAndTags(descEditor, fitted.description, fitted.tags, doc, win, options);
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeByMode(ctx, mediaStep.videoInput, ["发布"], { scheduleResult });
  }

  function adaptToutiao(ctx) {
    return adaptByteVideoStudio(ctx, "toutiao");
  }

  function adaptIxigua(ctx) {
    return adaptByteVideoStudio(ctx, "ixigua");
  }

  /**
   * 8. 百度百家号（baijiahao.baidu.com/builder/rc/edit?type=videoV2）
   * 关键排雷：同页并存横版（16:9）与竖版（9:16）两个封面 <input type="file">，必须按视频真实横竖画幅精准匹配对应槽位，严禁串槽。
   */
  function classifyBaijiahaoCoverSlot(input, allCoverInputs) {
    const collectAttrSignals = (el) => {
      if (!el || !el.getAttribute) return "";
      return [
        el.getAttribute("data-cover-orientation") || "",
        el.getAttribute("data-ratio") || "",
        el.getAttribute("data-testid") || "",
        el.getAttribute("aria-label") || "",
        el.getAttribute("placeholder") || "",
        el.getAttribute("name") || "",
        el.id || "",
        typeof el.className === "string" ? el.className : "",
      ].join(" ").toLowerCase();
    };

    let attrText = collectAttrSignals(input);
    let slotText = "";
    let curr = input.parentElement;
    let depth = 0;
    while (curr && depth < 7) {
      depth += 1;
      // 一旦祖先节点同时包裹多个候选封面 input（即进入双封面公共父容器），立即停止上溯，防止横竖文案互相污染
      let containedCount = 0;
      for (let i = 0; i < allCoverInputs.length; i++) {
        if (curr.contains && curr.contains(allCoverInputs[i])) {
          containedCount += 1;
        }
      }
      if (containedCount > 1) {
        break;
      }
      attrText += ` ${collectAttrSignals(curr)}`;
      slotText = `${normalizeText(curr.textContent)} ${slotText}`;
      curr = curr.parentElement;
    }

    const combined = `${attrText} ${slotText}`.toLowerCase();
    const isLandscape =
      /(?:横版|横屏|横图|16[:：x×\-_]9|4[:：x×\-_]3|landscape|horizontal)/.test(combined);
    const isPortrait =
      /(?:竖版|竖屏|竖图|9[:：x×\-_]16|3[:：x×\-_]4|portrait|vertical)/.test(combined);

    if (isLandscape && !isPortrait) return "landscape";
    if (isPortrait && !isLandscape) return "portrait";
    return "unknown";
  }

  function findBaijiahaoCoverInput(doc, videoInput, targetOrientation) {
    const desired = targetOrientation === "portrait" ? "portrait" : "landscape";
    const allFileInputs = queryDeepSelectorAll(doc, 'input[type="file"]');
    const candidateCovers = [];
    for (let i = 0; i < allFileInputs.length; i++) {
      const el = allFileInputs[i];
      if (el === videoInput) continue;
      const accept = String(el.getAttribute("accept") || "").toLowerCase();
      const inCoverBox = Boolean(
        el.matches?.('[data-testid*="cover"], [data-testid*="poster"]')
        || el.closest?.('[class*="cover"], [class*="poster"], [data-testid*="cover"], [data-testid*="poster"]'),
      );
      if (
        inCoverBox
        || accept.includes("image")
        || accept.includes(".png")
        || accept.includes(".jpg")
        || accept.includes(".jpeg")
        || accept.includes(".webp")
      ) {
        candidateCovers.push(el);
      }
    }
    if (candidateCovers.length === 0) return null;

    const classified = candidateCovers.map((el) => ({
      el,
      slot: classifyBaijiahaoCoverSlot(el, candidateCovers),
    }));

    const exact = classified.find((item) => item.slot === desired);
    if (exact) return exact.el;

    // 仅当页面不存在反向专属封面槽、只提供单一未标注通用封面框时才允许命中 unknown；严禁将横屏封面塞入竖版槽（反之亦然）
    const hasOpposite = classified.some((item) => item.slot !== "unknown" && item.slot !== desired);
    const unknownList = classified.filter((item) => item.slot === "unknown");
    if (!hasOpposite && unknownList.length === 1) {
      return unknownList[0].el;
    }
    return null;
  }

  async function adaptBaijiahao(ctx) {
    const { doc, win, videoFile, posterFile, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const limits = PLATFORM_LIMITS.baijiahao;

    if (hasExplicitLoginGateWithoutUpload(doc, win)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const uploadInputTimeoutMs =
      options && typeof options.uploadInputTimeoutMs === "number" ? options.uploadInputTimeoutMs : 10000;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    const videoInput = await waitForDeepElement(
      doc,
      () => findActivePanelVideoFileInput(doc, win),
      { timeoutMs: uploadInputTimeoutMs, pollIntervalMs },
    );
    if (!videoInput || (win && win.location && isLikelyLoginUrl(win.location.href))) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    assignFileToInput(videoInput, videoFile, win);

    const videoDim = await detectVideoDimensions(ctx);
    const targetOrientation = videoDim.orientation === "portrait" ? "portrait" : "landscape";
    ctx.expectCoverCropModal = true;
    ctx.findCoverInput = (rootDoc, vInput) => findBaijiahaoCoverInput(rootDoc, vInput, targetOrientation);

    if (posterFile) {
      const matchedCoverInput = ctx.findCoverInput(doc, videoInput);
      if (matchedCoverInput) {
        assignFileToInput(matchedCoverInput, posterFile, win);
        ctx.posterInjected = true;
        await tryConfirmCoverCropModal(ctx);
      }
    }

    const titleHigh = [
      '[data-testid="baijiahao-title-input"]',
      'input[placeholder*="请输入标题"]',
      'input[placeholder*="视频标题"]',
      'textarea[placeholder*="请输入标题"]',
      '.cheetah-input[placeholder*="标题"]',
      '.ant-input[placeholder*="标题"]',
      '.video-title input',
      '.bjh-title-input input',
    ];
    const titleFallback = ['input[placeholder*="标题"]'];

    const descHigh = [
      '[data-testid="baijiahao-desc-editor"]',
      'textarea[placeholder*="视频简介"]',
      'textarea[placeholder*="请输入视频简介"]',
      'textarea[placeholder*="简介"]',
      '[contenteditable="true"][data-placeholder*="简介"]',
      '[contenteditable="true"][placeholder*="简介"]',
      '#desc textarea',
    ];
    const descFallback = ['textarea', '[contenteditable="true"]'];

    const titleMatch = await waitForActiveScopedField(
      doc,
      win,
      titleHigh,
      titleFallback,
      isAutoSubmit,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
      (el) => !isLikelySearchInput(el),
    );
    const descMatch = await waitForActiveScopedField(
      doc,
      win,
      descHigh,
      descFallback,
      isAutoSubmit,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
    );

    const titleInput = titleMatch.element;
    const descEditor = descMatch.element;

    if (isAutoSubmit && (!titleInput || !descEditor)) {
      await tryEnsureCoverInjected(ctx, videoInput);
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(STRICT_SELECTOR_DOWNGRADE_NOTE, ctx),
      };
    }
    if (!titleInput && !descEditor) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const title = sliceChars(String(target.title || "").trim(), limits.titleMax);
    const rawDesc = sliceChars(String(target.description || "").trim(), limits.descMax);
    const tags = sanitizeTagList(target.tags, limits.maxTags, limits.tagMax);

    if (titleInput && title) {
      setNativeControlValue(titleInput, title, win);
    }

    const tagInput = findActivePanelField(doc, win, [
      '[data-testid="baijiahao-tag-input"]',
      'input[placeholder*="回车添加标签"]',
      'input[placeholder*="输入标签"]',
      '.cheetah-tag-input input',
    ]);
    if (tagInput && tags.length > 0) {
      if (descEditor && rawDesc) {
        const descTag = String(descEditor.tagName || "").toUpperCase();
        if (descTag === "TEXTAREA" || descTag === "INPUT") {
          setNativeControlValue(descEditor, rawDesc, win);
        } else {
          await fillDescriptionAndTags(descEditor, rawDesc, [], doc, win, options);
        }
      }
      await fillSeparateTagInput(tagInput, tags, win, options);
    } else if (descEditor) {
      const fitted = fitTagsWithinDescBudget(rawDesc, tags, limits.descMax);
      await fillDescriptionAndTags(descEditor, fitted.description, fitted.tags, doc, win, options);
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeByMode(ctx, videoInput, ["发布"], { scheduleResult });
  }

  /** 9. 腾讯企鹅号（om.qq.com：首页切视频入口 + 0×0 隐藏 file input + 6..30 字标题 + 回车标签） */
  async function adaptPenguin(ctx) {
    const { doc, win, videoFile, posterFile, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const limits = PLATFORM_LIMITS.penguin;
    const uploadInputTimeoutMs =
      options && typeof options.uploadInputTimeoutMs === "number" ? options.uploadInputTimeoutMs : 10000;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    if (!findActivePanelVideoFileInput(doc, win) && !findVideoFileInput(doc)) {
      await clickEntryOrSubTabIfPresent(
        doc,
        win,
        ['[data-testid="penguin-video-entry"]', 'a[href*="video"]'],
        ["视频发布", "发布视频", "发视频", "视频"],
        pollIntervalMs,
      );
    }

    if (hasExplicitLoginGateWithoutUpload(doc, win)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const videoInput = await waitForDeepElement(
      doc,
      () => findActivePanelVideoFileInput(doc, win),
      { timeoutMs: uploadInputTimeoutMs, pollIntervalMs },
    );
    if (!videoInput || (win && win.location && isLikelyLoginUrl(win.location.href))) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    assignFileToInput(videoInput, videoFile, win);
    ctx.expectCoverCropModal = true;
    if (posterFile) {
      const posterInput = findPosterFileInput(doc, videoInput);
      if (posterInput) {
        assignFileToInput(posterInput, posterFile, win);
        ctx.posterInjected = true;
        await tryConfirmCoverCropModal(ctx);
      }
    }

    const titleHigh = [
      '[data-testid="penguin-title-input"]',
      'input[placeholder*="视频标题"]',
      'input[placeholder*="请输入标题"]',
      'input[placeholder*="6-30"]',
      '.omui-input input[placeholder*="标题"]',
      '.video-title input',
    ];
    const titleFallback = ['input[placeholder*="标题"]'];

    const descHigh = [
      '[data-testid="penguin-desc-editor"]',
      'textarea[placeholder*="视频简介"]',
      'textarea[placeholder*="请输入简介"]',
      'textarea[placeholder*="简介"]',
      'textarea[placeholder*="介绍"]',
      '.omui-textarea textarea',
      '[contenteditable="true"][data-placeholder*="简介"]',
      '[contenteditable="true"][placeholder*="简介"]',
    ];
    const descFallback = ['textarea', '[contenteditable="true"]'];

    const titleMatch = await waitForActiveScopedField(
      doc,
      win,
      titleHigh,
      titleFallback,
      isAutoSubmit,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
      (el) => !isLikelySearchInput(el),
    );
    const descMatch = await waitForActiveScopedField(
      doc,
      win,
      descHigh,
      descFallback,
      isAutoSubmit,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
    );

    const titleInput = titleMatch.element;
    const descEditor = descMatch.element;

    if (isAutoSubmit && (!titleInput || !descEditor)) {
      await tryEnsureCoverInjected(ctx, videoInput);
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(STRICT_SELECTOR_DOWNGRADE_NOTE, ctx),
      };
    }
    if (!titleInput && !descEditor) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const title = sliceChars(String(target.title || "").trim(), limits.titleMax);
    const rawDesc = sliceChars(String(target.description || "").trim(), limits.descMax);
    const tags = sanitizeTagList(target.tags, limits.maxTags, limits.tagMax);

    if (titleInput && title) {
      setNativeControlValue(titleInput, title, win);
    }

    const tagInput = findActivePanelField(doc, win, [
      '[data-testid="penguin-tag-input"]',
      'input[placeholder*="标签"]',
      'input[placeholder*="回车"]',
      '.omui-taginput input',
      '.tag-input input',
    ]);
    if (tagInput && tags.length > 0) {
      if (descEditor && rawDesc) {
        const descTag = String(descEditor.tagName || "").toUpperCase();
        if (descTag === "TEXTAREA" || descTag === "INPUT") {
          setNativeControlValue(descEditor, rawDesc, win);
        } else {
          await fillDescriptionAndTags(descEditor, rawDesc, [], doc, win, options);
        }
      }
      await fillSeparateTagInput(tagInput, tags, win, options);
    } else if (descEditor) {
      const fitted = fitTagsWithinDescBudget(rawDesc, tags, limits.descMax);
      await fillDescriptionAndTags(descEditor, fitted.description, fitted.tags, doc, win, options);
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeByMode(ctx, videoInput, ["发布", "发表"], { scheduleResult });
  }

  /**
   * 10. 阿里大鱼号（mp.dayu.com / mp.youku.com）
   * 按视频真实宽高比分流：横版（width >= height）走短视频通道，竖版（width < height）走小视频通道；标题 5..50 字，简介 <=200 字。
   */
  async function adaptDayu(ctx) {
    const { doc, win, videoFile, posterFile, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const limits = PLATFORM_LIMITS.dayu;
    const uploadInputTimeoutMs =
      options && typeof options.uploadInputTimeoutMs === "number" ? options.uploadInputTimeoutMs : 10000;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const videoDim = await detectVideoDimensions(ctx);
    const isPortrait = videoDim.orientation === "portrait";
    const explicitChannelSelectors = isPortrait
      ? ['[data-testid="dayu-tab-portrait"]', '[data-dayu-channel="portrait"]', '[data-dayu-channel="mini_video"]']
      : ['[data-testid="dayu-tab-landscape"]', '[data-dayu-channel="landscape"]', '[data-dayu-channel="short_video"]'];
    const channelLabels = isPortrait
      ? ["小视频", "竖版小视频", "竖版视频", "发布小视频"]
      : ["短视频", "横版视频", "发布短视频", "视频"];

    await clickEntryOrSubTabIfPresent(doc, win, explicitChannelSelectors, channelLabels, pollIntervalMs);

    if (hasExplicitLoginGateWithoutUpload(doc, win)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const videoInput = await waitForDeepElement(
      doc,
      () => findActivePanelVideoFileInput(doc, win),
      { timeoutMs: uploadInputTimeoutMs, pollIntervalMs },
    );
    if (!videoInput || (win && win.location && isLikelyLoginUrl(win.location.href))) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    assignFileToInput(videoInput, videoFile, win);
    ctx.expectCoverCropModal = true;
    ctx.findCoverInput = (rootDoc, vInput) => {
      const inputs = queryDeepSelectorAll(rootDoc, 'input[type="file"]');
      for (let i = 0; i < inputs.length; i++) {
        const el = inputs[i];
        if (el === vInput) continue;
        if (el.parentElement && isElementHidden(el.parentElement, win)) continue;
        const accept = String(el.getAttribute("accept") || "").toLowerCase();
        if (accept.includes("image") || accept.includes(".png") || accept.includes(".jpg") || accept.includes(".jpeg")) {
          return el;
        }
      }
      return findPosterFileInput(rootDoc, vInput);
    };

    if (posterFile) {
      const posterInput = ctx.findCoverInput(doc, videoInput);
      if (posterInput) {
        assignFileToInput(posterInput, posterFile, win);
        ctx.posterInjected = true;
        await tryConfirmCoverCropModal(ctx);
      }
    }

    const titleHigh = [
      '[data-testid="dayu-title-input"]',
      'input[placeholder*="视频标题"]',
      'input[placeholder*="请输入标题"]',
      'input[placeholder*="5-50"]',
      '.w-form-field-title input',
      '.next-input input[placeholder*="标题"]',
      '.ant-input[placeholder*="标题"]',
    ];
    const titleFallback = ['input[placeholder*="标题"]'];

    const descHigh = [
      '[data-testid="dayu-desc-editor"]',
      'textarea[placeholder*="视频简介"]',
      'textarea[placeholder*="请输入简介"]',
      'textarea[placeholder*="简介"]',
      'textarea[placeholder*="描述"]',
      '.next-input-textarea textarea',
      '[contenteditable="true"][placeholder*="简介"]',
    ];
    const descFallback = ['textarea', '[contenteditable="true"]'];

    const titleMatch = await waitForActiveScopedField(
      doc,
      win,
      titleHigh,
      titleFallback,
      isAutoSubmit,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
      (el) => !isLikelySearchInput(el),
    );
    const descMatch = await waitForActiveScopedField(
      doc,
      win,
      descHigh,
      descFallback,
      isAutoSubmit,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
    );

    const titleInput = titleMatch.element;
    const descEditor = descMatch.element;

    if (isAutoSubmit && (!titleInput || !descEditor)) {
      await tryEnsureCoverInjected(ctx, videoInput);
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(STRICT_SELECTOR_DOWNGRADE_NOTE, ctx),
      };
    }
    if (!titleInput && !descEditor) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const title = sliceChars(String(target.title || "").trim(), limits.titleMax);
    const rawDesc = sliceChars(String(target.description || "").trim(), limits.descMax);
    const tags = sanitizeTagList(target.tags, limits.maxTags, limits.tagMax);

    if (titleInput && title) {
      setNativeControlValue(titleInput, title, win);
    }

    const tagInput = findActivePanelField(doc, win, [
      '[data-testid="dayu-tag-input"]',
      'input[placeholder*="标签"]',
      'input[placeholder*="回车"]',
      '.tag-input input',
    ]);
    if (tagInput && tags.length > 0) {
      if (descEditor && rawDesc) {
        const descTag = String(descEditor.tagName || "").toUpperCase();
        if (descTag === "TEXTAREA" || descTag === "INPUT") {
          setNativeControlValue(descEditor, rawDesc, win);
        } else {
          await fillDescriptionAndTags(descEditor, rawDesc, [], doc, win, options);
        }
      }
      await fillSeparateTagInput(tagInput, tags, win, options);
    } else if (descEditor) {
      const fitted = fitTagsWithinDescBudget(rawDesc, tags, limits.descMax);
      await fillDescriptionAndTags(descEditor, fitted.description, fitted.tags, doc, win, options);
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeByMode(ctx, videoInput, ["发表", "发布"], { scheduleResult });
  }

  /** 11. 淘宝光合（creator.guanghe.taobao.com / guanghe.taobao.com：1..30 字标题 + 正文 + #话题） */
  async function adaptTaobaoGuanghe(ctx) {
    const { doc, win, videoFile, posterFile, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const limits = PLATFORM_LIMITS.taobao_guanghe;
    const uploadInputTimeoutMs =
      options && typeof options.uploadInputTimeoutMs === "number" ? options.uploadInputTimeoutMs : 10000;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    if (!findActivePanelVideoFileInput(doc, win) && !findVideoFileInput(doc)) {
      await clickEntryOrSubTabIfPresent(
        doc,
        win,
        ['[data-testid="guanghe-video-entry"]'],
        ["发布视频", "发视频", "上传视频"],
        pollIntervalMs,
      );
    }

    if (hasExplicitLoginGateWithoutUpload(doc, win)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const videoInput = await waitForDeepElement(
      doc,
      () => findActivePanelVideoFileInput(doc, win),
      { timeoutMs: uploadInputTimeoutMs, pollIntervalMs },
    );
    if (!videoInput || (win && win.location && isLikelyLoginUrl(win.location.href))) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    assignFileToInput(videoInput, videoFile, win);
    ctx.expectCoverCropModal = true;
    if (posterFile) {
      const posterInput = findPosterFileInput(doc, videoInput);
      if (posterInput) {
        assignFileToInput(posterInput, posterFile, win);
        ctx.posterInjected = true;
        await tryConfirmCoverCropModal(ctx);
      }
    }

    const titleHigh = [
      '[data-testid="guanghe-title-input"]',
      'input[placeholder*="填写标题"]',
      'input[placeholder*="输入标题"]',
      'input[placeholder*="作品标题"]',
      'input[placeholder*="视频标题"]',
      '.next-input input[placeholder*="标题"]',
      '.ant-input[placeholder*="标题"]',
    ];
    const titleFallback = ['input[placeholder*="标题"]'];

    const descHigh = [
      '[data-testid="guanghe-desc-editor"]',
      'textarea[placeholder*="添加正文"]',
      'textarea[placeholder*="填写正文"]',
      'textarea[placeholder*="作品描述"]',
      'textarea[placeholder*="描述"]',
      '[contenteditable="true"][data-placeholder*="正文"]',
      '[contenteditable="true"][placeholder*="正文"]',
      '[contenteditable="true"][data-placeholder*="描述"]',
      '[contenteditable="true"][placeholder*="话题"]',
    ];
    const descFallback = ['[contenteditable="true"]', 'textarea'];

    const titleMatch = await waitForActiveScopedField(
      doc,
      win,
      titleHigh,
      titleFallback,
      isAutoSubmit,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
      (el) => !isLikelySearchInput(el),
    );
    const descMatch = await waitForActiveScopedField(
      doc,
      win,
      descHigh,
      descFallback,
      isAutoSubmit,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
    );

    const titleInput = titleMatch.element;
    const descEditor = descMatch.element;

    if (isAutoSubmit && (!titleInput || !descEditor)) {
      await tryEnsureCoverInjected(ctx, videoInput);
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(STRICT_SELECTOR_DOWNGRADE_NOTE, ctx),
      };
    }
    if (!titleInput && !descEditor) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const title = sliceChars(String(target.title || "").trim(), limits.titleMax);
    const rawDesc = sliceChars(String(target.description || "").trim(), limits.descMax);
    const tags = sanitizeTagList(target.tags, limits.maxTags, limits.tagMax);

    if (titleInput && title) {
      setNativeControlValue(titleInput, title, win);
    }
    if (descEditor) {
      const fitted = fitTagsWithinDescBudget(rawDesc, tags, limits.descMax);
      await fillDescriptionAndTags(descEditor, fitted.description, fitted.tags, doc, win, options);
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeByMode(ctx, videoInput, ["发布"], { scheduleResult });
  }

  /** 12. 支付宝生活号+（s.alipay.com / c.alipay.com / b.alipay.com：定位「发视频」入口 + 5..30 字标题 + <=300 字描述） */
  async function adaptAlipayLife(ctx) {
    const { doc, win, videoFile, posterFile, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const limits = PLATFORM_LIMITS.alipay_life;
    const uploadInputTimeoutMs =
      options && typeof options.uploadInputTimeoutMs === "number" ? options.uploadInputTimeoutMs : 10000;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    if (!findActivePanelVideoFileInput(doc, win) && !findVideoFileInput(doc)) {
      await clickEntryOrSubTabIfPresent(
        doc,
        win,
        ['[data-testid="alipay-video-entry"]', 'a[href*="video"]'],
        ["发视频", "发布视频", "上传视频", "短视频"],
        pollIntervalMs,
      );
    }

    if (hasExplicitLoginGateWithoutUpload(doc, win)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const videoInput = await waitForDeepElement(
      doc,
      () => findActivePanelVideoFileInput(doc, win),
      { timeoutMs: uploadInputTimeoutMs, pollIntervalMs },
    );
    if (!videoInput || (win && win.location && isLikelyLoginUrl(win.location.href))) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    assignFileToInput(videoInput, videoFile, win);
    ctx.expectCoverCropModal = true;
    if (posterFile) {
      const posterInput = findPosterFileInput(doc, videoInput);
      if (posterInput) {
        assignFileToInput(posterInput, posterFile, win);
        ctx.posterInjected = true;
        await tryConfirmCoverCropModal(ctx);
      }
    }

    const titleHigh = [
      '[data-testid="alipay-title-input"]',
      'input[placeholder*="视频标题"]',
      'input[placeholder*="请输入标题"]',
      'input[placeholder*="填写标题"]',
      '.ant-input[placeholder*="标题"]',
    ];
    const titleFallback = ['input[placeholder*="标题"]'];

    const descHigh = [
      '[data-testid="alipay-desc-editor"]',
      'textarea[placeholder*="视频描述"]',
      'textarea[placeholder*="作品描述"]',
      'textarea[placeholder*="请输入描述"]',
      'textarea[placeholder*="描述"]',
      'textarea[placeholder*="简介"]',
      '[contenteditable="true"][data-placeholder*="描述"]',
      '[contenteditable="true"][placeholder*="描述"]',
    ];
    const descFallback = ['textarea', '[contenteditable="true"]'];

    const titleMatch = await waitForActiveScopedField(
      doc,
      win,
      titleHigh,
      titleFallback,
      isAutoSubmit,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
      (el) => !isLikelySearchInput(el),
    );
    const descMatch = await waitForActiveScopedField(
      doc,
      win,
      descHigh,
      descFallback,
      isAutoSubmit,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
    );

    const titleInput = titleMatch.element;
    const descEditor = descMatch.element;

    if (isAutoSubmit && (!titleInput || !descEditor)) {
      await tryEnsureCoverInjected(ctx, videoInput);
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(STRICT_SELECTOR_DOWNGRADE_NOTE, ctx),
      };
    }
    if (!titleInput && !descEditor) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const title = sliceChars(String(target.title || "").trim(), limits.titleMax);
    const rawDesc = sliceChars(String(target.description || "").trim(), limits.descMax);
    const tags = sanitizeTagList(target.tags, limits.maxTags, limits.tagMax);

    if (titleInput && title) {
      setNativeControlValue(titleInput, title, win);
    }

    const tagInput = findActivePanelField(doc, win, [
      '[data-testid="alipay-tag-input"]',
      'input[placeholder*="话题"]',
      'input[placeholder*="标签"]',
    ]);
    if (tagInput && tags.length > 0) {
      if (descEditor && rawDesc) {
        const descTag = String(descEditor.tagName || "").toUpperCase();
        if (descTag === "TEXTAREA" || descTag === "INPUT") {
          setNativeControlValue(descEditor, rawDesc, win);
        } else {
          await fillDescriptionAndTags(descEditor, rawDesc, [], doc, win, options);
        }
      }
      await fillSeparateTagInput(tagInput, tags, win, options);
    } else if (descEditor) {
      const fitted = fitTagsWithinDescBudget(rawDesc, tags, limits.descMax);
      await fillDescriptionAndTags(descEditor, fitted.description, fitted.tags, doc, win, options);
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeByMode(ctx, videoInput, ["发布", "发表"], { scheduleResult });
  }

  // —— Stage 2：深度长文与文档导入预填适配器（知乎专栏 .docx、百度文库 .docx/.pdf、企鹅号原生 Markdown） ——

  function hasExplicitArticleLoginGate(doc, win, hasEditorSignal) {
    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return true;
    }
    if (hasEditorSignal) {
      return false;
    }
    const loginGate = queryDeepSelector(doc, [
      '[data-testid="login-form"]',
      '#login-app',
      '.qrcode-login',
      '.login-qrcode',
      '.SignFlow',
      '[class*="login-container"]',
      '[class*="passport-login"]',
    ]);
    return Boolean(loginGate);
  }

  function isImageOnlyFileInput(input) {
    if (!input) return false;
    const accept = String(input.getAttribute?.("accept") || "").trim().toLowerCase();
    if (!accept) return false;
    const tokens = accept.split(",").map((t) => t.trim()).filter(Boolean);
    if (tokens.length === 0) return false;
    return tokens.every(
      (tok) =>
        tok.startsWith("image/")
        || tok === "image"
        || /\.(?:png|jpe?g|webp|gif|bmp)$/.test(tok),
    );
  }

  function findDocImportFileInput(doc, win, options) {
    const preferDocxOnly = Boolean(options && options.preferDocxOnly);
    const inputs = queryDeepSelectorAll(doc, 'input[type="file"]');
    if (inputs.length === 0) return null;

    const isAncestorVisible = (input) => !input.parentElement || !isElementHidden(input.parentElement, win);
    const ordered = [
      ...inputs.filter(isAncestorVisible),
      ...inputs.filter((el) => !isAncestorVisible(el)),
    ];

    // 1. 优先精确匹配声明了 .docx / wordprocessingml / .pdf / doc-import 的文件框
    for (let i = 0; i < ordered.length; i++) {
      const el = ordered[i];
      const accept = String(el.getAttribute("accept") || "").toLowerCase();
      const testId = String(el.getAttribute("data-testid") || "").toLowerCase();
      if (
        testId.includes("docx")
        || testId.includes("doc-import")
        || testId.includes("wenku-doc")
        || accept.includes(".docx")
        || accept.includes("wordprocessingml")
        || accept.includes("msword")
        || (!preferDocxOnly && (accept.includes(".pdf") || accept.includes("application/pdf")))
      ) {
        return el;
      }
    }

    // 2. 兜底匹配非纯图片、非纯视频、非封面容器内的通用文档文件框
    for (let i = 0; i < ordered.length; i++) {
      const el = ordered[i];
      if (isImageOnlyFileInput(el)) continue;
      const accept = String(el.getAttribute("accept") || "").toLowerCase();
      if (accept.startsWith("video/") || accept === ".mp4") continue;
      if (
        el.closest
        && el.closest('.WriteCover, .WriteCover-wrapper, [class*="cover-upload"], [class*="poster-upload"], [class*="TitleImage"]')
      ) {
        continue;
      }
      return el;
    }
    return null;
  }

  function findArticleImageCoverInput(doc, excludeInput) {
    const explicit = queryDeepSelector(doc, [
      '[data-testid="zhihu-cover-input"]',
      '[data-testid="poster-input"]',
      '.WriteCover-wrapper input[type="file"]',
      '.WriteCover input[type="file"]',
      '.UploadPicture-input',
      '.cover-upload input[type="file"]',
    ]);
    if (explicit && explicit !== excludeInput) return explicit;

    const inputs = queryDeepSelectorAll(doc, 'input[type="file"]');
    for (let i = 0; i < inputs.length; i++) {
      if (inputs[i] === excludeInput) continue;
      if (isImageOnlyFileInput(inputs[i])) {
        return inputs[i];
      }
    }
    return null;
  }

  async function resolveDocFileFromContext(ctx) {
    if (ctx && ctx.docFile) return ctx.docFile;
    const assets = ctx && Array.isArray(ctx.assets) ? ctx.assets : [];
    const binaryDoc = assets.find(
      (a) =>
        a
        && a.file
        && (a.assetKey === "doc:docx"
          || a.assetKey === "doc:pdf"
          || (a.role === "doc_file" && a.mimeType !== "text/markdown" && !/\.md$/i.test(a.fileName || ""))),
    );
    if (binaryDoc) return binaryDoc.file;
    const anyDoc = assets.find((a) => a && a.file && a.role === "doc_file");
    return anyDoc ? anyDoc.file : null;
  }

  async function resolveMarkdownFromContext(ctx) {
    if (ctx && typeof ctx.articleMarkdown === "string" && ctx.articleMarkdown.trim()) {
      return ctx.articleMarkdown;
    }
    if (ctx && ctx.target && typeof ctx.target.articleMarkdown === "string" && ctx.target.articleMarkdown.trim()) {
      return ctx.target.articleMarkdown;
    }
    const assets = ctx && Array.isArray(ctx.assets) ? ctx.assets : [];
    const mdAsset = assets.find(
      (a) =>
        a
        && a.file
        && (a.assetKey === "doc:md"
          || a.assetKey === "article:md"
          || a.mimeType === "text/markdown"
          || a.mimeType === "text/plain"
          || /\.(?:md|markdown|txt)$/i.test(a.fileName || "")),
    );
    if (mdAsset && mdAsset.file && typeof mdAsset.file.text === "function") {
      return await mdAsset.file.text();
    }
    if (
      ctx
      && ctx.docFile
      && typeof ctx.docFile.text === "function"
      && (ctx.docFile.type === "text/markdown" || ctx.docFile.type === "text/plain" || /\.md$/i.test(ctx.docFile.name || ""))
    ) {
      return await ctx.docFile.text();
    }
    return "";
  }

  async function finalizeArticleByMode(ctx, uploadedFileInput, submitLabels, meta) {
    ctx.findCoverInput = (rootDoc) => findArticleImageCoverInput(rootDoc, uploadedFileInput);
    await tryEnsureCoverInjected(ctx, uploadedFileInput);

    const { doc, win, mode, scheduledPublishAt } = ctx;
    const scheduleResult = meta && meta.scheduleResult ? meta.scheduleResult : null;

    if (mode !== "auto_submit") {
      const baseNote = scheduledPublishAt && scheduleResult && !scheduleResult.verified
        ? EXTENDED_SCHEDULE_FALLBACK_NOTE
        : ARTICLE_PREFILLED_REVIEW_NOTE;
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(baseNote, ctx),
      };
    }

    // auto_submit 复用统一安全门控（高置信度控件、封面核验、定时回读核验、持久化防重锁与提交后过渡检测）
    return finalizeByMode(ctx, uploadedFileInput || { files: [true] }, submitLabels, { scheduleResult });
  }

  /**
   * 13. 知乎专栏（zhuanlan.zhihu.com/write）：
   * 填入 1..100 字标题 -> 触发工具栏「文档导入」向 <input type="file" accept*="docx"> 注入带配图 .docx -> 可选题图与话题标签。
   */
  async function adaptZhihuArticle(ctx) {
    const { doc, win, posterFile, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const limits = PLATFORM_LIMITS.zhihu;
    const uploadInputTimeoutMs =
      options && typeof options.uploadInputTimeoutMs === "number" ? options.uploadInputTimeoutMs : 10000;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const docFile = await resolveDocFileFromContext(ctx);
    if (!docFile) {
      return { status: "failed", note: "未接收到知乎专栏所需的 .docx 文档文件流。" };
    }

    const titleHigh = [
      '[data-testid="zhihu-title-input"]',
      '.WriteIndex-titleInput textarea',
      '.WriteIndex-titleInput input',
      'textarea[placeholder*="请输入标题"]',
      'input[placeholder*="请输入标题"]',
      'textarea[placeholder*="输入文章标题"]',
    ];
    const titleFallback = ['textarea[placeholder*="标题"]', 'input[placeholder*="标题"]'];

    const titleMatch = await waitForActiveScopedField(
      doc,
      win,
      titleHigh,
      titleFallback,
      isAutoSubmit,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
      (el) => !isLikelySearchInput(el),
    );
    const titleInput = titleMatch.element;

    if (!findDocImportFileInput(doc, win, { preferDocxOnly: true })) {
      // 点击知乎编辑器工具栏「导入 / 文档导入」触发挂载 .docx 文件输入框
      await clickEntryOrSubTabIfPresent(
        doc,
        win,
        [
          '[data-testid="zhihu-import-trigger"]',
          '[data-testid="doc-import-btn"]',
          'button[aria-label*="文档导入"]',
          'button[aria-label*="导入"]',
          '[role="button"][aria-label*="导入"]',
        ],
        ["文档导入", "导入文档", "导入 Word", "导入Word", "导入"],
        pollIntervalMs,
        { kind: "toolbar" },
      );
      // 若首次点击打开了二级菜单，再尝试点击二级「文档导入 / Word」菜单项
      if (!findDocImportFileInput(doc, win, { preferDocxOnly: true })) {
        await clickEntryOrSubTabIfPresent(
          doc,
          win,
          ['[role="menuitem"][data-testid*="docx"]'],
          ["文档导入", "导入文档", "导入 Word", "Word 文档", "Word"],
          pollIntervalMs,
          { kind: "toolbar" },
        );
      }
    }

    const docxInput = await waitForDeepElement(
      doc,
      () => findDocImportFileInput(doc, win, { preferDocxOnly: true }),
      { timeoutMs: uploadInputTimeoutMs, pollIntervalMs },
    );

    if (hasExplicitArticleLoginGate(doc, win, Boolean(titleInput || docxInput))) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }
    if (!docxInput) {
      return {
        status: "failed",
        note: titleInput
          ? "未定位到知乎专栏 .docx 文档导入文件控件，请确认页面工具栏已展开导入入口。"
          : LOGIN_REQUIRED_NOTE,
      };
    }

    if (isAutoSubmit && !titleInput) {
      return {
        status: "prefilled",
        note: STRICT_SELECTOR_DOWNGRADE_NOTE,
      };
    }

    const title = sliceChars(String(target.title || "").trim(), limits.titleMax);
    if (titleInput && title) {
      setNativeControlValue(titleInput, title, win);
    }

    assignFileToInput(docxInput, docFile, win);

    if (posterFile) {
      const coverInput = findArticleImageCoverInput(doc, docxInput);
      if (coverInput) {
        assignFileToInput(coverInput, posterFile, win);
        ctx.posterInjected = true;
      }
    }

    const tags = sanitizeTagList(target.tags, limits.maxTags, limits.tagMax);
    if (tags.length > 0) {
      let tagInput = findActivePanelField(doc, win, [
        '[data-testid="zhihu-tag-input"]',
        '.PublishPanel-searchInput',
        'input[placeholder*="添加话题"]',
        'input[placeholder*="搜索话题"]',
        'input[placeholder*="话题"]',
      ]);
      if (!tagInput) {
        await clickEntryOrSubTabIfPresent(
          doc,
          win,
          ['[data-testid="zhihu-add-topic-btn"]', 'button[aria-label*="添加话题"]'],
          ["添加话题", "+ 添加话题", "+添加话题", "＋ 添加话题", "＋添加话题"],
          pollIntervalMs,
          { kind: "toolbar" },
        );
        tagInput = findActivePanelField(doc, win, [
          '[data-testid="zhihu-tag-input"]',
          '.PublishPanel-searchInput',
          'input[placeholder*="添加话题"]',
          'input[placeholder*="搜索话题"]',
          'input[placeholder*="话题"]',
        ]);
      }
      if (tagInput) {
        await fillSeparateTagInput(tagInput, tags, win, options);
      }
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeArticleByMode(ctx, docxInput, ["发布"], { scheduleResult });
  }

  /**
   * 14. 百度文库（wenku.baidu.com / cp.baidu.com）：
   * 定位上传文档入口 -> 注入 .docx/.pdf 文件 -> 等待文档元数据表单出现后填入 2..50 字标题与 <=500 字简介。
   */
  async function adaptBaiduWenku(ctx) {
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const limits = PLATFORM_LIMITS.baidu_wenku;
    const uploadInputTimeoutMs =
      options && typeof options.uploadInputTimeoutMs === "number" ? options.uploadInputTimeoutMs : 10000;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const docFile = await resolveDocFileFromContext(ctx);
    if (!docFile) {
      return { status: "failed", note: "未接收到百度文库所需的 .docx 或 .pdf 文档文件流。" };
    }

    if (!findDocImportFileInput(doc, win, { preferDocxOnly: false })) {
      await clickEntryOrSubTabIfPresent(
        doc,
        win,
        ['[data-testid="wenku-upload-entry"]', 'a[href*="upload"]'],
        ["上传文档", "上传我的文档", "立即上传", "发布文档", "上传"],
        pollIntervalMs,
      );
    }

    const docInput = await waitForDeepElement(
      doc,
      () => findDocImportFileInput(doc, win, { preferDocxOnly: false }),
      { timeoutMs: uploadInputTimeoutMs, pollIntervalMs },
    );

    if (!docInput || hasExplicitArticleLoginGate(doc, win, true)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    assignFileToInput(docInput, docFile, win);

    const titleHigh = [
      '[data-testid="wenku-title-input"]',
      'input[placeholder*="文档标题"]',
      'input[placeholder*="文档名称"]',
      'input[placeholder*="请输入标题"]',
      'input[placeholder*="填写标题"]',
      '.doc-title-input input',
      '.upload-title input',
    ];
    const titleFallback = ['input[placeholder*="标题"]', 'input[placeholder*="名称"]'];

    const descHigh = [
      '[data-testid="wenku-desc-editor"]',
      'textarea[placeholder*="文档简介"]',
      'textarea[placeholder*="文档介绍"]',
      'textarea[placeholder*="请输入简介"]',
      'textarea[placeholder*="简介"]',
      'textarea[placeholder*="描述"]',
      '.doc-desc-textarea textarea',
    ];
    const descFallback = ['textarea'];

    const titleMatch = await waitForActiveScopedField(
      doc,
      win,
      titleHigh,
      titleFallback,
      isAutoSubmit,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
      (el) => !isLikelySearchInput(el),
    );
    const descMatch = await waitForActiveScopedField(
      doc,
      win,
      descHigh,
      descFallback,
      isAutoSubmit,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
    );

    const titleInput = titleMatch.element;
    const descEditor = descMatch.element;

    if (isAutoSubmit && (!titleInput || !descEditor)) {
      return {
        status: "prefilled",
        note: STRICT_SELECTOR_DOWNGRADE_NOTE,
      };
    }

    const title = sliceChars(String(target.title || "").trim(), limits.titleMax);
    const rawDesc = sliceChars(String(target.description || "").trim(), limits.descMax);
    const tags = sanitizeTagList(target.tags, limits.maxTags, limits.tagMax);

    if (titleInput && title) {
      setNativeControlValue(titleInput, title, win);
    }

    if (descEditor && rawDesc) {
      const descTag = String(descEditor.tagName || "").toUpperCase();
      if (descTag === "TEXTAREA" || descTag === "INPUT") {
        setNativeControlValue(descEditor, rawDesc, win);
      } else {
        await fillDescriptionAndTags(descEditor, rawDesc, [], doc, win, options);
      }
    }

    const tagInput = findActivePanelField(doc, win, [
      '[data-testid="wenku-tag-input"]',
      'input[placeholder*="标签"]',
      'input[placeholder*="关键词"]',
    ], (el) => !isLikelySearchInput(el) && el !== titleInput);
    if (tagInput && tags.length > 0) {
      await fillSeparateTagInput(tagInput, tags, win, options);
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeArticleByMode(ctx, docInput, ["确认上传", "提交文档", "提交", "发布"], { scheduleResult });
  }

  /**
   * 15. 腾讯企鹅号长文模式（om.qq.com，modality === "article"）：
   * 切换「图文/文章发布」入口 -> 点击切换原生 Markdown 编辑器 -> 填入 6..30 字标题、Markdown 正文（CodeMirror/textarea/contenteditable）、<=300 字摘要与回车标签。
   */
  function writeRawMarkdownToEditor(editorEl, markdownText, doc, win) {
    if (!editorEl) return false;
    // 1. CodeMirror 5 实例挂载在容器 DOM 节点上（el.CodeMirror.setValue）
    const cmHost =
      editorEl.CodeMirror
        ? editorEl
        : (editorEl.closest && editorEl.closest(".CodeMirror"));
    if (cmHost && cmHost.CodeMirror && typeof cmHost.CodeMirror.setValue === "function") {
      cmHost.CodeMirror.setValue(markdownText);
      return true;
    }

    const tag = String(editorEl.tagName || "").toUpperCase();
    if (tag === "TEXTAREA" || tag === "INPUT") {
      setNativeControlValue(editorEl, markdownText, win);
      return true;
    }

    if (typeof editorEl.focus === "function") {
      editorEl.focus();
    }
    editorEl.dispatchEvent(makeInputEvent(win, "beforeinput", markdownText, "insertText"));
    editorEl.textContent = markdownText;
    editorEl.dispatchEvent(makeInputEvent(win, "input", markdownText, "insertText"));
    editorEl.dispatchEvent(makeEvent(win, "change"));
    editorEl.dispatchEvent(makeEvent(win, "blur"));
    return Boolean(doc);
  }

  async function adaptPenguinArticle(ctx) {
    const { doc, win, posterFile, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const limits = PLATFORM_LIMITS.penguin;
    const articleDescMax = limits.articleDescMax || 300;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    // 若当前在企鹅号首页，先切换图文/文章发布入口
    await clickEntryOrSubTabIfPresent(
      doc,
      win,
      ['[data-testid="penguin-article-entry"]', 'a[href*="article"]', 'a[href*="news"]'],
      ["图文发布", "发布图文", "文章发布", "发布文章", "发图文", "写文章", "图文"],
      pollIntervalMs,
    );

    // Stage 5 升级：若当前长文携带本地内嵌配图（inline_image）且页面呈现富文本编辑器（contenteditable / UEditor），
    // 则保留在富文本模式走 L2/L1 图床交错注入以完整保留本地多图；若无内嵌配图或页面仅呈现 Markdown 编辑器，则 100% 兼容 Stage 2 原生 Markdown 逻辑！
    const inlineImagesMap = resolveInlineImagesMapFromContext(ctx);
    const richPayload =
      (ctx.articleRich && typeof ctx.articleRich.fullHtml === "string" && ctx.articleRich)
      || (target && target.articleRich && typeof target.articleRich.fullHtml === "string" && target.articleRich)
      || null;
    const hasInlineImages =
      Object.keys(inlineImagesMap).length > 0
      || Boolean(richPayload && Array.isArray(richPayload.segments) && richPayload.segments.some((s) => s && s.kind === "image"));

    if (hasInlineImages && richPayload) {
      const preRichSurface = resolveRichTextEditorSurface(doc, win, {
        editorSelectors: [
          '[data-testid="penguin-richtext-editor"]',
          '#om-richtext[contenteditable="true"]',
          '.edui-body-container[contenteditable="true"]',
          '.ql-editor[contenteditable="true"]',
          '.ProseMirror[contenteditable="true"]',
        ],
        iframeSelectors: ["iframe#ueditor_0", 'iframe[id^="ueditor_"]'],
      });
      if (preRichSurface) {
        return adaptHeterogeneousRichArticlePlatform(ctx, {
          platform: "penguin",
          label: "企鹅号图文",
          titleMax: limits.articleTitleMax || limits.titleMax,
          descMax: articleDescMax,
          maxTags: limits.maxTags,
          expectCoverCropModal: true,
          titleHigh: [
            '[data-testid="penguin-article-title-input"]',
            '[data-testid="penguin-title-input"]',
            'input[placeholder*="文章标题"]',
            'input[placeholder*="图文标题"]',
            'input[placeholder*="请输入标题"]',
            'textarea[placeholder*="请输入标题"]',
            'input[placeholder*="6-30"]',
            '.omui-article-title input',
            '.omui-input input[placeholder*="标题"]',
            '.article-title input',
          ],
          editorHigh: [
            '[data-testid="penguin-richtext-editor"]',
            '#om-richtext[contenteditable="true"]',
            '.edui-body-container[contenteditable="true"]',
            '.ql-editor[contenteditable="true"]',
          ],
          iframeSelectors: ["iframe#ueditor_0", 'iframe[id^="ueditor_"]'],
          summarySelectors: [
            '[data-testid="penguin-summary-input"]',
            '[data-testid="penguin-desc-editor"]',
            'textarea[placeholder*="摘要"]',
            'textarea[placeholder*="简介"]',
            'textarea[placeholder*="导语"]',
            'input[placeholder*="摘要"]',
            '.article-abstract textarea',
            '.omui-summary textarea',
          ],
          tagSelectors: [
            '[data-testid="penguin-tag-input"]',
            'input[placeholder*="标签"]',
            'input[placeholder*="回车"]',
            '.omui-taginput input',
            '.tag-input input',
          ],
          submitLabels: ["发布", "发表"],
        });
      }
    }

    const markdownBody =
      (await resolveMarkdownFromContext(ctx))
      || (richPayload && typeof richPayload.plainText === "string" ? richPayload.plainText : "");
    if (!markdownBody) {
      return { status: "failed", note: "企鹅号长文预填缺少有效的 Markdown 正文内容。" };
    }

    // 若存在切换原生 Markdown 编辑器的按钮/页签，自动切至 Markdown 模式
    const switchedMd = await clickEntryOrSubTabIfPresent(
      doc,
      win,
      ['[data-testid="penguin-markdown-switch"]', '[data-editor-mode="markdown"]'],
      [
        "Markdown",
        "Markdown编辑器",
        "Markdown 编辑器",
        "切换Markdown",
        "切换 Markdown",
        "切换Markdown编辑器",
        "切换 Markdown 编辑器",
        "MD编辑器",
      ],
      pollIntervalMs,
      { kind: "toolbar" },
    );
    if (switchedMd) {
      // 部分版本切换 Markdown 会弹出「切换为 Markdown 编辑器」确认框（严格限定含 Markdown 字样，绝不触碰离开/删除弹窗）
      const dialogs = queryDeepSelectorAll(doc, '[role="dialog"], .omui-dialog, .ant-modal');
      for (let i = 0; i < dialogs.length; i++) {
        const dlg = dialogs[i];
        if (isElementHidden(dlg, win)) continue;
        const dlgText = normalizeText(dlg.textContent);
        if (
          /markdown/i.test(dlgText)
          && !dlgText.includes("删除")
          && !dlgText.includes("离开")
        ) {
          const btns = dlg.querySelectorAll('button, [role="button"]');
          for (let j = 0; j < btns.length; j++) {
            const bText = normalizeText(btns[j].textContent);
            if (
              (bText === "确定" || bText === "确认" || bText === "切换" || bText === "确认切换" || bText === "继续切换")
              && !isButtonDisabled(btns[j])
            ) {
              btns[j].click();
              await sleep(Math.min(pollIntervalMs, 25));
              break;
            }
          }
        }
      }
    }

    const titleHigh = [
      '[data-testid="penguin-article-title-input"]',
      '[data-testid="penguin-title-input"]',
      'input[placeholder*="文章标题"]',
      'input[placeholder*="图文标题"]',
      'input[placeholder*="请输入标题"]',
      'textarea[placeholder*="请输入标题"]',
      'input[placeholder*="6-30"]',
      '.omui-article-title input',
      '.omui-input input[placeholder*="标题"]',
      '.article-title input',
    ];
    const titleFallback = ['input[placeholder*="标题"]', 'textarea[placeholder*="标题"]'];

    const mdEditorHigh = [
      '[data-testid="penguin-markdown-editor"]',
      '[data-testid="penguin-article-body"]',
      '.CodeMirror',
      '.cm-content[contenteditable="true"]',
      '.markdown-editor textarea',
      '.md-editor textarea',
      'textarea[placeholder*="Markdown" i]',
      'textarea[placeholder*="请输入正文"]',
      'textarea[placeholder*="正文"]',
      '.markdown-editor [contenteditable="true"]',
      '[contenteditable="true"][data-placeholder*="正文"]',
      '[contenteditable="true"][placeholder*="正文"]',
    ];
    const mdEditorFallback = ['.ql-editor[contenteditable="true"]', '[contenteditable="true"]'];

    const titleMatch = await waitForActiveScopedField(
      doc,
      win,
      titleHigh,
      titleFallback,
      isAutoSubmit,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
      (el) => !isLikelySearchInput(el),
    );
    const bodyMatch = await waitForActiveScopedField(
      doc,
      win,
      mdEditorHigh,
      mdEditorFallback,
      isAutoSubmit,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
      (el) => el !== titleMatch.element,
    );

    const titleInput = titleMatch.element;
    const bodyEditor = bodyMatch.element;

    if (hasExplicitArticleLoginGate(doc, win, Boolean(titleInput || bodyEditor))) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }
    if (isAutoSubmit && (!titleInput || !bodyEditor)) {
      return {
        status: "prefilled",
        note: STRICT_SELECTOR_DOWNGRADE_NOTE,
      };
    }
    if (!titleInput && !bodyEditor) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const title = sliceChars(String(target.title || "").trim(), limits.titleMax);
    const summary = sliceChars(String(target.description || "").trim(), articleDescMax);
    const tags = sanitizeTagList(target.tags, limits.maxTags, limits.tagMax);

    if (titleInput && title) {
      setNativeControlValue(titleInput, title, win);
    }

    if (bodyEditor) {
      writeRawMarkdownToEditor(bodyEditor, markdownBody, doc, win);
    }

    const summaryInput = findActivePanelField(
      doc,
      win,
      [
        '[data-testid="penguin-summary-input"]',
        '[data-testid="penguin-desc-editor"]',
        'textarea[placeholder*="摘要"]',
        'textarea[placeholder*="简介"]',
        'textarea[placeholder*="导语"]',
        'input[placeholder*="摘要"]',
        '.article-abstract textarea',
        '.omui-summary textarea',
      ],
      (el) => el !== bodyEditor && el !== titleInput && !isLikelySearchInput(el),
    );
    if (summaryInput && summary) {
      const sTag = String(summaryInput.tagName || "").toUpperCase();
      if (sTag === "TEXTAREA" || sTag === "INPUT") {
        setNativeControlValue(summaryInput, summary, win);
      } else {
        writeRawMarkdownToEditor(summaryInput, summary, doc, win);
      }
    }

    const tagInput = findActivePanelField(
      doc,
      win,
      [
        '[data-testid="penguin-tag-input"]',
        'input[placeholder*="标签"]',
        'input[placeholder*="回车"]',
        '.omui-taginput input',
        '.tag-input input',
      ],
      (el) => el !== titleInput && el !== summaryInput && !isLikelySearchInput(el),
    );
    if (tagInput && tags.length > 0) {
      await fillSeparateTagInput(tagInput, tags, win, options);
    }

    if (posterFile) {
      const coverInput = findArticleImageCoverInput(doc, null);
      if (coverInput) {
        assignFileToInput(coverInput, posterFile, win);
        ctx.posterInjected = true;
      }
    }

    // R2-07：当企鹅号长文含内嵌配图（articleRich 含 image 段、已接收 inlineImageFiles 或正文残留 [配图：...] 占位），
    // 却因页面未提供富文本编辑器而降级至 Markdown 文本框时，挂载悬浮配图托盘并强制停在 status: "prefilled"，严禁在 auto_submit 下直接发出占位符！
    const hasMarkdownImagePlaceholder = /(?:\[配图[：:]|【插图\s*\d+|frame-media:\/\/)/.test(markdownBody);
    const hasInlineFilesArray = Array.isArray(ctx.inlineImageFiles) && ctx.inlineImageFiles.length > 0;
    if (hasInlineImages || hasInlineFilesArray || hasMarkdownImagePlaceholder) {
      const trayItems = [];
      if (richPayload && Array.isArray(richPayload.segments)) {
        const imgSegs = richPayload.segments.filter((s) => s && s.kind === "image");
        for (let i = 0; i < imgSegs.length; i++) {
          const seg = imgSegs[i];
          trayItems.push({
            index: i + 1,
            slotKey: seg.slotKey,
            assetKey: seg.assetKey,
            caption: seg.caption,
            alt: seg.alt,
            file: inlineImagesMap[seg.assetKey] || (hasInlineFilesArray ? ctx.inlineImageFiles[i] : null) || null,
            status: "pending",
          });
        }
      } else {
        const mapKeys = Object.keys(inlineImagesMap);
        if (mapKeys.length > 0) {
          for (let i = 0; i < mapKeys.length; i++) {
            trayItems.push({
              index: i + 1,
              slotKey: mapKeys[i],
              assetKey: mapKeys[i],
              caption: null,
              alt: null,
              file: inlineImagesMap[mapKeys[i]],
              status: "pending",
            });
          }
        } else if (hasInlineFilesArray) {
          for (let i = 0; i < ctx.inlineImageFiles.length; i++) {
            trayItems.push({
              index: i + 1,
              slotKey: `inline_${i + 1}`,
              assetKey: `inline:${i}`,
              caption: null,
              alt: null,
              file: ctx.inlineImageFiles[i],
              status: "pending",
            });
          }
        }
      }
      if (trayItems.length > 0) {
        mountArticleImageTray({
          doc,
          win,
          title: title || String(target.title || ""),
          sanitizedCounts: richPayload ? richPayload.sanitizedCounts : undefined,
          items: trayItems,
        });
      }
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(
          "企鹅号当前处于 Markdown 编辑模式，正文内含待上传图床的配图占位符（已保留预填并展开配图悬浮托盘），已安全拦截自动发布供人工补贴核对。",
          ctx,
        ),
      };
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeArticleByMode(ctx, null, ["发布", "发表"], { scheduleResult });
  }

  // —— Stage 5：L1 Shadow DOM 悬浮配图托盘 + L2 原生图床交错粘贴引擎 + 8 大富文本长文适配器 ——

  function escapeHtmlText(raw) {
    return String(raw || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function escapeHtmlAttr(raw) {
    return escapeHtmlText(raw).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function buildL1ImageAnchorHtml(segment, oneBasedIndex) {
    const slotKey = (segment && typeof segment.slotKey === "string" && segment.slotKey) || `slot_${oneBasedIndex}`;
    const label =
      (segment && typeof segment.caption === "string" && segment.caption.trim())
      || (segment && typeof segment.alt === "string" && segment.alt.trim())
      || slotKey;
    return (
      `<p data-frame-image-slot="${escapeHtmlAttr(slotKey)}" data-frame-image-index="${oneBasedIndex}">`
      + `<strong>【插图 ${oneBasedIndex}：${escapeHtmlText(label)}】</strong></p>`
    );
  }

  /**
   * 客户端富文本片段防御性白名单净化：剥离任何 <script>/<iframe>/<object>/<embed> 与内联事件/javascript: 属性。
   */
  function sanitizeRichHtmlFragment(rawHtml, ownerDoc) {
    const html = String(rawHtml || "").trim();
    if (!html || !ownerDoc || typeof ownerDoc.createElement !== "function") return "";
    const container = ownerDoc.createElement("div");
    container.innerHTML = html;
    const forbidden = container.querySelectorAll("script, iframe, object, embed, form, meta, link, base, style");
    for (let i = 0; i < forbidden.length; i++) {
      forbidden[i].remove();
    }
    const allNodes = container.querySelectorAll("*");
    for (let i = 0; i < allNodes.length; i++) {
      const el = allNodes[i];
      const attrs = el.attributes ? Array.from(el.attributes) : [];
      for (let a = 0; a < attrs.length; a++) {
        const attrName = String(attrs[a].name || "").toLowerCase();
        const attrVal = String(attrs[a].value || "").trim();
        if (attrName.startsWith("on") || attrName === "srcdoc") {
          el.removeAttribute(attrs[a].name);
          continue;
        }
        if ((attrName === "href" || attrName === "src" || attrName === "xlink:href") && /^\s*(?:javascript|vbscript|data:text\/html)/i.test(attrVal)) {
          el.removeAttribute(attrs[a].name);
        }
      }
    }
    return container.innerHTML;
  }

  async function convertImageFileToPngBlob(file, doc, win) {
    const BlobCtor = (win && win.Blob) || root.Blob;
    if (!file) {
      throw new Error("缺少待复制的原图文件。");
    }
    const lowerMime = String(file.type || "").toLowerCase();
    if (lowerMime === "image/png") {
      return file;
    }

    // JPEG / WEBP 等非 PNG 原图尝试经 <canvas> 转为标准 image/png，保证浏览器 ClipboardItem("image/png") 100% 兼容
    const isUnmockedJsdomCanvas = Boolean(
      win
      && win.navigator
      && /jsdom/i.test(String(win.navigator.userAgent || ""))
      && !win.__FRAME_TEST_CANVAS_MOCKED__,
    );
    if (!isUnmockedJsdomCanvas && doc && typeof doc.createElement === "function") {
      const canvas = doc.createElement("canvas");
      let ctx2d = null;
      if (canvas && typeof canvas.getContext === "function") {
        try {
          ctx2d = canvas.getContext("2d");
        } catch (_canvasErr) {
          ctx2d = null;
        }
      }
      if (ctx2d && typeof canvas.toBlob === "function") {
        const URLObj = (win && win.URL) || root.URL;
        let tempUrl = "";
        try {
          let sourceDrawable = null;
          let width = 0;
          let height = 0;
          if (win && typeof win.createImageBitmap === "function") {
            sourceDrawable = await win.createImageBitmap(file);
            width = sourceDrawable.width || 0;
            height = sourceDrawable.height || 0;
          } else if (win && typeof win.Image === "function" && URLObj && typeof URLObj.createObjectURL === "function") {
            tempUrl = URLObj.createObjectURL(file);
            sourceDrawable = await new Promise((resolve, reject) => {
              const img = new win.Image();
              img.onload = () => resolve(img);
              img.onerror = () => reject(new Error("加载原图至画布失败。"));
              img.src = tempUrl;
            });
            width = sourceDrawable.naturalWidth || sourceDrawable.width || 0;
            height = sourceDrawable.naturalHeight || sourceDrawable.height || 0;
          }
          if (sourceDrawable && width > 0 && height > 0) {
            canvas.width = width;
            canvas.height = height;
            ctx2d.drawImage(sourceDrawable, 0, 0);
            if (typeof sourceDrawable.close === "function") {
              sourceDrawable.close();
            }
            const converted = await new Promise((resolve) => {
              canvas.toBlob((blob) => resolve(blob), "image/png");
            });
            if (converted) {
              return converted;
            }
          }
        } finally {
          if (tempUrl && URLObj && typeof URLObj.revokeObjectURL === "function") {
            URLObj.revokeObjectURL(tempUrl);
          }
        }
      }
    }

    if (typeof BlobCtor === "function" && typeof file.arrayBuffer === "function") {
      const buf = await file.arrayBuffer();
      return new BlobCtor([buf], { type: "image/png" });
    }
    return file;
  }

  /**
   * L1 高可靠 Shadow DOM 隔离配图悬浮托盘（#frame-cn-article-image-tray-host + attachShadow({ mode: "open" })）：
   * - 彻底隔离创作者页面全局 CSS 污染；
   * - 展示文章标题、合规净化统计徽章及插图 1..N 状态卡片（已自动插入 ✓ / 待粘贴 / 已复制 ✓）；
   * - 支持真实点击手势下 navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]) 一键复制原图 + 下载兜底；
   * - 点击收起或关闭时立即调用 URL.revokeObjectURL 释放全部缩略图句柄，零内存泄漏。
   */
  function mountArticleImageTray(options) {
    const doc = (options && options.doc) || root.document;
    const win = (options && options.win) || root.window;
    if (!doc || !doc.createElement) return null;

    const existingHost = doc.getElementById(ARTICLE_IMAGE_TRAY_HOST_ID);
    if (existingHost) {
      if (typeof existingHost.__frameTrayDestroy === "function") {
        existingHost.__frameTrayDestroy();
      } else {
        existingHost.remove();
      }
    }

    const mountParent = doc.body || doc.documentElement;
    if (!mountParent) return null;

    const host = doc.createElement("div");
    host.id = ARTICLE_IMAGE_TRAY_HOST_ID;
    host.setAttribute("data-testid", ARTICLE_IMAGE_TRAY_HOST_ID);
    const shadow = host.attachShadow({ mode: "open" });

    const URLObj = (win && win.URL) || root.URL;
    const activeObjectUrls = new Map();
    let revokedCount = 0;
    let collapsed = false;

    const styleEl = doc.createElement("style");
    styleEl.textContent = `
      :host {
        --tray-bg: rgba(15, 16, 18, 0.96);
        --tray-surface: rgba(26, 28, 34, 0.98);
        --tray-border: rgba(255, 255, 255, 0.14);
        --tray-border-highlight: rgba(251, 191, 36, 0.65);
        --tray-ink: rgb(244, 245, 248);
        --tray-muted: rgb(156, 163, 175);
        --tray-green: rgb(52, 211, 153);
        --tray-amber: rgb(251, 191, 36);
        --tray-blue: rgb(96, 165, 250);
        --tray-cta-bg: rgb(244, 245, 248);
        --tray-cta-ink: rgb(10, 11, 13);
        all: initial;
        position: fixed;
        top: 72px;
        right: 16px;
        z-index: 2147483640;
        font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif;
        color: var(--tray-ink);
      }
      .tray-shell {
        width: 328px;
        max-height: calc(100vh - 96px);
        display: flex;
        flex-direction: column;
        background: var(--tray-bg);
        border: 1px solid var(--tray-border);
        border-radius: 12px;
        box-shadow: 0 18px 42px rgba(0, 0, 0, 0.45);
        overflow: hidden;
        font-size: 12px;
        line-height: 1.45;
      }
      .tray-header {
        padding: 10px 12px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        border-bottom: 1px solid var(--tray-border);
      }
      .tray-brand {
        font-size: 12px;
        font-weight: 600;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .tray-head-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }
      .tray-ghost-btn {
        appearance: none;
        background: transparent;
        color: var(--tray-muted);
        border: 1px solid var(--tray-border);
        border-radius: 999px;
        padding: 2px 8px;
        font-size: 11px;
        cursor: pointer;
      }
      .tray-meta {
        padding: 8px 12px;
        border-bottom: 1px solid var(--tray-border);
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .tray-article-title {
        font-weight: 500;
        color: var(--tray-ink);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .tray-sanitized-badge {
        display: inline-flex;
        align-items: center;
        align-self: flex-start;
        padding: 2px 8px;
        border-radius: 999px;
        font-size: 11px;
        color: var(--tray-blue);
        border: 1px solid rgba(96, 165, 250, 0.35);
        background: rgba(96, 165, 250, 0.12);
      }
      .tray-feedback {
        margin: 0;
        padding: 6px 12px;
        font-size: 11px;
        color: var(--tray-amber);
        border-bottom: 1px solid var(--tray-border);
      }
      .tray-list {
        padding: 10px 12px;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .tray-card {
        display: flex;
        gap: 10px;
        padding: 8px;
        border-radius: 9px;
        background: var(--tray-surface);
        border: 1px solid var(--tray-border);
      }
      .tray-card[data-highlighted="true"] {
        border-color: var(--tray-border-highlight);
      }
      .tray-thumb {
        width: 56px;
        height: 56px;
        border-radius: 6px;
        object-fit: cover;
        background: rgba(255, 255, 255, 0.06);
        flex-shrink: 0;
      }
      .tray-card-body {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .tray-card-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
      }
      .tray-card-index {
        font-weight: 600;
      }
      .tray-status-pill {
        font-size: 11px;
        padding: 1px 7px;
        border-radius: 999px;
        border: 1px solid var(--tray-border);
      }
      .tray-status-pill[data-status="inserted"],
      .tray-status-pill[data-status="copied"] {
        color: var(--tray-green);
        border-color: rgba(52, 211, 153, 0.4);
      }
      .tray-status-pill[data-status="pending"] {
        color: var(--tray-amber);
        border-color: var(--tray-border-highlight);
      }
      .tray-caption {
        color: var(--tray-muted);
        font-size: 11px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .tray-actions {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-top: 2px;
      }
      .tray-copy-btn {
        appearance: none;
        background: var(--tray-cta-bg);
        color: var(--tray-cta-ink);
        border: none;
        border-radius: 999px;
        padding: 3px 10px;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
      }
      .tray-download-link {
        color: var(--tray-muted);
        font-size: 11px;
        text-decoration: underline;
      }
    `;
    shadow.appendChild(styleEl);

    const shell = doc.createElement("section");
    shell.className = "tray-shell";
    shell.setAttribute("role", "complementary");
    shell.setAttribute("aria-label", "Frame 长文配图辅助托盘");

    const header = doc.createElement("div");
    header.className = "tray-header";
    const brand = doc.createElement("span");
    brand.className = "tray-brand";
    brand.textContent = "Frame 配图辅助托盘";

    const headActions = doc.createElement("div");
    headActions.className = "tray-head-actions";
    const toggleBtn = doc.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "tray-ghost-btn";
    toggleBtn.setAttribute("data-testid", "tray-toggle-btn");
    toggleBtn.textContent = "收起";

    const closeBtn = doc.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "tray-ghost-btn";
    closeBtn.setAttribute("data-testid", "tray-close-btn");
    closeBtn.textContent = "关闭";

    headActions.appendChild(toggleBtn);
    headActions.appendChild(closeBtn);
    header.appendChild(brand);
    header.appendChild(headActions);
    shell.appendChild(header);

    const metaBox = doc.createElement("div");
    metaBox.className = "tray-meta";
    const titleEl = doc.createElement("div");
    titleEl.className = "tray-article-title";
    titleEl.setAttribute("data-testid", "tray-article-title");
    titleEl.textContent = (options && typeof options.title === "string" && options.title.trim()) || "带配图深度长文";

    const counts = (options && options.sanitizedCounts) || {};
    const externalCount = Math.max(0, Number(counts.externalLinks || 0)) + Math.max(0, Number(counts.bareUrls || 0));
    const leadGenCount = Math.max(0, Number(counts.leadGenPhrases || 0));
    const sanitizedBadge = doc.createElement("span");
    sanitizedBadge.className = "tray-sanitized-badge";
    sanitizedBadge.setAttribute("data-testid", "tray-sanitized-badge");
    sanitizedBadge.textContent =
      externalCount > 0 || leadGenCount > 0
        ? `已净化 ${externalCount} 处外链 / ${leadGenCount} 处导流词`
        : "合规净化已核验（0 外链 / 0 导流词）";

    metaBox.appendChild(titleEl);
    metaBox.appendChild(sanitizedBadge);
    shell.appendChild(metaBox);

    const feedbackEl = doc.createElement("p");
    feedbackEl.className = "tray-feedback";
    feedbackEl.setAttribute("data-testid", "tray-feedback");
    feedbackEl.hidden = true;
    shell.appendChild(feedbackEl);

    const setFeedback = (msg) => {
      const text = String(msg || "").trim();
      feedbackEl.textContent = text;
      feedbackEl.hidden = !text;
    };

    const listEl = doc.createElement("div");
    listEl.className = "tray-list";
    listEl.setAttribute("data-testid", "tray-cards-list");
    shell.appendChild(listEl);

    const rawItems = Array.isArray(options && options.items) ? options.items : [];
    const cardRefs = [];

    function statusTextFor(status) {
      if (status === "inserted") return "已自动插入 ✓";
      if (status === "copied") return "已复制 ✓";
      return "待粘贴";
    }

    function revokeAllObjectUrls() {
      if (URLObj && typeof URLObj.revokeObjectURL === "function") {
        for (const url of activeObjectUrls.values()) {
          URLObj.revokeObjectURL(url);
          revokedCount += 1;
        }
      }
      activeObjectUrls.clear();
      for (let i = 0; i < cardRefs.length; i++) {
        cardRefs[i].thumbEl.removeAttribute("src");
        cardRefs[i].downloadEl.removeAttribute("href");
      }
    }

    function bindAllObjectUrls() {
      if (!URLObj || typeof URLObj.createObjectURL !== "function") return;
      for (let i = 0; i < cardRefs.length; i++) {
        const ref = cardRefs[i];
        if (!ref.item.file || activeObjectUrls.has(i)) continue;
        const blobUrl = URLObj.createObjectURL(ref.item.file);
        activeObjectUrls.set(i, blobUrl);
        ref.thumbEl.setAttribute("src", blobUrl);
        ref.downloadEl.setAttribute("href", blobUrl);
      }
    }

    for (let i = 0; i < rawItems.length; i++) {
      const item = rawItems[i];
      const oneBased = typeof item.index === "number" ? item.index : i + 1;
      const initialStatus = item.status === "inserted" ? "inserted" : (item.status === "copied" ? "copied" : "pending");
      const fileName = (item.file && item.file.name) || `inline-${String(oneBased).padStart(2, "0")}.png`;

      const card = doc.createElement("div");
      card.className = "tray-card";
      card.setAttribute("data-testid", "tray-image-card");
      card.setAttribute("data-slot-index", String(oneBased));
      card.setAttribute("data-asset-key", String(item.assetKey || `inline:${i}`));
      card.setAttribute("data-tray-status", initialStatus);
      card.setAttribute("data-highlighted", initialStatus === "pending" ? "true" : "false");

      const thumbEl = doc.createElement("img");
      thumbEl.className = "tray-thumb";
      thumbEl.setAttribute("data-testid", "tray-thumb");
      thumbEl.setAttribute("alt", item.alt || item.caption || `插图 ${oneBased}`);

      const cardBody = doc.createElement("div");
      cardBody.className = "tray-card-body";

      const topRow = doc.createElement("div");
      topRow.className = "tray-card-top";
      const idxSpan = doc.createElement("span");
      idxSpan.className = "tray-card-index";
      idxSpan.textContent = `插图 ${oneBased}`;

      const statusPill = doc.createElement("span");
      statusPill.className = "tray-status-pill";
      statusPill.setAttribute("data-testid", "tray-card-status");
      statusPill.setAttribute("data-status", initialStatus);
      statusPill.textContent = statusTextFor(initialStatus);

      topRow.appendChild(idxSpan);
      topRow.appendChild(statusPill);

      const capDiv = doc.createElement("div");
      capDiv.className = "tray-caption";
      capDiv.textContent = item.caption || item.alt || item.slotKey || fileName;

      const actionsRow = doc.createElement("div");
      actionsRow.className = "tray-actions";

      const copyBtn = doc.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "tray-copy-btn";
      copyBtn.setAttribute("data-testid", "tray-copy-btn");
      copyBtn.setAttribute("data-copy-index", String(oneBased));
      copyBtn.textContent = "一键复制原图";

      const downloadEl = doc.createElement("a");
      downloadEl.className = "tray-download-link";
      downloadEl.setAttribute("data-testid", "tray-download-link");
      downloadEl.setAttribute("download", fileName);
      downloadEl.textContent = "下载原图";

      copyBtn.addEventListener("click", () => {
        if (!item.file) {
          setFeedback(`插图 ${oneBased} 原图文件缺失，请重新发起分发。`);
          return;
        }
        const ClipboardItemCtor = (win && win.ClipboardItem) || root.ClipboardItem;
        const clipboardApi = win && win.navigator && win.navigator.clipboard;
        if (!clipboardApi || typeof clipboardApi.write !== "function" || typeof ClipboardItemCtor !== "function") {
          setFeedback("当前浏览器环境不支持 ClipboardItem 剪贴板写入原图，请点击「下载原图」保存后拖入编辑器。");
          return;
        }
        copyBtn.disabled = true;
        void convertImageFileToPngBlob(item.file, doc, win)
          .then((pngBlob) => {
            const clipItem = new ClipboardItemCtor({ "image/png": pngBlob });
            return clipboardApi.write([clipItem]);
          })
          .then(() => {
            copyBtn.disabled = false;
            card.setAttribute("data-tray-status", "copied");
            card.setAttribute("data-highlighted", "false");
            statusPill.setAttribute("data-status", "copied");
            statusPill.textContent = statusTextFor("copied");
            setFeedback(`已复制插图 ${oneBased} 原图，请点击正文【插图 ${oneBased}】处按 Ctrl/Cmd+V 粘贴。`);
          })
          .catch((err) => {
            copyBtn.disabled = false;
            setFeedback(
              err instanceof Error
                ? `复制原图失败（${err.message}），请使用右侧「下载原图」。`
                : "复制原图失败，请使用右侧「下载原图」。",
            );
          });
      });

      actionsRow.appendChild(copyBtn);
      actionsRow.appendChild(downloadEl);
      cardBody.appendChild(topRow);
      cardBody.appendChild(capDiv);
      cardBody.appendChild(actionsRow);
      card.appendChild(thumbEl);
      card.appendChild(cardBody);
      listEl.appendChild(card);

      cardRefs.push({ item, card, thumbEl, downloadEl, statusPill });
    }

    bindAllObjectUrls();

    function collapse() {
      if (collapsed) return;
      collapsed = true;
      listEl.hidden = true;
      metaBox.hidden = true;
      toggleBtn.textContent = "展开";
      // 收起时立即释放全部 URL.createObjectURL 缩略图句柄，防止长文多图驻留内存泄漏
      revokeAllObjectUrls();
    }

    function expand() {
      if (!collapsed) return;
      collapsed = false;
      listEl.hidden = false;
      metaBox.hidden = false;
      toggleBtn.textContent = "收起";
      bindAllObjectUrls();
    }

    function destroy() {
      revokeAllObjectUrls();
      if (host.parentNode) {
        host.remove();
      }
    }

    toggleBtn.addEventListener("click", () => {
      if (collapsed) expand();
      else collapse();
    });
    closeBtn.addEventListener("click", () => {
      destroy();
    });

    host.__frameTrayDestroy = destroy;
    shadow.appendChild(shell);
    mountParent.appendChild(host);

    return {
      host,
      shadowRoot: shadow,
      collapse,
      expand,
      destroy,
      getRevokedObjectUrlCount() {
        return revokedCount;
      },
      getActiveObjectUrlCount() {
        return activeObjectUrls.size;
      },
    };
  }

  function isInsideArticleTray(el) {
    if (!el) return false;
    let curr = el;
    let depth = 0;
    while (curr && depth < 32) {
      depth += 1;
      if (curr.id === ARTICLE_IMAGE_TRAY_HOST_ID) return true;
      if (curr.parentElement) {
        curr = curr.parentElement;
      } else if (curr.parentNode && curr.parentNode.host) {
        curr = curr.parentNode.host;
      } else {
        break;
      }
    }
    return false;
  }

  function isFormalUploadedCdnImageSrc(imgEl) {
    if (!imgEl || !imgEl.isConnected) return false;
    const checkStatusOwner = (node) => {
      if (!node || typeof node.getAttribute !== "function") return "ok";
      const errAttr = String(node.getAttribute("data-upload-error") || "").toLowerCase();
      const stateAttr = String(
        node.getAttribute("data-upload-state")
        || node.getAttribute("data-status")
        || node.getAttribute("data-image-status")
        || "",
      ).toLowerCase();
      const uploadingAttr = String(node.getAttribute("data-uploading") || "").toLowerCase();
      const cls = typeof node.className === "string" ? node.className.toLowerCase() : "";
      if (
        errAttr === "true"
        || stateAttr === "error"
        || stateAttr === "failed"
        || cls.includes("upload-error")
        || cls.includes("img-error")
        || cls.includes("image-error")
      ) {
        return "error";
      }
      if (
        uploadingAttr === "true"
        || stateAttr === "uploading"
        || stateAttr === "pending"
        || cls.includes("uploading")
        || cls.includes("is-uploading")
      ) {
        return "uploading";
      }
      return "ok";
    };

    const selfState = checkStatusOwner(imgEl);
    if (selfState !== "ok") return false;
    const wrapper = imgEl.closest
      ? imgEl.closest('[data-upload-state], [data-upload-error], [data-status], [data-uploading], figure, [class*="image"], [class*="img"]')
      : null;
    if (wrapper && checkStatusOwner(wrapper) !== "ok") return false;

    if (String(imgEl.getAttribute("data-placeholder") || "").toLowerCase() === "true") {
      return false;
    }

    const rawSrc = String(imgEl.getAttribute("src") || imgEl.src || "").trim();
    if (!rawSrc) return false;
    if (/^(?:blob:|data:|frame-media:|about:|javascript:|chrome-extension:|moz-extension:|http:\/\/)/i.test(rawSrc)) {
      return false;
    }
    try {
      const parsed = new URL(rawSrc);
      if (parsed.protocol !== "https:" || !parsed.hostname) {
        return false;
      }
      return true;
    } catch (_urlErr) {
      return false;
    }
  }

  function hasExplicitImageUploadError(imgEl) {
    if (!imgEl) return false;
    const checkErr = (node) => {
      if (!node || typeof node.getAttribute !== "function") return false;
      const errAttr = String(node.getAttribute("data-upload-error") || "").toLowerCase();
      const stateAttr = String(
        node.getAttribute("data-upload-state")
        || node.getAttribute("data-status")
        || node.getAttribute("data-image-status")
        || "",
      ).toLowerCase();
      const cls = typeof node.className === "string" ? node.className.toLowerCase() : "";
      return (
        errAttr === "true"
        || stateAttr === "error"
        || stateAttr === "failed"
        || cls.includes("upload-error")
        || cls.includes("img-error")
      );
    };
    if (checkErr(imgEl)) return true;
    const wrapper = imgEl.closest
      ? imgEl.closest('[data-upload-state], [data-upload-error], [data-status], figure, [class*="upload"]')
      : null;
    return Boolean(wrapper && checkErr(wrapper));
  }

  function isCoverOrPosterFileInput(inputEl) {
    if (!inputEl) return false;
    const collectAttr = (node) => {
      if (!node || typeof node.getAttribute !== "function") return "";
      return [
        node.getAttribute("data-testid") || "",
        node.getAttribute("aria-label") || "",
        node.getAttribute("name") || "",
        node.id || "",
        typeof node.className === "string" ? node.className : "",
      ].join(" ").toLowerCase();
    };
    let signals = collectAttr(inputEl);
    let curr = inputEl.parentElement;
    let depth = 0;
    while (curr && depth < 6) {
      depth += 1;
      signals += ` ${collectAttr(curr)}`;
      const txt = normalizeText(curr.textContent);
      if (txt && txt.length <= 36) {
        signals += ` ${txt.toLowerCase()}`;
      }
      curr = curr.parentElement;
    }
    return /(?:cover|poster|writecover|titleimage|head-img|head_img|banner-upload|thumb-upload|封面|题图|头图)/.test(signals);
  }

  function findInlineBodyImageFileInput(rootDoc, editorDoc, rootWin, excludeInputs) {
    const excluded = new Set(Array.isArray(excludeInputs) ? excludeInputs.filter(Boolean) : []);
    const preferredSelectors = [
      '[data-testid*="inline-image-input"]',
      '[data-testid*="editor-image-input"]',
      '[data-testid*="body-image-input"]',
      '.edui-toolbar input[type="file"]',
      '.ql-toolbar input[type="file"]',
      '[class*="editor-toolbar"] input[type="file"]',
      '[class*="richtext-toolbar"] input[type="file"]',
      '[class*="toolbar"] input[type="file"]',
    ];
    const searchDocs = editorDoc && editorDoc !== rootDoc ? [editorDoc, rootDoc] : [rootDoc];

    for (let d = 0; d < searchDocs.length; d++) {
      const targetDoc = searchDocs[d];
      if (!targetDoc) continue;
      for (let s = 0; s < preferredSelectors.length; s++) {
        const matches = queryDeepSelectorAll(targetDoc, preferredSelectors[s]);
        for (let i = 0; i < matches.length; i++) {
          const el = matches[i];
          if (excluded.has(el) || isInsideArticleTray(el)) continue;
          if (isCoverOrPosterFileInput(el) || isVideoOnlyFileInput(el)) continue;
          if (isImageAcceptingFileInput(el)) return el;
        }
      }
    }

    for (let d = 0; d < searchDocs.length; d++) {
      const targetDoc = searchDocs[d];
      if (!targetDoc) continue;
      const allFileInputs = queryDeepSelectorAll(targetDoc, 'input[type="file"]');
      for (let i = 0; i < allFileInputs.length; i++) {
        const el = allFileInputs[i];
        if (excluded.has(el) || isInsideArticleTray(el)) continue;
        if (el.parentElement && isElementHidden(el.parentElement, rootWin)) continue;
        if (isCoverOrPosterFileInput(el) || isVideoOnlyFileInput(el)) continue;
        if (!isImageAcceptingFileInput(el)) continue;
        const inEditorContext = Boolean(
          el.closest
          && el.closest(
            '[class*="editor"], [class*="richtext"], [class*="opus"], [class*="ueditor"], [class*="prose"], [data-testid*="editor"]',
          ),
        );
        if (inEditorContext) return el;
      }
    }
    return null;
  }

  function resolveSameOriginEditorIframeSurface(doc, win, iframeSelectors) {
    const selectors = [
      ...(Array.isArray(iframeSelectors) ? iframeSelectors : []),
      "iframe#ueditor_0",
      'iframe[id^="ueditor_"]',
      ".edui-editor-iframeholder iframe",
      "iframe.ql-editor-iframe",
      '[data-testid*="editor-iframe"]',
      '[data-testid*="ueditor-iframe"]',
      "iframe",
    ];
    const iframes = queryDeepSelectorAll(doc, selectors);
    for (let i = 0; i < iframes.length; i++) {
      const iframe = iframes[i];
      if (!iframe || isElementHidden(iframe, win) || isInsideArticleTray(iframe)) continue;
      try {
        const frameDoc = iframe.contentDocument;
        const frameWin = iframe.contentWindow || win;
        if (!frameDoc || !frameDoc.body) continue;
        const body = frameDoc.body;
        const iframeId = String(iframe.id || "").toLowerCase();
        const iframeCls = typeof iframe.className === "string" ? iframe.className.toLowerCase() : "";
        const bodyCls = typeof body.className === "string" ? body.className.toLowerCase() : "";
        const isEditableFrame =
          iframeId.startsWith("ueditor_")
          || iframeCls.includes("ueditor")
          || iframeCls.includes("editor")
          || String(frameDoc.designMode || "").toLowerCase() === "on"
          || body.isContentEditable === true
          || String(body.getAttribute("contenteditable") || "").toLowerCase() === "true"
          || bodyCls.includes("view")
          || bodyCls.includes("ql-editor")
          || bodyCls.includes("prosemirror");
        if (isEditableFrame) {
          const innerEditable =
            (String(body.getAttribute("contenteditable") || "").toLowerCase() === "true" || body.isContentEditable || iframeId.startsWith("ueditor_") || String(frameDoc.designMode || "").toLowerCase() === "on")
              ? body
              : (frameDoc.querySelector('[contenteditable="true"]') || body);
          return {
            editorEl: innerEditable,
            editorDoc: frameDoc,
            editorWin: frameWin,
            isIframe: true,
            iframeEl: iframe,
          };
        }
      } catch (_crossOriginErr) {
        // 跨域广告或第三方嵌入式 iframe 安全跳过
      }
    }
    return null;
  }

  function resolveRichTextEditorSurface(doc, win, config) {
    const excludeSet = new Set(Array.isArray(config && config.excludeElements) ? config.excludeElements.filter(Boolean) : []);
    const preferIframeFirst = Boolean(config && config.preferIframeFirst);

    const isEligibleMainDocEditable = (el) => {
      if (!el || excludeSet.has(el) || isInsideArticleTray(el) || isElementHidden(el, win)) return false;
      const tag = String(el.tagName || "").toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA") return false;
      if (el.closest && el.closest(".CodeMirror, .markdown-editor, .md-editor")) return false;
      const ph = String(
        el.getAttribute?.("placeholder")
        || el.getAttribute?.("data-placeholder")
        || el.getAttribute?.("aria-label")
        || "",
      );
      if (ph && /(?:标题|摘要|导语|标签|话题|搜索)/.test(ph) && !/正文|文章|内容/.test(ph)) {
        return false;
      }
      return true;
    };

    if (preferIframeFirst) {
      const iframeFirst = resolveSameOriginEditorIframeSurface(doc, win, config && config.iframeSelectors);
      if (iframeFirst) return iframeFirst;
    }

    const highSelectors = [
      ...(Array.isArray(config && config.editorSelectors) ? config.editorSelectors : []),
      '[data-testid*="article-editor"]',
      '[data-testid*="opus-editor"]',
      '[data-testid*="richtext-editor"]',
      '.ProseMirror[contenteditable="true"]',
      '.ql-editor[contenteditable="true"]',
      '.edui-body-container[contenteditable="true"]',
      '.opus-editor [contenteditable="true"]',
      '.WB_editor_body [contenteditable="true"]',
      '.SylEditor-root [contenteditable="true"]',
      '.DraftEditor-root [contenteditable="true"]',
      '[data-lexical-editor="true"][contenteditable="true"]',
      '[data-slate-editor="true"][contenteditable="true"]',
    ];
    for (let s = 0; s < highSelectors.length; s++) {
      const nodes = queryDeepSelectorAll(doc, highSelectors[s]);
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        if (!isEligibleMainDocEditable(el)) continue;
        const ownerDoc = el.ownerDocument || doc;
        return {
          editorEl: el,
          editorDoc: ownerDoc,
          editorWin: ownerDoc.defaultView || win,
          isIframe: false,
          iframeEl: null,
        };
      }
    }

    const iframeSurface = resolveSameOriginEditorIframeSurface(doc, win, config && config.iframeSelectors);
    if (iframeSurface) return iframeSurface;

    const genericEditables = queryDeepSelectorAll(doc, '[contenteditable="true"]');
    for (let i = 0; i < genericEditables.length; i++) {
      const el = genericEditables[i];
      if (!isEligibleMainDocEditable(el)) continue;
      const ownerDoc = el.ownerDocument || doc;
      return {
        editorEl: el,
        editorDoc: ownerDoc,
        editorWin: ownerDoc.defaultView || win,
        isIframe: false,
        iframeEl: null,
      };
    }

    return null;
  }

  function collapseSelectionToEnd(surface) {
    if (!surface || !surface.editorEl) return;
    const { editorEl, editorDoc, editorWin } = surface;
    if (typeof editorEl.focus === "function") {
      editorEl.focus();
    }
    try {
      const sel =
        editorWin && typeof editorWin.getSelection === "function"
          ? editorWin.getSelection()
          : (editorDoc && typeof editorDoc.getSelection === "function" ? editorDoc.getSelection() : null);
      if (sel && editorDoc && typeof editorDoc.createRange === "function") {
        const range = editorDoc.createRange();
        range.selectNodeContents(editorEl);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch (_selErr) {
      // 无原生选区实现的离线宿主直接降级到末尾节点追加
    }
  }

  function makeRichPasteClipboardEvent(editorWin, payload) {
    const EventCtor = (editorWin && editorWin.Event) || Event;
    const ClipboardEventCtor = editorWin && editorWin.ClipboardEvent;
    const hasFile = Boolean(payload && payload.file);
    const htmlData = payload && typeof payload.html === "string" ? payload.html : "";
    const plainData = payload && typeof payload.plainText === "string" ? payload.plainText : "";

    let clipboardData = null;
    const DataTransferCtor = (editorWin && editorWin.DataTransfer) || root.DataTransfer;
    if (typeof DataTransferCtor === "function") {
      try {
        const dt = new DataTransferCtor();
        if (hasFile && dt.items && typeof dt.items.add === "function") {
          dt.items.add(payload.file);
        } else if (!hasFile && typeof dt.setData === "function") {
          if (htmlData) dt.setData("text/html", htmlData);
          if (plainData) dt.setData("text/plain", plainData);
        }
        const okFile = !hasFile || (dt.files && dt.files.length === 1 && dt.files[0] === payload.file);
        const okHtml = hasFile || !htmlData || (typeof dt.getData === "function" && dt.getData("text/html") === htmlData);
        if (okFile && okHtml) {
          clipboardData = dt;
        }
      } catch (_dtErr) {
        clipboardData = null;
      }
    }

    if (!clipboardData) {
      const files = hasFile ? createFallbackMultiFileList([payload.file]) : createFallbackMultiFileList([]);
      const items = hasFile
        ? [
            {
              kind: "file",
              type: payload.file.type || "image/png",
              getAsFile() {
                return payload.file;
              },
            },
          ]
        : [
            ...(htmlData
              ? [
                  {
                    kind: "string",
                    type: "text/html",
                    getAsString(cb) {
                      if (typeof cb === "function") cb(htmlData);
                    },
                  },
                ]
              : []),
            ...(plainData
              ? [
                  {
                    kind: "string",
                    type: "text/plain",
                    getAsString(cb) {
                      if (typeof cb === "function") cb(plainData);
                    },
                  },
                ]
              : []),
          ];
      const types = hasFile ? ["Files"] : [...(htmlData ? ["text/html"] : []), ...(plainData ? ["text/plain"] : [])];
      clipboardData = {
        dropEffect: "none",
        effectAllowed: "all",
        files,
        items,
        types,
        getData(format) {
          const fmt = String(format || "").toLowerCase();
          if (fmt === "text/html") return htmlData;
          if (fmt === "text/plain" || fmt === "text") return plainData;
          return "";
        },
        setData() {},
        clearData() {},
      };
    }

    let pasteEvt = null;
    if (typeof ClipboardEventCtor === "function") {
      try {
        pasteEvt = new ClipboardEventCtor("paste", {
          bubbles: true,
          cancelable: true,
          composed: true,
          clipboardData,
        });
      } catch (_clipErr) {
        pasteEvt = null;
      }
    }
    if (!pasteEvt) {
      pasteEvt = new EventCtor("paste", {
        bubbles: true,
        cancelable: true,
        composed: true,
      });
    }
    if (pasteEvt.clipboardData !== clipboardData) {
      Object.defineProperty(pasteEvt, "clipboardData", {
        value: clipboardData,
        configurable: true,
      });
    }
    return pasteEvt;
  }

  function appendHtmlToRichEditor(surface, rawHtml, rawPlainText) {
    if (!surface || !surface.editorEl || !surface.editorDoc) return false;
    const { editorEl, editorDoc, editorWin } = surface;
    const safeHtml = sanitizeRichHtmlFragment(rawHtml, editorDoc);
    const plainText = typeof rawPlainText === "string" ? rawPlainText : "";
    if (!safeHtml && !plainText) return false;

    collapseSelectionToEnd(surface);
    const beforeHtml = editorEl.innerHTML;

    const pasteEvt = makeRichPasteClipboardEvent(editorWin, {
      html: safeHtml,
      plainText,
    });
    editorEl.dispatchEvent(pasteEvt);

    // 若编辑器自身的 paste 处理器已消费并更新了 DOM，则直接触发输入同步事件即可
    if (editorEl.innerHTML !== beforeHtml) {
      editorEl.dispatchEvent(makeInputEvent(editorWin, "input", plainText, "insertFromPaste"));
      editorEl.dispatchEvent(makeEvent(editorWin, "change"));
      return true;
    }

    let insertedByExec = false;
    if (safeHtml && typeof editorDoc.execCommand === "function") {
      try {
        collapseSelectionToEnd(surface);
        insertedByExec = Boolean(editorDoc.execCommand("insertHTML", false, safeHtml));
      } catch (_execErr) {
        insertedByExec = false;
      }
    }

    if (!insertedByExec || editorEl.innerHTML === beforeHtml) {
      const temp = editorDoc.createElement("div");
      temp.innerHTML = safeHtml || `<p>${escapeHtmlText(plainText)}</p>`;
      while (temp.firstChild) {
        editorEl.appendChild(temp.firstChild);
      }
    }

    collapseSelectionToEnd(surface);
    editorEl.dispatchEvent(makeInputEvent(editorWin, "input", plainText, "insertFromPaste"));
    editorEl.dispatchEvent(makeEvent(editorWin, "change"));
    return true;
  }

  function resetRichEditorWithHtml(surface, fullHtml, plainText) {
    if (!surface || !surface.editorEl) return false;
    surface.editorEl.innerHTML = "";
    return appendHtmlToRichEditor(surface, fullHtml, plainText);
  }

  function inspectEditorInlineImageState(editorEl) {
    const formalImgs = [];
    const unsettledImgs = [];
    const errorNodes = [];
    if (!editorEl || typeof editorEl.querySelectorAll !== "function") {
      return {
        formalImgs,
        unsettledImgs,
        errorNodes,
        placeholderSlots: [],
      };
    }

    const imgs = editorEl.querySelectorAll("img");
    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i];
      if (hasExplicitImageUploadError(img)) {
        errorNodes.push(img);
        continue;
      }
      if (isFormalUploadedCdnImageSrc(img)) {
        formalImgs.push(img);
      } else {
        unsettledImgs.push(img);
      }
    }

    const explicitErrWrappers = editorEl.querySelectorAll(
      '[data-upload-error="true"], [data-upload-state="error"], [data-upload-state="failed"], [data-status="error"]',
    );
    for (let i = 0; i < explicitErrWrappers.length; i++) {
      if (!errorNodes.includes(explicitErrWrappers[i])) {
        errorNodes.push(explicitErrWrappers[i]);
      }
    }

    const placeholderSlots = Array.from(editorEl.querySelectorAll("[data-frame-image-slot]"));
    return {
      formalImgs,
      unsettledImgs,
      errorNodes,
      placeholderSlots,
    };
  }

  function verifyRichEditorReadyForAutoSubmit(editorEl, expectedTotalImages) {
    const total = typeof expectedTotalImages === "number" && expectedTotalImages > 0 ? expectedTotalImages : 0;
    if (!editorEl) {
      return total === 0
        ? { ready: true, reason: "" }
        : { ready: false, reason: "未找到富文本正文容器以核验图床上传结果" };
    }
    const state = inspectEditorInlineImageState(editorEl);
    if (state.errorNodes.length > 0) {
      return { ready: false, reason: "富文本正文内存在上传失败的图片节点" };
    }
    if (state.unsettledImgs.length > 0) {
      return { ready: false, reason: "富文本正文内仍残留未完成图床转换的临时图片（如 blob:/data:）" };
    }
    if (state.placeholderSlots.length > 0) {
      return { ready: false, reason: "富文本正文内仍存在未替换的【插图】占位锚点" };
    }
    const mediaWithTempAttr = editorEl.querySelectorAll(
      'img[src^="blob:" i], img[src^="data:" i], img[src^="frame-media:" i], source[src^="blob:" i], source[src^="data:" i], a[href^="frame-media:" i]',
    );
    if (mediaWithTempAttr.length > 0) {
      return { ready: false, reason: "富文本正文内检测到临时媒体地址残留" };
    }
    if (total > 0 && state.formalImgs.length < total) {
      return {
        ready: false,
        reason: `富文本正文正式 CDN 图片数量不足（期望 ${total} 张，当前 ${state.formalImgs.length} 张）`,
      };
    }
    return { ready: true, reason: "" };
  }

  async function pasteOrUploadSingleInlineImage(params) {
    const {
      surface,
      rootDoc,
      rootWin,
      imgFile,
      segment,
      excludeInputs,
      expectedFormalCount: rawExpectedFormalCount,
      options,
    } = params;
    const { editorEl, editorDoc, editorWin } = surface;
    const uploadTimeoutMs =
      options && typeof options.inlineImageUploadTimeoutMs === "number" && options.inlineImageUploadTimeoutMs > 0
        ? options.inlineImageUploadTimeoutMs
        : 15000;
    const pollIntervalMs =
      options && typeof options.pollIntervalMs === "number" && options.pollIntervalMs > 0
        ? Math.min(options.pollIntervalMs, 50)
        : 40;
    const probeWindowMs =
      options && typeof options.inlineImageProbeMs === "number" && options.inlineImageProbeMs >= 0
        ? Math.min(options.inlineImageProbeMs, uploadTimeoutMs)
        : Math.min(200, Math.max(15, Math.floor(uploadTimeoutMs * 0.25)));

    const initialState = inspectEditorInlineImageState(editorEl);
    const baselineFormalCount = initialState.formalImgs.length;
    const baselineUnsettledCount = initialState.unsettledImgs.length;
    const expectedFormalCount =
      typeof rawExpectedFormalCount === "number" && rawExpectedFormalCount > baselineFormalCount
        ? rawExpectedFormalCount
        : baselineFormalCount + 1;
    const preExistingFormalSet = new Set(initialState.formalImgs);
    const preExistingFormalSrcCounts = new Map();
    for (let i = 0; i < initialState.formalImgs.length; i++) {
      const src = String(initialState.formalImgs[i].getAttribute("src") || initialState.formalImgs[i].src || "").trim();
      if (src) {
        preExistingFormalSrcCounts.set(src, (preExistingFormalSrcCounts.get(src) || 0) + 1);
      }
    }
    const preChildCount = editorEl.childNodes.length;

    collapseSelectionToEnd(surface);

    // ① 派发携带单张原图 File 的 ClipboardEvent("paste")，触发 ProseMirror / Quill / Slate / UEditor 原生图床上传
    const pasteEvt = makeRichPasteClipboardEvent(editorWin, { file: imgFile });
    editorEl.dispatchEvent(pasteEvt);

    const pickNewlySettledFormalImg = (formalImgs) => {
      const remainingBefore = new Map(preExistingFormalSrcCounts);
      for (let i = 0; i < formalImgs.length; i++) {
        const img = formalImgs[i];
        const src = String(img.getAttribute("src") || img.src || "").trim();
        const prevCount = remainingBefore.get(src) || 0;
        if (prevCount > 0) {
          remainingBefore.set(src, prevCount - 1);
        } else {
          return img;
        }
      }
      for (let i = formalImgs.length - 1; i >= 0; i--) {
        if (!preExistingFormalSet.has(formalImgs[i])) {
          return formalImgs[i];
        }
      }
      return formalImgs[formalImgs.length - 1] || null;
    };

    // F-12：严禁仅凭 preExistingImgs.has(img) 引用判新图！
    // 部分富文本框架（ProseMirror / Slate / React 受控容器）在插入第 2 张 blob: 占位图时会重建第 1 张已上传 CDN <img> 节点；
    // 必须同时满足：① 正式 https:// 图床 <img> 总数严格递增至 expectedFormalCount；② 编辑器内不存在任何未落定的 blob:/data:/frame-media: 临时图或错误节点。
    const findReadyOrFailedNewImg = () => {
      const state = inspectEditorInlineImageState(editorEl);
      if (state.errorNodes.length > 0) {
        return { state: "error", img: state.errorNodes[0] };
      }
      if (state.formalImgs.length >= expectedFormalCount && state.unsettledImgs.length === 0) {
        const matchedImg = pickNewlySettledFormalImg(state.formalImgs);
        if (matchedImg) {
          return { state: "ready", img: matchedImg };
        }
      }
      return null;
    };

    const immediateHit = findReadyOrFailedNewImg();
    if (immediateHit && immediateHit.state === "ready") {
      applyInlineImageCaptionIfPresent(immediateHit.img, segment, editorWin);
      collapseSelectionToEnd(surface);
      return { ok: true, imgEl: immediateHit.img };
    }

    const ObserverCtor =
      (editorWin && editorWin.MutationObserver)
      || (rootWin && rootWin.MutationObserver)
      || root.MutationObserver;

    const outcome = await new Promise((resolve) => {
      let settled = false;
      let observer = null;
      let pollTimer = null;
      let timeoutTimer = null;
      let probeTimer = null;
      let fallbackInputTried = false;

      const finish = (res) => {
        if (settled) return;
        settled = true;
        if (observer) observer.disconnect();
        if (pollTimer !== null) clearInterval(pollTimer);
        if (timeoutTimer !== null) clearTimeout(timeoutTimer);
        if (probeTimer !== null) clearTimeout(probeTimer);
        resolve(res);
      };

      const checkNow = () => {
        if (settled) return;
        const hit = findReadyOrFailedNewImg();
        if (!hit) return;
        if (hit.state === "ready") {
          finish({ ok: true, imgEl: hit.img });
        } else if (hit.state === "error") {
          finish({ ok: false, reason: "upload_error" });
        }
      };

      const tryToolbarInlineInputFallback = () => {
        if (settled || fallbackInputTried) return;
        fallbackInputTried = true;
        const stateNow = inspectEditorInlineImageState(editorEl);
        const sawNewEditorActivity =
          editorEl.childNodes.length > preChildCount
          || stateNow.formalImgs.length > baselineFormalCount
          || stateNow.unsettledImgs.length > baselineUnsettledCount
          || stateNow.errorNodes.length > 0;
        if (sawNewEditorActivity) return;
        // ② 短探针窗口内 paste 未产生新图片或上传占位节点时，尝试正文工具栏独立插图 input（严格排除封面框！）
        const inlineInput = findInlineBodyImageFileInput(rootDoc, editorDoc, rootWin, excludeInputs);
        if (inlineInput) {
          collapseSelectionToEnd(surface);
          assignFilesToInput(inlineInput, [imgFile], rootWin);
          checkNow();
        }
      };

      if (typeof ObserverCtor === "function") {
        observer = new ObserverCtor(() => checkNow());
        observer.observe(editorEl, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["src", "data-upload-state", "data-upload-error", "data-status", "data-uploading", "class"],
        });
      }

      pollTimer = setInterval(checkNow, pollIntervalMs);
      probeTimer = setTimeout(tryToolbarInlineInputFallback, probeWindowMs);
      timeoutTimer = setTimeout(() => {
        checkNow();
        finish({ ok: false, reason: "timeout" });
      }, uploadTimeoutMs);

      checkNow();
    });

    if (outcome.ok && outcome.imgEl) {
      applyInlineImageCaptionIfPresent(outcome.imgEl, segment, editorWin);
      collapseSelectionToEnd(surface);
      return outcome;
    }

    // 清理本次失败/超时单步残留的 blob:/data:/空/错误 <img> 占位节点，但严格保留此前全部已上传至正式 https:// CDN 的图片节点（即使框架重挂载了节点引用）！
    const postImgs = Array.from(editorEl.querySelectorAll("img"));
    for (let i = 0; i < postImgs.length; i++) {
      const candidate = postImgs[i];
      if (!isFormalUploadedCdnImageSrc(candidate)) {
        const fig = candidate.closest && candidate.closest("figure");
        if (fig && fig.querySelectorAll("img").length === 1) {
          fig.remove();
        } else {
          candidate.remove();
        }
      }
    }
    return outcome;
  }

  function applyInlineImageCaptionIfPresent(imgEl, segment, editorWin) {
    if (!imgEl || !segment) return;
    if (typeof segment.alt === "string" && segment.alt.trim() && !imgEl.getAttribute("alt")) {
      imgEl.setAttribute("alt", segment.alt.trim());
    }
    const caption = typeof segment.caption === "string" ? segment.caption.trim() : "";
    if (!caption) return;

    const fig = imgEl.closest ? imgEl.closest("figure, [class*='image-block'], [class*='img-wrapper']") : null;
    const capCandidate =
      (fig && fig.querySelector('figcaption, input[placeholder*="图注"], input[placeholder*="图片说明"], textarea[placeholder*="图注"], [data-testid*="image-caption"]'))
      || (imgEl.nextElementSibling
        && imgEl.nextElementSibling.matches?.('figcaption, [data-testid*="image-caption"], [class*="img-caption"]')
        ? imgEl.nextElementSibling
        : null);
    if (!capCandidate) return;
    const tag = String(capCandidate.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA") {
      setNativeControlValue(capCandidate, caption, editorWin);
    } else if (!normalizeText(capCandidate.textContent)) {
      capCandidate.textContent = caption;
    }
  }

  function resolveArticleRichFromContext(ctx) {
    if (ctx && ctx.articleRich && typeof ctx.articleRich.fullHtml === "string" && ctx.articleRich.fullHtml.trim()) {
      return ctx.articleRich;
    }
    if (
      ctx
      && ctx.target
      && ctx.target.articleRich
      && typeof ctx.target.articleRich.fullHtml === "string"
      && ctx.target.articleRich.fullHtml.trim()
    ) {
      return ctx.target.articleRich;
    }
    const rawMd =
      (ctx && typeof ctx.articleMarkdown === "string" && ctx.articleMarkdown.trim())
      || (ctx && ctx.target && typeof ctx.target.articleMarkdown === "string" && ctx.target.articleMarkdown.trim())
      || "";
    if (!rawMd) return null;
    const paragraphs = rawMd
      .split(/\n{2,}/)
      .map((blk) => blk.trim())
      .filter(Boolean);
    const htmlBlocks = paragraphs.map((p) => `<p>${escapeHtmlText(p)}</p>`).join("");
    return {
      fullHtml: htmlBlocks || `<p>${escapeHtmlText(rawMd)}</p>`,
      plainText: rawMd,
      summaryLead: null,
      segments: [
        {
          kind: "html",
          html: htmlBlocks || `<p>${escapeHtmlText(rawMd)}</p>`,
          plainText: rawMd,
        },
      ],
      sanitizedCounts: { externalLinks: 0, bareUrls: 0, leadGenPhrases: 0 },
    };
  }

  function resolveInlineImagesMapFromContext(ctx) {
    const byKey = {};
    if (ctx && ctx.inlineImagesByKey && typeof ctx.inlineImagesByKey === "object") {
      const keys = Object.keys(ctx.inlineImagesByKey);
      for (let i = 0; i < keys.length; i++) {
        const f = ctx.inlineImagesByKey[keys[i]];
        if (f) byKey[keys[i]] = f;
      }
    }
    const assets = ctx && Array.isArray(ctx.assets) ? ctx.assets : [];
    for (let i = 0; i < assets.length; i++) {
      const item = assets[i];
      if (item && item.file && typeof item.assetKey === "string" && (item.role === "inline_image" || /^inline:\d+$/.test(item.assetKey))) {
        if (!byKey[item.assetKey]) {
          byKey[item.assetKey] = item.file;
        }
      }
    }
    if (ctx && Array.isArray(ctx.inlineImageFiles)) {
      for (let i = 0; i < ctx.inlineImageFiles.length; i++) {
        const f = ctx.inlineImageFiles[i];
        const fallbackKey = `inline:${i}`;
        if (f && !byKey[fallbackKey]) {
          byKey[fallbackKey] = f;
        }
      }
    }
    return byKey;
  }

  /**
   * L2 顺序交错粘贴 + 无损降级 L1 引擎：
   * - 0 配图纯文字：直接注入 articleRich.fullHtml；
   * - 1..N 配图：逐段交错粘贴 HTML 与单图 File 并等待正式 https:// 图床 URL；
   * - 第 1 张即未响应/超时：重置为干净 L1 fullHtml（含【插图 1..N】锚点）并展开 Shadow DOM 悬浮托盘；
   * - 前 1..k-1 张已成功上传 https:// CDN 而第 k 张超时：绝不清空已成功的 1..k-1 张正式图床节点，
   *   在其后追加剩余 HTML 段与【插图 k..N】锚点，并打开悬浮托盘（标记 1..k-1 已自动插入 ✓，高亮待粘贴 k..N）。
   */
  async function injectRichTextArticleWithFallback(params) {
    const {
      surface,
      rootDoc,
      rootWin,
      articleRich,
      inlineImagesByKey,
      articleTitle,
      excludeInputs,
      maxInlineImages,
      options,
    } = params;

    if (!surface || !surface.editorEl || !articleRich || typeof articleRich.fullHtml !== "string") {
      return {
        ok: false,
        layer: "NONE",
        totalImages: 0,
        insertedImages: 0,
        pendingImages: 0,
        trayActivated: false,
        tray: null,
      };
    }

    const rawSegments = Array.isArray(articleRich.segments) ? articleRich.segments : [];
    const capImages = typeof maxInlineImages === "number" && maxInlineImages > 0 ? maxInlineImages : 64;
    const segments = [];
    let seenImgSegs = 0;
    for (let i = 0; i < rawSegments.length; i++) {
      const seg = rawSegments[i];
      if (!seg || typeof seg !== "object") continue;
      if (seg.kind === "image") {
        if (seenImgSegs >= capImages) continue;
        seenImgSegs += 1;
      }
      segments.push(seg);
    }

    const imageSegments = segments.filter((seg) => seg.kind === "image");
    const totalImages = imageSegments.length;

    // 1. 纯文字长文（0 配图）：直接注入 fullHtml
    if (totalImages === 0) {
      resetRichEditorWithHtml(surface, articleRich.fullHtml, articleRich.plainText || "");
      return {
        ok: true,
        layer: "L2",
        totalImages: 0,
        insertedImages: 0,
        pendingImages: 0,
        trayActivated: false,
        tray: null,
        surface,
      };
    }

    const buildTrayItems = (insertedCount) =>
      imageSegments.map((seg, idx) => ({
        index: idx + 1,
        slotKey: seg.slotKey,
        assetKey: seg.assetKey,
        caption: seg.caption,
        alt: seg.alt,
        file: (inlineImagesByKey && inlineImagesByKey[seg.assetKey]) || null,
        status: idx < insertedCount ? "inserted" : "pending",
      }));

    // 2. 显式强制 L1 模式：写入带【插图 1..N】锚点的 fullHtml 并打开 Shadow DOM 悬浮托盘
    if (options && options.forceRichTextLayer === "L1") {
      resetRichEditorWithHtml(surface, articleRich.fullHtml, articleRich.plainText || "");
      const tray = mountArticleImageTray({
        doc: rootDoc,
        win: rootWin,
        title: articleTitle,
        sanitizedCounts: articleRich.sanitizedCounts,
        items: buildTrayItems(0),
      });
      return {
        ok: true,
        layer: "L1",
        totalImages,
        insertedImages: 0,
        pendingImages: totalImages,
        trayActivated: true,
        tray,
        surface,
      };
    }

    // 3. L2 顺序交错粘贴执行
    surface.editorEl.innerHTML = "";
    let insertedImages = 0;

    for (let sIdx = 0; sIdx < segments.length; sIdx++) {
      const seg = segments[sIdx];
      if (seg.kind === "html") {
        appendHtmlToRichEditor(surface, seg.html, seg.plainText || "");
        continue;
      }

      if (seg.kind === "image") {
        const imgFile = inlineImagesByKey ? inlineImagesByKey[seg.assetKey] : null;
        const stepOutcome = imgFile
          ? await pasteOrUploadSingleInlineImage({
              surface,
              rootDoc,
              rootWin,
              imgFile,
              segment: seg,
              excludeInputs,
              expectedFormalCount: insertedImages + 1,
              options,
            })
          : { ok: false, reason: "missing_file" };

        if (stepOutcome.ok) {
          insertedImages += 1;
          continue;
        }

        // 无损降级 L1：区分 k === 1（首图未响应）与 k >= 2（中途超时，必须保留前 1..k-1 张已传 CDN 前缀！）
        if (insertedImages === 0) {
          resetRichEditorWithHtml(surface, articleRich.fullHtml, articleRich.plainText || "");
          const tray = mountArticleImageTray({
            doc: rootDoc,
            win: rootWin,
            title: articleTitle,
            sanitizedCounts: articleRich.sanitizedCounts,
            items: buildTrayItems(0),
          });
          return {
            ok: true,
            layer: "L1",
            totalImages,
            insertedImages: 0,
            pendingImages: totalImages,
            trayActivated: true,
            tray,
            surface,
          };
        }

        let nextImgNumber = insertedImages + 1;
        for (let rem = sIdx; rem < segments.length; rem++) {
          const remSeg = segments[rem];
          if (remSeg.kind === "html") {
            appendHtmlToRichEditor(surface, remSeg.html, remSeg.plainText || "");
          } else if (remSeg.kind === "image") {
            appendHtmlToRichEditor(
              surface,
              buildL1ImageAnchorHtml(remSeg, nextImgNumber),
              `【插图 ${nextImgNumber}：${remSeg.caption || remSeg.alt || remSeg.slotKey}】`,
            );
            nextImgNumber += 1;
          }
        }

        const tray = mountArticleImageTray({
          doc: rootDoc,
          win: rootWin,
          title: articleTitle,
          sanitizedCounts: articleRich.sanitizedCounts,
          items: buildTrayItems(insertedImages),
        });
        return {
          ok: true,
          layer: "L1_PARTIAL",
          totalImages,
          insertedImages,
          pendingImages: totalImages - insertedImages,
          trayActivated: true,
          tray,
          surface,
        };
      }
    }

    return {
      ok: true,
      layer: "L2",
      totalImages,
      insertedImages,
      pendingImages: 0,
      trayActivated: false,
      tray: null,
      surface,
    };
  }

  function findRichArticleCoverInput(doc, win, options) {
    const preferLandscapeSlot = Boolean(options && options.preferLandscapeSlot);
    if (preferLandscapeSlot) {
      const bjhCover = findBaijiahaoCoverInput(doc, null, "landscape");
      if (bjhCover) return bjhCover;
    }
    const explicit = queryDeepSelectorAll(doc, [
      '[data-testid*="article-cover"]',
      '[data-testid*="cover-input"]',
      '[data-testid="poster-input"]',
      '.WriteCover-wrapper input[type="file"]',
      '.WriteCover input[type="file"]',
      '.WB_editor_cover input[type="file"]',
      '[class*="cover-upload"] input[type="file"]',
      '[class*="poster-upload"] input[type="file"]',
      '[class*="head-img"] input[type="file"]',
      '[class*="banner-upload"] input[type="file"]',
    ]);
    for (let i = 0; i < explicit.length; i++) {
      const el = explicit[i];
      if (!isInsideArticleTray(el) && isImageAcceptingFileInput(el)) {
        return el;
      }
    }

    const inputs = queryDeepSelectorAll(doc, 'input[type="file"]');
    for (let i = 0; i < inputs.length; i++) {
      const el = inputs[i];
      if (isInsideArticleTray(el)) continue;
      if (el.parentElement && isElementHidden(el.parentElement, win) && !isCoverOrPosterFileInput(el)) continue;
      if (!isImageAcceptingFileInput(el)) continue;
      const inEditorToolbar = Boolean(
        el.matches?.('[data-testid*="inline-image"], [data-testid*="editor-image"], [data-testid*="body-image"]')
        || el.closest?.('.edui-toolbar, .ql-toolbar, [class*="editor-toolbar"], [class*="richtext-toolbar"]'),
      );
      if (inEditorToolbar) continue;
      if (isCoverOrPosterFileInput(el)) return el;
    }

    for (let i = 0; i < inputs.length; i++) {
      const el = inputs[i];
      if (isInsideArticleTray(el)) continue;
      if (!isImageAcceptingFileInput(el)) continue;
      const inEditorToolbar = Boolean(
        el.matches?.('[data-testid*="inline-image"], [data-testid*="editor-image"], [data-testid*="body-image"]')
        || el.closest?.('.edui-toolbar, .ql-toolbar, [class*="editor-toolbar"], [class*="richtext-toolbar"]'),
      );
      if (!inEditorToolbar) return el;
    }
    return null;
  }

  async function fillArticleAlternateTitlesIfSupported(doc, win, primaryTitleInput, rawAlternateTitles, config) {
    const maxCount = config && typeof config.maxCount === "number" ? config.maxCount : 0;
    if (maxCount <= 0 || !Array.isArray(rawAlternateTitles) || rawAlternateTitles.length === 0) {
      return 0;
    }
    const titleMax = config && typeof config.titleMax === "number" ? config.titleMax : 30;
    const pollIntervalMs = config && typeof config.pollIntervalMs === "number" ? config.pollIntervalMs : 30;
    const primaryText = normalizeText(primaryTitleInput ? primaryTitleInput.value : "");
    const seen = new Set(primaryText ? [primaryText] : []);
    const cleanAlts = [];
    for (let i = 0; i < rawAlternateTitles.length && cleanAlts.length < maxCount; i++) {
      const raw = String(rawAlternateTitles[i] || "").replace(/[\r\n]+/g, " ").trim();
      const sliced = sliceChars(raw, titleMax).trim();
      const norm = normalizeText(sliced);
      if (!sliced || seen.has(norm)) continue;
      seen.add(norm);
      cleanAlts.push(sliced);
    }
    if (cleanAlts.length === 0) return 0;

    const queryMountedAltInputs = () => {
      const selectors = [
        ...(Array.isArray(config.inputSelectors) ? config.inputSelectors : []),
        '[data-testid*="alternate-title"]',
        '[data-testid*="dual-title-input"]',
        '[data-testid*="multi-title-input"]',
        '[data-testid*="extra-title"]',
        '.dual-title-input input',
        '.dual-title-input textarea',
        '.multi-title-item input',
        '.multi-title-item textarea',
        '.ab-title-item input',
        '.ab-title-item textarea',
        'input[placeholder*="双标题"]',
        'input[placeholder*="第二标题"]',
        'input[placeholder*="候选标题"]',
        'input[placeholder*="备选标题"]',
        'input[placeholder*="多标题"]',
        'textarea[placeholder*="候选标题"]',
        'textarea[placeholder*="多标题"]',
      ];
      const list = queryDeepSelectorAll(doc, selectors);
      const valid = [];
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        if (!el || el === primaryTitleInput || isInsideArticleTray(el) || isElementHidden(el, win)) continue;
        if (isLikelySearchInput(el) || isControlDisabled(el)) continue;
        if (!valid.includes(el)) valid.push(el);
      }
      return valid;
    };

    if (queryMountedAltInputs().length === 0) {
      await clickEntryOrSubTabIfPresent(
        doc,
        win,
        config.expandSelectors || ['[data-testid*="multi-title-btn"]', '[data-testid*="dual-title-btn"]'],
        config.expandLabels || ["多标题", "双标题", "+双标题", "+ 双标题", "添加双标题", "使用多标题", "A/B标题"],
        pollIntervalMs,
        { kind: "toolbar" },
      );
    }

    let filledCount = 0;
    for (let idx = 0; idx < cleanAlts.length; idx++) {
      let inputs = queryMountedAltInputs();
      if (inputs.length <= idx && Array.isArray(config.addRowLabels) && config.addRowLabels.length > 0) {
        await clickEntryOrSubTabIfPresent(
          doc,
          win,
          config.addRowSelectors || ['[data-testid*="add-title-btn"]', '[data-testid*="add-alt-title"]'],
          config.addRowLabels,
          pollIntervalMs,
          { kind: "toolbar" },
        );
        inputs = queryMountedAltInputs();
      }
      if (!inputs[idx]) break;
      setNativeControlValue(inputs[idx], cleanAlts[idx], win);
      filledCount += 1;
    }
    return filledCount;
  }

  async function finalizeRichArticleByMode(ctx, richResult, coverInputUsed, submitLabels, meta) {
    ctx.findCoverInput = (rootDoc) =>
      findRichArticleCoverInput(rootDoc, ctx.win, {
        preferLandscapeSlot: Boolean(ctx.target && ctx.target.platform === "baijiahao"),
      });
    await tryEnsureCoverInjected(ctx, coverInputUsed);

    const scheduleResult = meta && meta.scheduleResult ? meta.scheduleResult : null;

    // 关键安全门控：一旦激活存在待粘贴插图的 L1 悬浮托盘，即使 mode === "auto_submit" 也强制停在 prefilled，严禁自动点击发布！
    if (richResult && (richResult.pendingImages > 0 || richResult.trayActivated)) {
      const trayNote =
        richResult.insertedImages > 0
          ? `已完成前 ${richResult.insertedImages}/${richResult.totalImages} 张配图原生图床注入，剩余 ${richResult.pendingImages} 张已在右侧悬浮托盘就绪，请按【插图】锚点一键复制粘贴并核对原创/AIGC 声明后发布。`
          : `已注入长文排版并展开右侧配图悬浮托盘（共 ${richResult.pendingImages} 张待粘贴），请按正文【插图】锚点一键复制粘贴并核对原创/AIGC 声明后发布。`;
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(trayNote, ctx),
      };
    }

    if (ctx.mode !== "auto_submit") {
      const baseNote = ctx.scheduledPublishAt && scheduleResult && !scheduleResult.verified
        ? EXTENDED_SCHEDULE_FALLBACK_NOTE
        : ARTICLE_PREFILLED_REVIEW_NOTE;
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(baseNote, ctx),
      };
    }

    // F-12 + R2-05 最终 DOM 门控：
    // ① 进入 auto_submit 等待前先查当前编辑器；
    // ② 在 await onBeforeSubmit() 提交锁获批之后、finalButton.click() 之前，通过同步 verifyBeforeClick 重新查询当前挂载的编辑器 DOM 并再次复核，
    //    一旦等待锁期间图片回退为 blob:/data: 或编辑器重挂载导致正式 CDN 图数不足，立即同步中止点击并返回 status: "prefilled"！
    const resolveLiveEditorElement = () => {
      const latestSurface =
        richResult && typeof richResult.resolveSurface === "function"
          ? richResult.resolveSurface()
          : (richResult ? richResult.surface : null);
      const candidate =
        latestSurface && latestSurface.editorEl && latestSurface.editorEl.isConnected
          ? latestSurface.editorEl
          : (richResult && richResult.surface && richResult.surface.editorEl && richResult.surface.editorEl.isConnected
            ? richResult.surface.editorEl
            : null);
      return candidate;
    };

    const expectedImages = richResult && typeof richResult.totalImages === "number" ? richResult.totalImages : 0;
    const finalDomVerify = verifyRichEditorReadyForAutoSubmit(resolveLiveEditorElement(), expectedImages);
    if (!finalDomVerify.ready) {
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(
          `检测到富文本正文图床尚未全部落定（${finalDomVerify.reason}），已安全拦截自动发布并停在预填页供人工核对。`,
          ctx,
        ),
      };
    }

    const verifyBeforeClick = () => {
      const recheck = verifyRichEditorReadyForAutoSubmit(resolveLiveEditorElement(), expectedImages);
      if (!recheck.ready) {
        return {
          ok: false,
          note: `提交锁确认后同步复核发现富文本图床未落定（${recheck.reason}），已安全中止自动点击发布并停在预填页。`,
        };
      }
      return { ok: true };
    };

    return finalizeByMode(ctx, coverInputUsed || { files: [true] }, submitLabels, {
      scheduleResult,
      verifyBeforeClick,
    });
  }

  async function adaptHeterogeneousRichArticlePlatform(ctx, config) {
    const { doc, win, posterFile, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const articleRich = resolveArticleRichFromContext(ctx);
    if (!articleRich) {
      return { status: "failed", note: `${config.label} 长文预填缺少有效的富文本正文载荷（articleRich）。` };
    }

    if (
      Array.isArray(config.entryLabels)
      && config.entryLabels.length > 0
      && (!config.shouldClickEntry || config.shouldClickEntry(doc, win))
    ) {
      await clickEntryOrSubTabIfPresent(
        doc,
        win,
        config.entrySelectors || [],
        config.entryLabels,
        pollIntervalMs,
      );
    }

    const titleMatch = await waitForActiveScopedField(
      doc,
      win,
      config.titleHigh,
      config.titleFallback || ['input[placeholder*="标题"]', 'textarea[placeholder*="标题"]'],
      isAutoSubmit,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
      (el) => !isLikelySearchInput(el) && !isInsideArticleTray(el),
    );
    const titleInput = titleMatch.element;

    const resolveCurrentSurface = () =>
      resolveRichTextEditorSurface(doc, win, {
        editorSelectors: config.editorHigh,
        iframeSelectors: config.iframeSelectors,
        preferIframeFirst: Boolean(config.preferIframeFirst),
        excludeElements: [titleInput],
      });

    const surface = await waitForDeepElement(
      doc,
      resolveCurrentSurface,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
    );

    if (hasExplicitArticleLoginGate(doc, win, Boolean(titleInput || surface))) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }
    if (isAutoSubmit && (!titleInput || !surface)) {
      return {
        status: "prefilled",
        note: STRICT_SELECTOR_DOWNGRADE_NOTE,
      };
    }
    if (!titleInput && !surface) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const cleanTitle = sliceChars(String(target.title || "").trim(), config.titleMax);
    if (titleInput && cleanTitle) {
      setNativeControlValue(titleInput, cleanTitle, win);
    }

    const rawAlts =
      (Array.isArray(ctx.alternateTitles) && ctx.alternateTitles.length > 0
        ? ctx.alternateTitles
        : (Array.isArray(target.alternateTitles) ? target.alternateTitles : []));
    if (config.maxAlternateTitles && config.maxAlternateTitles > 0 && rawAlts.length > 0) {
      await fillArticleAlternateTitlesIfSupported(doc, win, titleInput, rawAlts, {
        maxCount: config.maxAlternateTitles,
        titleMax: config.titleMax,
        pollIntervalMs,
        inputSelectors: config.altTitleInputSelectors,
        expandSelectors: config.altTitleExpandSelectors,
        expandLabels: config.altTitleExpandLabels,
        addRowSelectors: config.altTitleAddRowSelectors,
        addRowLabels: config.altTitleAddRowLabels,
      });
    }

    ctx.expectCoverCropModal = Boolean(config.expectCoverCropModal);
    let coverInputUsed = findRichArticleCoverInput(doc, win, {
      preferLandscapeSlot: Boolean(config.preferLandscapeCoverSlot),
    });
    if (posterFile && coverInputUsed) {
      assignFileToInput(coverInputUsed, posterFile, win);
      ctx.posterInjected = true;
      if (ctx.expectCoverCropModal) {
        await tryConfirmCoverCropModal(ctx);
      }
    }

    const inlineImagesByKey = resolveInlineImagesMapFromContext(ctx);
    let richResult = {
      ok: false,
      layer: "NONE",
      totalImages: 0,
      insertedImages: 0,
      pendingImages: 0,
      trayActivated: false,
      tray: null,
    };
    if (surface) {
      richResult = await injectRichTextArticleWithFallback({
        surface,
        rootDoc: doc,
        rootWin: win,
        articleRich,
        inlineImagesByKey,
        articleTitle: cleanTitle || String(target.title || ""),
        excludeInputs: coverInputUsed ? [coverInputUsed] : [],
        maxInlineImages: config.maxInlineImages,
        options,
      });
      richResult.resolveSurface = resolveCurrentSurface;
    }

    const rawSummarySource =
      String(target.description || "").trim()
      || (typeof articleRich.summaryLead === "string" ? articleRich.summaryLead.trim() : "");
    const cleanSummary = sliceChars(rawSummarySource, config.descMax);
    if (cleanSummary) {
      const summaryEl = findActivePanelField(
        doc,
        win,
        config.summarySelectors || [
          '[data-testid*="summary"]',
          '[data-testid*="abstract"]',
          '[data-testid*="lead-input"]',
          'textarea[placeholder*="摘要"]',
          'textarea[placeholder*="导语"]',
          'textarea[placeholder*="简介"]',
          'input[placeholder*="摘要"]',
          'input[placeholder*="导语"]',
        ],
        (el) =>
          el !== titleInput
          && (!surface || el !== surface.editorEl)
          && !isInsideArticleTray(el)
          && !isLikelySearchInput(el),
      );
      if (summaryEl) {
        const sTag = String(summaryEl.tagName || "").toUpperCase();
        if (sTag === "TEXTAREA" || sTag === "INPUT") {
          setNativeControlValue(summaryEl, cleanSummary, win);
        } else {
          writeRawMarkdownToEditor(summaryEl, cleanSummary, doc, win);
        }
      }
    }

    const tags = sanitizeTagList(target.tags, config.maxTags, config.tagMax || 20);
    if (tags.length > 0) {
      const tagInput = findActivePanelField(
        doc,
        win,
        config.tagSelectors || [
          '[data-testid*="tag-input"]',
          'input[placeholder*="标签"]',
          'input[placeholder*="话题"]',
          'input[placeholder*="回车"]',
        ],
        (el) => el !== titleInput && !isInsideArticleTray(el) && !isLikelySearchInput(el),
      );
      if (tagInput) {
        await fillSeparateTagInput(tagInput, tags, win, options);
      }
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeRichArticleByMode(ctx, richResult, coverInputUsed, config.submitLabels || ["发布", "发表"], {
      scheduleResult,
    });
  }

  /** 百家号图文（baijiahao.baidu.com/builder/rc/edit?type=news：8..30 字主标题 + 双标题 A/B + UEditor 主文档/同源 iframe + 摘要 + 16:9 封面） */
  function adaptBaijiahaoArticle(ctx) {
    const limits = PLATFORM_LIMITS.baijiahao;
    return adaptHeterogeneousRichArticlePlatform(ctx, {
      platform: "baijiahao",
      label: "百家号图文",
      titleMax: limits.articleTitleMax || 30,
      descMax: limits.articleDescMax || 300,
      maxTags: limits.maxTags,
      maxAlternateTitles: limits.maxAlternateTitles || 1,
      preferIframeFirst: true,
      preferLandscapeCoverSlot: true,
      expectCoverCropModal: true,
      titleHigh: [
        '[data-testid="baijiahao-article-title-input"]',
        '[data-testid="baijiahao-title-input"]',
        '.news-title input',
        '.news-title textarea',
        '.cheetah-input[placeholder*="标题"]',
        'input[placeholder*="请输入标题"]',
        'textarea[placeholder*="请输入标题"]',
      ],
      altTitleInputSelectors: [
        '[data-testid="baijiahao-dual-title-input"]',
        '[data-testid="baijiahao-alternate-title"]',
        '.dual-title input',
        '.dual-title textarea',
        'input[placeholder*="双标题"]',
        'input[placeholder*="第二标题"]',
        'input[placeholder*="候选标题"]',
      ],
      altTitleExpandSelectors: ['[data-testid="baijiahao-dual-title-btn"]', '.dual-title-switch'],
      altTitleExpandLabels: ["双标题", "+双标题", "+ 双标题", "添加双标题", "开启双标题"],
      editorHigh: [
        '[data-testid="baijiahao-article-editor"]',
        '.edui-body-container[contenteditable="true"]',
        '.news-editor [contenteditable="true"]',
      ],
      iframeSelectors: ["iframe#ueditor_0", 'iframe[id^="ueditor_"]', ".edui-editor-iframeholder iframe"],
      summarySelectors: [
        '[data-testid="baijiahao-summary-input"]',
        'textarea[placeholder*="摘要"]',
        '.abstract-textarea textarea',
        '#abstract textarea',
      ],
      tagSelectors: [
        '[data-testid="baijiahao-tag-input"]',
        'input[placeholder*="回车添加标签"]',
        'input[placeholder*="输入标签"]',
        '.cheetah-tag-input input',
      ],
      submitLabels: ["发布", "发表"],
    });
  }

  /** 今日头条图文（mp.toutiao.com/profile_v4/graphic/publish：2..30 字主标题 + 最多 6 标题 A/B + ProseMirror + 摘要 + 封面） */
  function adaptToutiaoArticle(ctx) {
    const limits = PLATFORM_LIMITS.toutiao;
    return adaptHeterogeneousRichArticlePlatform(ctx, {
      platform: "toutiao",
      label: "今日头条图文",
      titleMax: limits.articleTitleMax || 30,
      descMax: limits.articleDescMax || 500,
      maxTags: limits.maxTags,
      maxAlternateTitles: limits.maxAlternateTitles || 5,
      expectCoverCropModal: true,
      titleHigh: [
        '[data-testid="toutiao-article-title-input"]',
        '[data-testid="toutiao-title-input"]',
        '.editor-title textarea',
        '.editor-title input',
        'textarea[placeholder*="请输入文章标题"]',
        'input[placeholder*="请输入文章标题"]',
        'textarea[placeholder*="请输入标题"]',
        'input[placeholder*="请输入标题"]',
      ],
      altTitleInputSelectors: [
        '[data-testid*="toutiao-alt-title"]',
        '[data-testid*="multi-title-input"]',
        '.multi-title-list input',
        '.multi-title-list textarea',
        '.title-ab-item input',
        '.title-ab-item textarea',
      ],
      altTitleExpandSelectors: ['[data-testid="toutiao-multi-title-btn"]', '[data-testid*="multi-title-switch"]'],
      altTitleExpandLabels: ["多标题", "使用多标题", "添加多标题", "双标题", "A/B标题"],
      altTitleAddRowSelectors: ['[data-testid="toutiao-add-title-btn"]', '[data-testid*="add-title-row"]'],
      altTitleAddRowLabels: ["添加标题", "+ 添加标题", "+添加标题", "新增标题", "继续添加"],
      editorHigh: [
        '[data-testid="toutiao-article-editor"]',
        '.ProseMirror[contenteditable="true"]',
        '.publish-editor [contenteditable="true"]',
        '.SylEditor-root [contenteditable="true"]',
      ],
      summarySelectors: [
        '[data-testid="toutiao-summary-input"]',
        'textarea[placeholder*="摘要"]',
        'textarea[placeholder*="导语"]',
        '.article-abstract textarea',
      ],
      tagSelectors: [
        '[data-testid="toutiao-tag-input"]',
        'input[placeholder*="回车键生成标签"]',
        'input[placeholder*="输入标签"]',
        'input[placeholder*="添加标签"]',
      ],
      submitLabels: ["预览并发布", "发布"],
    });
  }

  /** B站专栏（member.bilibili.com/platform/upload/text/edit：1..40 字标题 + Quill/Opus 主文档或同源 iframe + 16:9 头图 + 标签） */
  function adaptBilibiliArticle(ctx) {
    const limits = PLATFORM_LIMITS.bilibili;
    return adaptHeterogeneousRichArticlePlatform(ctx, {
      platform: "bilibili",
      label: "B站专栏（Opus）",
      titleMax: limits.articleTitleMax || 40,
      descMax: limits.articleDescMax || 1000,
      maxTags: limits.maxTags,
      expectCoverCropModal: true,
      titleHigh: [
        '[data-testid="bilibili-article-title-input"]',
        '.opus-title textarea',
        '.opus-title input',
        '.article-title input',
        '.article-title textarea',
        'textarea[placeholder*="请输入标题"]',
        'input[placeholder*="请输入标题"]',
        'input[placeholder*="文章标题"]',
      ],
      editorHigh: [
        '[data-testid="bilibili-opus-editor"]',
        '[data-testid="bilibili-article-editor"]',
        '.ql-editor[contenteditable="true"]',
        '.opus-editor [contenteditable="true"]',
        '.opus-module-content [contenteditable="true"]',
      ],
      iframeSelectors: ["iframe.ql-editor-iframe", 'iframe[id^="ueditor_"]', ".article-editor iframe"],
      summarySelectors: [
        '[data-testid="bilibili-summary-input"]',
        'textarea[placeholder*="导语"]',
        'textarea[placeholder*="摘要"]',
        'textarea[placeholder*="简介"]',
      ],
      tagSelectors: [
        '[data-testid="bilibili-tag-input"]',
        'input[placeholder*="按回车键创建标签"]',
        'input[placeholder*="回车"]',
        'input[placeholder*="添加标签"]',
      ],
      submitLabels: ["提交文章", "发布", "投稿"],
    });
  }

  /** 抖音长文（creator.douyin.com/creator-micro/content/post/article：切「发布文章」Tab + 1..30 字标题 + <=30 图 + <=8000 字） */
  function adaptDouyinArticle(ctx) {
    const limits = PLATFORM_LIMITS.douyin;
    return adaptHeterogeneousRichArticlePlatform(ctx, {
      platform: "douyin",
      label: "抖音长文",
      titleMax: limits.articleTitleMax || 30,
      descMax: limits.articleDescMax || 500,
      maxTags: limits.maxTags,
      maxInlineImages: limits.articleMaxImages || 30,
      expectCoverCropModal: true,
      shouldClickEntry: (doc) => !queryDeepSelector(doc, ['[data-testid="douyin-article-editor"]', '[data-testid="douyin-article-title-input"]']),
      entrySelectors: ['[data-testid="douyin-article-tab"]', 'a[href*="/post/article"]'],
      entryLabels: ["发布文章", "发文章", "写文章", "发布长文", "文章"],
      titleHigh: [
        '[data-testid="douyin-article-title-input"]',
        'input[placeholder*="文章标题"]',
        'textarea[placeholder*="文章标题"]',
        'input[placeholder*="请输入标题"]',
        'textarea[placeholder*="请输入标题"]',
        '.semi-input[placeholder*="标题"]',
      ],
      editorHigh: [
        '[data-testid="douyin-article-editor"]',
        '.article-editor [contenteditable="true"]',
        '.ProseMirror[contenteditable="true"]',
        '.ql-editor[contenteditable="true"]',
        '[contenteditable="true"][data-placeholder*="正文"]',
        '[contenteditable="true"][placeholder*="正文"]',
      ],
      summarySelectors: [
        '[data-testid="douyin-article-summary"]',
        'textarea[placeholder*="摘要"]',
        'textarea[placeholder*="导语"]',
        'input[placeholder*="摘要"]',
      ],
      tagSelectors: [
        '[data-testid="douyin-tag-input"]',
        'input[placeholder*="话题"]',
        'input[placeholder*="标签"]',
      ],
      submitLabels: ["发布"],
    });
  }

  /** 阿里大鱼号图文（mp.dayu.com：5..50 字标题 + UEditor/富文本 + <=200 字摘要 + 16:9 封面） */
  function adaptDayuArticle(ctx) {
    const limits = PLATFORM_LIMITS.dayu;
    return adaptHeterogeneousRichArticlePlatform(ctx, {
      platform: "dayu",
      label: "大鱼号图文",
      titleMax: limits.articleTitleMax || 50,
      descMax: limits.articleDescMax || 200,
      maxTags: limits.maxTags,
      expectCoverCropModal: true,
      entrySelectors: ['[data-testid="dayu-article-entry"]', 'a[href*="article"]'],
      entryLabels: ["图文", "发布图文", "发表图文", "写文章", "文章"],
      titleHigh: [
        '[data-testid="dayu-article-title-input"]',
        '[data-testid="dayu-title-input"]',
        'input[placeholder*="文章标题"]',
        'input[placeholder*="请输入标题"]',
        'input[placeholder*="5-50"]',
        '.w-form-field-title input',
      ],
      editorHigh: [
        '[data-testid="dayu-article-editor"]',
        '.edui-body-container[contenteditable="true"]',
        '.ql-editor[contenteditable="true"]',
        '.article-editor [contenteditable="true"]',
      ],
      iframeSelectors: ["iframe#ueditor_0", 'iframe[id^="ueditor_"]', ".edui-editor-iframeholder iframe"],
      summarySelectors: [
        '[data-testid="dayu-summary-input"]',
        '[data-testid="dayu-desc-editor"]',
        'textarea[placeholder*="摘要"]',
        'textarea[placeholder*="简介"]',
      ],
      tagSelectors: [
        '[data-testid="dayu-tag-input"]',
        'input[placeholder*="标签"]',
        'input[placeholder*="回车"]',
      ],
      submitLabels: ["发表", "发布"],
    });
  }

  /** 支付宝生活号+图文文章（s/c/b.alipay.com：进「发文章」入口 + 1..64 字标题 + 富文本 + <=300 字摘要 + 封面） */
  function adaptAlipayLifeArticle(ctx) {
    const limits = PLATFORM_LIMITS.alipay_life;
    return adaptHeterogeneousRichArticlePlatform(ctx, {
      platform: "alipay_life",
      label: "支付宝生活号+文章",
      titleMax: limits.articleTitleMax || 64,
      descMax: limits.articleDescMax || 300,
      maxTags: limits.maxTags,
      expectCoverCropModal: true,
      entrySelectors: ['[data-testid="alipay-article-entry"]', 'a[href*="article"]'],
      entryLabels: ["发文章", "发布文章", "写文章", "发布图文文章", "图文文章"],
      titleHigh: [
        '[data-testid="alipay-article-title-input"]',
        '[data-testid="alipay-title-input"]',
        'input[placeholder*="文章标题"]',
        'input[placeholder*="请输入标题"]',
        'textarea[placeholder*="请输入标题"]',
        '.ant-input[placeholder*="标题"]',
      ],
      editorHigh: [
        '[data-testid="alipay-article-editor"]',
        '.ql-editor[contenteditable="true"]',
        '.ProseMirror[contenteditable="true"]',
        '.article-editor [contenteditable="true"]',
        '[contenteditable="true"][data-placeholder*="正文"]',
        '[contenteditable="true"][placeholder*="正文"]',
      ],
      summarySelectors: [
        '[data-testid="alipay-summary-input"]',
        '[data-testid="alipay-desc-editor"]',
        'textarea[placeholder*="摘要"]',
        'textarea[placeholder*="描述"]',
        'textarea[placeholder*="简介"]',
      ],
      tagSelectors: [
        '[data-testid="alipay-tag-input"]',
        'input[placeholder*="话题"]',
        'input[placeholder*="标签"]',
      ],
      submitLabels: ["发布", "发表"],
    });
  }

  /** 新浪微博头条文章（card.weibo.com/article/v3/editor：1..64 字标题 + <=300 字导语 + 16:9 头图 + 富文本正文） */
  function adaptWeiboArticle(ctx) {
    const limits = PLATFORM_LIMITS.weibo;
    return adaptHeterogeneousRichArticlePlatform(ctx, {
      platform: "weibo",
      label: "新浪微博头条文章",
      titleMax: limits.articleTitleMax || 64,
      descMax: limits.articleDescMax || 300,
      maxTags: limits.maxTags,
      expectCoverCropModal: true,
      titleHigh: [
        '[data-testid="weibo-article-title-input"]',
        '.WB_editor_title textarea',
        '.WB_editor_title input',
        'textarea[placeholder*="请输入标题"]',
        'input[placeholder*="请输入标题"]',
        'input[placeholder*="文章标题"]',
      ],
      editorHigh: [
        '[data-testid="weibo-article-editor"]',
        '.WB_editor_body [contenteditable="true"]',
        '.ProseMirror[contenteditable="true"]',
        '.ql-editor[contenteditable="true"]',
        '[contenteditable="true"][placeholder*="正文"]',
      ],
      summarySelectors: [
        '[data-testid="weibo-article-lead-input"]',
        'textarea[placeholder*="导语"]',
        'input[placeholder*="导语"]',
        'textarea[placeholder*="摘要"]',
      ],
      tagSelectors: [
        '[data-testid="weibo-article-tag-input"]',
        'input[placeholder*="话题"]',
        'input[placeholder*="标签"]',
      ],
      submitLabels: ["下一步", "发布", "发表"],
    });
  }

  // —— Stage 3：双模保序多图注入引擎（batch / sequential）、防塞错视频框门控与 13 大多图卡片阵地 + 微博双模态适配器 ——

  const DEFAULT_IMAGE_PREVIEW_SELECTORS = Object.freeze([
    '[data-testid*="image-preview"]',
    '[data-testid*="pic-item"]',
    '[data-testid*="gallery-item"]',
    '[data-image-preview-item]',
    '.pic-item',
    '.image-item',
    '.gallery-item',
    '.img-item',
    '.upload-img-item',
    '.Composer_pic_item',
    '.woo-picture-slot',
    '[class*="pic-item"]',
    '[class*="image-preview-item"]',
    '[class*="img-list"] li',
    '[class*="image-list"] li',
  ]);

  function isVideoOnlyFileInput(input) {
    if (!input) return false;
    const accept = String(input.getAttribute?.("accept") || "").trim().toLowerCase();
    const hasImageToken =
      accept.includes("image/")
      || accept === "image"
      || /\.(?:png|jpe?g|webp|gif|bmp|avif)(?:$|[\s,;])/.test(accept);
    const hasVideoToken =
      accept.includes("video/")
      || accept === "video"
      || /\.(?:mp4|mov|mkv|avi|flv|webm|m4v|ts|3gp|wmv|mpe?g)(?:$|[\s,;])/.test(accept);

    if (hasVideoToken && !hasImageToken) {
      return true;
    }

    const attrSignal = [
      input.getAttribute?.("data-testid") || "",
      input.getAttribute?.("name") || "",
      input.getAttribute?.("aria-label") || "",
      input.id || "",
      typeof input.className === "string" ? input.className : "",
    ].join(" ").toLowerCase();

    const hasExplicitImageAttr = /(?:image|img|pic|photo|gallery|album|图文|图片|图集|组图)/.test(attrSignal);
    const hasExplicitVideoAttr = /(?:^|[-_\s])video(?:[-_\s]|$)|video-upload|upload-video|视频上传/.test(attrSignal);
    if (hasExplicitVideoAttr && !hasExplicitImageAttr && !hasImageToken) {
      return true;
    }

    if (
      !hasImageToken
      && !hasExplicitImageAttr
      && typeof input.closest === "function"
      && input.closest('[data-testid*="video-upload"], [class*="video-upload"], [class*="videoUploader"]')
    ) {
      return true;
    }

    return false;
  }

  function isImageAcceptingFileInput(input) {
    if (!input || isVideoOnlyFileInput(input)) return false;
    const accept = String(input.getAttribute?.("accept") || "").trim().toLowerCase();
    if (
      accept.includes("image/")
      || accept === "image"
      || /\.(?:png|jpe?g|webp|gif|bmp|avif)(?:$|[\s,;])/.test(accept)
    ) {
      return true;
    }
    const attrSignal = [
      input.getAttribute?.("data-testid") || "",
      input.getAttribute?.("name") || "",
      input.getAttribute?.("aria-label") || "",
      input.id || "",
      typeof input.className === "string" ? input.className : "",
    ].join(" ").toLowerCase();
    return /(?:image-input|pic-input|photo-input|gallery-input|image-upload|pic-upload|图文|图片|图集|组图)/.test(attrSignal);
  }

  function isDedicatedCoverSlotInput(input) {
    if (!input) return false;
    const attrSignal = [
      input.getAttribute?.("data-testid") || "",
      input.getAttribute?.("name") || "",
      input.getAttribute?.("aria-label") || "",
      input.id || "",
      typeof input.className === "string" ? input.className : "",
    ].join(" ").toLowerCase();
    if (/(?:cover|poster|thumb|封面|题图)/.test(attrSignal)) {
      return true;
    }
    if (
      typeof input.closest === "function"
      && input.closest('[data-testid*="cover"], [class*="cover-upload"], [class*="poster-upload"], [class*="gallery-cover"]')
    ) {
      return true;
    }
    return false;
  }

  /**
   * 严格定位多图上传 <input type="file">，绝对排除纯视频上传框（防止同路由未切图文 Tab 时把 PNG 塞入视频框）。
   */
  function findStrictImageUploadInput(doc, win, options) {
    const scopeRoot = (options && options.scopeRoot) || doc;
    const explicitSelectors = options && Array.isArray(options.selectors) ? options.selectors : [];
    const requireExplicitImageAccept = Boolean(options && options.requireExplicitImageAccept);
    const preferMultiple = Boolean(options && options.preferMultiple);
    const excludeSet = new Set(
      options && Array.isArray(options.excludeInputs) ? options.excludeInputs.filter(Boolean) : [],
    );
    const excludeCoverSlots = options && options.excludeCoverSlots !== undefined
      ? Boolean(options.excludeCoverSlots)
      : false;

    const isUsableCandidate = (el) => {
      if (!el || excludeSet.has(el)) return false;
      if (String(el.tagName || "").toUpperCase() !== "INPUT") return false;
      if (String(el.getAttribute?.("type") || el.type || "").toLowerCase() !== "file") return false;
      if (isControlDisabled(el)) return false;
      if (isVideoOnlyFileInput(el)) return false;
      const accept = String(el.getAttribute?.("accept") || "").toLowerCase();
      if (accept.includes(".docx") || accept.includes("wordprocessingml") || accept.includes("application/pdf")) {
        return false;
      }
      if (excludeCoverSlots && isDedicatedCoverSlotInput(el)) {
        return false;
      }
      if (requireExplicitImageAccept && !isImageAcceptingFileInput(el)) {
        return false;
      }
      return true;
    };

    const isContainerVisible = (el) => !el.parentElement || !isElementHidden(el.parentElement, win);

    if (explicitSelectors.length > 0) {
      const explicitMatches = queryDeepSelectorAll(scopeRoot, explicitSelectors).filter(isUsableCandidate);
      const visibleExplicit = explicitMatches.find(isContainerVisible);
      if (visibleExplicit) return visibleExplicit;
      if (explicitMatches.length > 0) return explicitMatches[0];
    }

    const allInputs = queryDeepSelectorAll(scopeRoot, 'input[type="file"]').filter(isUsableCandidate);
    if (allInputs.length === 0) return null;

    const visibleInputs = allInputs.filter(isContainerVisible);
    const pool = visibleInputs.length > 0 ? visibleInputs : allInputs;

    const imageExplicitPool = pool.filter(isImageAcceptingFileInput);
    const rankedPool = imageExplicitPool.length > 0 ? imageExplicitPool : pool;

    if (preferMultiple) {
      const multiHit = rankedPool.find((el) => el.multiple === true || el.hasAttribute?.("multiple"));
      if (multiHit) return multiHit;
    }

    const nonCoverHit = rankedPool.find((el) => !isDedicatedCoverSlotInput(el));
    return nonCoverHit || rankedPool[0] || null;
  }

  function isImagePreviewNodeReady(node) {
    if (!node || typeof node.getAttribute !== "function") return true;
    const errAttr = String(node.getAttribute("data-upload-error") || "").toLowerCase();
    const stateAttr = String(
      node.getAttribute("data-upload-state")
      || node.getAttribute("data-status")
      || "",
    ).toLowerCase();
    const uploadingAttr = String(node.getAttribute("data-uploading") || "").toLowerCase();
    const cls = typeof node.className === "string" ? node.className.toLowerCase() : "";
    if (
      errAttr === "true"
      || stateAttr === "error"
      || stateAttr === "failed"
      || stateAttr === "uploading"
      || uploadingAttr === "true"
      || cls.includes("upload-error")
      || cls.includes("img-error")
      || cls.includes("is-uploading")
    ) {
      return false;
    }
    return true;
  }

  function countImagePreviewNodes(scopeRoot, win, customSelectors) {
    const selectors =
      Array.isArray(customSelectors) && customSelectors.length > 0
        ? customSelectors
        : DEFAULT_IMAGE_PREVIEW_SELECTORS;
    const nodes = queryDeepSelectorAll(scopeRoot, selectors);
    let count = 0;
    for (let i = 0; i < nodes.length; i++) {
      if (!isElementHidden(nodes[i], win) && isImagePreviewNodeReady(nodes[i])) {
        count += 1;
      }
    }
    return count;
  }

  /**
   * 双策略保序多图注入引擎（红队校准 #5 + R2-06）：
   * - batch：单次 DataTransfer 按序 items.add(files[0..K-1]) 注入；
   * - sequential：逐张单文件 DataTransfer 注入 -> 轮询等待预览缩略图节点递增至 i+1 -> 重新获取未销毁活跃 input 再注入下一张；
   *   一旦某步等待预览数量递增超时，立即停止后续盲注并如实记录未全部就绪，由 finalizeImageSetByMode 阻断 auto_submit 防漏图强发。
   */
  async function injectOrderedImages(params) {
    const doc = params.doc;
    const win = params.win;
    const scopeRoot = params.scopeRoot || doc;
    const files = Array.isArray(params.files) ? params.files.filter(Boolean) : [];
    const strategy = params.strategy === "sequential" ? "sequential" : "batch";
    const options = params.options || {};
    const uploadInputTimeoutMs =
      typeof options.uploadInputTimeoutMs === "number" ? options.uploadInputTimeoutMs : 10000;
    const pollIntervalMs =
      typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;
    const previewSelectors = params.previewSelectors || DEFAULT_IMAGE_PREVIEW_SELECTORS;

    if (files.length === 0) {
      return { ok: false, strategy, expectedCount: 0, injectedCount: 0, acknowledgedCount: 0, allPreviewsReady: false, lastInput: null, error: "缺少待注入的套图文件列表。" };
    }

    const findInput = typeof params.findInput === "function"
      ? params.findInput
      : () => findStrictImageUploadInput(doc, win, {
        scopeRoot,
        preferMultiple: strategy === "batch" && files.length > 1,
      });

    if (strategy === "batch") {
      const inputEl = await waitForDeepElement(
        scopeRoot,
        () => findInput(),
        { timeoutMs: uploadInputTimeoutMs, pollIntervalMs },
      );
      if (!inputEl) {
        return { ok: false, strategy, expectedCount: files.length, injectedCount: 0, acknowledgedCount: 0, allPreviewsReady: false, lastInput: null };
      }
      assignFilesToInput(inputEl, files, win);
      const batchOutcome = {
        ok: true,
        strategy,
        expectedCount: files.length,
        injectedCount: files.length,
        acknowledgedCount: files.length,
        allPreviewsReady: true,
        incompleteReason: null,
        baselinePreviewCount: 0,
        scopeRoot,
        previewSelectors,
        lastInput: inputEl,
      };
      inputEl.__frameImageSetInjection = batchOutcome;
      return batchOutcome;
    }

    // sequential：单张逐次注入 + 缩略图递增确认（assignFilesSequentiallyWithDomAck）+ 超时立停防盲注
    const firstInput = await waitForDeepElement(
      scopeRoot,
      () => findInput(),
      { timeoutMs: uploadInputTimeoutMs, pollIntervalMs },
    );
    if (!firstInput) {
      return { ok: false, strategy, expectedCount: files.length, injectedCount: 0, acknowledgedCount: 0, allPreviewsReady: false, lastInput: null };
    }

    const stepTimeoutMs =
      typeof options.sequentialStepTimeoutMs === "number"
        ? options.sequentialStepTimeoutMs
        : (uploadInputTimeoutMs <= 250 ? 25 : 320);
    const stepPollMs = Math.max(2, Math.min(pollIntervalMs, 15));

    const baselinePreviewCount = countImagePreviewNodes(scopeRoot, win, previewSelectors);
    let lastInput = firstInput;
    let acknowledgedCount = 0;
    let attemptedCount = 0;
    let incompleteReason = null;

    for (let i = 0; i < files.length; i++) {
      const beforeCount = countImagePreviewNodes(scopeRoot, win, previewSelectors);
      let currentInput = i === 0 ? firstInput : findInput();
      if (!currentInput && lastInput && lastInput.isConnected !== false && !isControlDisabled(lastInput)) {
        currentInput = lastInput;
      }
      if (!currentInput) {
        currentInput = await waitForDeepElement(
          scopeRoot,
          () => findInput(),
          { timeoutMs: uploadInputTimeoutMs, pollIntervalMs: stepPollMs },
        );
      }
      if (!currentInput) {
        if (i === 0) {
          return { ok: false, strategy, expectedCount: files.length, injectedCount: 0, acknowledgedCount: 0, allPreviewsReady: false, lastInput: null };
        }
        incompleteReason = `第 ${i + 1}/${files.length} 张套图未定位到可用上传框（已就绪 ${acknowledgedCount}/${files.length} 张），已停止后续自动注入。`;
        break;
      }

      assignFilesToInput(currentInput, [files[i]], win);
      attemptedCount += 1;
      lastInput = currentInput;

      const expectedPreviewCount = Math.max(beforeCount + 1, baselinePreviewCount + i + 1);
      let currentPreviewCount = countImagePreviewNodes(scopeRoot, win, previewSelectors);
      if (currentPreviewCount < expectedPreviewCount && stepTimeoutMs > 0) {
        const deadline = Date.now() + stepTimeoutMs;
        while (Date.now() < deadline) {
          await sleep(Math.min(stepPollMs, Math.max(1, deadline - Date.now())));
          currentPreviewCount = countImagePreviewNodes(scopeRoot, win, previewSelectors);
          if (currentPreviewCount >= expectedPreviewCount) {
            break;
          }
        }
      }

      // R2-06：每步等待预览数量递增超时后必须立即停止后续盲注并如实记录未全部就绪！
      if (currentPreviewCount < expectedPreviewCount) {
        acknowledgedCount = Math.max(0, currentPreviewCount - baselinePreviewCount);
        incompleteReason = `第 ${i + 1}/${files.length} 张套图预览未在限时内就绪（当前就绪 ${acknowledgedCount}/${files.length} 张），已停止后续盲注以防覆盖丢图，请核对补齐后手动发布。`;
        break;
      }

      acknowledgedCount = i + 1;
    }

    const allPreviewsReady = acknowledgedCount >= files.length && !incompleteReason;
    const seqOutcome = {
      ok: true,
      strategy,
      expectedCount: files.length,
      injectedCount: acknowledgedCount > 0 ? acknowledgedCount : attemptedCount,
      acknowledgedCount,
      attemptedCount,
      allPreviewsReady,
      incompleteReason,
      baselinePreviewCount,
      scopeRoot,
      previewSelectors,
      lastInput,
    };
    if (lastInput && typeof lastInput === "object") {
      lastInput.__frameImageSetInjection = seqOutcome;
    }
    return seqOutcome;
  }

  function assignFilesSequentiallyWithDomAck(params) {
    return injectOrderedImages(Object.assign({}, params, { strategy: "sequential" }));
  }

  function resolveImageSetFromContext(ctx) {
    const target = (ctx && ctx.target) || {};
    const targetCaptions = Array.isArray(ctx && ctx.imageCaptions)
      ? ctx.imageCaptions
      : (Array.isArray(target.imageCaptions) ? target.imageCaptions : []);

    if (ctx && Array.isArray(ctx.imageFiles) && ctx.imageFiles.length > 0) {
      const files = ctx.imageFiles.filter(Boolean);
      const captions = files.map((_, idx) =>
        typeof targetCaptions[idx] === "string" ? targetCaptions[idx] : "",
      );
      return { ok: true, files, captions };
    }

    const assets = ctx && Array.isArray(ctx.assets) ? ctx.assets : [];
    const assetByKey = new Map();
    for (let i = 0; i < assets.length; i++) {
      const item = assets[i];
      if (item && typeof item.assetKey === "string" && item.file) {
        assetByKey.set(item.assetKey, item);
      }
    }

    const requestedKeys = Array.isArray(target.targetAssetKeys)
      ? target.targetAssetKeys.filter((k) => typeof k === "string" && k.trim().length > 0)
      : [];

    if (requestedKeys.length > 0) {
      const orderedFiles = [];
      const orderedCaptions = [];
      for (let i = 0; i < requestedKeys.length; i++) {
        const key = requestedKeys[i];
        const hit = assetByKey.get(key);
        if (!hit || !hit.file) {
          return {
            ok: false,
            files: [],
            captions: [],
            error: `套图流缺少目标选定的图片资产（${key}），已安全中止以防止丢图或乱序。`,
          };
        }
        orderedFiles.push(hit.file);
        const cap =
          typeof targetCaptions[i] === "string" && targetCaptions[i].trim()
            ? targetCaptions[i]
            : (typeof hit.caption === "string" ? hit.caption : "");
        orderedCaptions.push(cap);
      }
      return { ok: true, files: orderedFiles, captions: orderedCaptions };
    }

    const imageAssets = assets
      .filter((a) => a && a.file && (a.role === "image_item" || /^image:\d+$/.test(String(a.assetKey || ""))))
      .sort((a, b) => (typeof a.ordinal === "number" ? a.ordinal : 0) - (typeof b.ordinal === "number" ? b.ordinal : 0));

    if (imageAssets.length > 0) {
      return {
        ok: true,
        files: imageAssets.map((a) => a.file),
        captions: imageAssets.map((a, idx) =>
          typeof targetCaptions[idx] === "string" && targetCaptions[idx].trim()
            ? targetCaptions[idx]
            : (typeof a.caption === "string" ? a.caption : ""),
        ),
      };
    }

    return { ok: false, files: [], captions: [], error: "未接收到套图图片文件流。" };
  }

  function resolveEffectiveDoubleHashTag(target, defaultDoubleHash) {
    if (target && typeof target.doubleHashTag === "boolean") {
      return target.doubleHashTag;
    }
    return Boolean(defaultDoubleHash);
  }

  function composeTitleMergedBody(rawTitle, rawDesc, maxChars) {
    const cleanTitle = String(rawTitle || "").trim();
    const cleanDesc = String(rawDesc || "").trim();
    if (!cleanTitle) return sliceChars(cleanDesc, maxChars);
    if (!cleanDesc) return sliceChars(cleanTitle, maxChars);
    if (cleanDesc.startsWith(cleanTitle) || cleanDesc.startsWith(`【${cleanTitle}】`)) {
      return sliceChars(cleanDesc, maxChars);
    }
    const head = /^【.*】$/.test(cleanTitle) ? cleanTitle : `【${cleanTitle}】`;
    return sliceChars(`${head}\n${cleanDesc}`, maxChars);
  }

  async function finalizeImageSetByMode(ctx, uploadedInput, submitLabels, meta) {
    const { mode, scheduledPublishAt } = ctx;
    const scheduleResult = meta && meta.scheduleResult ? meta.scheduleResult : null;
    const inj =
      (meta && meta.imageInjection)
      || (uploadedInput && uploadedInput.__frameImageSetInjection)
      || null;

    const verifySequentialPreviewReady = () => {
      if (!inj || inj.strategy !== "sequential") {
        return { ok: true, note: "" };
      }
      const liveReadyCount = Math.max(
        0,
        countImagePreviewNodes(inj.scopeRoot || ctx.doc, ctx.win, inj.previewSelectors) - (inj.baselinePreviewCount || 0),
      );
      if (!inj.allPreviewsReady || liveReadyCount < inj.expectedCount) {
        return {
          ok: false,
          note:
            inj.incompleteReason
            || `套图预览未全部就绪（当前就绪 ${liveReadyCount}/${inj.expectedCount} 张），已安全拦截自动发布并停在预填页供人工核对补齐。`,
        };
      }
      return { ok: true, note: "" };
    };

    const previewCheck = verifySequentialPreviewReady();

    if (mode !== "auto_submit") {
      if (!previewCheck.ok) {
        return {
          status: "prefilled",
          note: previewCheck.note,
        };
      }
      const baseNote = scheduledPublishAt && scheduleResult && !scheduleResult.verified
        ? EXTENDED_SCHEDULE_FALLBACK_NOTE
        : IMAGE_SET_PREFILLED_REVIEW_NOTE;
      return {
        status: "prefilled",
        note: baseNote,
      };
    }

    // R2-06：auto_submit 点击发布前核验串行多图实际就绪预览数严格等于 expectedCount，不足时强制停在 status: "prefilled" 绝不漏图强发！
    if (!previewCheck.ok) {
      return {
        status: "prefilled",
        note: previewCheck.note,
      };
    }

    // 多图模式自身包含首图封面，无需额外视频 poster 注入门控
    ctx.posterExpected = false;
    return finalizeByMode(ctx, uploadedInput || { files: [true] }, submitLabels, {
      scheduleResult,
      verifyBeforeClick: verifySequentialPreviewReady,
    });
  }

  /** S3-1. 小红书图文笔记（creator.xiaohongshu.com：先点「上传图文」Tab -> 批量注入 1..18 图 -> 1..20 字标题 + <=1000 字正文） */
  async function adaptXiaohongshuImageSet(ctx) {
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const limits = PLATFORM_LIMITS.xiaohongshu;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const imageSet = resolveImageSetFromContext(ctx);
    if (!imageSet.ok) return { status: "failed", note: imageSet.error };
    const files = imageSet.files.slice(0, limits.maxImages);

    await clickEntryOrSubTabIfPresent(
      doc,
      win,
      ['[data-testid="xhs-image-tab"]', '.creator-tab-image'],
      ["上传图文", "发布图文", "图文笔记", "发图文", "图文"],
      pollIntervalMs,
    );

    const inj = await injectOrderedImages({
      doc,
      win,
      files,
      strategy: "batch",
      findInput: () => findStrictImageUploadInput(doc, win, {
        selectors: ['[data-testid="xhs-image-input"]', '.upload-wrapper input[type="file"][accept*="image"]'],
        preferMultiple: files.length > 1,
      }),
      options,
    });
    if (!inj.ok) {
      return { status: "failed", note: hasExplicitArticleLoginGate(doc, win, false) ? LOGIN_REQUIRED_NOTE : "未定位到小红书图文上传控件，已阻止向视频框误投图片。" };
    }

    const titleHigh = [
      '[data-testid="xhs-title-input"]',
      'input[placeholder*="填写标题"]',
      '.titleInput input',
      '.c-input_inner[placeholder*="标题"]',
    ];
    const editorHigh = [
      '[data-testid="xhs-desc-editor"]',
      '.ql-editor[contenteditable="true"]',
      '.tiptap.ProseMirror[contenteditable="true"]',
      '#post-textarea',
      '[contenteditable="true"][data-placeholder*="正文"]',
      '[contenteditable="true"][placeholder*="正文"]',
      'textarea[placeholder*="正文"]',
      'textarea[placeholder*="描述"]',
    ];

    const titleMatch = await waitForActiveScopedField(doc, win, titleHigh, ['input[placeholder*="标题"]'], isAutoSubmit, { timeoutMs: fieldTimeoutMs, pollIntervalMs }, (el) => !isLikelySearchInput(el));
    const descMatch = await waitForActiveScopedField(doc, win, editorHigh, ['[contenteditable="true"]', 'textarea'], isAutoSubmit, { timeoutMs: fieldTimeoutMs, pollIntervalMs });

    if (isAutoSubmit && (!titleMatch.element || !descMatch.element)) {
      return { status: "prefilled", note: STRICT_SELECTOR_DOWNGRADE_NOTE };
    }
    if (!titleMatch.element && !descMatch.element) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const useDoubleHash = resolveEffectiveDoubleHashTag(target, false);
    const title = sliceChars(String(target.title || "").trim(), limits.imageTitleMax);
    const rawDesc = sliceChars(String(target.description || "").trim(), limits.imageDescMax);
    const tags = sanitizeTagList(target.tags, limits.maxTags, limits.tagMax);

    if (titleMatch.element && title) {
      setNativeControlValue(titleMatch.element, title, win);
    }
    if (descMatch.element) {
      const fitted = fitTagsWithinDescBudget(rawDesc, tags, limits.imageDescMax, { doubleHashTag: useDoubleHash });
      await fillDescriptionAndTags(
        descMatch.element,
        fitted.description,
        fitted.tags,
        doc,
        win,
        Object.assign({}, options, { doubleHashTag: useDoubleHash }),
      );
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeImageSetByMode(ctx, inj.lastInput, ["发布"], { scheduleResult });
  }

  /** S3-2. 抖音图文作品（creator.douyin.com：先点「发布图文」Tab -> 批量注入 1..35 图 -> 图文标题 1..20 字 + <=1000 字描述） */
  async function adaptDouyinImageSet(ctx) {
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const limits = PLATFORM_LIMITS.douyin;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const imageSet = resolveImageSetFromContext(ctx);
    if (!imageSet.ok) return { status: "failed", note: imageSet.error };
    const files = imageSet.files.slice(0, limits.maxImages);

    await clickEntryOrSubTabIfPresent(
      doc,
      win,
      ['[data-testid="douyin-image-tab"]'],
      ["发布图文", "上传图文", "图文作品", "发图文", "图文"],
      pollIntervalMs,
    );

    const inj = await injectOrderedImages({
      doc,
      win,
      files,
      strategy: "batch",
      findInput: () => findStrictImageUploadInput(doc, win, {
        selectors: ['[data-testid="douyin-image-input"]', 'input[type="file"][accept*="image"]'],
        preferMultiple: files.length > 1,
      }),
      options,
    });
    if (!inj.ok) {
      return { status: "failed", note: hasExplicitArticleLoginGate(doc, win, false) ? LOGIN_REQUIRED_NOTE : "未定位到抖音图文上传控件，已阻止向视频框误投图片。" };
    }

    const titleHigh = [
      '[data-testid="douyin-title-input"]',
      'input[placeholder*="作品标题"]',
      'input[placeholder*="填写作品标题"]',
      'input[placeholder*="添加作品标题"]',
      '.semi-input[placeholder*="标题"]',
    ];
    const editorHigh = [
      '[data-testid="douyin-desc-editor"]',
      '.zone-container[contenteditable="true"]',
      '[contenteditable="true"][data-placeholder*="作品简介"]',
      '[contenteditable="true"][data-placeholder*="描述"]',
      '[contenteditable="true"][placeholder*="作品"]',
      'textarea[placeholder*="作品简介"]',
      'textarea[placeholder*="描述"]',
    ];

    const titleMatch = await waitForActiveScopedField(doc, win, titleHigh, ['input[placeholder*="标题"]'], isAutoSubmit, { timeoutMs: fieldTimeoutMs, pollIntervalMs }, (el) => !isLikelySearchInput(el));
    const descMatch = await waitForActiveScopedField(doc, win, editorHigh, ['[contenteditable="true"]', 'textarea'], isAutoSubmit, { timeoutMs: fieldTimeoutMs, pollIntervalMs });

    if (isAutoSubmit && (!titleMatch.element || !descMatch.element)) {
      return { status: "prefilled", note: STRICT_SELECTOR_DOWNGRADE_NOTE };
    }
    if (!titleMatch.element && !descMatch.element) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const useDoubleHash = resolveEffectiveDoubleHashTag(target, false);
    // 抖音图文标题上限为 20 字（区别于视频标题 30 字）
    const title = sliceChars(String(target.title || "").trim(), limits.imageTitleMax);
    const rawDesc = sliceChars(String(target.description || "").trim(), limits.imageDescMax);
    const tags = sanitizeTagList(target.tags, limits.maxTags, limits.tagMax);

    if (titleMatch.element && title) {
      setNativeControlValue(titleMatch.element, title, win);
    }
    if (descMatch.element) {
      const fitted = fitTagsWithinDescBudget(rawDesc, tags, limits.imageDescMax, { doubleHashTag: useDoubleHash });
      await fillDescriptionAndTags(
        descMatch.element,
        fitted.description,
        fitted.tags,
        doc,
        win,
        Object.assign({}, options, { doubleHashTag: useDoubleHash }),
      );
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeImageSetByMode(ctx, inj.lastInput, ["发布"], { scheduleResult });
  }

  /** S3-3. 微信视频号图文（channels.weixin.qq.com：穿透 wujie-app shadowRoot 切图文入口 -> 批量注入 1..9 图 -> 短标题 6..16 字或合入 <=1000 字描述） */
  async function adaptWeixinChannelsImageSet(ctx) {
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const limits = PLATFORM_LIMITS.weixin_channels;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const imageSet = resolveImageSetFromContext(ctx);
    if (!imageSet.ok) return { status: "failed", note: imageSet.error };
    const files = imageSet.files.slice(0, limits.maxImages);

    await clickEntryOrSubTabIfPresent(
      doc,
      win,
      ['[data-testid="weixin-image-tab"]', '[data-tab="image"]'],
      ["发表图文", "发布图文", "上传图文", "发图文", "图文", "发表图片"],
      pollIntervalMs,
    );

    const inj = await injectOrderedImages({
      doc,
      win,
      files,
      strategy: "batch",
      findInput: () => findStrictImageUploadInput(doc, win, {
        selectors: ['[data-testid="weixin-image-input"]', 'input[type="file"][accept*="image"]'],
        preferMultiple: files.length > 1,
      }),
      options,
    });
    if (!inj.ok) {
      return { status: "failed", note: hasExplicitArticleLoginGate(doc, win, false) ? LOGIN_REQUIRED_NOTE : "未定位到视频号图文上传控件，已阻止向视频框误投图片。" };
    }

    const shortTitleHigh = [
      '[data-testid="weixin-short-title"]',
      'input[placeholder*="概括"]',
      'input[placeholder*="短标题"]',
      '.post-short-title-wrap input',
    ];
    const descHigh = [
      '[data-testid="weixin-desc-editor"]',
      '.input-editor[contenteditable="true"]',
      '[contenteditable="true"][data-placeholder*="添加描述"]',
      '[contenteditable="true"][data-placeholder*="描述"]',
      'textarea[placeholder*="描述"]',
    ];

    const descMatch = await waitForActiveScopedField(doc, win, descHigh, ['[data-placeholder*="描述"]', '[contenteditable="true"]', 'textarea'], isAutoSubmit, { timeoutMs: fieldTimeoutMs, pollIntervalMs });
    const titleEl = findActivePanelField(doc, win, isAutoSubmit ? shortTitleHigh : [...shortTitleHigh, 'input[placeholder*="标题"]'], (el) => !isLikelySearchInput(el));

    if (isAutoSubmit && !descMatch.element) {
      return { status: "prefilled", note: STRICT_SELECTOR_DOWNGRADE_NOTE };
    }
    if (!titleEl && !descMatch.element) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const useDoubleHash = resolveEffectiveDoubleHashTag(target, false);
    const shortTitle = sliceChars(String(target.title || "").trim(), limits.imageTitleMax);
    const tags = sanitizeTagList(target.tags, limits.maxTags, limits.tagMax);

    let separateTitleWritten = false;
    if (titleEl && shortTitle && countChars(shortTitle) >= 6) {
      setNativeControlValue(titleEl, shortTitle, win);
      separateTitleWritten = true;
    }

    const mergedDesc = separateTitleWritten
      ? sliceChars(String(target.description || "").trim(), limits.imageDescMax)
      : composeTitleMergedBody(shortTitle, target.description, limits.imageDescMax);

    if (descMatch.element) {
      const fitted = fitTagsWithinDescBudget(mergedDesc, tags, limits.imageDescMax, { doubleHashTag: useDoubleHash });
      await fillDescriptionAndTags(
        descMatch.element,
        fitted.description,
        fitted.tags,
        doc,
        win,
        Object.assign({}, options, { doubleHashTag: useDoubleHash }),
      );
    }

    let originalOk = true;
    if (target.declareOriginal === true) {
      originalOk = await applyWeixinOriginalDeclaration(doc, win, options, mode);
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    if (isAutoSubmit && ((target.declareOriginal === true && !originalOk) || hasBlockingUnrelatedDialog(doc, win))) {
      return { status: "prefilled", note: ORIGINAL_DECLARATION_FAILED_NOTE };
    }

    return finalizeImageSetByMode(ctx, inj.lastInput, ["发表", "发布"], { scheduleResult });
  }

  /** S3-4. B站图文动态（https://t.bilibili.com：点击图片启动按钮 -> 批量注入 1..18 图 -> 可选 <=40 字标题 + <=1000 字正文 + #话题# 双井号） */
  async function adaptBilibiliImageSet(ctx) {
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const limits = PLATFORM_LIMITS.bilibili;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const imageSet = resolveImageSetFromContext(ctx);
    if (!imageSet.ok) return { status: "failed", note: imageSet.error };
    const files = imageSet.files.slice(0, limits.maxImages);

    const findBiliImageInput = () => findStrictImageUploadInput(doc, win, {
      selectors: [
        '[data-testid="bili-dyn-image-input"]',
        '.bili-dyn-publishing__image-upload input[type="file"]',
        '.bili-pics-uploader input[type="file"]',
        'input[type="file"][accept*="image"]',
      ],
      preferMultiple: files.length > 1,
    });

    if (!findBiliImageInput()) {
      await clickEntryOrSubTabIfPresent(
        doc,
        win,
        [
          '[data-testid="bili-dyn-image-btn"]',
          '.bili-dyn-publishing__action.image',
          '.bili-dyn-publishing__action[title*="图片"]',
          'button[aria-label*="图片"]',
          '[role="button"][aria-label*="图片"]',
        ],
        ["图片", "上传图片", "相册"],
        pollIntervalMs,
        { kind: "toolbar" },
      );
    }

    const inj = await injectOrderedImages({
      doc,
      win,
      files,
      strategy: "batch",
      findInput: findBiliImageInput,
      options,
    });
    if (!inj.ok) {
      return { status: "failed", note: hasExplicitArticleLoginGate(doc, win, false) ? LOGIN_REQUIRED_NOTE : "未定位到 B站动态图片上传控件。" };
    }

    const editorHigh = [
      '[data-testid="bili-dyn-editor"]',
      '.bili-rich-textarea__inner[contenteditable="true"]',
      '.bili-dyn-publishing__input [contenteditable="true"]',
      '[contenteditable="true"][placeholder*="有什么想和大家分享"]',
      '[contenteditable="true"][data-placeholder*="分享"]',
      'textarea[placeholder*="分享"]',
      'textarea[placeholder*="动态"]',
    ];
    const descMatch = await waitForActiveScopedField(doc, win, editorHigh, ['[contenteditable="true"]', 'textarea'], isAutoSubmit, { timeoutMs: fieldTimeoutMs, pollIntervalMs });

    const optionalTitleEl = findActivePanelField(
      doc,
      win,
      [
        '[data-testid="bili-dyn-title-input"]',
        '.bili-dyn-publishing__title input',
        'input[placeholder*="标题（选填"]',
        'input[placeholder*="动态标题"]',
        'input[placeholder*="好的标题"]',
      ],
      (el) => !isLikelySearchInput(el),
    );

    if (isAutoSubmit && !descMatch.element) {
      return { status: "prefilled", note: STRICT_SELECTOR_DOWNGRADE_NOTE };
    }
    if (!descMatch.element) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const useDoubleHash = resolveEffectiveDoubleHashTag(target, true);
    const title = sliceChars(String(target.title || "").trim(), limits.imageTitleMax);
    const tags = sanitizeTagList(target.tags, limits.maxTags, limits.tagMax);

    let titleWrittenSeparately = false;
    if (optionalTitleEl && title) {
      setNativeControlValue(optionalTitleEl, title, win);
      titleWrittenSeparately = true;
    }

    const bodyText = titleWrittenSeparately
      ? sliceChars(String(target.description || "").trim(), limits.imageDescMax)
      : composeTitleMergedBody(title, target.description, limits.imageDescMax);

    const fitted = fitTagsWithinDescBudget(bodyText, tags, limits.imageDescMax, { doubleHashTag: useDoubleHash });
    await fillDescriptionAndTags(
      descMatch.element,
      fitted.description,
      fitted.tags,
      doc,
      win,
      Object.assign({}, options, { doubleHashTag: useDoubleHash }),
    );

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeImageSetByMode(ctx, inj.lastInput, ["发布"], { scheduleResult });
  }

  /** S3-5. 快手图文（cp.kuaishou.com：先切「发布图文」Tab；若当前账号未开放图文入口，严格 fail-closed 绝不向视频框塞图！） */
  async function adaptKuaishouImageSet(ctx) {
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const limits = PLATFORM_LIMITS.kuaishou;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const imageSet = resolveImageSetFromContext(ctx);
    if (!imageSet.ok) return { status: "failed", note: imageSet.error };
    const files = imageSet.files.slice(0, limits.maxImages);

    const clickedImageTab = await clickEntryOrSubTabIfPresent(
      doc,
      win,
      ['[data-testid="kuaishou-image-tab"]'],
      ["发布图文", "上传图文", "图文发布", "发图文", "发布图片", "图文"],
      pollIntervalMs,
    );

    const findKsStrictImageInput = () => findStrictImageUploadInput(doc, win, {
      selectors: ['[data-testid="kuaishou-image-input"]'],
      requireExplicitImageAccept: true,
      preferMultiple: files.length > 1,
    });

    const ksImageInput = await waitForDeepElement(
      doc,
      () => findKsStrictImageInput(),
      {
        timeoutMs: options && typeof options.uploadInputTimeoutMs === "number" ? options.uploadInputTimeoutMs : 1200,
        pollIntervalMs,
      },
    );

    if (!ksImageInput) {
      // 若页面存在视频上传框但无图文入口/图片框，明确判定该快手账号未开放 Web 图文入口，严禁污染视频框！
      const hasVideoUploadOnPage = Boolean(findVideoFileInput(doc));
      if (hasVideoUploadOnPage || !clickedImageTab) {
        if (!hasVideoUploadOnPage && hasExplicitArticleLoginGate(doc, win, false)) {
          return { status: "failed", note: LOGIN_REQUIRED_NOTE };
        }
        return { status: "failed", note: KUAISHOU_IMAGE_TAB_UNAVAILABLE_NOTE };
      }
      return { status: "failed", note: KUAISHOU_IMAGE_TAB_UNAVAILABLE_NOTE };
    }

    assignFilesToInput(ksImageInput, files, win);

    const editorHigh = [
      '[data-testid="kuaishou-desc-editor"]',
      '#work-description-edit',
      '[contenteditable="true"][placeholder*="描述"]',
      '[contenteditable="true"][data-placeholder*="描述"]',
      '[contenteditable="true"][placeholder*="话题"]',
      'textarea[placeholder*="描述"]',
      'textarea[placeholder*="作品"]',
    ];
    const descMatch = await waitForActiveScopedField(doc, win, editorHigh, ['[contenteditable="true"]', 'textarea'], isAutoSubmit, { timeoutMs: fieldTimeoutMs, pollIntervalMs });
    if (isAutoSubmit && !descMatch.element) {
      return { status: "prefilled", note: STRICT_SELECTOR_DOWNGRADE_NOTE };
    }
    if (!descMatch.element) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const useDoubleHash = resolveEffectiveDoubleHashTag(target, false);
    const title = sliceChars(String(target.title || "").trim(), limits.imageTitleMax);
    const rawDesc = String(target.description || "").trim();
    const tags = sanitizeTagList(target.tags, limits.maxTags, limits.tagMax);

    const optionalTitleInput = findActivePanelField(
      doc,
      win,
      ['[data-testid="kuaishou-title-input"]', 'input[placeholder*="标题"]'],
      (el) => !isLikelySearchInput(el),
    );
    let separateTitleFilled = false;
    if (optionalTitleInput && title) {
      setNativeControlValue(optionalTitleInput, title, win);
      separateTitleFilled = String(optionalTitleInput.value || "").trim().length > 0;
    }

    const descBody = separateTitleFilled
      ? sliceChars(rawDesc, limits.imageDescMax)
      : composeTitleMergedBody(title, rawDesc, limits.imageDescMax);
    const fitted = fitTagsWithinDescBudget(descBody, tags, limits.imageDescMax, { doubleHashTag: useDoubleHash });
    await fillDescriptionAndTags(
      descMatch.element,
      fitted.description,
      fitted.tags,
      doc,
      win,
      Object.assign({}, options, { doubleHashTag: useDoubleHash }),
    );

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeImageSetByMode(ctx, ksImageInput, ["发布"], { scheduleResult });
  }

  /** S3-6A. 新浪微博普通多图博文（https://weibo.com：限定顶层发布器 -> 串行单张保序注入 1..9 图 -> <=2000 字正文 + #话题# 双井号） */
  function resolveWeiboComposerRoot(doc) {
    return (
      queryDeepSelector(doc, [
        '[data-testid="weibo-composer"]',
        '#homeWrap [class*="Composer"]',
        '[class*="Form_box"]',
        '[class*="Composer_wrap"]',
        '[class*="publisher-box"]',
      ]) || doc
    );
  }

  async function adaptWeiboImageSet(ctx) {
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const limits = PLATFORM_LIMITS.weibo;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const imageSet = resolveImageSetFromContext(ctx);
    if (!imageSet.ok) return { status: "failed", note: imageSet.error };
    const files = imageSet.files.slice(0, limits.maxImages);

    const composerRoot = resolveWeiboComposerRoot(doc);
    const findWeiboImgInput = () => findStrictImageUploadInput(doc, win, {
      scopeRoot: composerRoot,
      selectors: [
        '[data-testid="weibo-image-input"]',
        'input[type="file"][accept*="image"]',
      ],
      preferMultiple: false,
    });

    if (!findWeiboImgInput()) {
      await clickEntryOrSubTabIfPresent(
        composerRoot,
        win,
        [
          '[data-testid="weibo-image-btn"]',
          '[title="图片"]',
          'button[aria-label*="图片"]',
          '[role="button"][aria-label*="图片"]',
        ],
        ["图片"],
        pollIntervalMs,
        { kind: "toolbar" },
      );
    }

    // 微博并发上传回调易乱序：强制走 sequential 串行单张保序注入（P1 -> P9 100% 锁死阅读顺序）
    const inj = await injectOrderedImages({
      doc,
      win,
      scopeRoot: composerRoot,
      files,
      strategy: "sequential",
      findInput: findWeiboImgInput,
      previewSelectors: [
        '[data-testid*="weibo-pic-item"]',
        '.Composer_pic_item',
        '.woo-picture-slot',
        '[data-image-preview-item]',
        '.pic-item',
        '.image-item',
      ],
      options,
    });
    if (!inj.ok) {
      return { status: "failed", note: hasExplicitArticleLoginGate(doc, win, false) ? LOGIN_REQUIRED_NOTE : "未定位到新浪微博图片上传控件。" };
    }

    const editorHigh = [
      '[data-testid="weibo-text-editor"]',
      'textarea[placeholder*="有什么新鲜事"]',
      'textarea[placeholder*="分享新鲜事"]',
      'textarea[class*="Form_input"]',
      '[contenteditable="true"][placeholder*="新鲜事"]',
      'textarea[placeholder*="微博"]',
    ];
    const descMatch = await waitForActiveScopedField(
      composerRoot,
      win,
      editorHigh,
      ['textarea', '[contenteditable="true"]'],
      isAutoSubmit,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
      (el) => !isLikelySearchInput(el),
    );
    if (isAutoSubmit && !descMatch.element) {
      return { status: "prefilled", note: STRICT_SELECTOR_DOWNGRADE_NOTE };
    }
    if (!descMatch.element) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const useDoubleHash = resolveEffectiveDoubleHashTag(target, true);
    const title = sliceChars(String(target.title || "").trim(), limits.imageTitleMax);
    const tags = sanitizeTagList(target.tags, limits.maxTags, limits.tagMax);
    const bodyText = composeTitleMergedBody(title, target.description, limits.imageDescMax);
    const fitted = fitTagsWithinDescBudget(bodyText, tags, limits.imageDescMax, { doubleHashTag: useDoubleHash });

    await fillDescriptionAndTags(
      descMatch.element,
      fitted.description,
      fitted.tags,
      doc,
      win,
      Object.assign({}, options, { doubleHashTag: useDoubleHash }),
    );

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeImageSetByMode(ctx, inj.lastInput, ["发送", "发布"], { scheduleResult });
  }

  /** S3-6B. 新浪微博高清视频投稿（https://weibo.com/upload/channel：视频 File + 封面 File + 0..40 字标题 + <=2000 字博文 #话题#） */
  async function adaptWeiboVideo(ctx) {
    ctx.expectCoverCropModal = true;
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const limits = PLATFORM_LIMITS.weibo;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    const mediaStep = await ensureUploadAndInjectMedia(ctx);
    if (!mediaStep.ok) return mediaStep.result;
    if (ctx.posterInjected) {
      await tryConfirmCoverCropModal(ctx);
    }

    const titleHigh = [
      '[data-testid="weibo-video-title-input"]',
      '[data-testid="weibo-title-input"]',
      'input[placeholder*="填写标题"]',
      'input[placeholder*="视频标题"]',
      'input[placeholder*="请输入标题"]',
    ];
    const descHigh = [
      '[data-testid="weibo-video-desc-editor"]',
      '[data-testid="weibo-desc-editor"]',
      'textarea[placeholder*="有什么新鲜事"]',
      'textarea[placeholder*="说点什么"]',
      'textarea[placeholder*="微博正文"]',
      'textarea[placeholder*="视频简介"]',
      'textarea[placeholder*="描述"]',
      '[contenteditable="true"][placeholder*="新鲜事"]',
    ];

    const titleEl = findActivePanelField(doc, win, isAutoSubmit ? titleHigh : [...titleHigh, 'input[placeholder*="标题"]'], (el) => !isLikelySearchInput(el));
    const descMatch = await waitForActiveScopedField(
      doc,
      win,
      descHigh,
      ['textarea', '[contenteditable="true"]'],
      isAutoSubmit,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
      (el) => el !== titleEl && !isLikelySearchInput(el),
    );

    if (isAutoSubmit && !descMatch.element) {
      await tryEnsureCoverInjected(ctx, mediaStep.videoInput);
      return { status: "prefilled", note: decorateNoteWithCoverStatus(STRICT_SELECTOR_DOWNGRADE_NOTE, ctx) };
    }
    if (!titleEl && !descMatch.element) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const useDoubleHash = resolveEffectiveDoubleHashTag(target, true);
    const title = sliceChars(String(target.title || "").trim(), limits.titleMax);
    const tags = sanitizeTagList(target.tags, limits.maxTags, limits.tagMax);

    let titleFilledSeparately = false;
    if (titleEl && title) {
      setNativeControlValue(titleEl, title, win);
      titleFilledSeparately = true;
    }

    if (descMatch.element) {
      const rawBody = titleFilledSeparately
        ? sliceChars(String(target.description || "").trim(), limits.descMax)
        : composeTitleMergedBody(title, target.description, limits.descMax);
      const fitted = fitTagsWithinDescBudget(rawBody, tags, limits.descMax, { doubleHashTag: useDoubleHash });
      await fillDescriptionAndTags(
        descMatch.element,
        fitted.description,
        fitted.tags,
        doc,
        win,
        Object.assign({}, options, { doubleHashTag: useDoubleHash }),
      );
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeByMode(ctx, mediaStep.videoInput, ["发布", "发送"], { scheduleResult });
  }

  /** S3-7. 今日头条微头条（mp.toutiao.com/profile_v4/weitoutiao/publish：1..9 图批量注入 + <=2000 字正文） */
  async function adaptToutiaoWeitoutiao(ctx) {
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const limits = PLATFORM_LIMITS.toutiao;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const imageSet = resolveImageSetFromContext(ctx);
    if (!imageSet.ok) return { status: "failed", note: imageSet.error };
    const files = imageSet.files.slice(0, limits.maxImages);

    const findWttImgInput = () => findStrictImageUploadInput(doc, win, {
      selectors: ['[data-testid="weitoutiao-image-input"]', '.weitoutiao-image-upload input[type="file"]', 'input[type="file"][accept*="image"]'],
      preferMultiple: files.length > 1,
    });

    if (!findWttImgInput()) {
      await clickEntryOrSubTabIfPresent(
        doc,
        win,
        ['[data-testid="weitoutiao-image-btn"]', 'button[aria-label*="图片"]'],
        ["图片", "添加图片", "上传图片"],
        pollIntervalMs,
        { kind: "toolbar" },
      );
    }

    const inj = await injectOrderedImages({
      doc,
      win,
      files,
      strategy: "batch",
      findInput: findWttImgInput,
      options,
    });
    if (!inj.ok) {
      return { status: "failed", note: hasExplicitArticleLoginGate(doc, win, false) ? LOGIN_REQUIRED_NOTE : "未定位到微头条图片上传控件。" };
    }

    const editorHigh = [
      '[data-testid="weitoutiao-editor"]',
      '[data-testid="toutiao-desc-editor"]',
      '.weitoutiao-editor [contenteditable="true"]',
      '.ProseMirror[contenteditable="true"]',
      '[contenteditable="true"][placeholder*="分享"]',
      '[contenteditable="true"][data-placeholder*="分享"]',
      'textarea[placeholder*="分享"]',
      'textarea[placeholder*="有什么新鲜事"]',
    ];
    const descMatch = await waitForActiveScopedField(doc, win, editorHigh, ['[contenteditable="true"]', 'textarea'], isAutoSubmit, { timeoutMs: fieldTimeoutMs, pollIntervalMs });
    if (isAutoSubmit && !descMatch.element) {
      return { status: "prefilled", note: STRICT_SELECTOR_DOWNGRADE_NOTE };
    }
    if (!descMatch.element) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const useDoubleHash = resolveEffectiveDoubleHashTag(target, false);
    const title = sliceChars(String(target.title || "").trim(), limits.imageTitleMax);
    const tags = sanitizeTagList(target.tags, limits.maxTags, limits.tagMax);
    const bodyText = composeTitleMergedBody(title, target.description, limits.imageDescMax);
    const fitted = fitTagsWithinDescBudget(bodyText, tags, limits.imageDescMax, { doubleHashTag: useDoubleHash });

    await fillDescriptionAndTags(
      descMatch.element,
      fitted.description,
      fitted.tags,
      doc,
      win,
      Object.assign({}, options, { doubleHashTag: useDoubleHash }),
    );

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeImageSetByMode(ctx, inj.lastInput, ["发布"], { scheduleResult });
  }

  /** S3-8. 知乎想法（https://www.zhihu.com：先点「发想法」打开 Modal -> 串行保序注入 1..9 图 -> <=1000 字正文与话题） */
  async function adaptZhihuPin(ctx) {
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const limits = PLATFORM_LIMITS.zhihu;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const imageSet = resolveImageSetFromContext(ctx);
    if (!imageSet.ok) return { status: "failed", note: imageSet.error };
    const files = imageSet.files.slice(0, limits.maxImages);

    const findPinScope = () =>
      queryDeepSelector(doc, [
        '[data-testid="zhihu-pin-modal"]',
        '.PinModal',
        '[role="dialog"][aria-label*="想法"]',
        '.Modal-inner',
        '[role="dialog"]',
      ]);

    if (!findPinScope()) {
      await clickEntryOrSubTabIfPresent(
        doc,
        win,
        ['[data-testid="zhihu-pin-entry"]', 'button[aria-label*="发想法"]'],
        ["发想法", "写想法", "发布想法", "想法"],
        pollIntervalMs,
      );
    }

    const pinScope = findPinScope() || doc;
    const findPinImgInput = () => findStrictImageUploadInput(doc, win, {
      scopeRoot: pinScope,
      selectors: ['[data-testid="zhihu-pin-image-input"]', 'input[type="file"][accept*="image"]'],
      preferMultiple: false,
    });

    if (!findPinImgInput()) {
      await clickEntryOrSubTabIfPresent(
        pinScope,
        win,
        ['[data-testid="zhihu-pin-image-btn"]', 'button[aria-label*="图片"]'],
        ["图片", "上传图片", "添加图片"],
        pollIntervalMs,
        { kind: "toolbar" },
      );
    }

    const inj = await injectOrderedImages({
      doc,
      win,
      scopeRoot: pinScope,
      files,
      strategy: "sequential",
      findInput: findPinImgInput,
      options,
    });
    if (!inj.ok) {
      return { status: "failed", note: hasExplicitArticleLoginGate(doc, win, false) ? LOGIN_REQUIRED_NOTE : "未定位到知乎想法图片上传控件。" };
    }

    const editorHigh = [
      '[data-testid="zhihu-pin-editor"]',
      '.DraftEditor-root [contenteditable="true"]',
      '[contenteditable="true"][placeholder*="分享"]',
      '[contenteditable="true"][data-placeholder*="想法"]',
      'textarea[placeholder*="想法"]',
      'textarea[placeholder*="分享"]',
    ];
    const descMatch = await waitForActiveScopedField(
      pinScope,
      win,
      editorHigh,
      ['[contenteditable="true"]', 'textarea'],
      isAutoSubmit,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
      (el) => !isLikelySearchInput(el),
    );
    if (isAutoSubmit && !descMatch.element) {
      return { status: "prefilled", note: STRICT_SELECTOR_DOWNGRADE_NOTE };
    }
    if (!descMatch.element) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const optionalTitleEl = findActivePanelField(
      pinScope,
      win,
      ['[data-testid="zhihu-pin-title-input"]', 'input[placeholder*="标题"]'],
      (el) => !isLikelySearchInput(el),
    );

    const useDoubleHash = resolveEffectiveDoubleHashTag(target, false);
    const title = sliceChars(String(target.title || "").trim(), limits.imageTitleMax);
    const tags = sanitizeTagList(target.tags, limits.maxTags, limits.tagMax);

    let titleWrittenSeparately = false;
    if (optionalTitleEl && title) {
      setNativeControlValue(optionalTitleEl, title, win);
      titleWrittenSeparately = true;
    }

    const bodyText = titleWrittenSeparately
      ? sliceChars(String(target.description || "").trim(), limits.imageDescMax)
      : composeTitleMergedBody(title, target.description, limits.imageDescMax);
    const fitted = fitTagsWithinDescBudget(bodyText, tags, limits.imageDescMax, { doubleHashTag: useDoubleHash });

    await fillDescriptionAndTags(
      descMatch.element,
      fitted.description,
      fitted.tags,
      doc,
      win,
      Object.assign({}, options, { doubleHashTag: useDoubleHash }),
    );

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeImageSetByMode(ctx, inj.lastInput, ["发布"], { scheduleResult });
  }

  /** S3-9. 百家号动态（baijiahao.baidu.com/builder/rc/edit?type=events：批量注入 1..9 图 + <=1000 字正文 + #话题# 双井号） */
  async function adaptBaijiahaoEvents(ctx) {
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const limits = PLATFORM_LIMITS.baijiahao;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const imageSet = resolveImageSetFromContext(ctx);
    if (!imageSet.ok) return { status: "failed", note: imageSet.error };
    const files = imageSet.files.slice(0, limits.maxImages);

    const findBjhImgInput = () => findStrictImageUploadInput(doc, win, {
      selectors: ['[data-testid="baijiahao-events-image-input"]', 'input[type="file"][accept*="image"]'],
      preferMultiple: files.length > 1,
    });

    if (!findBjhImgInput()) {
      await clickEntryOrSubTabIfPresent(
        doc,
        win,
        ['[data-testid="baijiahao-events-image-btn"]', 'button[aria-label*="图片"]'],
        ["图片", "添加图片", "上传图片"],
        pollIntervalMs,
        { kind: "toolbar" },
      );
    }

    const inj = await injectOrderedImages({
      doc,
      win,
      files,
      strategy: "batch",
      findInput: findBjhImgInput,
      options,
    });
    if (!inj.ok) {
      return { status: "failed", note: hasExplicitArticleLoginGate(doc, win, false) ? LOGIN_REQUIRED_NOTE : "未定位到百家号动态图片上传控件。" };
    }

    const editorHigh = [
      '[data-testid="baijiahao-events-editor"]',
      '[data-testid="baijiahao-desc-editor"]',
      'textarea[placeholder*="分享"]',
      'textarea[placeholder*="动态"]',
      '[contenteditable="true"][placeholder*="动态"]',
      '[contenteditable="true"][data-placeholder*="分享"]',
    ];
    const descMatch = await waitForActiveScopedField(doc, win, editorHigh, ['textarea', '[contenteditable="true"]'], isAutoSubmit, { timeoutMs: fieldTimeoutMs, pollIntervalMs });
    if (isAutoSubmit && !descMatch.element) {
      return { status: "prefilled", note: STRICT_SELECTOR_DOWNGRADE_NOTE };
    }
    if (!descMatch.element) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const useDoubleHash = resolveEffectiveDoubleHashTag(target, true);
    const title = sliceChars(String(target.title || "").trim(), limits.imageTitleMax);
    const tags = sanitizeTagList(target.tags, limits.maxTags, limits.tagMax);
    const bodyText = composeTitleMergedBody(title, target.description, limits.imageDescMax);
    const fitted = fitTagsWithinDescBudget(bodyText, tags, limits.imageDescMax, { doubleHashTag: useDoubleHash });

    await fillDescriptionAndTags(
      descMatch.element,
      fitted.description,
      fitted.tags,
      doc,
      win,
      Object.assign({}, options, { doubleHashTag: useDoubleHash }),
    );

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeImageSetByMode(ctx, inj.lastInput, ["发布"], { scheduleResult });
  }

  /** S3-10. 淘宝光合图文（creator.guanghe.taobao.com：切图文入口 -> 批量注入 1..9 图 -> 1..20 字标题 + 10..1000 字正文） */
  async function adaptTaobaoGuangheImageSet(ctx) {
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const limits = PLATFORM_LIMITS.taobao_guanghe;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const imageSet = resolveImageSetFromContext(ctx);
    if (!imageSet.ok) return { status: "failed", note: imageSet.error };
    const files = imageSet.files.slice(0, limits.maxImages);

    await clickEntryOrSubTabIfPresent(
      doc,
      win,
      ['[data-testid="guanghe-image-entry"]'],
      ["发布图文", "发图文", "上传图文", "图文"],
      pollIntervalMs,
    );

    const inj = await injectOrderedImages({
      doc,
      win,
      files,
      strategy: "batch",
      findInput: () => findStrictImageUploadInput(doc, win, {
        selectors: ['[data-testid="guanghe-image-input"]', 'input[type="file"][accept*="image"]'],
        preferMultiple: files.length > 1,
      }),
      options,
    });
    if (!inj.ok) {
      return { status: "failed", note: hasExplicitArticleLoginGate(doc, win, false) ? LOGIN_REQUIRED_NOTE : "未定位到淘宝光合图文上传控件。" };
    }

    const titleHigh = [
      '[data-testid="guanghe-title-input"]',
      'input[placeholder*="填写标题"]',
      'input[placeholder*="输入标题"]',
      'input[placeholder*="作品标题"]',
      '.next-input input[placeholder*="标题"]',
      '.ant-input[placeholder*="标题"]',
    ];
    const descHigh = [
      '[data-testid="guanghe-desc-editor"]',
      'textarea[placeholder*="添加正文"]',
      'textarea[placeholder*="填写正文"]',
      'textarea[placeholder*="作品描述"]',
      'textarea[placeholder*="描述"]',
      '[contenteditable="true"][data-placeholder*="正文"]',
      '[contenteditable="true"][placeholder*="正文"]',
    ];

    const titleMatch = await waitForActiveScopedField(doc, win, titleHigh, ['input[placeholder*="标题"]'], isAutoSubmit, { timeoutMs: fieldTimeoutMs, pollIntervalMs }, (el) => !isLikelySearchInput(el));
    const descMatch = await waitForActiveScopedField(doc, win, descHigh, ['[contenteditable="true"]', 'textarea'], isAutoSubmit, { timeoutMs: fieldTimeoutMs, pollIntervalMs });

    if (isAutoSubmit && (!titleMatch.element || !descMatch.element)) {
      return { status: "prefilled", note: STRICT_SELECTOR_DOWNGRADE_NOTE };
    }
    if (!titleMatch.element && !descMatch.element) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const useDoubleHash = resolveEffectiveDoubleHashTag(target, false);
    const title = sliceChars(String(target.title || "").trim(), limits.imageTitleMax);
    const rawDesc = sliceChars(String(target.description || "").trim(), limits.imageDescMax);
    const tags = sanitizeTagList(target.tags, limits.maxTags, limits.tagMax);

    if (titleMatch.element && title) {
      setNativeControlValue(titleMatch.element, title, win);
    }
    if (descMatch.element) {
      const fitted = fitTagsWithinDescBudget(rawDesc, tags, limits.imageDescMax, { doubleHashTag: useDoubleHash });
      await fillDescriptionAndTags(
        descMatch.element,
        fitted.description,
        fitted.tags,
        doc,
        win,
        Object.assign({}, options, { doubleHashTag: useDoubleHash }),
      );
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeImageSetByMode(ctx, inj.lastInput, ["发布"], { scheduleResult });
  }

  /** S3-11. 支付宝生活号+发图集（s/c/b.alipay.com：切「发图集/发图文」入口 -> 批量注入 1..9 图 -> 1..20 字标题 + <=300 字描述预算） */
  async function adaptAlipayLifeImageSet(ctx) {
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const limits = PLATFORM_LIMITS.alipay_life;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const imageSet = resolveImageSetFromContext(ctx);
    if (!imageSet.ok) return { status: "failed", note: imageSet.error };
    const files = imageSet.files.slice(0, limits.maxImages);

    await clickEntryOrSubTabIfPresent(
      doc,
      win,
      ['[data-testid="alipay-image-entry"]', 'a[href*="image"]', 'a[href*="album"]'],
      ["发图集", "发布图集", "发图文", "发布图文", "图集", "图文"],
      pollIntervalMs,
    );

    const inj = await injectOrderedImages({
      doc,
      win,
      files,
      strategy: "batch",
      findInput: () => findStrictImageUploadInput(doc, win, {
        selectors: ['[data-testid="alipay-image-input"]', 'input[type="file"][accept*="image"]'],
        preferMultiple: files.length > 1,
      }),
      options,
    });
    if (!inj.ok) {
      return { status: "failed", note: hasExplicitArticleLoginGate(doc, win, false) ? LOGIN_REQUIRED_NOTE : "未定位到支付宝生活号+图集上传控件。" };
    }

    const titleHigh = [
      '[data-testid="alipay-title-input"]',
      'input[placeholder*="图集标题"]',
      'input[placeholder*="图文标题"]',
      'input[placeholder*="请输入标题"]',
      'input[placeholder*="填写标题"]',
      '.ant-input[placeholder*="标题"]',
    ];
    const descHigh = [
      '[data-testid="alipay-desc-editor"]',
      'textarea[placeholder*="图集描述"]',
      'textarea[placeholder*="作品描述"]',
      'textarea[placeholder*="请输入描述"]',
      'textarea[placeholder*="描述"]',
      '[contenteditable="true"][placeholder*="描述"]',
    ];

    const titleMatch = await waitForActiveScopedField(doc, win, titleHigh, ['input[placeholder*="标题"]'], isAutoSubmit, { timeoutMs: fieldTimeoutMs, pollIntervalMs }, (el) => !isLikelySearchInput(el));
    const descMatch = await waitForActiveScopedField(doc, win, descHigh, ['textarea', '[contenteditable="true"]'], isAutoSubmit, { timeoutMs: fieldTimeoutMs, pollIntervalMs });

    if (isAutoSubmit && (!titleMatch.element || !descMatch.element)) {
      return { status: "prefilled", note: STRICT_SELECTOR_DOWNGRADE_NOTE };
    }
    if (!titleMatch.element && !descMatch.element) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const useDoubleHash = resolveEffectiveDoubleHashTag(target, false);
    const title = sliceChars(String(target.title || "").trim(), limits.imageTitleMax);
    const rawDesc = sliceChars(String(target.description || "").trim(), limits.imageDescMax);
    const tags = sanitizeTagList(target.tags, limits.maxTags, limits.tagMax);

    if (titleMatch.element && title) {
      setNativeControlValue(titleMatch.element, title, win);
    }
    if (descMatch.element) {
      const fitted = fitTagsWithinDescBudget(rawDesc, tags, limits.imageDescMax, { doubleHashTag: useDoubleHash });
      await fillDescriptionAndTags(
        descMatch.element,
        fitted.description,
        fitted.tags,
        doc,
        win,
        Object.assign({}, options, { doubleHashTag: useDoubleHash }),
      );
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeImageSetByMode(ctx, inj.lastInput, ["发布", "发表"], { scheduleResult });
  }

  /** S3-12. 阿里大鱼号图集（mp.dayu.com：2..25 图〔1 封面 input + 最多 24 正文图串行保序〕+ 5..30 字标题 + <=200 字简介） */
  async function adaptDayuGallery(ctx) {
    const { doc, win, posterFile, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const limits = PLATFORM_LIMITS.dayu;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const imageSet = resolveImageSetFromContext(ctx);
    if (!imageSet.ok) return { status: "failed", note: imageSet.error };
    if (imageSet.files.length < limits.minImages) {
      return { status: "failed", note: `大鱼号图集至少需要 ${limits.minImages} 张图片（1 张封面 + 至少 1 张图集内页）。` };
    }
    const files = imageSet.files.slice(0, limits.maxImages);

    await clickEntryOrSubTabIfPresent(
      doc,
      win,
      ['[data-testid="dayu-gallery-tab"]', 'a[href*="atlas"]', 'a[href*="gallery"]'],
      ["图集", "发布图集", "发图集", "图集发表"],
      pollIntervalMs,
    );

    const findDedicatedCoverInput = () => {
      const explicitCover = queryDeepSelector(doc, [
        '[data-testid="dayu-gallery-cover-input"]',
        '.atlas-cover input[type="file"]',
        '.gallery-cover input[type="file"]',
      ]);
      if (explicitCover && !isVideoOnlyFileInput(explicitCover)) return explicitCover;
      const allImgInputs = queryDeepSelectorAll(doc, 'input[type="file"]').filter(
        (el) => !isVideoOnlyFileInput(el) && !isControlDisabled(el),
      );
      if (allImgInputs.length >= 2) {
        const dedicated = allImgInputs.find(isDedicatedCoverSlotInput);
        if (dedicated) return dedicated;
      }
      return null;
    };

    const coverInput = findDedicatedCoverInput();
    let bodyFiles = files;
    if (coverInput) {
      const coverFile = posterFile || files[0];
      assignFileToInput(coverInput, coverFile, win);
      ctx.posterInjected = true;
      bodyFiles = posterFile ? files.slice(0, 24) : files.slice(1, 25);
    }

    const inj = await injectOrderedImages({
      doc,
      win,
      files: bodyFiles,
      strategy: "sequential",
      findInput: () => findStrictImageUploadInput(doc, win, {
        selectors: ['[data-testid="dayu-gallery-body-input"]', '.atlas-body input[type="file"]'],
        excludeInputs: coverInput ? [coverInput] : [],
        excludeCoverSlots: Boolean(coverInput),
        preferMultiple: false,
      }),
      options,
    });
    if (!inj.ok) {
      return { status: "failed", note: hasExplicitArticleLoginGate(doc, win, false) ? LOGIN_REQUIRED_NOTE : "未定位到大鱼号图集图片上传控件。" };
    }

    const titleHigh = [
      '[data-testid="dayu-title-input"]',
      'input[placeholder*="图集标题"]',
      'input[placeholder*="请输入标题"]',
      'input[placeholder*="文章标题"]',
      '.w-form-field-title input',
    ];
    const descHigh = [
      '[data-testid="dayu-desc-editor"]',
      'textarea[placeholder*="图集简介"]',
      'textarea[placeholder*="简介"]',
      'textarea[placeholder*="摘要"]',
    ];

    const titleMatch = await waitForActiveScopedField(doc, win, titleHigh, ['input[placeholder*="标题"]'], isAutoSubmit, { timeoutMs: fieldTimeoutMs, pollIntervalMs }, (el) => !isLikelySearchInput(el));
    const descEl = findActivePanelField(doc, win, isAutoSubmit ? descHigh : [...descHigh, 'textarea']);

    if (isAutoSubmit && !titleMatch.element) {
      return { status: "prefilled", note: STRICT_SELECTOR_DOWNGRADE_NOTE };
    }
    if (!titleMatch.element && !descEl) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const title = sliceChars(String(target.title || "").trim(), limits.imageTitleMax);
    const rawDesc = sliceChars(String(target.description || "").trim(), limits.imageDescMax);
    const tags = sanitizeTagList(target.tags, limits.maxTags, limits.tagMax);

    if (titleMatch.element && title) {
      setNativeControlValue(titleMatch.element, title, win);
    }
    if (descEl) {
      const fitted = fitTagsWithinDescBudget(rawDesc, tags, limits.imageDescMax);
      await fillDescriptionAndTags(descEl, fitted.description, fitted.tags, doc, win, options);
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeImageSetByMode(ctx, inj.lastInput, ["发表", "发布"], { scheduleResult });
  }

  /** S3-13. 腾讯企鹅号组图（om.qq.com：3..30 图串行保序注入 + 按 DOM 行序逐行填写 5..200 字图片图注 + 6..30 字标题 + 回车标签） */
  async function adaptPenguinGallery(ctx) {
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const limits = PLATFORM_LIMITS.penguin;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const imageSet = resolveImageSetFromContext(ctx);
    if (!imageSet.ok) return { status: "failed", note: imageSet.error };
    if (imageSet.files.length < limits.minImages) {
      return { status: "failed", note: `企鹅号组图至少需要 ${limits.minImages} 张图片（当前 ${imageSet.files.length} 张）。` };
    }
    const files = imageSet.files.slice(0, limits.maxImages);
    const captions = imageSet.captions.slice(0, files.length);

    await clickEntryOrSubTabIfPresent(
      doc,
      win,
      ['[data-testid="penguin-gallery-entry"]', 'a[href*="gallery"]', 'a[href*="pic"]'],
      ["组图发布", "发布组图", "图集发布", "发组图", "组图"],
      pollIntervalMs,
    );

    const inj = await injectOrderedImages({
      doc,
      win,
      files,
      strategy: "sequential",
      findInput: () => findStrictImageUploadInput(doc, win, {
        selectors: ['[data-testid="penguin-gallery-input"]', 'input[type="file"][accept*="image"]'],
        preferMultiple: false,
      }),
      previewSelectors: [
        '[data-testid^="penguin-gallery-row"]',
        '.gallery-item',
        '.omui-pic-item',
        '.pic-item',
        '.image-item',
        '[data-image-preview-item]',
      ],
      options,
    });
    if (!inj.ok) {
      return { status: "failed", note: hasExplicitArticleLoginGate(doc, win, false) ? LOGIN_REQUIRED_NOTE : "未定位到企鹅号组图上传控件。" };
    }

    const titleHigh = [
      '[data-testid="penguin-gallery-title-input"]',
      '[data-testid="penguin-title-input"]',
      'input[placeholder*="组图标题"]',
      'input[placeholder*="请输入标题"]',
      'input[placeholder*="6-30"]',
      '.omui-input input[placeholder*="标题"]',
    ];
    const titleMatch = await waitForActiveScopedField(doc, win, titleHigh, ['input[placeholder*="标题"]'], isAutoSubmit, { timeoutMs: fieldTimeoutMs, pollIntervalMs }, (el) => !isLikelySearchInput(el));
    const titleInput = titleMatch.element;

    const tagInput = findActivePanelField(
      doc,
      win,
      [
        '[data-testid="penguin-tag-input"]',
        'input[placeholder*="标签"]',
        'input[placeholder*="回车"]',
        '.omui-taginput input',
      ],
      (el) => el !== titleInput && !isLikelySearchInput(el),
    );

    // 按渲染出的组图行 DOM 顺序逐行定位图注输入框并填入 5..200 字图注
    const captionCandidates = queryDeepSelectorAll(doc, [
      '[data-testid^="penguin-image-caption"]',
      '[data-testid*="gallery-caption"]',
      '.gallery-item textarea',
      '.gallery-item input[type="text"]',
      '.omui-pic-item textarea',
      '.omui-pic-item input[type="text"]',
      '.pic-item textarea',
      '.image-item textarea',
      'textarea[placeholder*="图片描述"]',
      'textarea[placeholder*="图片说明"]',
      'textarea[placeholder*="图注"]',
      'input[placeholder*="图片描述"]',
      'input[placeholder*="图注"]',
    ]).filter((el) => el !== titleInput && el !== tagInput && !isLikelySearchInput(el) && !isControlDisabled(el));

    for (let i = 0; i < Math.min(files.length, captionCandidates.length); i++) {
      const rawCap = String(captions[i] || "").trim()
        || `${String(target.title || target.description || "精选卡片").trim()}（第 ${i + 1}/${files.length} 页）`;
      const cleanCap = sliceChars(rawCap, limits.captionMax);
      setNativeControlValue(captionCandidates[i], cleanCap, win);
    }

    if (isAutoSubmit && (!titleInput || captionCandidates.length < files.length)) {
      return { status: "prefilled", note: STRICT_SELECTOR_DOWNGRADE_NOTE };
    }
    if (!titleInput && captionCandidates.length === 0) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const title = sliceChars(String(target.title || "").trim(), limits.imageTitleMax);
    const tags = sanitizeTagList(target.tags, limits.maxTags, limits.tagMax);

    if (titleInput && title) {
      setNativeControlValue(titleInput, title, win);
    }
    if (tagInput && tags.length > 0) {
      await fillSeparateTagInput(tagInput, tags, win, options);
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeImageSetByMode(ctx, inj.lastInput, ["发布", "发表"], { scheduleResult });
  }

  // —— Stage 4：闭环播客音频 Web 预填 & 三大商业音乐人四槽位（母带 / 伴奏 / 3000px 封面 / .lrc 歌词）无错位精准预填 ——

  function hasAudioAcceptToken(acceptStr) {
    if (!acceptStr) return false;
    return (
      acceptStr.includes("audio/")
      || acceptStr === "audio"
      || /\.(?:wav|mp3|m4a|flac|aac|ogg|opus|wma|aiff?)(?:$|[\s,;])/.test(acceptStr)
    );
  }

  function hasImageAcceptToken(acceptStr) {
    if (!acceptStr) return false;
    return (
      acceptStr.includes("image/")
      || acceptStr === "image"
      || /\.(?:png|jpe?g|webp|gif|bmp|avif)(?:$|[\s,;])/.test(acceptStr)
    );
  }

  function hasLrcAcceptToken(acceptStr) {
    if (!acceptStr) return false;
    return (
      acceptStr.includes(".lrc")
      || acceptStr.includes("text/lrc")
      || acceptStr.includes("text/x-lrc")
      || acceptStr.includes("application/lrc")
      || acceptStr.includes("application/x-lrc")
    );
  }

  /**
   * 采集单个 <input type="file"> 自身属性及隔离祖先槽位文本（一旦祖先同时包含 >1 个 file input 立即停止上溯，防止多槽位标签互相污染）。
   */
  function collectIsolatedFileSlotSignal(input, allFileInputs, doc) {
    const collectAttrs = (el) => {
      if (!el || !el.getAttribute) return "";
      return [
        el.getAttribute("data-testid") || "",
        el.getAttribute("data-slot") || "",
        el.getAttribute("data-role") || "",
        el.getAttribute("aria-label") || "",
        el.getAttribute("placeholder") || "",
        el.getAttribute("title") || "",
        el.getAttribute("name") || "",
        el.id || "",
        typeof el.className === "string" ? el.className : "",
      ].join(" ");
    };

    let attrText = collectAttrs(input);
    if (input.id && doc && typeof doc.querySelectorAll === "function") {
      const escapedId = input.id.replace(/"/g, '\\"');
      const linkedLabels = queryDeepSelectorAll(doc, `label[for="${escapedId}"]`);
      for (let i = 0; i < linkedLabels.length; i++) {
        attrText += ` ${normalizeText(linkedLabels[i].textContent)}`;
      }
    }

    let slotText = "";
    let curr = input.parentElement;
    let depth = 0;
    while (curr && depth < 7) {
      depth += 1;
      let containedInputs = 0;
      for (let i = 0; i < allFileInputs.length; i++) {
        if (curr.contains && curr.contains(allFileInputs[i])) {
          containedInputs += 1;
        }
      }
      if (containedInputs > 1) {
        break;
      }
      attrText += ` ${collectAttrs(curr)}`;
      slotText = `${normalizeText(curr.textContent)} ${slotText}`;
      curr = curr.parentElement;
    }

    return `${attrText} ${slotText}`.toLowerCase();
  }

  /**
   * 四槽位语义消歧器（母带音频 masterInput / 伴奏音轨 instrumentalInput / 封面图 coverInput / LRC 歌词文件 lrcInput）：
   * 保证无论页面 4 个 <input type="file"> 按何种 DOM 顺序排列，均 100% 精准归位，绝不串槽！
   */
  function classifyAudioAndMusicUploadSlots(doc, win, slotOptions) {
    const includeDisabled = Boolean(slotOptions && slotOptions.includeDisabled);
    const rawInputs = queryDeepSelectorAll(doc, 'input[type="file"]').filter(
      (el) => includeDisabled || !isControlDisabled(el),
    );
    const isContainerVisible = (el) => !el.parentElement || !isElementHidden(el.parentElement, win);
    const orderedInputs = [
      ...rawInputs.filter(isContainerVisible),
      ...rawInputs.filter((el) => !isContainerVisible(el)),
    ];

    let masterInput = null;
    let instrumentalInput = null;
    let coverInput = null;
    let lrcInput = null;
    const assigned = new Set();

    const metaList = orderedInputs.map((el) => {
      const accept = String(el.getAttribute?.("accept") || "").trim().toLowerCase();
      const signal = collectIsolatedFileSlotSignal(el, orderedInputs, doc);
      const isAudioAccept = hasAudioAcceptToken(accept);
      const isImageAccept = hasImageAcceptToken(accept);
      const isLrcAccept = hasLrcAcceptToken(accept);
      const isVideoOnly = isVideoOnlyFileInput(el) && !isAudioAccept;
      const isDocOnly =
        (accept.includes(".docx") || accept.includes("wordprocessingml") || accept.includes("application/pdf"))
        && !isAudioAccept
        && !isLrcAccept;
      return {
        el,
        accept,
        signal,
        isAudioAccept,
        isImageAccept,
        isLrcAccept,
        isVideoOnly,
        isDocOnly,
      };
    });

    // 第 1 步：优先锁定 LRC 歌词文件槽（.lrc 或明确歌词语义，且非音频/图片 accept）
    for (let i = 0; i < metaList.length; i++) {
      const m = metaList[i];
      if (m.isVideoOnly || m.isDocOnly || m.isAudioAccept || m.isImageAccept) continue;
      if (
        m.isLrcAccept
        || /(?:lrc|lyric|歌词文件|上传歌词|动态歌词|滚动歌词|时间轴歌词|导入歌词)/.test(m.signal)
        || (/(?:歌词)/.test(m.signal) && !/(?:音频|歌曲|母带|伴奏|封面)/.test(m.signal))
      ) {
        lrcInput = m.el;
        assigned.add(m.el);
        break;
      }
    }

    // 第 2 步：锁定专辑/单集封面图片槽（严禁把音频 accept 误识别为封面，也严禁把封面误识别为音频）
    for (let i = 0; i < metaList.length; i++) {
      const m = metaList[i];
      if (assigned.has(m.el) || m.isVideoOnly || m.isDocOnly || m.isAudioAccept || m.isLrcAccept) continue;
      const imageOnly = isImageOnlyFileInput(m.el) || (m.isImageAccept && !m.isAudioAccept);
      const hasCoverSemantics = /(?:cover|poster|artwork|album[-_]?art|thumb|封面|专辑图|曲封|节目封面|单集封面|上传图片)/.test(m.signal);
      if (imageOnly || hasCoverSemantics) {
        coverInput = m.el;
        assigned.add(m.el);
        break;
      }
    }

    // 第 3 步：锁定伴奏音轨槽（伴奏 / 消音 / instrumental / accompaniment）
    const isInstrumentalSignal = (sig) =>
      /(?:instrumental|accompaniment|backing[-_]?track|(?:^|[-_\s])inst(?:$|[-_\s])|伴奏|消音|纯伴奏|无人声|卡拉ok|karaoke)/.test(sig);

    for (let i = 0; i < metaList.length; i++) {
      const m = metaList[i];
      if (assigned.has(m.el) || m.isVideoOnly || m.isDocOnly || isImageOnlyFileInput(m.el) || m.isLrcAccept) continue;
      if (isInstrumentalSignal(m.signal)) {
        instrumentalInput = m.el;
        assigned.add(m.el);
        break;
      }
    }

    // 第 4 步：锁定主母带 / 单集主音频槽（严格排除封面、LRC、视频与伴奏槽！）
    for (let i = 0; i < metaList.length; i++) {
      const m = metaList[i];
      if (assigned.has(m.el) || m.isVideoOnly || m.isDocOnly || isImageOnlyFileInput(m.el) || m.isLrcAccept) continue;
      if (isInstrumentalSignal(m.signal)) continue;
      const hasMasterSemantics =
        /(?:master|vocal|lead[-_]?audio|song|track|episode|podcast|audio|母带|原唱|成品|人声|歌曲|主音轨|主音频|上传音频|音频文件|声音文件|单集音频|节目音频|上传声音)/.test(
          m.signal,
        );
      if (m.isAudioAccept || hasMasterSemantics) {
        masterInput = m.el;
        assigned.add(m.el);
        break;
      }
    }

    // 兜底：若页面仅剩未声明 accept 的非图片、非视频、非文档、非伴奏、非 LRC 通用上传框，才允许作为主音频框
    if (!masterInput) {
      for (let i = 0; i < metaList.length; i++) {
        const m = metaList[i];
        if (assigned.has(m.el) || m.isVideoOnly || m.isDocOnly || isImageOnlyFileInput(m.el) || m.isImageAccept || m.isLrcAccept) {
          continue;
        }
        if (isInstrumentalSignal(m.signal)) continue;
        if (/(?:cover|poster|封面|专辑图|lrc|lyric|歌词)/.test(m.signal)) continue;
        masterInput = m.el;
        assigned.add(m.el);
        break;
      }
    }

    return {
      masterInput,
      instrumentalInput,
      coverInput,
      lrcInput,
    };
  }

  async function resolveAudioAndMusicAssetsFromContext(ctx) {
    const assets = ctx && Array.isArray(ctx.assets) ? ctx.assets : [];

    const isInstEntry = (a) =>
      Boolean(
        a
        && (a.role === "audio_inst"
          || a.role === "audio_instrumental"
          || a.assetKey === "audio_inst"
          || a.assetKey === "audio_instrumental"
          || /^audio:(?:inst|instrumental)/i.test(String(a.assetKey || ""))),
      );

    const isMasterEntry = (a) =>
      Boolean(
        a
        && !isInstEntry(a)
        && (a.role === "audio_master"
          || a.assetKey === "audio_master"
          || /^audio:(?:master|0)/i.test(String(a.assetKey || ""))),
      );

    const isCoverEntry = (a) =>
      Boolean(
        a
        && (a.role === "cover_image"
          || a.role === "poster"
          || a.assetKey === "cover_image"
          || a.assetKey === "poster"
          || /^(?:cover|poster)(?:$|:)/i.test(String(a.assetKey || ""))),
      );

    const isLrcEntry = (a) =>
      Boolean(
        a
        && (a.role === "lyrics_lrc"
          || a.assetKey === "lyrics_lrc"
          || /^lyrics/i.test(String(a.assetKey || ""))
          || /\.lrc$/i.test(String(a.fileName || (a.file && a.file.name) || ""))),
      );

    let masterAudioFile = (ctx && (ctx.audioFile || ctx.masterAudioFile)) || null;
    if (!masterAudioFile) {
      const hit = assets.find((a) => a && a.file && isMasterEntry(a));
      if (hit) masterAudioFile = hit.file;
    }
    if (!masterAudioFile) {
      const genericAudio = assets.find(
        (a) =>
          a
          && a.file
          && !isInstEntry(a)
          && !isCoverEntry(a)
          && !isLrcEntry(a)
          && String(a.mimeType || (a.file && a.file.type) || "").toLowerCase().startsWith("audio/"),
      );
      if (genericAudio) masterAudioFile = genericAudio.file;
    }
    if (
      !masterAudioFile
      && ctx
      && ctx.videoFile
      && (String(ctx.videoFile.type || "").toLowerCase().startsWith("audio/")
        || /\.(?:mp3|wav|m4a|flac|aac|ogg)$/i.test(String(ctx.videoFile.name || "")))
    ) {
      masterAudioFile = ctx.videoFile;
    }

    let instrumentalAudioFile = (ctx && (ctx.instrumentalFile || ctx.instrumentalAudioFile)) || null;
    if (!instrumentalAudioFile) {
      const instHit = assets.find((a) => a && a.file && isInstEntry(a));
      if (instHit) instrumentalAudioFile = instHit.file;
    }

    let coverImageFile = (ctx && (ctx.coverFile || ctx.posterFile)) || null;
    if (!coverImageFile) {
      const covHit = assets.find((a) => a && a.file && isCoverEntry(a));
      if (covHit) coverImageFile = covHit.file;
    }

    let lrcFile = (ctx && ctx.lrcFile) || null;
    if (!lrcFile) {
      const lrcHit = assets.find((a) => a && a.file && isLrcEntry(a));
      if (lrcHit) lrcFile = lrcHit.file;
    }

    const meta = (ctx && ctx.target && ctx.target.musicMetadata) || {};
    let lyricsText = typeof meta.lyricsText === "string" && meta.lyricsText.trim() ? meta.lyricsText : "";
    if (!lyricsText && lrcFile && typeof lrcFile.text === "function") {
      try {
        lyricsText = await lrcFile.text();
      } catch (_readErr) {
        lyricsText = "";
      }
    }

    return {
      masterAudioFile,
      instrumentalAudioFile,
      coverImageFile,
      lrcFile,
      lyricsText,
      musicMetadata: meta,
    };
  }

  /**
   * 闭环播客平台通用 Web 预填内核（TME 声播 / 网易云音乐播客声音 / 番茄音频 / 微信公众号 PC Web 独立音频）：
   * 严格分离音频槽与封面图槽，绝不代勾原创/AIGC 声明，绝不点击最终发布按钮！
   */
  async function adaptClosedPodcastWebStudio(ctx, config) {
    const { doc, win, target, scheduledPublishAt, options } = ctx;
    const uploadInputTimeoutMs =
      options && typeof options.uploadInputTimeoutMs === "number" ? options.uploadInputTimeoutMs : 10000;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const resolved = await resolveAudioAndMusicAssetsFromContext(ctx);
    if (!resolved.masterAudioFile) {
      return { status: "failed", note: `未接收到 ${config.label} 所需的播客主音频文件流。` };
    }

    if (
      typeof config.maxAudioBytes === "number"
      && typeof resolved.masterAudioFile.size === "number"
      && resolved.masterAudioFile.size > config.maxAudioBytes
    ) {
      return {
        status: "failed",
        note: `${config.label} 单集音频大小（${resolved.masterAudioFile.size} 字节）超出平台上限（${config.maxAudioBytes} 字节）。`,
      };
    }

    if (
      !classifyAudioAndMusicUploadSlots(doc, win, { includeDisabled: true }).masterInput
      && Array.isArray(config.entryLabels)
      && config.entryLabels.length > 0
    ) {
      await clickEntryOrSubTabIfPresent(
        doc,
        win,
        config.entrySelectors || [],
        config.entryLabels,
        pollIntervalMs,
      );
    }

    const masterInput = await waitForDeepElement(
      doc,
      () => classifyAudioAndMusicUploadSlots(doc, win).masterInput,
      { timeoutMs: uploadInputTimeoutMs, pollIntervalMs },
    );

    if (!masterInput) {
      if (hasExplicitArticleLoginGate(doc, win, false)) {
        return { status: "failed", note: LOGIN_REQUIRED_NOTE };
      }
      return {
        status: "failed",
        note: `未定位到 ${config.label} 播客音频上传框（已严格拦截向封面图片框误投音频文件）。`,
      };
    }

    assignFileToInput(masterInput, resolved.masterAudioFile, win);

    if (resolved.coverImageFile) {
      const latestSlots = classifyAudioAndMusicUploadSlots(doc, win);
      if (latestSlots.coverInput && latestSlots.coverInput !== masterInput) {
        assignFileToInput(latestSlots.coverInput, resolved.coverImageFile, win);
        ctx.posterInjected = true;
      }
    }

    const titleMatch = await waitForActiveScopedField(
      doc,
      win,
      config.titleHigh,
      ['input[placeholder*="标题"]', 'input[placeholder*="名称"]', 'textarea[placeholder*="标题"]'],
      false,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
      (el) => !isLikelySearchInput(el),
    );
    const descMatch = await waitForActiveScopedField(
      doc,
      win,
      config.descHigh,
      ['textarea', '[contenteditable="true"]'],
      false,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
      (el) => el !== titleMatch.element && !isLikelySearchInput(el),
    );

    const titleInput = titleMatch.element;
    const descEditor = descMatch.element;

    const cleanTitle = sliceChars(String(target.title || "").trim(), config.titleMax);
    const cleanShownotes = sliceChars(String(target.description || "").trim(), config.descMax);
    const tags = sanitizeTagList(target.tags, config.maxTags, 20);

    if (titleInput && cleanTitle) {
      setNativeControlValue(titleInput, cleanTitle, win);
    }

    const tagInput = config.maxTags > 0
      ? findActivePanelField(
        doc,
        win,
        ['[data-testid*="tag-input"]', 'input[placeholder*="标签"]', 'input[placeholder*="话题"]'],
        (el) => el !== titleInput && el !== descEditor && !isLikelySearchInput(el),
      )
      : null;

    if (tagInput && tags.length > 0) {
      if (descEditor && cleanShownotes) {
        const dTag = String(descEditor.tagName || "").toUpperCase();
        if (dTag === "TEXTAREA" || dTag === "INPUT") {
          setNativeControlValue(descEditor, cleanShownotes, win);
        } else {
          writeRawMarkdownToEditor(descEditor, cleanShownotes, doc, win);
        }
      }
      await fillSeparateTagInput(tagInput, tags, win, options);
    } else if (descEditor && cleanShownotes) {
      const fitted = fitTagsWithinDescBudget(cleanShownotes, tags, config.descMax);
      const dTag = String(descEditor.tagName || "").toUpperCase();
      if (dTag === "TEXTAREA" || dTag === "INPUT") {
        const suffix = fitted.tags.map((t) => `#${t}`).join(" ");
        const combined = [fitted.description, suffix].filter(Boolean).join(fitted.description && suffix ? "\n\n" : "");
        setNativeControlValue(descEditor, combined, win);
      } else {
        await fillDescriptionAndTags(descEditor, fitted.description, fitted.tags, doc, win, options);
      }
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: false }))
      : null;

    // 铁律：闭环播客后台一律停在人工复核态，绝不自动点击发布或代勾原创/AIGC 声明！
    const baseNote = scheduledPublishAt && scheduleResult && !scheduleResult.verified
      ? EXTENDED_SCHEDULE_FALLBACK_NOTE
      : PODCAST_PREFILLED_REVIEW_NOTE;
    return {
      status: "prefilled",
      note: resolved.coverImageFile && !ctx.posterInjected
        ? `${baseNote}${COVER_NOT_INJECTED_SUFFIX}`
        : baseNote,
    };
  }

  function adaptTmePodcast(ctx) {
    const limits = PLATFORM_LIMITS.tme_podcast;
    return adaptClosedPodcastWebStudio(ctx, {
      label: "TME 声播",
      titleMax: limits.titleMax,
      descMax: limits.descMax,
      maxTags: limits.maxTags,
      entrySelectors: ['[data-testid="tme-podcast-upload-entry"]', 'a[href*="episode"]', 'a[href*="upload"]'],
      entryLabels: ["发布节目", "上传单集", "发布单集", "上传音频", "上传声音", "新建节目"],
      titleHigh: [
        '[data-testid="tme-podcast-title-input"]',
        'input[placeholder*="单集标题"]',
        'input[placeholder*="节目标题"]',
        'input[placeholder*="声音标题"]',
        'input[placeholder*="请输入标题"]',
      ],
      descHigh: [
        '[data-testid="tme-podcast-desc-editor"]',
        'textarea[placeholder*="Shownotes" i]',
        'textarea[placeholder*="单集简介"]',
        'textarea[placeholder*="节目简介"]',
        'textarea[placeholder*="声音简介"]',
        '[contenteditable="true"][placeholder*="简介"]',
      ],
    });
  }

  function adaptNeteasePodcast(ctx) {
    const limits = PLATFORM_LIMITS.netease_creator;
    return adaptClosedPodcastWebStudio(ctx, {
      label: "网易云音乐播客",
      titleMax: limits.titleMax,
      descMax: limits.podcastDescMax || 2000,
      maxTags: limits.maxTags,
      entrySelectors: ['[data-testid="netease-podcast-entry"]', 'a[href*="voice"]', 'a[href*="podcast"]', 'a[href*="dj"]'],
      entryLabels: ["发布声音", "上传声音", "发布播客", "上传节目", "声音"],
      titleHigh: [
        '[data-testid="netease-podcast-title-input"]',
        'input[placeholder*="声音标题"]',
        'input[placeholder*="单集标题"]',
        'input[placeholder*="节目标题"]',
        'input[placeholder*="请输入标题"]',
      ],
      descHigh: [
        '[data-testid="netease-podcast-desc-editor"]',
        'textarea[placeholder*="声音简介"]',
        'textarea[placeholder*="节目简介"]',
        'textarea[placeholder*="Shownotes" i]',
        'textarea[placeholder*="介绍"]',
        '[contenteditable="true"][placeholder*="简介"]',
      ],
    });
  }

  function adaptTomatoAudio(ctx) {
    const limits = PLATFORM_LIMITS.tomato_audio;
    return adaptClosedPodcastWebStudio(ctx, {
      label: "番茄音频",
      titleMax: limits.titleMax,
      descMax: limits.descMax,
      maxTags: limits.maxTags,
      entrySelectors: ['[data-testid="tomato-audio-entry"]', 'a[href*="upload"]', 'a[href*="audio"]'],
      entryLabels: ["上传音频", "发布音频", "新建单集", "发布节目", "上传章节"],
      titleHigh: [
        '[data-testid="tomato-audio-title-input"]',
        'input[placeholder*="单集标题"]',
        'input[placeholder*="音频标题"]',
        'input[placeholder*="章节标题"]',
        'input[placeholder*="请输入标题"]',
      ],
      descHigh: [
        '[data-testid="tomato-audio-desc-editor"]',
        'textarea[placeholder*="音频简介"]',
        'textarea[placeholder*="单集简介"]',
        'textarea[placeholder*="简介"]',
        '[contenteditable="true"][placeholder*="简介"]',
      ],
    });
  }

  function adaptWechatMpPodcastAudio(ctx) {
    const limits = PLATFORM_LIMITS.wechat_mp;
    return adaptClosedPodcastWebStudio(ctx, {
      label: "微信公众号独立音频",
      titleMax: limits.podcastTitleMax || 64,
      descMax: limits.podcastDescMax || 1000,
      maxTags: 0,
      maxAudioBytes: limits.maxPodcastAudioBytes || 200 * 1024 * 1024,
      entrySelectors: ['[data-testid="wechat-mp-audio-entry"]', 'a[href*="appmsg"][href*="audio"]', 'a[href*="voice"]'],
      entryLabels: ["音频", "新建音频消息", "发音频", "发布音频", "音频消息"],
      titleHigh: [
        '[data-testid="wechat-mp-audio-title-input"]',
        '[data-testid="wechat-mp-title-input"]',
        'input[placeholder*="请在这里输入标题"]',
        'input[placeholder*="音频标题"]',
        'input[placeholder*="请输入标题"]',
      ],
      descHigh: [
        '[data-testid="wechat-mp-audio-desc-editor"]',
        '[data-testid="wechat-mp-desc-editor"]',
        'textarea[placeholder*="音频简介"]',
        'textarea[placeholder*="选填，摘要"]',
        'textarea[placeholder*="描述"]',
        'textarea[placeholder*="简介"]',
        '[contenteditable="true"][placeholder*="描述"]',
      ],
    });
  }

  function adaptXiaoyuzhouFallbackWeb(ctx) {
    const limits = PLATFORM_LIMITS.xiaoyuzhou;
    return adaptClosedPodcastWebStudio(ctx, {
      label: "小宇宙播客",
      titleMax: limits.titleMax,
      descMax: limits.descMax,
      maxTags: limits.maxTags,
      entrySelectors: ['[data-testid="xiaoyuzhou-upload-entry"]'],
      entryLabels: ["创建单集", "新建单集", "发布单集", "上传单集"],
      titleHigh: ['[data-testid="xiaoyuzhou-title-input"]', 'input[placeholder*="单集标题"]', 'input[placeholder*="请输入标题"]'],
      descHigh: ['[data-testid="xiaoyuzhou-desc-editor"]', '[contenteditable="true"]', 'textarea[placeholder*="Shownotes" i]'],
    });
  }

  function adaptXimalayaFallbackWeb(ctx) {
    const limits = PLATFORM_LIMITS.ximalaya;
    return adaptClosedPodcastWebStudio(ctx, {
      label: "喜马拉雅",
      titleMax: limits.titleMax,
      descMax: limits.descMax,
      maxTags: limits.maxTags,
      entrySelectors: ['[data-testid="ximalaya-upload-entry"]'],
      entryLabels: ["上传声音", "发布声音", "新建声音"],
      titleHigh: ['[data-testid="ximalaya-title-input"]', 'input[placeholder*="声音标题"]', 'input[placeholder*="请输入标题"]'],
      descHigh: ['[data-testid="ximalaya-desc-editor"]', 'textarea[placeholder*="声音简介"]', '[contenteditable="true"]'],
    });
  }

  /**
   * 填写词曲编唱与曲风等带语义标签的音乐元数据字段（排除歌名、简介、歌词与搜索框）。
   */
  function fillLabeledMusicMetadataField(doc, win, rawValue, explicitSelectors, labelKeywords, excludedElements) {
    const cleanValue = String(rawValue || "").trim();
    if (!cleanValue) return false;
    const excludeSet = new Set(Array.isArray(excludedElements) ? excludedElements.filter(Boolean) : []);

    const isEligibleControl = (el) => {
      if (!el || excludeSet.has(el) || isControlDisabled(el) || isLikelySearchInput(el)) return false;
      const tag = String(el.tagName || "").toUpperCase();
      if (tag === "SELECT" || tag === "TEXTAREA") return true;
      if (tag === "INPUT") {
        const type = String(el.getAttribute?.("type") || el.type || "text").toLowerCase();
        return type === "text" || type === "";
      }
      return false;
    };

    const applyValue = (ctrl) => {
      const tag = String(ctrl.tagName || "").toUpperCase();
      if (tag === "SELECT") {
        const opts = Array.from(ctrl.options || []);
        const matched = opts.find(
          (o) =>
            normalizeText(o.value) === cleanValue
            || normalizeText(o.textContent) === cleanValue
            || normalizeText(o.textContent).includes(cleanValue),
        );
        if (!matched) return false;
        ctrl.value = matched.value;
        ctrl.dispatchEvent(makeEvent(win, "input"));
        ctrl.dispatchEvent(makeEvent(win, "change"));
        return true;
      }
      setNativeControlValue(ctrl, cleanValue, win);
      return true;
    };

    const directHit = queryDeepSelectorAll(doc, explicitSelectors).find(isEligibleControl);
    if (directHit) {
      excludeSet.add(directHit);
      return applyValue(directHit);
    }

    const labelNodes = queryDeepSelectorAll(doc, "label, .ant-form-item, .el-form-item, .semi-form-field, [class*='form-item'], tr, div");
    for (let k = 0; k < labelKeywords.length; k++) {
      const kw = labelKeywords[k];
      for (let i = 0; i < labelNodes.length; i++) {
        const node = labelNodes[i];
        const text = normalizeText(node.textContent);
        if (!text || text.length > 48 || !text.includes(kw)) continue;
        if (String(node.tagName || "").toUpperCase() === "LABEL" && node.htmlFor) {
          const linked = doc.getElementById(node.htmlFor);
          if (isEligibleControl(linked)) {
            excludeSet.add(linked);
            return applyValue(linked);
          }
        }
        const innerCandidates = node.querySelectorAll ? Array.from(node.querySelectorAll("input, select, textarea")) : [];
        const usableInner = innerCandidates.filter(isEligibleControl);
        if (usableInner.length === 1) {
          excludeSet.add(usableInner[0]);
          return applyValue(usableInner[0]);
        }
      }
    }

    return false;
  }

  /**
   * 三大商业音乐人（腾讯音乐人 y.tencent.com / 网易音乐人 creator.music.163.com / 抖音炙热星河 musician.douyin.com）
   * 四槽位（母带 WAV / 伴奏 WAV / 3000px 封面 / .lrc 歌词或文本框歌词）无错位精准预填内核。
   */
  async function adaptCommercialMusicianRelease(ctx, config) {
    const { doc, win, target, options } = ctx;
    const uploadInputTimeoutMs =
      options && typeof options.uploadInputTimeoutMs === "number" ? options.uploadInputTimeoutMs : 10000;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    if (win && win.location) {
      const currentHref = String(win.location.href || "");
      let currentOrigin = "";
      try {
        currentOrigin = new URL(currentHref).origin;
      } catch (_urlErr) {
        currentOrigin = "";
      }
      // 严禁在非官方炙热星河域名执行抖音音乐人发行预填（仅允许 https://musician.douyin.com）
      if (
        config.platform === "douyin_musician"
        && currentOrigin
        && !CREATOR_ORIGIN_LIST_BY_PLATFORM.douyin_musician.includes(currentOrigin)
      ) {
        return {
          status: "failed",
          note: `拒绝在非炙热星河域名（${currentOrigin}）执行发行预填：字节官方音乐发行后台仅限 https://musician.douyin.com。`,
        };
      }
      if (isLikelyLoginUrl(currentHref)) {
        return { status: "failed", note: LOGIN_REQUIRED_NOTE };
      }
    }

    const resolved = await resolveAudioAndMusicAssetsFromContext(ctx);
    if (!resolved.masterAudioFile) {
      return { status: "failed", note: `未接收到 ${config.label} 所需的主母带音频文件流（audio_master）。` };
    }

    // R2-04：若页面已存在目标音频上传槽位（即使处于 disabled 加载态），严禁盲目搜文案点击入口按钮！
    if (!classifyAudioAndMusicUploadSlots(doc, win, { includeDisabled: true }).masterInput) {
      await clickEntryOrSubTabIfPresent(
        doc,
        win,
        config.entrySelectors,
        config.entryLabels,
        pollIntervalMs,
      );
    }

    const masterSlotReady = await waitForDeepElement(
      doc,
      () => classifyAudioAndMusicUploadSlots(doc, win).masterInput,
      { timeoutMs: uploadInputTimeoutMs, pollIntervalMs },
    );
    if (!masterSlotReady) {
      if (hasExplicitArticleLoginGate(doc, win, false)) {
        return { status: "failed", note: LOGIN_REQUIRED_NOTE };
      }
      return {
        status: "failed",
        note: `未定位到 ${config.label} 主母带音频上传槽位（已严格拦截向伴奏/封面/LRC 槽位误投母带）。`,
      };
    }

    const slots = classifyAudioAndMusicUploadSlots(doc, win);
    // 1. 槽位一：主母带音频（绝不与伴奏、封面、LRC 混用）
    assignFileToInput(slots.masterInput, resolved.masterAudioFile, win);

    // 2. 槽位二：可选伴奏音轨（仅当存在独立伴奏槽且传入了伴奏文件时注入）
    if (resolved.instrumentalAudioFile && slots.instrumentalInput && slots.instrumentalInput !== slots.masterInput) {
      assignFileToInput(slots.instrumentalInput, resolved.instrumentalAudioFile, win);
    }

    // 3. 槽位三：3000×3000 专辑封面（仅注入图片封面槽）
    if (
      resolved.coverImageFile
      && slots.coverInput
      && slots.coverInput !== slots.masterInput
      && slots.coverInput !== slots.instrumentalInput
    ) {
      assignFileToInput(slots.coverInput, resolved.coverImageFile, win);
      ctx.posterInjected = true;
    }

    // 4. 槽位四：.lrc 歌词文件槽 + 文本框歌词模式双兼容
    let lrcFileInjected = false;
    if (
      resolved.lrcFile
      && slots.lrcInput
      && slots.lrcInput !== slots.masterInput
      && slots.lrcInput !== slots.instrumentalInput
      && slots.lrcInput !== slots.coverInput
    ) {
      assignFileToInput(slots.lrcInput, resolved.lrcFile, win);
      lrcFileInjected = true;
    }

    const titleMatch = await waitForActiveScopedField(
      doc,
      win,
      config.titleHigh,
      ['input[placeholder*="歌曲名"]', 'input[placeholder*="歌名"]', 'input[placeholder*="作品名"]', 'input[placeholder*="标题"]'],
      false,
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
      (el) => !isLikelySearchInput(el),
    );
    const titleInput = titleMatch.element;

    const lyricsTextarea = findActivePanelField(
      doc,
      win,
      [
        '[data-testid*="lyrics-textarea"]',
        '[data-testid*="lyric-input"]',
        'textarea[placeholder*="歌词"]',
        'textarea[placeholder*="LRC" i]',
        'textarea[name*="lyric" i]',
        '.lyrics-editor textarea',
      ],
      (el) => el !== titleInput && !isLikelySearchInput(el),
    );

    if (resolved.lyricsText && lyricsTextarea) {
      setNativeControlValue(lyricsTextarea, sliceChars(resolved.lyricsText, 20000), win);
    } else if (resolved.lyricsText && !lrcFileInjected) {
      // 部分音乐人后台需点击「手动输入歌词 / 粘贴歌词」才展开歌词文本框
      const switchedLyricTab = await clickEntryOrSubTabIfPresent(
        doc,
        win,
        ['[data-testid*="manual-lyrics"]'],
        ["手动输入歌词", "粘贴歌词", "输入歌词", "文本歌词"],
        pollIntervalMs,
        { kind: "toolbar" },
      );
      if (switchedLyricTab) {
        const mountedLyricsTa = findActivePanelField(
          doc,
          win,
          ['[data-testid*="lyrics-textarea"]', 'textarea[placeholder*="歌词"]', '.lyrics-editor textarea'],
          (el) => el !== titleInput && !isLikelySearchInput(el),
        );
        if (mountedLyricsTa) {
          setNativeControlValue(mountedLyricsTa, sliceChars(resolved.lyricsText, 20000), win);
        }
      }
    }

    const descEditor = findActivePanelField(
      doc,
      win,
      config.descHigh,
      (el) => el !== titleInput && el !== lyricsTextarea && !isLikelySearchInput(el),
    );

    const songTitle = sliceChars(String(target.title || "").trim(), config.titleMax);
    const songDesc = sliceChars(String(target.description || "").trim(), config.descMax);
    const tags = sanitizeTagList(target.tags, config.maxTags, 20);

    if (titleInput && songTitle) {
      setNativeControlValue(titleInput, songTitle, win);
    }

    if (descEditor && songDesc) {
      const fitted = fitTagsWithinDescBudget(songDesc, tags, config.descMax);
      const dTag = String(descEditor.tagName || "").toUpperCase();
      if (dTag === "TEXTAREA" || dTag === "INPUT") {
        const suffix = fitted.tags.map((t) => `#${t}`).join(" ");
        const combined = [fitted.description, suffix].filter(Boolean).join(fitted.description && suffix ? " " : "");
        setNativeControlValue(descEditor, combined, win);
      } else {
        await fillDescriptionAndTags(descEditor, fitted.description, fitted.tags, doc, win, options);
      }
    }

    const tagInput = findActivePanelField(
      doc,
      win,
      ['[data-testid*="tag-input"]', 'input[placeholder*="标签"]', 'input[placeholder*="风格标签"]'],
      (el) => el !== titleInput && el !== descEditor && el !== lyricsTextarea && !isLikelySearchInput(el),
    );
    if (tagInput && tags.length > 0) {
      await fillSeparateTagInput(tagInput, tags, win, options);
    }

    // 填写词 / 曲 / 编 / 唱 / 曲风元数据（绝不勾选 AIGC 声明、原创声明或版权承诺复选框！）
    const meta = resolved.musicMetadata || {};
    const usedControls = [titleInput, descEditor, lyricsTextarea, tagInput].filter(Boolean);
    fillLabeledMusicMetadataField(
      doc,
      win,
      meta.lyricist,
      ['[data-testid*="lyricist"]', 'input[name*="lyricist" i]', 'input[placeholder*="作词"]', 'input[placeholder*="词作者"]'],
      ["作词", "词作者"],
      usedControls,
    );
    fillLabeledMusicMetadataField(
      doc,
      win,
      meta.composer,
      ['[data-testid*="composer"]', 'input[name*="composer" i]', 'input[placeholder*="作曲"]', 'input[placeholder*="曲作者"]'],
      ["作曲", "曲作者"],
      usedControls,
    );
    fillLabeledMusicMetadataField(
      doc,
      win,
      meta.arranger,
      ['[data-testid*="arranger"]', 'input[name*="arranger" i]', 'input[placeholder*="编曲"]', 'input[placeholder*="制作人"]'],
      ["编曲", "制作人"],
      usedControls,
    );
    fillLabeledMusicMetadataField(
      doc,
      win,
      meta.singer,
      ['[data-testid*="singer"]', '[data-testid*="artist"]', 'input[name*="singer" i]', 'input[name*="artist" i]', 'input[placeholder*="演唱"]', 'input[placeholder*="歌手"]', 'input[placeholder*="艺人"]'],
      ["演唱", "歌手", "表演者", "艺人"],
      usedControls,
    );
    fillLabeledMusicMetadataField(
      doc,
      win,
      meta.genre,
      ['[data-testid*="genre"]', 'select[name*="genre" i]', 'input[name*="genre" i]', 'input[placeholder*="曲风"]', 'input[placeholder*="流派"]'],
      ["曲风", "流派", "音乐风格"],
      usedControls,
    );

    // 铁律：商业音乐发行涉及实名版权承诺与 AIGC 声明，即使请求了 auto_submit 也一律停在人工复核态，严禁点击提交/发布！
    return {
      status: "prefilled",
      note: resolved.coverImageFile && !ctx.posterInjected
        ? `${MUSIC_RELEASE_PREFILLED_REVIEW_NOTE}${COVER_NOT_INJECTED_SUFFIX}`
        : MUSIC_RELEASE_PREFILLED_REVIEW_NOTE,
    };
  }

  function adaptTencentMusician(ctx) {
    const limits = PLATFORM_LIMITS.tencent_musician;
    return adaptCommercialMusicianRelease(ctx, {
      platform: "tencent_musician",
      label: "腾讯音乐人",
      titleMax: limits.titleMax,
      descMax: limits.descMax,
      maxTags: limits.maxTags,
      entrySelectors: ['[data-testid="tencent-musician-release-entry"]', 'a[href*="upload"]', 'a[href*="release"]'],
      entryLabels: ["上传作品", "发行歌曲", "发布单曲", "上传歌曲"],
      titleHigh: [
        '[data-testid="tencent-musician-title-input"]',
        'input[placeholder*="歌曲名称"]',
        'input[placeholder*="请输入歌曲名"]',
        'input[placeholder*="作品名称"]',
      ],
      descHigh: [
        '[data-testid="tencent-musician-desc-editor"]',
        'textarea[placeholder*="歌曲简介"]',
        'textarea[placeholder*="作品简介"]',
        'textarea[placeholder*="创作背景"]',
        'textarea[placeholder*="简介"]',
      ],
    });
  }

  function adaptNeteaseMusicRelease(ctx) {
    const limits = PLATFORM_LIMITS.netease_creator;
    return adaptCommercialMusicianRelease(ctx, {
      platform: "netease_creator",
      label: "网易音乐人",
      titleMax: limits.titleMax,
      descMax: limits.descMax,
      maxTags: limits.maxTags,
      entrySelectors: ['[data-testid="netease-music-release-entry"]', 'a[href*="music/upload"]', 'a[href*="album/upload"]'],
      entryLabels: ["发布音乐", "上传音乐", "上传歌曲", "发行单曲"],
      titleHigh: [
        '[data-testid="netease-music-title-input"]',
        'input[placeholder*="歌曲名称"]',
        'input[placeholder*="请输入歌名"]',
        'input[placeholder*="作品名称"]',
      ],
      descHigh: [
        '[data-testid="netease-music-desc-editor"]',
        'textarea[placeholder*="歌曲简介"]',
        'textarea[placeholder*="作品介绍"]',
        'textarea[placeholder*="创作灵感"]',
        'textarea[placeholder*="简介"]',
      ],
    });
  }

  function adaptDouyinMusician(ctx) {
    const limits = PLATFORM_LIMITS.douyin_musician;
    return adaptCommercialMusicianRelease(ctx, {
      platform: "douyin_musician",
      label: "抖音音乐人（炙热星河）",
      titleMax: limits.titleMax,
      descMax: limits.descMax,
      maxTags: limits.maxTags,
      entrySelectors: ['[data-testid="douyin-musician-release-entry"]', 'a[href*="release"]', 'a[href*="track/upload"]'],
      entryLabels: ["发行歌曲", "发布歌曲", "上传歌曲", "新歌发行"],
      titleHigh: [
        '[data-testid="douyin-musician-title-input"]',
        'input[placeholder*="歌曲名称"]',
        'input[placeholder*="请输入歌曲名"]',
        'input[placeholder*="单曲名称"]',
      ],
      descHigh: [
        '[data-testid="douyin-musician-desc-editor"]',
        'textarea[placeholder*="歌曲简介"]',
        'textarea[placeholder*="歌曲介绍"]',
        'textarea[placeholder*="推荐语"]',
        'textarea[placeholder*="简介"]',
      ],
    });
  }

  function adaptNeteaseCreatorDispatch(ctx) {
    if (ctx && ctx.modality === "podcast_episode") {
      return adaptNeteasePodcast(ctx);
    }
    return adaptNeteaseMusicRelease(ctx);
  }

  // —— 多模态平台统一分流路由器 ——

  function adaptDouyinDispatch(ctx) {
    if (ctx && ctx.modality === "article") return adaptDouyinArticle(ctx);
    return ctx && ctx.modality === "image_set" ? adaptDouyinImageSet(ctx) : adaptDouyin(ctx);
  }

  function adaptWeixinChannelsDispatch(ctx) {
    return ctx && ctx.modality === "image_set" ? adaptWeixinChannelsImageSet(ctx) : adaptWeixinChannels(ctx);
  }

  function adaptXiaohongshuDispatch(ctx) {
    return ctx && ctx.modality === "image_set" ? adaptXiaohongshuImageSet(ctx) : adaptXiaohongshu(ctx);
  }

  function adaptBilibiliDispatch(ctx) {
    if (ctx && ctx.modality === "article") return adaptBilibiliArticle(ctx);
    return ctx && ctx.modality === "image_set" ? adaptBilibiliImageSet(ctx) : adaptBilibili(ctx);
  }

  function adaptKuaishouDispatch(ctx) {
    return ctx && ctx.modality === "image_set" ? adaptKuaishouImageSet(ctx) : adaptKuaishou(ctx);
  }

  function adaptToutiaoDispatch(ctx) {
    if (ctx && ctx.modality === "article") return adaptToutiaoArticle(ctx);
    return ctx && ctx.modality === "image_set" ? adaptToutiaoWeitoutiao(ctx) : adaptToutiao(ctx);
  }

  function adaptBaijiahaoDispatch(ctx) {
    if (ctx && ctx.modality === "article") return adaptBaijiahaoArticle(ctx);
    return ctx && ctx.modality === "image_set" ? adaptBaijiahaoEvents(ctx) : adaptBaijiahao(ctx);
  }

  function adaptPenguinDispatch(ctx) {
    if (ctx && ctx.modality === "image_set") {
      return adaptPenguinGallery(ctx);
    }
    if (ctx && ctx.modality === "article") {
      return adaptPenguinArticle(ctx);
    }
    return adaptPenguin(ctx);
  }

  function adaptDayuDispatch(ctx) {
    if (ctx && ctx.modality === "article") return adaptDayuArticle(ctx);
    return ctx && ctx.modality === "image_set" ? adaptDayuGallery(ctx) : adaptDayu(ctx);
  }

  function adaptTaobaoGuangheDispatch(ctx) {
    return ctx && ctx.modality === "image_set" ? adaptTaobaoGuangheImageSet(ctx) : adaptTaobaoGuanghe(ctx);
  }

  function adaptAlipayLifeDispatch(ctx) {
    if (ctx && ctx.modality === "article") return adaptAlipayLifeArticle(ctx);
    return ctx && ctx.modality === "image_set" ? adaptAlipayLifeImageSet(ctx) : adaptAlipayLife(ctx);
  }

  function adaptWeiboDispatch(ctx) {
    if (ctx && ctx.modality === "article") return adaptWeiboArticle(ctx);
    return ctx && ctx.modality === "image_set" ? adaptWeiboImageSet(ctx) : adaptWeiboVideo(ctx);
  }

  function adaptZhihuDispatch(ctx) {
    return ctx && ctx.modality === "image_set" ? adaptZhihuPin(ctx) : adaptZhihuArticle(ctx);
  }

  const PLATFORM_ADAPTERS = Object.freeze({
    douyin: adaptDouyinDispatch,
    weixin_channels: adaptWeixinChannelsDispatch,
    xiaohongshu: adaptXiaohongshuDispatch,
    bilibili: adaptBilibiliDispatch,
    kuaishou: adaptKuaishouDispatch,
    toutiao: adaptToutiaoDispatch,
    ixigua: adaptIxigua,
    baijiahao: adaptBaijiahaoDispatch,
    penguin: adaptPenguinDispatch,
    dayu: adaptDayuDispatch,
    taobao_guanghe: adaptTaobaoGuangheDispatch,
    alipay_life: adaptAlipayLifeDispatch,
    weibo: adaptWeiboDispatch,
    wechat_mp: adaptWechatMpPodcastAudio,
    zhihu: adaptZhihuDispatch,
    baidu_wenku: adaptBaiduWenku,
    xiaoyuzhou: adaptXiaoyuzhouFallbackWeb,
    ximalaya: adaptXimalayaFallbackWeb,
    tme_podcast: adaptTmePodcast,
    tomato_audio: adaptTomatoAudio,
    tencent_musician: adaptTencentMusician,
    netease_creator: adaptNeteaseCreatorDispatch,
    douyin_musician: adaptDouyinMusician,
  });

  async function runPlatformAdapter(params) {
    if (!params || !params.target || typeof params.target.platform !== "string") {
      return { status: "failed", note: "缺少目标平台分发参数。" };
    }
    const platform = params.target.platform;

    const hasImageSetInput =
      (Array.isArray(params.imageFiles) && params.imageFiles.length > 0)
      || (Array.isArray(params.assets) && params.assets.some((a) => a && a.file && a.role === "image_item"));

    const hasAudioAssetInput =
      Boolean(params.audioFile || params.masterAudioFile)
      || (Array.isArray(params.assets)
        && params.assets.some(
          (a) =>
            a
            && a.file
            && (a.role === "audio_master"
              || a.role === "audio_inst"
              || a.role === "audio_instrumental"
              || String(a.mimeType || "").toLowerCase().startsWith("audio/")),
        ));

    const hasArticleRichInput = Boolean(
      (params.articleRich && typeof params.articleRich.fullHtml === "string" && params.articleRich.fullHtml.trim().length > 0)
      || (params.target.articleRich && typeof params.target.articleRich.fullHtml === "string" && params.target.articleRich.fullHtml.trim().length > 0),
    );

    const modality =
      params.modality === "podcast_episode"
      || params.target.modality === "podcast_episode"
      || (!params.modality && (platform === "tme_podcast" || platform === "tomato_audio"))
        ? "podcast_episode"
        : (
          params.modality === "music_release"
          || params.target.modality === "music_release"
          || (!params.modality && (platform === "tencent_musician" || platform === "douyin_musician"))
          || (!params.modality && platform === "netease_creator" && hasAudioAssetInput)
            ? "music_release"
            : (
              params.modality === "image_set"
              || params.target.modality === "image_set"
              || (!params.modality && !params.videoFile && !params.docFile && !hasArticleRichInput && hasImageSetInput)
                ? "image_set"
                : (
                  params.modality === "article"
                  || params.target.modality === "article"
                  || platform === "zhihu"
                  || platform === "baidu_wenku"
                  || (!params.modality && hasArticleRichInput)
                    ? "article"
                    : "video"
                )
            )
        );

    const effectiveChannel = resolveEffectiveTargetChannel(platform, modality, params.target.channel);
    if (effectiveChannel === "server_api") {
      return { status: "failed", note: `平台 ${platform} 由服务端官方 API 直推草稿箱，不通过浏览器扩展执行。` };
    }
    if (effectiveChannel === "podcast_rss") {
      return { status: "failed", note: `平台 ${platform} 通过自托管 Podcast RSS 2.0 订阅源同步，不通过浏览器扩展打开页面。` };
    }

    const adapter = PLATFORM_ADAPTERS[platform];
    if (typeof adapter !== "function") {
      return { status: "failed", note: `不支持的目标平台：${platform}` };
    }
    const doc = params.doc || root.document;
    const win = params.win || root.window;
    if (!doc || !win) {
      return { status: "failed", note: "未获取到有效的创作者页面文档上下文。" };
    }

    if (modality === "video" && !params.videoFile) {
      return { status: "failed", note: "未接收到成片视频文件流。" };
    }
    if (modality === "article") {
      const hasDoc = Boolean(params.docFile);
      const hasMd =
        (typeof params.articleMarkdown === "string" && params.articleMarkdown.trim().length > 0)
        || (typeof params.target.articleMarkdown === "string" && params.target.articleMarkdown.trim().length > 0);
      const hasAssetFiles = Array.isArray(params.assets) && params.assets.some((a) => a && a.file);
      if (!hasDoc && !hasMd && !hasAssetFiles && !hasArticleRichInput) {
        return { status: "failed", note: "未接收到长文文档文件、富文本载荷或 Markdown 正文流。" };
      }
    }
    if (modality === "image_set") {
      if (!hasImageSetInput) {
        return { status: "failed", note: "未接收到套图图片文件流。" };
      }
    }
    if (modality === "podcast_episode" || modality === "music_release") {
      const hasFallbackAudioInVideoSlot =
        Boolean(params.videoFile)
        && (String(params.videoFile.type || "").toLowerCase().startsWith("audio/")
          || /\.(?:mp3|wav|m4a|flac|aac|ogg)$/i.test(String(params.videoFile.name || "")));
      if (!hasAudioAssetInput && !hasFallbackAudioInVideoSlot) {
        return { status: "failed", note: "未接收到主音频或母带音轨文件流。" };
      }
    }

    const hasTargetPoster =
      Boolean(params.target.hasPoster)
      || (typeof params.target.posterUrl === "string" && params.target.posterUrl.trim().length > 0);
    const posterExpected = Boolean(params.posterExpected || params.posterFile || params.coverFile || hasTargetPoster);

    return adapter({
      doc,
      win,
      modality,
      videoFile: params.videoFile || null,
      audioFile: params.audioFile || params.masterAudioFile || null,
      instrumentalFile: params.instrumentalFile || params.instrumentalAudioFile || null,
      coverFile: params.coverFile || null,
      lrcFile: params.lrcFile || null,
      docFile: params.docFile || null,
      imageFiles: Array.isArray(params.imageFiles) ? params.imageFiles : null,
      imageCaptions: Array.isArray(params.imageCaptions) ? params.imageCaptions : null,
      inlineImageFiles: Array.isArray(params.inlineImageFiles) ? params.inlineImageFiles : null,
      inlineImagesByKey: params.inlineImagesByKey && typeof params.inlineImagesByKey === "object" ? params.inlineImagesByKey : null,
      articleRich:
        params.articleRich && typeof params.articleRich === "object"
          ? params.articleRich
          : (params.target.articleRich && typeof params.target.articleRich === "object" ? params.target.articleRich : null),
      alternateTitles:
        Array.isArray(params.alternateTitles)
          ? params.alternateTitles
          : (Array.isArray(params.target.alternateTitles) ? params.target.alternateTitles : null),
      articleMarkdown:
        typeof params.articleMarkdown === "string"
          ? params.articleMarkdown
          : (typeof params.target.articleMarkdown === "string" ? params.target.articleMarkdown : null),
      posterFile: params.posterFile || params.coverFile || null,
      assets: Array.isArray(params.assets) ? params.assets : [],
      posterExpected,
      posterInjected: false,
      coverCropPending: false,
      expectCoverCropModal: false,
      findCoverInput: null,
      target: params.target,
      mode: params.mode === "auto_submit" ? "auto_submit" : "prefill_review",
      scheduledPublishAt: params.scheduledPublishAt || null,
      onBeforeSubmit: typeof params.onBeforeSubmit === "function" ? params.onBeforeSubmit : null,
      options: params.options || {},
    });
  }

  root.FrameCnPublisherAdapters = {
    FRAME_CN_PUBLISHER_CHANNEL,
    FRAME_CN_PUBLISHER_VERSION,
    MEDIA_STREAM_PORT_NAME,
    ARTICLE_IMAGE_TRAY_HOST_ID,
    MAX_WIRE_CHUNK_BYTES,
    RAW_MEDIA_CHUNK_BYTES,
    DEFAULT_MAX_IN_FLIGHT_CHUNKS,
    MAX_VIDEO_STREAM_BYTES,
    LARGE_VIDEO_SERIAL_THRESHOLD_BYTES,
    MAX_POSTER_STREAM_BYTES,
    BEIJING_UTC_OFFSET_MS,
    LOGIN_REQUIRED_NOTE,
    PREFILLED_REVIEW_NOTE,
    EXTENDED_PREFILLED_REVIEW_NOTE,
    ARTICLE_PREFILLED_REVIEW_NOTE,
    IMAGE_SET_PREFILLED_REVIEW_NOTE,
    PODCAST_PREFILLED_REVIEW_NOTE,
    MUSIC_RELEASE_PREFILLED_REVIEW_NOTE,
    KUAISHOU_IMAGE_TAB_UNAVAILABLE_NOTE,
    EXTENDED_SCHEDULE_FALLBACK_NOTE,
    AUTO_SUBMITTED_NOTE,
    SUBMIT_TIMEOUT_FALLBACK_NOTE,
    SCHEDULE_VERIFY_FAILED_NOTE,
    POST_SUBMIT_UNCONFIRMED_NOTE,
    UPLOAD_FAILED_NOTE,
    ORIGINAL_DECLARATION_FAILED_NOTE,
    BILIBILI_METADATA_FAILED_NOTE,
    COVER_REQUIRED_FAILED_NOTE,
    STRICT_SELECTOR_DOWNGRADE_NOTE,
    DUPLICATE_SUBMIT_GUARD_NOTE,
    COVER_NOT_INJECTED_SUFFIX,
    COVER_CROP_PENDING_SUFFIX,
    PRIMARY_DOMESTIC_PLATFORMS,
    EXTENDED_DOMESTIC_PLATFORMS,
    DOMESTIC_PLATFORM_ORDER,
    IMAGE_SET_BROWSER_PLATFORMS,
    ARTICLE_BROWSER_PLATFORMS,
    PODCAST_RSS_PLATFORMS,
    PODCAST_BROWSER_PLATFORMS,
    MUSIC_BROWSER_PLATFORMS,
    OPTIONAL_CREATOR_PLATFORMS,
    SERVER_API_PLATFORMS,
    STATIC_CREATOR_ORIGINS,
    PLATFORM_LABELS,
    CREATOR_ORIGINS_BY_PLATFORM,
    CREATOR_ORIGIN_LIST_BY_PLATFORM,
    ALLOWED_CREATOR_ORIGINS,
    PLATFORM_LIMITS,
    BILIBILI_TID_CASCADER_MAP,
    resolveEffectiveTargetChannel,
    classifyAudioAndMusicUploadSlots,
    countChars,
    sliceChars,
    sanitizeTopicTag,
    sanitizeTagList,
    formatScheduledDateTime,
    uint8ToBase64Chunk,
    base64ChunkToUint8,
    createChunkFlowController,
    streamResponseInBase64Chunks,
    createMediaChunkAssembler,
    collectSearchRoots,
    queryDeepSelector,
    queryDeepSelectorAll,
    waitForDeepElement,
    waitForCoverFileInput,
    isLikelyLoginUrl,
    isVideoOnlyFileInput,
    isImageAcceptingFileInput,
    findVideoFileInput,
    findPosterFileInput,
    findDocImportFileInput,
    findStrictImageUploadInput,
    findBaijiahaoCoverInput,
    parseMp4DimensionsFromBytes,
    parseImageDimensionsFromBytes,
    detectVideoDimensions,
    applyBilibiliCategoryIfPresent,
    assignFileToInput,
    assignFilesToInput,
    injectOrderedImages,
    assignFilesSequentiallyWithDomAck,
    clickEntryOrSubTabIfPresent,
    mountArticleImageTray,
    isFormalUploadedCdnImageSrc,
    resolveRichTextEditorSurface,
    injectRichTextArticleWithFallback,
    setNativeControlValue,
    fillDescriptionAndTags,
    isToggleEnabled,
    verifyScheduleStateNow,
    applyScheduleIfNeeded,
    applyScheduledPublish: applyScheduleIfNeeded,
    hasUploadFailureSignal,
    hasActiveUploadIndicator,
    runPlatformAdapter,
  };
})(globalThis);
