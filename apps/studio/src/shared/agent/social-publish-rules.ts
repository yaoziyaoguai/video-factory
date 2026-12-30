import type {
  DomesticVideoPlatform,
  SocialPublishArticleRichPayload,
  SocialPublishAsset,
  SocialPublishChannel,
  SocialPublishDispatchTargetStatus,
  SocialPublishModality,
  SocialPublishMode,
  SocialPublishMusicMetadata,
  SocialPublishPlatformCopy,
} from "./generated/contracts.js";

export const PRIMARY_DOMESTIC_PLATFORMS: readonly DomesticVideoPlatform[] = [
  "douyin",
  "weixin_channels",
  "xiaohongshu",
  "bilibili",
  "kuaishou",
] as const;

export const EXTENDED_DOMESTIC_PLATFORMS: readonly DomesticVideoPlatform[] = [
  "toutiao",
  "ixigua",
  "baijiahao",
  "penguin",
  "dayu",
  "taobao_guanghe",
  "alipay_life",
  "weibo",
] as const;

export const DOMESTIC_PLATFORM_ORDER: readonly DomesticVideoPlatform[] = [
  ...PRIMARY_DOMESTIC_PLATFORMS,
  ...EXTENDED_DOMESTIC_PLATFORMS,
] as const;

export const IMAGE_SET_PRIMARY_DOMESTIC_PLATFORMS: readonly DomesticVideoPlatform[] = [
  "xiaohongshu",
  "wechat_mp",
  "douyin",
  "bilibili",
  "weixin_channels",
] as const;

export const IMAGE_SET_EXTENDED_DOMESTIC_PLATFORMS: readonly DomesticVideoPlatform[] = [
  "weibo",
  "kuaishou",
  "toutiao",
  "zhihu",
  "baijiahao",
  "taobao_guanghe",
  "alipay_life",
  "dayu",
  "penguin",
] as const;

export const IMAGE_SET_DOMESTIC_PLATFORM_ORDER: readonly DomesticVideoPlatform[] = [
  ...IMAGE_SET_PRIMARY_DOMESTIC_PLATFORMS,
  ...IMAGE_SET_EXTENDED_DOMESTIC_PLATFORMS,
] as const;

export const ARTICLE_PRIMARY_DOMESTIC_PLATFORMS: readonly DomesticVideoPlatform[] = [
  "wechat_mp",
  "zhihu",
] as const;

export const ARTICLE_EXTENDED_DOMESTIC_PLATFORMS: readonly DomesticVideoPlatform[] = [
  "baijiahao",
  "toutiao",
  "bilibili",
  "douyin",
  "penguin",
  "dayu",
  "alipay_life",
  "weibo",
  "baidu_wenku",
] as const;

export const ARTICLE_DOMESTIC_PLATFORM_ORDER: readonly DomesticVideoPlatform[] = [
  ...ARTICLE_PRIMARY_DOMESTIC_PLATFORMS,
  ...ARTICLE_EXTENDED_DOMESTIC_PLATFORMS,
] as const;

export const PODCAST_PRIMARY_DOMESTIC_PLATFORMS: readonly DomesticVideoPlatform[] = [
  "xiaoyuzhou",
  "ximalaya",
  "xiaohongshu",
  "weibo",
] as const;

export const PODCAST_EXTENDED_DOMESTIC_PLATFORMS: readonly DomesticVideoPlatform[] = [
  "tme_podcast",
  "netease_creator",
  "tomato_audio",
  "wechat_mp",
] as const;

export const PODCAST_DOMESTIC_PLATFORM_ORDER: readonly DomesticVideoPlatform[] = [
  ...PODCAST_PRIMARY_DOMESTIC_PLATFORMS,
  ...PODCAST_EXTENDED_DOMESTIC_PLATFORMS,
] as const;

export const MUSIC_PRIMARY_DOMESTIC_PLATFORMS: readonly DomesticVideoPlatform[] = [
  "tencent_musician",
  "netease_creator",
  "douyin_musician",
] as const;

export const MUSIC_DOMESTIC_PLATFORM_ORDER: readonly DomesticVideoPlatform[] = [
  ...MUSIC_PRIMARY_DOMESTIC_PLATFORMS,
] as const;

export const ALL_DOMESTIC_PLATFORM_ORDER: readonly DomesticVideoPlatform[] = [
  ...DOMESTIC_PLATFORM_ORDER,
  "wechat_mp",
  "zhihu",
  "baidu_wenku",
  "xiaoyuzhou",
  "ximalaya",
  "tme_podcast",
  "tomato_audio",
  "tencent_musician",
  "netease_creator",
  "douyin_musician",
] as const;

export type DomesticArticleDeliveryMode = "server_api" | "docx_import" | "rich_text";

export interface DomesticPlatformModalityOverride {
  readonly tier?: "primary" | "extended";
  readonly channel?: SocialPublishChannel;
  readonly creatorUploadUrl?: string;
  readonly requiresOptionalPermission?: boolean;
  readonly titleMinChars?: number;
  readonly titleMaxChars?: number;
  readonly descriptionMinChars?: number;
  readonly descriptionMaxChars?: number;
  readonly minTags?: number;
  readonly maxTags?: number;
  readonly preferredCoverRatio?: "9:16" | "3:4" | "16:9" | "1:1";
  readonly maxVideoSizeBytes?: number;
  readonly maxDurationMs?: number;
  readonly minImages?: number;
  readonly maxImages?: number;
  readonly doubleHashTag?: boolean;
  readonly requiresPerImageCaption?: boolean;
  readonly articleDeliveryMode?: DomesticArticleDeliveryMode;
  readonly maxAlternateTitles?: number;
  readonly maxBodyChars?: number;
  readonly sanitizeExternalLinks?: boolean;
  readonly helperHint?: string;
}

export interface DomesticPlatformSpec {
  readonly platform: DomesticVideoPlatform;
  readonly label: string;
  readonly shortLabel: string;
  readonly tier: "primary" | "extended";
  readonly supportedModalities: readonly SocialPublishModality[];
  readonly channel: SocialPublishChannel;
  readonly creatorUploadUrl: string;
  readonly creatorOrigin: string;
  readonly creatorOrigins: readonly string[];
  readonly requiresOptionalPermission: boolean;
  /** MultiPost 开源扩展对应的平台标识，用于可选兼容投递。 */
  readonly multipostPlatformName: string;
  readonly titleMinChars: number;
  readonly titleMaxChars: number;
  readonly descriptionMinChars?: number;
  readonly descriptionMaxChars: number;
  readonly minTags: number;
  readonly maxTags: number;
  readonly tagMaxChars: number;
  readonly preferredCoverRatio: "9:16" | "3:4" | "16:9" | "1:1";
  readonly maxVideoSizeBytes?: number;
  readonly maxDurationMs?: number;
  readonly minImages?: number;
  readonly maxImages?: number;
  readonly doubleHashTag?: boolean;
  readonly requiresPerImageCaption?: boolean;
  readonly articleDeliveryMode?: DomesticArticleDeliveryMode;
  readonly maxAlternateTitles?: number;
  readonly maxBodyChars?: number;
  readonly sanitizeExternalLinks?: boolean;
  readonly helperHint: string;
  readonly modalityOverrides?: Partial<Record<SocialPublishModality, DomesticPlatformModalityOverride>>;
}

export const DOMESTIC_PLATFORM_SPECS: Record<DomesticVideoPlatform, DomesticPlatformSpec> = {
  douyin: {
    platform: "douyin",
    label: "抖音",
    shortLabel: "抖音",
    tier: "primary",
    supportedModalities: ["video", "image_set", "article"],
    channel: "browser_extension",
    creatorUploadUrl: "https://creator.douyin.com/creator-micro/content/upload",
    creatorOrigin: "https://creator.douyin.com",
    creatorOrigins: ["https://creator.douyin.com"],
    requiresOptionalPermission: false,
    multipostPlatformName: "VIDEO_DOUYIN",
    titleMinChars: 1,
    titleMaxChars: 30,
    descriptionMaxChars: 1000,
    minTags: 0,
    maxTags: 5,
    tagMaxChars: 20,
    preferredCoverRatio: "9:16",
    helperHint: "标题 1–30 字，最多 5 个话题标签。",
    modalityOverrides: {
      image_set: {
        tier: "primary",
        creatorUploadUrl: "https://creator.douyin.com/creator-micro/content/upload",
        titleMinChars: 1,
        titleMaxChars: 20,
        descriptionMaxChars: 1000,
        minTags: 0,
        maxTags: 5,
        minImages: 1,
        maxImages: 35,
        helperHint: "抖音图文支持 1–35 张图片，图文标题 1–20 字，描述最多 1000 字，最多 5 个话题。",
      },
      article: {
        tier: "extended",
        creatorUploadUrl: "https://creator.douyin.com/creator-micro/content/post/article",
        requiresOptionalPermission: false,
        titleMinChars: 1,
        titleMaxChars: 30,
        descriptionMaxChars: 500,
        minTags: 0,
        maxTags: 5,
        preferredCoverRatio: "16:9",
        articleDeliveryMode: "rich_text",
        maxBodyChars: 8000,
        maxImages: 30,
        helperHint: "抖音长文标题 1–30 字，摘要最多 500 字，正文最多 8000 字且配图不超过 30 张。",
      },
    },
  },
  weixin_channels: {
    platform: "weixin_channels",
    label: "微信视频号",
    shortLabel: "视频号",
    tier: "primary",
    supportedModalities: ["video", "image_set"],
    channel: "browser_extension",
    creatorUploadUrl: "https://channels.weixin.qq.com/platform/post/create",
    creatorOrigin: "https://channels.weixin.qq.com",
    creatorOrigins: ["https://channels.weixin.qq.com"],
    requiresOptionalPermission: false,
    multipostPlatformName: "VIDEO_WEIXINCHANNEL",
    titleMinChars: 6,
    titleMaxChars: 16,
    descriptionMaxChars: 1000,
    minTags: 0,
    maxTags: 5,
    tagMaxChars: 20,
    preferredCoverRatio: "9:16",
    helperHint: "短标题严格 6–16 字（仅支持中英文、数字、空格及书名号/引号/冒号/问号等合规符号），最多 5 个话题。",
    modalityOverrides: {
      image_set: {
        tier: "primary",
        creatorUploadUrl: "https://channels.weixin.qq.com/platform/post/create",
        titleMinChars: 0,
        titleMaxChars: 16,
        descriptionMaxChars: 1000,
        minTags: 0,
        maxTags: 5,
        minImages: 1,
        maxImages: 9,
        helperHint: "视频号图文支持 1–9 张图片；短标题填写时须严格 6–16 字（或留空合入 ≤1000 字描述）。",
      },
    },
  },
  xiaohongshu: {
    platform: "xiaohongshu",
    label: "小红书",
    shortLabel: "小红书",
    tier: "primary",
    supportedModalities: ["video", "image_set", "podcast_episode"],
    channel: "browser_extension",
    creatorUploadUrl: "https://creator.xiaohongshu.com/publish/publish?source=official",
    creatorOrigin: "https://creator.xiaohongshu.com",
    creatorOrigins: ["https://creator.xiaohongshu.com", "https://podcaster.xiaohongshu.com"],
    requiresOptionalPermission: false,
    multipostPlatformName: "VIDEO_REDNOTE",
    titleMinChars: 1,
    titleMaxChars: 20,
    descriptionMaxChars: 1000,
    minTags: 0,
    maxTags: 10,
    tagMaxChars: 20,
    preferredCoverRatio: "3:4",
    helperHint: "标题 1–20 字，正文最多 1000 字，最多 10 个标签。",
    modalityOverrides: {
      image_set: {
        tier: "primary",
        creatorUploadUrl: "https://creator.xiaohongshu.com/publish/publish?source=official",
        titleMinChars: 1,
        titleMaxChars: 20,
        descriptionMaxChars: 1000,
        minTags: 0,
        maxTags: 10,
        minImages: 1,
        maxImages: 18,
        helperHint: "小红书图文笔记支持 1–18 张卡片（推荐 3:4），标题 1–20 字，正文最多 1000 字，最多 10 个标签。",
      },
      podcast_episode: {
        tier: "primary",
        channel: "podcast_rss",
        creatorUploadUrl: "https://creator.xiaohongshu.com/publish/publish?source=official",
        titleMinChars: 1,
        titleMaxChars: 40,
        descriptionMaxChars: 2000,
        minTags: 0,
        maxTags: 10,
        preferredCoverRatio: "1:1",
        helperHint: "小红书播客支持绑定自托管 Podcast RSS 自动轮询同步新单集与时间轴 Shownotes（标题 1–40 字，Shownotes ≤2000 字）。",
      },
    },
  },
  bilibili: {
    platform: "bilibili",
    label: "哔哩哔哩",
    shortLabel: "B站",
    tier: "primary",
    supportedModalities: ["video", "image_set", "article"],
    channel: "browser_extension",
    creatorUploadUrl: "https://member.bilibili.com/platform/upload/video/frame",
    creatorOrigin: "https://member.bilibili.com",
    creatorOrigins: ["https://member.bilibili.com", "https://t.bilibili.com"],
    requiresOptionalPermission: false,
    multipostPlatformName: "VIDEO_BILIBILI",
    titleMinChars: 1,
    titleMaxChars: 80,
    descriptionMaxChars: 2000,
    minTags: 1,
    maxTags: 10,
    tagMaxChars: 20,
    preferredCoverRatio: "16:9",
    helperHint: "标题 1–80 字，需选分区且至少 1 个标签（最多 10 个），支持时间轴简介。",
    modalityOverrides: {
      image_set: {
        tier: "primary",
        creatorUploadUrl: "https://t.bilibili.com",
        titleMinChars: 0,
        titleMaxChars: 40,
        descriptionMinChars: 1,
        descriptionMaxChars: 1000,
        minTags: 0,
        maxTags: 10,
        minImages: 1,
        maxImages: 18,
        doubleHashTag: true,
        helperHint: "B站图文动态支持 1–18 张图片，可选标题最多 40 字，动态正文 1–1000 字，话题按 #话题# 格式注入。",
      },
      article: {
        tier: "extended",
        creatorUploadUrl: "https://member.bilibili.com/platform/upload/text/edit",
        requiresOptionalPermission: false,
        titleMinChars: 1,
        titleMaxChars: 40,
        descriptionMaxChars: 1000,
        minTags: 0,
        maxTags: 10,
        preferredCoverRatio: "16:9",
        articleDeliveryMode: "rich_text",
        maxBodyChars: 100000,
        helperHint: "B站专栏（Opus 富文本）标题 1–40 字，导语最多 1000 字，正文最多 100000 字，最多 10 个话题标签。",
      },
    },
  },
  kuaishou: {
    platform: "kuaishou",
    label: "快手",
    shortLabel: "快手",
    tier: "primary",
    supportedModalities: ["video", "image_set"],
    channel: "browser_extension",
    creatorUploadUrl: "https://cp.kuaishou.com/article/publish/video",
    creatorOrigin: "https://cp.kuaishou.com",
    creatorOrigins: ["https://cp.kuaishou.com"],
    requiresOptionalPermission: false,
    multipostPlatformName: "VIDEO_KUAISHOU",
    titleMinChars: 0,
    titleMaxChars: 50,
    descriptionMaxChars: 500,
    minTags: 0,
    maxTags: 4,
    tagMaxChars: 20,
    preferredCoverRatio: "9:16",
    helperHint: "标题最多 50 字、作品描述最多 500 字（两者至少填一项），最多 4 个话题。",
    modalityOverrides: {
      image_set: {
        tier: "extended",
        creatorUploadUrl: "https://cp.kuaishou.com/article/publish/video",
        titleMinChars: 0,
        titleMaxChars: 30,
        descriptionMaxChars: 500,
        minTags: 0,
        maxTags: 4,
        minImages: 1,
        maxImages: 9,
        helperHint: "快手图文支持 1–9 张图片，标题最多 30 字、描述最多 500 字（至少填一项），最多 4 个话题。",
      },
    },
  },
  toutiao: {
    platform: "toutiao",
    label: "今日头条",
    shortLabel: "头条",
    tier: "extended",
    supportedModalities: ["video", "image_set", "article"],
    channel: "browser_extension",
    creatorUploadUrl: "https://mp.toutiao.com/profile_v4/xigua/upload-video",
    creatorOrigin: "https://mp.toutiao.com",
    creatorOrigins: ["https://mp.toutiao.com"],
    requiresOptionalPermission: true,
    multipostPlatformName: "VIDEO_TOUTIAO",
    titleMinChars: 2,
    titleMaxChars: 30,
    descriptionMaxChars: 1000,
    minTags: 0,
    maxTags: 5,
    tagMaxChars: 20,
    preferredCoverRatio: "16:9",
    helperHint: "标题 2–30 字，简介最多 1000 字，最多 5 个话题标签。",
    modalityOverrides: {
      image_set: {
        tier: "extended",
        creatorUploadUrl: "https://mp.toutiao.com/profile_v4/weitoutiao/publish",
        titleMinChars: 0,
        titleMaxChars: 30,
        descriptionMinChars: 1,
        descriptionMaxChars: 2000,
        minTags: 0,
        maxTags: 5,
        minImages: 1,
        maxImages: 9,
        helperHint: "头条微头条支持 1–9 张图片，正文 1–2000 字，最多 5 个话题标签。",
      },
      article: {
        tier: "extended",
        creatorUploadUrl: "https://mp.toutiao.com/profile_v4/graphic/publish",
        titleMinChars: 2,
        titleMaxChars: 30,
        descriptionMaxChars: 500,
        minTags: 0,
        maxTags: 5,
        preferredCoverRatio: "16:9",
        articleDeliveryMode: "rich_text",
        maxAlternateTitles: 5,
        maxBodyChars: 50000,
        sanitizeExternalLinks: true,
        helperHint:
          "今日头条图文标题 2–30 字（支持多标题 A/B，含主标题最多 6 条），摘要最多 500 字，正文最多 50000 字，自动净化外链与私域导流。",
      },
    },
  },
  ixigua: {
    platform: "ixigua",
    label: "西瓜视频",
    shortLabel: "西瓜",
    tier: "extended",
    supportedModalities: ["video"],
    channel: "browser_extension",
    creatorUploadUrl: "https://studio.ixigua.com",
    creatorOrigin: "https://studio.ixigua.com",
    creatorOrigins: ["https://studio.ixigua.com"],
    requiresOptionalPermission: true,
    multipostPlatformName: "VIDEO_IXIGUA",
    titleMinChars: 2,
    titleMaxChars: 30,
    descriptionMaxChars: 1000,
    minTags: 0,
    maxTags: 5,
    tagMaxChars: 20,
    preferredCoverRatio: "16:9",
    helperHint: "标题 2–30 字，简介最多 1000 字，最多 5 个标签，推荐 16:9 横版封面。",
  },
  baijiahao: {
    platform: "baijiahao",
    label: "百家号",
    shortLabel: "百家号",
    tier: "extended",
    supportedModalities: ["video", "image_set", "article"],
    channel: "browser_extension",
    creatorUploadUrl: "https://baijiahao.baidu.com/builder/rc/edit?type=videoV2",
    creatorOrigin: "https://baijiahao.baidu.com",
    creatorOrigins: ["https://baijiahao.baidu.com"],
    requiresOptionalPermission: true,
    multipostPlatformName: "VIDEO_BAIJIAHAO",
    titleMinChars: 8,
    titleMaxChars: 30,
    descriptionMaxChars: 1000,
    minTags: 0,
    maxTags: 5,
    tagMaxChars: 20,
    preferredCoverRatio: "16:9",
    helperHint: "标题严格 8–30 字，简介最多 1000 字，支持横竖双封面。",
    modalityOverrides: {
      image_set: {
        tier: "extended",
        creatorUploadUrl: "https://baijiahao.baidu.com/builder/rc/edit?type=events",
        titleMinChars: 0,
        titleMaxChars: 30,
        descriptionMinChars: 1,
        descriptionMaxChars: 1000,
        minTags: 0,
        maxTags: 5,
        minImages: 1,
        maxImages: 9,
        doubleHashTag: true,
        helperHint: "百家号动态支持 1–9 张图片，动态正文 1–1000 字，话题按 #话题# 格式注入。",
      },
      article: {
        tier: "extended",
        creatorUploadUrl: "https://baijiahao.baidu.com/builder/rc/edit?type=news",
        titleMinChars: 8,
        titleMaxChars: 30,
        descriptionMaxChars: 300,
        minTags: 0,
        maxTags: 5,
        preferredCoverRatio: "16:9",
        articleDeliveryMode: "rich_text",
        maxAlternateTitles: 1,
        maxBodyChars: 20000,
        sanitizeExternalLinks: true,
        helperHint:
          "百家号图文（搜索/文心 GEO）标题严格 8–30 字（支持双标题 A/B），摘要最多 300 字，正文最多 20000 字，自动净化外链与私域导流。",
      },
    },
  },
  penguin: {
    platform: "penguin",
    label: "企鹅号",
    shortLabel: "企鹅号",
    tier: "extended",
    supportedModalities: ["video", "article", "image_set"],
    channel: "browser_extension",
    creatorUploadUrl: "https://om.qq.com",
    creatorOrigin: "https://om.qq.com",
    creatorOrigins: ["https://om.qq.com"],
    requiresOptionalPermission: true,
    multipostPlatformName: "VIDEO_PENGUIN",
    titleMinChars: 6,
    titleMaxChars: 30,
    descriptionMaxChars: 1000,
    minTags: 0,
    maxTags: 5,
    tagMaxChars: 20,
    preferredCoverRatio: "16:9",
    helperHint: "标题严格 6–30 字，简介最多 1000 字，最多 5 个标签。",
    modalityOverrides: {
      article: {
        tier: "extended",
        creatorUploadUrl: "https://om.qq.com",
        titleMinChars: 6,
        titleMaxChars: 30,
        descriptionMaxChars: 300,
        minTags: 0,
        maxTags: 5,
        articleDeliveryMode: "rich_text",
        sanitizeExternalLinks: true,
        helperHint: "图文标题严格 6–30 字，摘要最多 300 字；扩展支持富文本带本地多图自动注入并净化外链导流。",
      },
      image_set: {
        tier: "extended",
        creatorUploadUrl: "https://om.qq.com",
        titleMinChars: 6,
        titleMaxChars: 30,
        descriptionMaxChars: 1000,
        minTags: 0,
        maxTags: 5,
        minImages: 3,
        maxImages: 30,
        requiresPerImageCaption: true,
        helperHint: "企鹅号组图支持 3–30 张图片，标题严格 6–30 字，且每张入选图片须附 5–200 字图注。",
      },
    },
  },
  dayu: {
    platform: "dayu",
    label: "大鱼号",
    shortLabel: "大鱼号",
    tier: "extended",
    supportedModalities: ["video", "image_set", "article"],
    channel: "browser_extension",
    creatorUploadUrl: "https://mp.dayu.com",
    creatorOrigin: "https://mp.dayu.com",
    creatorOrigins: ["https://mp.dayu.com", "https://mp.youku.com"],
    requiresOptionalPermission: true,
    multipostPlatformName: "VIDEO_DAYU",
    titleMinChars: 5,
    titleMaxChars: 50,
    descriptionMaxChars: 200,
    minTags: 0,
    maxTags: 5,
    tagMaxChars: 20,
    preferredCoverRatio: "16:9",
    helperHint: "标题 5–50 字，简介最多 200 字，封面推荐 16:9。",
    modalityOverrides: {
      image_set: {
        tier: "extended",
        creatorUploadUrl: "https://mp.dayu.com",
        titleMinChars: 5,
        titleMaxChars: 30,
        descriptionMaxChars: 200,
        minTags: 0,
        maxTags: 5,
        minImages: 2,
        maxImages: 25,
        helperHint: "大鱼号图集支持 2–25 张图片（首张封面 + 至多 24 张内页），标题 5–30 字，简介最多 200 字。",
      },
      article: {
        tier: "extended",
        creatorUploadUrl: "https://mp.dayu.com",
        titleMinChars: 5,
        titleMaxChars: 50,
        descriptionMaxChars: 200,
        minTags: 0,
        maxTags: 5,
        preferredCoverRatio: "16:9",
        articleDeliveryMode: "rich_text",
        sanitizeExternalLinks: true,
        helperHint: "大鱼号图文标题 5–50 字，简介最多 200 字，推荐 16:9 封面，自动净化外链与私域导流。",
      },
    },
  },
  taobao_guanghe: {
    platform: "taobao_guanghe",
    label: "淘宝光合",
    shortLabel: "光合",
    tier: "extended",
    supportedModalities: ["video", "image_set"],
    channel: "browser_extension",
    creatorUploadUrl: "https://creator.guanghe.taobao.com",
    creatorOrigin: "https://creator.guanghe.taobao.com",
    creatorOrigins: ["https://creator.guanghe.taobao.com", "https://guanghe.taobao.com"],
    requiresOptionalPermission: true,
    multipostPlatformName: "VIDEO_TAOBAO_GUANGHE",
    titleMinChars: 1,
    titleMaxChars: 30,
    descriptionMaxChars: 1000,
    minTags: 0,
    maxTags: 5,
    tagMaxChars: 20,
    preferredCoverRatio: "9:16",
    maxVideoSizeBytes: 1536 * 1024 * 1024,
    maxDurationMs: 15 * 60_000,
    helperHint: "标题 1–30 字，视频不超过 1.5 GiB 且时长不超过 15 分钟。",
    modalityOverrides: {
      image_set: {
        tier: "extended",
        creatorUploadUrl: "https://creator.guanghe.taobao.com",
        titleMinChars: 1,
        titleMaxChars: 20,
        descriptionMinChars: 10,
        descriptionMaxChars: 1000,
        minTags: 0,
        maxTags: 5,
        minImages: 1,
        maxImages: 9,
        helperHint: "淘宝光合图文支持 1–9 张图片，标题 1–20 字，正文描述 10–1000 字。",
      },
    },
  },
  alipay_life: {
    platform: "alipay_life",
    label: "支付宝生活号+",
    shortLabel: "生活号+",
    tier: "extended",
    supportedModalities: ["video", "image_set", "article"],
    channel: "browser_extension",
    creatorUploadUrl: "https://s.alipay.com",
    creatorOrigin: "https://s.alipay.com",
    creatorOrigins: ["https://s.alipay.com", "https://c.alipay.com", "https://b.alipay.com"],
    requiresOptionalPermission: true,
    multipostPlatformName: "VIDEO_ALIPAY_LIFE",
    titleMinChars: 5,
    titleMaxChars: 30,
    descriptionMaxChars: 300,
    minTags: 0,
    maxTags: 5,
    tagMaxChars: 20,
    preferredCoverRatio: "9:16",
    maxVideoSizeBytes: 2 * 1024 * 1024 * 1024,
    maxDurationMs: 30 * 60_000,
    helperHint: "标题 5–30 字，描述最多 300 字，视频不超过 2 GiB 且时长不超过 30 分钟。",
    modalityOverrides: {
      image_set: {
        tier: "extended",
        creatorUploadUrl: "https://s.alipay.com",
        titleMinChars: 1,
        titleMaxChars: 20,
        descriptionMaxChars: 300,
        minTags: 0,
        maxTags: 5,
        minImages: 1,
        maxImages: 9,
        helperHint: "支付宝生活号+图集支持 1–9 张图片，标题 1–20 字，描述最多 300 字。",
      },
      article: {
        tier: "extended",
        creatorUploadUrl: "https://s.alipay.com",
        titleMinChars: 1,
        titleMaxChars: 64,
        descriptionMaxChars: 300,
        minTags: 0,
        maxTags: 5,
        preferredCoverRatio: "16:9",
        articleDeliveryMode: "rich_text",
        sanitizeExternalLinks: true,
        helperHint: "支付宝生活号+图文标题 1–64 字，摘要最多 300 字，自动净化外链与私域导流。",
      },
    },
  },
  weibo: {
    platform: "weibo",
    label: "新浪微博",
    shortLabel: "微博",
    tier: "extended",
    supportedModalities: ["video", "image_set", "podcast_episode", "article"],
    channel: "browser_extension",
    creatorUploadUrl: "https://weibo.com/upload/channel",
    creatorOrigin: "https://weibo.com",
    creatorOrigins: ["https://weibo.com", "https://d.weibo.com", "https://card.weibo.com"],
    requiresOptionalPermission: true,
    multipostPlatformName: "DYNAMIC_WEIBO",
    titleMinChars: 0,
    titleMaxChars: 40,
    descriptionMaxChars: 2000,
    minTags: 0,
    maxTags: 5,
    tagMaxChars: 20,
    preferredCoverRatio: "16:9",
    doubleHashTag: true,
    helperHint: "微博视频可选标题最多 40 字，博文描述最多 2000 字，话题按 #话题# 双井号注入。",
    modalityOverrides: {
      image_set: {
        tier: "extended",
        creatorUploadUrl: "https://weibo.com",
        titleMinChars: 0,
        titleMaxChars: 40,
        descriptionMinChars: 1,
        descriptionMaxChars: 2000,
        minTags: 0,
        maxTags: 5,
        minImages: 1,
        maxImages: 9,
        doubleHashTag: true,
        helperHint: "新浪微博普通多图博文支持 1–9 张图片，正文 1–2000 字，话题按 #话题# 双井号注入。",
      },
      podcast_episode: {
        tier: "primary",
        channel: "podcast_rss",
        creatorUploadUrl: "https://weibo.com",
        requiresOptionalPermission: false,
        titleMinChars: 1,
        titleMaxChars: 60,
        descriptionMaxChars: 2000,
        minTags: 0,
        maxTags: 5,
        preferredCoverRatio: "1:1",
        doubleHashTag: true,
        helperHint: "微博播客支持绑定自托管 Podcast RSS 自动同步更新单集音频与时间轴 Shownotes（标题 1–60 字，Shownotes ≤2000 字）。",
      },
      article: {
        tier: "extended",
        creatorUploadUrl: "https://card.weibo.com/article/v3/editor",
        titleMinChars: 1,
        titleMaxChars: 64,
        descriptionMaxChars: 300,
        minTags: 0,
        maxTags: 5,
        preferredCoverRatio: "16:9",
        doubleHashTag: true,
        articleDeliveryMode: "rich_text",
        helperHint: "新浪微博头条文章（card.weibo.com）标题 1–64 字，导语最多 300 字，推荐 16:9 头图。",
      },
    },
  },
  wechat_mp: {
    platform: "wechat_mp",
    label: "微信公众号",
    shortLabel: "公众号",
    tier: "primary",
    supportedModalities: ["article", "image_set", "podcast_episode"],
    channel: "server_api",
    creatorUploadUrl: "https://mp.weixin.qq.com",
    creatorOrigin: "https://mp.weixin.qq.com",
    creatorOrigins: ["https://mp.weixin.qq.com"],
    requiresOptionalPermission: false,
    multipostPlatformName: "ARTICLE_WECHAT_MP",
    titleMinChars: 1,
    titleMaxChars: 32,
    descriptionMaxChars: 120,
    minTags: 0,
    maxTags: 0,
    tagMaxChars: 20,
    preferredCoverRatio: "16:9",
    articleDeliveryMode: "server_api",
    helperHint: "标题 1–32 字、摘要最多 120 字；由服务端直推公众号官方草稿箱（自动上传配图并渲染白名单内联排版）。",
    modalityOverrides: {
      image_set: {
        tier: "primary",
        channel: "server_api",
        creatorUploadUrl: "https://mp.weixin.qq.com",
        titleMinChars: 1,
        titleMaxChars: 32,
        descriptionMaxChars: 1000,
        minTags: 0,
        maxTags: 0,
        minImages: 1,
        maxImages: 20,
        helperHint: "公众号“小绿书”图片消息（newspic）支持 1–20 张图片，标题 1–32 字，正文最多 1000 字，由服务端官方 API 直推草稿箱。",
      },
      podcast_episode: {
        tier: "extended",
        channel: "browser_extension",
        creatorUploadUrl: "https://mp.weixin.qq.com",
        requiresOptionalPermission: true,
        titleMinChars: 1,
        titleMaxChars: 64,
        descriptionMaxChars: 1000,
        minTags: 0,
        maxTags: 0,
        preferredCoverRatio: "1:1",
        maxVideoSizeBytes: 200 * 1024 * 1024,
        maxDurationMs: 60 * 60_000,
        helperHint: "微信公众号独立音频消息走 PC Web 后台扩展预填（音频 ≤200 MiB 且时长 ≤60 分钟，标题 1–64 字）。",
      },
    },
  },
  zhihu: {
    platform: "zhihu",
    label: "知乎专栏",
    shortLabel: "知乎",
    tier: "primary",
    supportedModalities: ["article", "image_set"],
    channel: "browser_extension",
    creatorUploadUrl: "https://zhuanlan.zhihu.com/write",
    creatorOrigin: "https://zhuanlan.zhihu.com",
    creatorOrigins: ["https://zhuanlan.zhihu.com", "https://www.zhihu.com"],
    requiresOptionalPermission: true,
    multipostPlatformName: "ARTICLE_ZHIHU",
    titleMinChars: 1,
    titleMaxChars: 100,
    descriptionMaxChars: 1000,
    minTags: 0,
    maxTags: 5,
    tagMaxChars: 20,
    preferredCoverRatio: "16:9",
    articleDeliveryMode: "docx_import",
    helperHint: "标题 1–100 字，最多 5 个话题标签；扩展通过知乎文档导入自动注入带配图 .docx 正文。",
    modalityOverrides: {
      image_set: {
        tier: "extended",
        creatorUploadUrl: "https://www.zhihu.com",
        titleMinChars: 0,
        titleMaxChars: 100,
        descriptionMinChars: 1,
        descriptionMaxChars: 1000,
        minTags: 0,
        maxTags: 5,
        minImages: 1,
        maxImages: 9,
        helperHint: "知乎想法支持 1–9 张图片，正文 1–1000 字，最多 5 个话题标签。",
      },
    },
  },
  baidu_wenku: {
    platform: "baidu_wenku",
    label: "百度文库",
    shortLabel: "百度文库",
    tier: "extended",
    supportedModalities: ["article"],
    channel: "browser_extension",
    creatorUploadUrl: "https://wenku.baidu.com",
    creatorOrigin: "https://wenku.baidu.com",
    creatorOrigins: ["https://wenku.baidu.com", "https://cp.baidu.com"],
    requiresOptionalPermission: true,
    multipostPlatformName: "ARTICLE_BAIDU_WENKU",
    titleMinChars: 2,
    titleMaxChars: 50,
    descriptionMaxChars: 500,
    minTags: 0,
    maxTags: 5,
    tagMaxChars: 20,
    preferredCoverRatio: "16:9",
    articleDeliveryMode: "docx_import",
    helperHint: "标题 2–50 字，简介最多 500 字；扩展自动向百度文库上传控件注入带配图 .docx 文档。",
  },
  xiaoyuzhou: {
    platform: "xiaoyuzhou",
    label: "小宇宙播客",
    shortLabel: "小宇宙",
    tier: "primary",
    supportedModalities: ["podcast_episode"],
    channel: "podcast_rss",
    creatorUploadUrl: "https://podcaster.xiaoyuzhoufm.com",
    creatorOrigin: "https://podcaster.xiaoyuzhoufm.com",
    creatorOrigins: ["https://podcaster.xiaoyuzhoufm.com"],
    requiresOptionalPermission: false,
    multipostPlatformName: "PODCAST_XIAOYUZHOU",
    titleMinChars: 1,
    titleMaxChars: 100,
    descriptionMaxChars: 10000,
    minTags: 0,
    maxTags: 5,
    tagMaxChars: 20,
    preferredCoverRatio: "1:1",
    helperHint: "单集标题 1–100 字，Shownotes 最多 10000 字（支持 01:23 章节时间点跳转），通过自托管 Podcast RSS 自动同步更新。",
  },
  ximalaya: {
    platform: "ximalaya",
    label: "喜马拉雅",
    shortLabel: "喜马拉雅",
    tier: "primary",
    supportedModalities: ["podcast_episode"],
    channel: "podcast_rss",
    creatorUploadUrl: "https://studio.ximalaya.com",
    creatorOrigin: "https://studio.ximalaya.com",
    creatorOrigins: ["https://studio.ximalaya.com", "https://www.ximalaya.com"],
    requiresOptionalPermission: false,
    multipostPlatformName: "PODCAST_XIMALAYA",
    titleMinChars: 1,
    titleMaxChars: 60,
    descriptionMaxChars: 5000,
    minTags: 0,
    maxTags: 5,
    tagMaxChars: 20,
    preferredCoverRatio: "1:1",
    helperHint: "单集标题 1–60 字，Shownotes 最多 5000 字，支持在喜马拉雅创作者后台绑定自托管 Podcast RSS 自动同步。",
  },
  tme_podcast: {
    platform: "tme_podcast",
    label: "TME 声播（QQ音乐播客）",
    shortLabel: "TME声播",
    tier: "extended",
    supportedModalities: ["podcast_episode"],
    channel: "browser_extension",
    creatorUploadUrl: "https://mp.tencentmusic.com",
    creatorOrigin: "https://mp.tencentmusic.com",
    creatorOrigins: ["https://mp.tencentmusic.com"],
    requiresOptionalPermission: true,
    multipostPlatformName: "PODCAST_TME",
    titleMinChars: 1,
    titleMaxChars: 60,
    descriptionMaxChars: 2000,
    minTags: 0,
    maxTags: 5,
    tagMaxChars: 20,
    preferredCoverRatio: "1:1",
    helperHint: "TME 声播（同步分发 QQ音乐/酷狗/酷我播客）不支持外部 RSS，由浏览器扩展自动预填单集音频、封面与 Shownotes。",
  },
  tomato_audio: {
    platform: "tomato_audio",
    label: "番茄音频",
    shortLabel: "番茄音频",
    tier: "extended",
    supportedModalities: ["podcast_episode"],
    channel: "browser_extension",
    creatorUploadUrl: "https://www.novelfm.com/creator/dashboard",
    creatorOrigin: "https://www.novelfm.com",
    creatorOrigins: ["https://www.novelfm.com"],
    requiresOptionalPermission: true,
    multipostPlatformName: "PODCAST_TOMATO_AUDIO",
    titleMinChars: 1,
    titleMaxChars: 60,
    descriptionMaxChars: 1000,
    minTags: 0,
    maxTags: 5,
    tagMaxChars: 20,
    preferredCoverRatio: "1:1",
    helperHint: "字节番茄音频（novelfm.com）单集标题 1–60 字、简介最多 1000 字，由浏览器扩展预填单集音频与标题简介。",
  },
  tencent_musician: {
    platform: "tencent_musician",
    label: "腾讯音乐人",
    shortLabel: "腾讯音乐人",
    tier: "primary",
    supportedModalities: ["music_release"],
    channel: "browser_extension",
    creatorUploadUrl: "https://y.tencent.com",
    creatorOrigin: "https://y.tencent.com",
    creatorOrigins: ["https://y.tencent.com", "https://y.qq.com"],
    requiresOptionalPermission: true,
    multipostPlatformName: "MUSIC_TENCENT",
    titleMinChars: 1,
    titleMaxChars: 60,
    descriptionMaxChars: 1000,
    minTags: 0,
    maxTags: 5,
    tagMaxChars: 20,
    preferredCoverRatio: "1:1",
    helperHint: "腾讯音乐人发行后台：预填 WAV 母带、可选伴奏、3000×3000 专辑封面、.lrc 歌词及词曲作者信息（需人工核对 AIGC 声明）。",
  },
  netease_creator: {
    platform: "netease_creator",
    label: "网易云音乐创作者中心",
    shortLabel: "网易音乐人",
    tier: "primary",
    supportedModalities: ["music_release", "podcast_episode"],
    channel: "browser_extension",
    creatorUploadUrl: "https://creator.music.163.com",
    creatorOrigin: "https://creator.music.163.com",
    creatorOrigins: ["https://creator.music.163.com", "https://musician.163.com"],
    requiresOptionalPermission: true,
    multipostPlatformName: "MUSIC_NETEASE",
    titleMinChars: 1,
    titleMaxChars: 60,
    descriptionMaxChars: 1000,
    minTags: 0,
    maxTags: 5,
    tagMaxChars: 20,
    preferredCoverRatio: "1:1",
    helperHint: "网易音乐人发行后台：预填 WAV 母带、伴奏、3000×3000 封面与 .lrc 时间轴歌词，由本人核对词曲版权与 AIGC 声明后提交。",
    modalityOverrides: {
      podcast_episode: {
        tier: "extended",
        channel: "browser_extension",
        creatorUploadUrl: "https://creator.music.163.com",
        requiresOptionalPermission: true,
        titleMinChars: 1,
        titleMaxChars: 60,
        descriptionMaxChars: 2000,
        minTags: 0,
        maxTags: 5,
        preferredCoverRatio: "1:1",
        helperHint: "网易云音乐播客（声音）后台：由浏览器扩展预填单集音频、1:1 封面与时间轴 Shownotes（≤2000 字）。",
      },
    },
  },
  douyin_musician: {
    platform: "douyin_musician",
    label: "抖音音乐人（炙热星河）",
    shortLabel: "炙热星河",
    tier: "primary",
    supportedModalities: ["music_release"],
    channel: "browser_extension",
    creatorUploadUrl: "https://musician.douyin.com",
    creatorOrigin: "https://musician.douyin.com",
    creatorOrigins: ["https://musician.douyin.com"],
    requiresOptionalPermission: true,
    multipostPlatformName: "MUSIC_DOUYIN",
    titleMinChars: 1,
    titleMaxChars: 60,
    descriptionMaxChars: 1000,
    minTags: 0,
    maxTags: 5,
    tagMaxChars: 20,
    preferredCoverRatio: "1:1",
    helperHint: "字节官方音乐发行后台炙热星河（musician.douyin.com，同步汽水音乐与抖音曲库）：预填 WAV 母带、伴奏、3000px 封面与歌词。",
  },
};

/** 返回指定内容体裁（modality）支持的有序目标平台列表（video 13 台、image_set 14 台、article 11 台、podcast_episode 8 台、music_release 3 台）。 */
export function platformsForModality(
  modality: SocialPublishModality = "video",
): readonly DomesticVideoPlatform[] {
  if (modality === "video") return DOMESTIC_PLATFORM_ORDER;
  if (modality === "image_set") return IMAGE_SET_DOMESTIC_PLATFORM_ORDER;
  if (modality === "article") return ARTICLE_DOMESTIC_PLATFORM_ORDER;
  if (modality === "podcast_episode") return PODCAST_DOMESTIC_PLATFORM_ORDER;
  if (modality === "music_release") return MUSIC_DOMESTIC_PLATFORM_ORDER;
  const matched = ALL_DOMESTIC_PLATFORM_ORDER.filter(platform =>
    DOMESTIC_PLATFORM_SPECS[platform].supportedModalities.includes(modality),
  );
  return matched.length > 0 ? matched : DOMESTIC_PLATFORM_ORDER;
}

/** 返回指定内容体裁下已应用模态覆盖项（如小绿书/抖音图文/播客 RSS/公众号音频规格）的完整平台规则。 */
export function getPlatformSpecForModality(
  platform: DomesticVideoPlatform,
  modality: SocialPublishModality = "video",
): DomesticPlatformSpec {
  const base = DOMESTIC_PLATFORM_SPECS[platform];
  const override = base.modalityOverrides?.[modality];
  if (!override) return base;
  return {
    ...base,
    ...(override.tier !== undefined ? { tier: override.tier } : {}),
    ...(override.channel !== undefined ? { channel: override.channel } : {}),
    ...(override.creatorUploadUrl !== undefined ? { creatorUploadUrl: override.creatorUploadUrl } : {}),
    ...(override.requiresOptionalPermission !== undefined
      ? { requiresOptionalPermission: override.requiresOptionalPermission }
      : {}),
    ...(override.titleMinChars !== undefined ? { titleMinChars: override.titleMinChars } : {}),
    ...(override.titleMaxChars !== undefined ? { titleMaxChars: override.titleMaxChars } : {}),
    ...(override.descriptionMinChars !== undefined
      ? { descriptionMinChars: override.descriptionMinChars }
      : {}),
    ...(override.descriptionMaxChars !== undefined
      ? { descriptionMaxChars: override.descriptionMaxChars }
      : {}),
    ...(override.minTags !== undefined ? { minTags: override.minTags } : {}),
    ...(override.maxTags !== undefined ? { maxTags: override.maxTags } : {}),
    ...(override.preferredCoverRatio !== undefined
      ? { preferredCoverRatio: override.preferredCoverRatio }
      : {}),
    ...(override.maxVideoSizeBytes !== undefined ? { maxVideoSizeBytes: override.maxVideoSizeBytes } : {}),
    ...(override.maxDurationMs !== undefined ? { maxDurationMs: override.maxDurationMs } : {}),
    ...(override.minImages !== undefined ? { minImages: override.minImages } : {}),
    ...(override.maxImages !== undefined ? { maxImages: override.maxImages } : {}),
    ...(override.doubleHashTag !== undefined ? { doubleHashTag: override.doubleHashTag } : {}),
    ...(override.requiresPerImageCaption !== undefined
      ? { requiresPerImageCaption: override.requiresPerImageCaption }
      : {}),
    ...(override.articleDeliveryMode !== undefined
      ? { articleDeliveryMode: override.articleDeliveryMode }
      : {}),
    ...(override.maxAlternateTitles !== undefined
      ? { maxAlternateTitles: override.maxAlternateTitles }
      : {}),
    ...(override.maxBodyChars !== undefined ? { maxBodyChars: override.maxBodyChars } : {}),
    ...(override.sanitizeExternalLinks !== undefined
      ? { sanitizeExternalLinks: override.sanitizeExternalLinks }
      : {}),
    ...(override.helperHint !== undefined ? { helperHint: override.helperHint } : {}),
  };
}

export function primaryPlatformsForModality(
  modality: SocialPublishModality = "video",
): readonly DomesticVideoPlatform[] {
  return platformsForModality(modality).filter(
    platform => getPlatformSpecForModality(platform, modality).tier === "primary",
  );
}

export function extendedPlatformsForModality(
  modality: SocialPublishModality = "video",
): readonly DomesticVideoPlatform[] {
  return platformsForModality(modality).filter(
    platform => getPlatformSpecForModality(platform, modality).tier === "extended",
  );
}

export interface BilibiliCategoryOption {
  readonly tid: number;
  readonly label: string;
}

export const BILIBILI_CATEGORIES: readonly BilibiliCategoryOption[] = [
  { tid: 21, label: "生活 · 日常" },
  { tid: 201, label: "知识 · 科学科普" },
  { tid: 208, label: "知识 · 校园学习 / 技术" },
  { tid: 228, label: "知识 · 人文历史" },
  { tid: 207, label: "知识 · 财经商业" },
  { tid: 95, label: "科技 · 数码" },
  { tid: 230, label: "科技 · 软件应用 / AI" },
  { tid: 183, label: "影视 · 影视剪辑" },
  { tid: 182, label: "影视 · 影视杂谈" },
  { tid: 215, label: "美食 · 美食记录" },
  { tid: 250, label: "生活 · 出行" },
  { tid: 130, label: "音乐 · 音乐综合" },
  { tid: 28, label: "音乐 · 原创音乐" },
  { tid: 31, label: "音乐 · 翻唱" },
  { tid: 59, label: "音乐 · 演奏" },
  { tid: 193, label: "音乐 · MV" },
  { tid: 138, label: "生活 · 搞笑" },
  { tid: 17, label: "游戏 · 单机游戏" },
] as const;

/** 已核验可直接投稿的 B站叶子分区白名单（排除不可投稿主分区如 3、36、181）。 */
export const ALLOWED_BILIBILI_TIDS: ReadonlySet<number> = new Set(BILIBILI_CATEGORIES.map(item => item.tid));

export function isAllowedBilibiliTid(tid: number | null): tid is number {
  return typeof tid === "number" && Number.isSafeInteger(tid) && ALLOWED_BILIBILI_TIDS.has(tid);
}

/** 按 Unicode 码点计数（与国内各创作者后台字数统计口径一致）。 */
export function countChars(text: string): number {
  return [...text].length;
}

/** 按 Unicode 码点安全截断字符串。 */
export function sliceChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  const chars = [...text];
  return chars.length <= maxChars ? text : chars.slice(0, maxChars).join("");
}

/**
 * 微信视频号短标题允许字符：中英文、数字、空格及官方支持的书名号/引号/冒号/加号/问号/百分号/摄氏度/间隔号。
 */
export const WEIXIN_CHANNELS_TITLE_PATTERN =
  /^[\p{Script=Han}A-Za-z0-9 《》“”"‘’'：:+＋?？%％℃·\-]+$/u;

const TAG_CLEAN_PATTERN = /[#\r\n\t]/g;

export const TOPIC_TAG_MAX_CODEPOINTS = 20;
export const TOPIC_TAG_MAX_UTF16_LENGTH = 24;

/** 严格校验单个话题标签（禁止首尾空白、禁止 # 号与换行控制符、1..maxChars 码点且 <= 24 UTF-16 码元）。 */
export const VALID_TOPIC_TAG_PATTERN = /^[^#\s\r\n](?:[^#\r\n]*[^#\s\r\n])?$/u;

export function isValidTopicTag(tag: string, maxChars = TOPIC_TAG_MAX_CODEPOINTS): boolean {
  const limit = Math.min(Math.max(1, maxChars), TOPIC_TAG_MAX_CODEPOINTS);
  const codepoints = Array.from(tag).length;
  return (
    codepoints >= 1
    && codepoints <= limit
    && tag.length <= TOPIC_TAG_MAX_UTF16_LENGTH
    && VALID_TOPIC_TAG_PATTERN.test(tag)
  );
}

/** 清洗并规范化单个话题标签（去除开头的 # 与换行符，同时按码点上限与 24 UTF-16 码元上限安全截断）。 */
export function sanitizeTopicTag(raw: string, maxChars = TOPIC_TAG_MAX_CODEPOINTS): string {
  const cleaned = raw.replace(TAG_CLEAN_PATTERN, "").trim().replace(/\s+/g, " ");
  const limit = Math.min(Math.max(0, maxChars), TOPIC_TAG_MAX_CODEPOINTS);
  const chars = Array.from(cleaned);
  let out = "";
  for (let i = 0; i < chars.length && i < limit; i++) {
    const next = out + chars[i]!;
    if (next.length > TOPIC_TAG_MAX_UTF16_LENGTH) break;
    out = next;
  }
  return out.trim();
}

/** 将平台文案做提交前首尾空白与标签清洗归一化，保持前后端与 Schema 边界严格一致。 */
export function trimSocialPublishPlatformCopy(
  item: SocialPublishPlatformCopy,
  modality: SocialPublishModality = "video",
): SocialPublishPlatformCopy {
  const spec = getPlatformSpecForModality(item.platform, modality);
  return {
    ...item,
    title: item.title.trim(),
    description: item.description.trim(),
    tags: item.tags.map(tag => sanitizeTopicTag(tag, spec.tagMaxChars)).filter(Boolean),
    ...(item.selectedImageIndices !== undefined
      ? { selectedImageIndices: [...item.selectedImageIndices] }
      : {}),
    ...(item.imageCaptions !== undefined
      ? { imageCaptions: item.imageCaptions.map(cap => cap.trim()) }
      : {}),
    ...(item.alternateTitles !== undefined
      ? {
          alternateTitles: item.alternateTitles
            .map(alt => alt.replace(/[\r\n]+/g, " ").trim())
            .filter(Boolean),
        }
      : {}),
  };
}

function isDomesticVideoPlatform(value: unknown): value is DomesticVideoPlatform {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(DOMESTIC_PLATFORM_SPECS, value);
}

/**
 * 将持久化草稿与默认平台列表按指定 modality 的平台顺序合并为完整有序列表：
 * - 保留 saved 中已有且属于当前 modality 平台的编辑配置；
 * - saved 中缺失的平台从 defaults 补齐，且扩展层（tier === "extended"）平台默认置为 enabled: false。
 */
export function mergeSocialPublishPlatforms(
  saved: readonly SocialPublishPlatformCopy[],
  defaults: readonly SocialPublishPlatformCopy[],
  modality: SocialPublishModality = "video",
): SocialPublishPlatformCopy[] {
  const targetOrder = platformsForModality(modality);
  const targetSet = new Set<DomesticVideoPlatform>(targetOrder);
  const savedMap = new Map<DomesticVideoPlatform, SocialPublishPlatformCopy>();
  for (const item of saved) {
    if (item && isDomesticVideoPlatform(item.platform) && targetSet.has(item.platform) && !savedMap.has(item.platform)) {
      savedMap.set(item.platform, item);
    }
  }
  const defaultsMap = new Map<DomesticVideoPlatform, SocialPublishPlatformCopy>();
  for (const item of defaults) {
    if (
      item
      && isDomesticVideoPlatform(item.platform)
      && targetSet.has(item.platform)
      && !defaultsMap.has(item.platform)
    ) {
      defaultsMap.set(item.platform, item);
    }
  }

  return targetOrder.map((platform): SocialPublishPlatformCopy => {
    const existing = savedMap.get(platform);
    if (existing) {
      return {
        ...existing,
        tags: [...existing.tags],
        ...(existing.selectedImageIndices !== undefined
          ? { selectedImageIndices: [...existing.selectedImageIndices] }
          : {}),
        ...(existing.imageCaptions !== undefined
          ? { imageCaptions: [...existing.imageCaptions] }
          : {}),
        ...(existing.alternateTitles !== undefined
          ? { alternateTitles: [...existing.alternateTitles] }
          : {}),
      };
    }
    const spec = getPlatformSpecForModality(platform, modality);
    const fallback = defaultsMap.get(platform);
    if (fallback) {
      return {
        ...fallback,
        enabled: spec.tier === "extended" ? false : fallback.enabled,
        tags: [...fallback.tags],
        ...(fallback.selectedImageIndices !== undefined
          ? { selectedImageIndices: [...fallback.selectedImageIndices] }
          : {}),
        ...(fallback.imageCaptions !== undefined
          ? { imageCaptions: [...fallback.imageCaptions] }
          : {}),
        ...(fallback.alternateTitles !== undefined
          ? { alternateTitles: [...fallback.alternateTitles] }
          : {}),
      };
    }
    return {
      platform,
      enabled: false,
      title: "",
      description: "",
      tags: [],
      declareOriginal: true,
      bilibiliTid: platform === "bilibili" && modality === "video" ? BILIBILI_CATEGORIES[0]!.tid : null,
      posterAtMs: null,
    };
  });
}

/** 按北京时间（UTC+8，国内创作者后台统一基准）将时间戳格式化为 YYYY-MM-DD HH:mm。 */
export function formatBeijingDateTime(isoOrMs: string | number): string | null {
  const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ms)) return null;
  const bj = new Date(ms + 8 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())} ${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}`;
}

/**
 * 将任意标题清洗并整形为符合微信视频号 6–16 字规范的短标题初稿。
 */
export function normalizeWeixinChannelsShortTitle(rawTitle: string, fallbackTopic = "精彩视频成片分享"): string {
  // 常见不支持的逗号、句号、感叹号、竖线、斜杠等转为空格并折叠连续空格
  let cleaned = rawTitle
    .replace(/[，,。.!！;；、|｜/\\【】[\]()（）<>~～@&$*^_=]+/g, " ")
    .replace(/[^\p{Script=Han}A-Za-z0-9 《》“”"‘’'：:+＋?？%％℃·\-]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) cleaned = fallbackTopic;
  if (countChars(cleaned) > 16) {
    cleaned = sliceChars(cleaned, 16).trim();
  }
  if (countChars(cleaned) < 6) {
    const suffix = "视频实录分享";
    cleaned = sliceChars(`${cleaned} ${suffix}`.replace(/\s+/g, " ").trim(), 16).trim();
    if (countChars(cleaned) < 6) {
      cleaned = sliceChars(`${cleaned}完整版记录`, 16);
    }
  }
  return cleaned;
}

export interface SocialPublishValidationIssue {
  readonly platform: DomesticVideoPlatform | "global";
  readonly field:
    | "platforms"
    | "title"
    | "description"
    | "tags"
    | "bilibiliTid"
    | "posterAtMs"
    | "scheduledPublishAt"
    | "videoSize"
    | "videoDuration"
    | "selectedImageIndices"
    | "imageCaptions"
    | "alternateTitles"
    | "articleBodyLength"
    | "articleImages";
  readonly message: string;
}

/** 定时发布窗口：距当前至少 2 小时（留 1 分钟时钟余量），至多 14 天。 */
export const SCHEDULE_MIN_LEAD_MS = 119 * 60 * 1000;
export const SCHEDULE_MAX_LEAD_MS = 14 * 24 * 60 * 60 * 1000;

export function validateScheduledPublishAt(
  scheduledPublishAt: string | null,
  nowMs: number,
): SocialPublishValidationIssue | null {
  if (scheduledPublishAt === null) return null;
  const parsed = Date.parse(scheduledPublishAt);
  if (!Number.isFinite(parsed)) {
    return {
      platform: "global",
      field: "scheduledPublishAt",
      message: "定时发布时间格式无效。",
    };
  }
  if (parsed < nowMs + SCHEDULE_MIN_LEAD_MS) {
    return {
      platform: "global",
      field: "scheduledPublishAt",
      message: "国内各平台定时发布需至少提前 2 小时。",
    };
  }
  if (parsed > nowMs + SCHEDULE_MAX_LEAD_MS) {
    return {
      platform: "global",
      field: "scheduledPublishAt",
      message: "国内各平台定时发布不能超过 14 天。",
    };
  }
  return null;
}

function formatGiBLimit(bytes: number): string {
  const gib = bytes / (1024 * 1024 * 1024);
  return Number.isInteger(gib) ? `${gib} GiB` : `${gib.toFixed(1)} GiB`;
}

/**
 * 按指定内容体裁（默认 "video"）校验唯一合法平台列表、基础结构类型安全，以及已启用（enabled）平台的业务字段、体积/时长与套图卡片选择规则。
 * 未启用的平台不因字数、标签数、分区、图数上限或体积/时长上限阻断其他平台的草稿保存或投递。
 * @param requireAtLeastOneEnabled 创建外发投递时为 true，保存草稿时允许暂时全部取消勾选。
 */
export function validateSocialPublishPlatforms(
  platforms: readonly SocialPublishPlatformCopy[],
  options: {
    requireAtLeastOneEnabled: boolean;
    modality?: SocialPublishModality;
    durationMs?: number | null;
    sizeBytes?: number | null;
    imageCount?: number;
    imageCaptions?: readonly (string | null | undefined)[];
    articleCharCount?: number;
  },
): SocialPublishValidationIssue[] {
  const issues: SocialPublishValidationIssue[] = [];
  const modality: SocialPublishModality = options.modality ?? "video";
  const allowedPlatforms = platformsForModality(modality);
  const allowedPlatformSet = new Set<DomesticVideoPlatform>(allowedPlatforms);

  if (!Array.isArray(platforms) || platforms.length === 0 || platforms.length > allowedPlatforms.length) {
    issues.push({
      platform: "global",
      field: "platforms",
      message: `国内分发平台配置需包含 1–${allowedPlatforms.length} 个不重复的目标平台。`,
    });
    return issues;
  }
  const platformList: readonly SocialPublishPlatformCopy[] = platforms;

  const seenPlatforms = new Set<DomesticVideoPlatform>();
  for (const item of platformList) {
    const rawPlatform: unknown = item?.platform;
    if (!item || !isDomesticVideoPlatform(rawPlatform)) {
      issues.push({
        platform: "global",
        field: "platforms",
        message: `包含不支持的目标平台标识：${String(rawPlatform ?? "")}。`,
      });
      return issues;
    }
    if (!allowedPlatformSet.has(rawPlatform)) {
      issues.push({
        platform: "global",
        field: "platforms",
        message: `目标平台“${DOMESTIC_PLATFORM_SPECS[rawPlatform].label}”不支持当前内容体裁（${modality}）。`,
      });
      return issues;
    }
    if (seenPlatforms.has(rawPlatform)) {
      issues.push({
        platform: "global",
        field: "platforms",
        message: `目标平台“${DOMESTIC_PLATFORM_SPECS[rawPlatform].label}”重复出现。`,
      });
      return issues;
    }
    seenPlatforms.add(rawPlatform);
  }

  const enabledCount = platformList.filter(item => item.enabled).length;
  if (options.requireAtLeastOneEnabled && enabledCount === 0) {
    issues.push({
      platform: "global",
      field: "platforms",
      message: "请至少勾选一个要推送的目标平台。",
    });
  }

  for (const item of platformList) {
    const spec = getPlatformSpecForModality(item.platform, modality);
    const title = item.title.trim();
    const desc = item.description.trim();
    const titleLen = countChars(title);
    const descLen = countChars(desc);

    // 基础类型/结构安全对所有平台条目生效；平台业务上限与必填规则仅对 enabled 平台强制校验。
    if (modality !== "video" && item.posterAtMs !== null) {
      issues.push({
        platform: item.platform,
        field: "posterAtMs",
        message: `${spec.label}当前体裁不支持设置视频封面关键帧时刻。`,
      });
    } else if (item.posterAtMs !== null && (!Number.isSafeInteger(item.posterAtMs) || item.posterAtMs < 0)) {
      issues.push({ platform: item.platform, field: "posterAtMs", message: `${spec.label}封面时刻无效。` });
    }
    if (item.platform !== "bilibili" && item.bilibiliTid !== null) {
      issues.push({
        platform: item.platform,
        field: "bilibiliTid",
        message: `${spec.label}不支持设置 B站分区 ID。`,
      });
    }

    let indicesStructurallyValid = true;
    if (item.selectedImageIndices !== undefined) {
      if (modality !== "image_set") {
        indicesStructurallyValid = false;
        issues.push({
          platform: item.platform,
          field: "selectedImageIndices",
          message: `${spec.label}当前体裁不支持勾选套图卡片序号。`,
        });
      } else if (!Array.isArray(item.selectedImageIndices) || item.selectedImageIndices.length === 0) {
        indicesStructurallyValid = false;
        issues.push({
          platform: item.platform,
          field: "selectedImageIndices",
          message: `${spec.label}勾选的图片序号列表不能为空。`,
        });
      } else {
        const seenIdx = new Set<number>();
        for (const idx of item.selectedImageIndices) {
          if (!Number.isSafeInteger(idx) || idx < 0 || idx > 34) {
            indicesStructurallyValid = false;
            issues.push({
              platform: item.platform,
              field: "selectedImageIndices",
              message: `${spec.label}包含无效的图片序号：${String(idx)}。`,
            });
            break;
          }
          if (seenIdx.has(idx)) {
            indicesStructurallyValid = false;
            issues.push({
              platform: item.platform,
              field: "selectedImageIndices",
              message: `${spec.label}勾选的图片序号第 ${idx + 1} 张重复出现。`,
            });
            break;
          }
          if (typeof options.imageCount === "number" && idx >= options.imageCount) {
            indicesStructurallyValid = false;
            issues.push({
              platform: item.platform,
              field: "selectedImageIndices",
              message: `${spec.label}勾选的第 ${idx + 1} 张图片超出当前套图总张数（共 ${options.imageCount} 张）。`,
            });
            break;
          }
          seenIdx.add(idx);
        }
      }
    }

    let alternateTitlesStructurallyValid = true;
    if (item.alternateTitles !== undefined) {
      if (!Array.isArray(item.alternateTitles)) {
        alternateTitlesStructurallyValid = false;
        issues.push({
          platform: item.platform,
          field: "alternateTitles",
          message: `${spec.label}候选标题列表格式无效。`,
        });
      } else if (item.alternateTitles.length > 0 && (spec.maxAlternateTitles ?? 0) <= 0) {
        alternateTitlesStructurallyValid = false;
        issues.push({
          platform: item.platform,
          field: "alternateTitles",
          message: `${spec.label}当前体裁不支持配置多候选标题。`,
        });
      } else {
        for (let idx = 0; idx < item.alternateTitles.length; idx++) {
          const rawAlt = item.alternateTitles[idx];
          if (typeof rawAlt !== "string" || /[\r\n]/.test(rawAlt)) {
            alternateTitlesStructurallyValid = false;
            issues.push({
              platform: item.platform,
              field: "alternateTitles",
              message: `${spec.label}第 ${idx + 1} 个候选标题格式无效（不能包含换行符）。`,
            });
            break;
          }
        }
      }
    }

    if (!item.enabled) continue;

    if (
      (modality === "video" || modality === "podcast_episode" || modality === "music_release")
      && typeof spec.maxVideoSizeBytes === "number"
      && typeof options.sizeBytes === "number"
      && Number.isFinite(options.sizeBytes)
      && options.sizeBytes > spec.maxVideoSizeBytes
    ) {
      const mediaNoun = modality === "video" ? "视频" : "音频";
      const limitLabel =
        spec.maxVideoSizeBytes >= 1024 * 1024 * 1024
          ? formatGiBLimit(spec.maxVideoSizeBytes)
          : `${Math.round(spec.maxVideoSizeBytes / (1024 * 1024))} MiB`;
      const actualLabel =
        spec.maxVideoSizeBytes >= 1024 * 1024 * 1024
          ? `${(options.sizeBytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`
          : `${(options.sizeBytes / (1024 * 1024)).toFixed(1)} MiB`;
      issues.push({
        platform: item.platform,
        field: "videoSize",
        message: `${spec.label}${mediaNoun}体积不能超过 ${limitLabel}（当前 ${actualLabel}）。`,
      });
    }

    if (
      (modality === "video" || modality === "podcast_episode" || modality === "music_release")
      && typeof spec.maxDurationMs === "number"
      && typeof options.durationMs === "number"
      && Number.isFinite(options.durationMs)
      && options.durationMs > spec.maxDurationMs
    ) {
      const mediaNoun = modality === "video" ? "视频" : "音频";
      const maxMin = Math.round(spec.maxDurationMs / 60_000);
      const actualMin = (options.durationMs / 60_000).toFixed(1);
      issues.push({
        platform: item.platform,
        field: "videoDuration",
        message: `${spec.label}${mediaNoun}时长不能超过 ${maxMin} 分钟（当前 ${actualMin} 分钟）。`,
      });
    }

    if (modality === "video" && item.posterAtMs !== null && Number.isSafeInteger(item.posterAtMs) && item.posterAtMs >= 0) {
      if (options.durationMs === undefined || options.durationMs === null || options.durationMs <= 0) {
        issues.push({
          platform: item.platform,
          field: "posterAtMs",
          message: `${spec.label}当前成片无可用时长信息，仅支持使用默认首帧封面。`,
        });
      } else if (item.posterAtMs >= options.durationMs) {
        issues.push({
          platform: item.platform,
          field: "posterAtMs",
          message: `${spec.label}封面关键帧时刻超出成片时长。`,
        });
      }
    }

    if (modality === "image_set" && indicesStructurallyValid) {
      const minImages = spec.minImages ?? 1;
      const maxImages = spec.maxImages ?? 35;
      const hasTotalCount = typeof options.imageCount === "number" && Number.isSafeInteger(options.imageCount);

      if (hasTotalCount && options.imageCount! < minImages) {
        issues.push({
          platform: item.platform,
          field: "selectedImageIndices",
          message: `${spec.label}至少需要 ${minImages} 张图片（当前套图共 ${options.imageCount!} 张）。`,
        });
      } else if (item.selectedImageIndices !== undefined) {
        const selectedCount = item.selectedImageIndices.length;
        if (selectedCount < minImages) {
          issues.push({
            platform: item.platform,
            field: "selectedImageIndices",
            message: `${spec.label}至少需勾选 ${minImages} 张保留卡片（当前已选 ${selectedCount} 张）。`,
          });
        } else if (selectedCount > maxImages) {
          issues.push({
            platform: item.platform,
            field: "selectedImageIndices",
            message: `${spec.label}最多支持 ${maxImages} 张图片（当前已选 ${selectedCount} 张），请取消多余卡片勾选。`,
          });
        }
      } else if (hasTotalCount && options.imageCount! > maxImages) {
        issues.push({
          platform: item.platform,
          field: "selectedImageIndices",
          message: `${spec.label}最多支持 ${maxImages} 张图片（当前套图共 ${options.imageCount!} 张），请勾选要保留的 ${maxImages} 张以内卡片（不会静默截断）。`,
        });
      }

      if (spec.requiresPerImageCaption) {
        let activeIndices: readonly number[] | null = null;
        if (item.selectedImageIndices !== undefined) {
          const cnt = item.selectedImageIndices.length;
          if (cnt >= minImages && cnt <= maxImages) {
            activeIndices = item.selectedImageIndices;
          }
        } else if (hasTotalCount && options.imageCount! >= minImages && options.imageCount! <= maxImages) {
          activeIndices = Array.from({ length: options.imageCount! }, (_, idx) => idx);
        } else if (!hasTotalCount && item.imageCaptions !== undefined) {
          activeIndices = Array.from({ length: item.imageCaptions.length }, (_, idx) => idx);
        }

        if (
          activeIndices
          && (hasTotalCount || options.imageCaptions !== undefined || item.imageCaptions !== undefined)
        ) {
          for (const idx of activeIndices) {
            const overrideCap = item.imageCaptions?.[idx];
            const baseCap = options.imageCaptions?.[idx];
            const rawCaption = overrideCap !== undefined ? overrideCap : (baseCap ?? "");
            const capLen = countChars(rawCaption.trim());
            if (capLen < 5 || capLen > 200) {
              issues.push({
                platform: item.platform,
                field: "imageCaptions",
                message: `${spec.label}组图要求每张入选图片填写 5–200 字图注（第 ${idx + 1} 张当前 ${capLen} 字）。`,
              });
              break;
            }
          }
        }
      }
    }

    if (modality === "article") {
      if (
        typeof spec.maxBodyChars === "number"
        && typeof options.articleCharCount === "number"
        && Number.isFinite(options.articleCharCount)
        && options.articleCharCount > spec.maxBodyChars
      ) {
        issues.push({
          platform: item.platform,
          field: "articleBodyLength",
          message: `${spec.label}正文最多 ${spec.maxBodyChars} 个字（当前 ${options.articleCharCount} 字）。`,
        });
      }
      if (
        typeof spec.maxImages === "number"
        && typeof options.imageCount === "number"
        && Number.isFinite(options.imageCount)
        && options.imageCount > spec.maxImages
      ) {
        issues.push({
          platform: item.platform,
          field: "articleImages",
          message: `${spec.label}长文配图最多支持 ${spec.maxImages} 张（当前 ${options.imageCount} 张）。`,
        });
      }
    }

    if (
      alternateTitlesStructurallyValid
      && item.alternateTitles !== undefined
      && item.alternateTitles.length > 0
    ) {
      const maxAlt = spec.maxAlternateTitles ?? 0;
      if (item.alternateTitles.length > maxAlt) {
        issues.push({
          platform: item.platform,
          field: "alternateTitles",
          message: `${spec.label}最多支持 ${maxAlt} 个候选标题（当前 ${item.alternateTitles.length} 个）。`,
        });
      } else {
        const minAltChars = Math.max(1, spec.titleMinChars);
        const seenAltTitles = new Set<string>();
        for (let idx = 0; idx < item.alternateTitles.length; idx++) {
          const alt = item.alternateTitles[idx]!.trim();
          const altLen = countChars(alt);
          if (altLen < minAltChars || altLen > spec.titleMaxChars) {
            issues.push({
              platform: item.platform,
              field: "alternateTitles",
              message:
                minAltChars > 1
                  ? `${spec.label}第 ${idx + 1} 个候选标题需为 ${minAltChars}–${spec.titleMaxChars} 个字（当前 ${altLen} 字）。`
                  : `${spec.label}第 ${idx + 1} 个候选标题需为 1–${spec.titleMaxChars} 个字（当前 ${altLen} 字）。`,
            });
            break;
          }
          if (titleLen > 0 && alt === title) {
            issues.push({
              platform: item.platform,
              field: "alternateTitles",
              message: `${spec.label}第 ${idx + 1} 个候选标题不能与主标题重复。`,
            });
            break;
          }
          if (seenAltTitles.has(alt)) {
            issues.push({
              platform: item.platform,
              field: "alternateTitles",
              message: `${spec.label}第 ${idx + 1} 个候选标题与其他候选标题重复。`,
            });
            break;
          }
          seenAltTitles.add(alt);
        }
      }
    }

    if (titleLen > spec.titleMaxChars) {
      issues.push({
        platform: item.platform,
        field: "title",
        message: `${spec.label}标题最多 ${spec.titleMaxChars} 个字（当前 ${titleLen} 字）。`,
      });
    }
    if (descLen > spec.descriptionMaxChars) {
      issues.push({
        platform: item.platform,
        field: "description",
        message: `${spec.label}描述最多 ${spec.descriptionMaxChars} 个字（当前 ${descLen} 字）。`,
      });
    }
    const minDesc = spec.descriptionMinChars ?? 0;
    if (minDesc > 0 && descLen < minDesc) {
      issues.push({
        platform: item.platform,
        field: "description",
        message:
          minDesc > 1
            ? `${spec.label}正文描述需为 ${minDesc}–${spec.descriptionMaxChars} 个字（当前 ${descLen} 字）。`
            : `${spec.label}正文描述不能为空。`,
      });
    }
    if (item.tags.length > spec.maxTags) {
      issues.push({
        platform: item.platform,
        field: "tags",
        message:
          spec.maxTags === 0
            ? `${spec.label}不支持设置话题标签（当前 ${item.tags.length} 个）。`
            : `${spec.label}最多支持 ${spec.maxTags} 个话题标签（当前 ${item.tags.length} 个）。`,
      });
    }
    for (const tag of item.tags) {
      if (!isValidTopicTag(tag, spec.tagMaxChars)) {
        issues.push({
          platform: item.platform,
          field: "tags",
          message: `${spec.label}标签“${tag}”无效（无需输入 # 号、不能含首尾空白或换行，单标签 1–${spec.tagMaxChars} 字且不超过 ${TOPIC_TAG_MAX_UTF16_LENGTH} 个 UTF-16 字符）。`,
        });
        break;
      }
    }

    if (item.platform === "bilibili" && item.bilibiliTid !== null && !isAllowedBilibiliTid(item.bilibiliTid)) {
      issues.push({
        platform: "bilibili",
        field: "bilibiliTid",
        message: `B站分区 ID ${item.bilibiliTid} 不在已核验的可投稿叶子分区列表中，请重新选择分区。`,
      });
    }

    if (item.platform === "weixin_channels" && modality === "image_set") {
      if (titleLen === 0 && descLen === 0) {
        issues.push({
          platform: "weixin_channels",
          field: "description",
          message: "微信视频号图文短标题与正文描述至少需填写一项。",
        });
      } else if (titleLen > 0 && titleLen < 6) {
        issues.push({
          platform: "weixin_channels",
          field: "title",
          message: `微信视频号短标题需为 6–16 个字（当前 ${titleLen} 字），或留空合入描述。`,
        });
      } else if (titleLen >= 6 && !WEIXIN_CHANNELS_TITLE_PATTERN.test(title)) {
        issues.push({
          platform: "weixin_channels",
          field: "title",
          message: "微信视频号短标题包含不支持的标点符号（建议改用空格或书名号《》）。",
        });
      }
    } else if (titleLen < spec.titleMinChars) {
      const titleFieldLabel = item.platform === "weixin_channels" ? `${spec.label}短标题` : `${spec.label}标题`;
      issues.push({
        platform: item.platform,
        field: "title",
        message:
          spec.titleMinChars > 1
            ? `${titleFieldLabel}需为 ${spec.titleMinChars}–${spec.titleMaxChars} 个字（当前 ${titleLen} 字）。`
            : `${titleFieldLabel}不能为空。`,
      });
    } else if (item.platform === "weixin_channels" && titleLen > 0 && !WEIXIN_CHANNELS_TITLE_PATTERN.test(title)) {
      issues.push({
        platform: "weixin_channels",
        field: "title",
        message: "微信视频号短标题包含不支持的标点符号（建议改用空格或书名号《》）。",
      });
    }

    if ((item.platform === "kuaishou" || (item.platform === "weibo" && modality === "video")) && titleLen === 0 && descLen === 0) {
      issues.push({
        platform: item.platform,
        field: "description",
        message: `${spec.label}标题与作品描述至少需填写一项。`,
      });
    }

    if (item.tags.length < spec.minTags) {
      issues.push({
        platform: item.platform,
        field: "tags",
        message: `${spec.label}至少需要 ${spec.minTags} 个标签。`,
      });
    }

    if (modality === "video" && item.platform === "bilibili" && item.bilibiliTid === null) {
      issues.push({
        platform: "bilibili",
        field: "bilibiliTid",
        message: "启用 B站分发时请选择投稿分区。",
      });
    }
  }

  return issues;
}

// —— Frame 工作台 <-> 浏览器扩展 window.postMessage 桥接协议 ——

export const FRAME_CN_PUBLISHER_CHANNEL = "frame-cn-publisher" as const;
export const FRAME_CN_PUBLISHER_VERSION = "1.0.0" as const;

export interface FramePublisherBridgeTarget {
  platform: DomesticVideoPlatform;
  channel?: SocialPublishChannel;
  creatorUploadUrl: string;
  title: string;
  alternateTitles?: string[];
  description: string;
  tags: string[];
  declareOriginal: boolean;
  bilibiliTid: number | null;
  posterUrl: string;
  customPoster?: boolean;
  articleMarkdown?: string | null;
  articleRich?: SocialPublishArticleRichPayload;
  doubleHashTag?: boolean;
  targetAssetKeys?: string[];
  musicMetadata?: SocialPublishMusicMetadata;
}

export interface FramePublisherBridgeDispatchPayload {
  dispatchId: string;
  modality?: SocialPublishModality;
  mode: SocialPublishMode;
  scheduledPublishAt: string | null;
  videoUrl: string;
  videoFileName: string;
  mimeType: string;
  sizeBytes: number;
  dispatchTicketUrl?: string;
  receiptsTicketUrl?: string;
  assets?: SocialPublishAsset[];
  targets: FramePublisherBridgeTarget[];
}

export type FramePublisherPageToExtensionMessage =
  | {
      channel: typeof FRAME_CN_PUBLISHER_CHANNEL;
      direction: "to-extension";
      type: "PING";
      requestId: string;
    }
  | {
      channel: typeof FRAME_CN_PUBLISHER_CHANNEL;
      direction: "to-extension";
      type: "DISPATCH";
      requestId: string;
      bridgeToken: string;
      payload: FramePublisherBridgeDispatchPayload;
    };

export type FramePublisherExtensionToPageMessage =
  | {
      channel: typeof FRAME_CN_PUBLISHER_CHANNEL;
      direction: "from-extension";
      type: "PONG";
      requestId: string;
      version: string;
      capabilities: readonly string[];
    }
  | {
      channel: typeof FRAME_CN_PUBLISHER_CHANNEL;
      direction: "from-extension";
      type: "DISPATCH_ACK";
      requestId: string;
      bridgeToken: string;
      dispatchId: string;
      ok: boolean;
      error?: string;
    }
  | {
      channel: typeof FRAME_CN_PUBLISHER_CHANNEL;
      direction: "from-extension";
      type: "TARGET_PROGRESS";
      bridgeToken: string;
      dispatchId: string;
      platform: DomesticVideoPlatform;
      status: SocialPublishDispatchTargetStatus;
      note: string | null;
    };
