import type {
  DomesticVideoPlatform,
  SocialPublishDispatchTargetStatus,
  SocialPublishMode,
  SocialPublishPlatformCopy,
} from "./generated/contracts.js";

export const DOMESTIC_PLATFORM_ORDER: readonly DomesticVideoPlatform[] = [
  "douyin",
  "weixin_channels",
  "xiaohongshu",
  "bilibili",
  "kuaishou",
] as const;

export interface DomesticPlatformSpec {
  readonly platform: DomesticVideoPlatform;
  readonly label: string;
  readonly shortLabel: string;
  readonly creatorUploadUrl: string;
  readonly creatorOrigin: string;
  /** MultiPost 开源扩展对应的视频平台标识，用于可选兼容投递。 */
  readonly multipostPlatformName: string;
  readonly titleMinChars: number;
  readonly titleMaxChars: number;
  readonly descriptionMaxChars: number;
  readonly minTags: number;
  readonly maxTags: number;
  readonly tagMaxChars: number;
  readonly preferredCoverRatio: "9:16" | "3:4" | "16:9";
  readonly helperHint: string;
}

export const DOMESTIC_PLATFORM_SPECS: Record<DomesticVideoPlatform, DomesticPlatformSpec> = {
  douyin: {
    platform: "douyin",
    label: "抖音",
    shortLabel: "抖音",
    creatorUploadUrl: "https://creator.douyin.com/creator-micro/content/upload",
    creatorOrigin: "https://creator.douyin.com",
    multipostPlatformName: "VIDEO_DOUYIN",
    titleMinChars: 1,
    titleMaxChars: 30,
    descriptionMaxChars: 1000,
    minTags: 0,
    maxTags: 5,
    tagMaxChars: 20,
    preferredCoverRatio: "9:16",
    helperHint: "标题 1–30 字，最多 5 个话题标签。",
  },
  weixin_channels: {
    platform: "weixin_channels",
    label: "微信视频号",
    shortLabel: "视频号",
    creatorUploadUrl: "https://channels.weixin.qq.com/platform/post/create",
    creatorOrigin: "https://channels.weixin.qq.com",
    multipostPlatformName: "VIDEO_WEIXINCHANNEL",
    titleMinChars: 6,
    titleMaxChars: 16,
    descriptionMaxChars: 1000,
    minTags: 0,
    maxTags: 5,
    tagMaxChars: 20,
    preferredCoverRatio: "9:16",
    helperHint: "短标题严格 6–16 字（仅支持中英文、数字、空格及书名号/引号/冒号/问号等合规符号），最多 5 个话题。",
  },
  xiaohongshu: {
    platform: "xiaohongshu",
    label: "小红书",
    shortLabel: "小红书",
    creatorUploadUrl: "https://creator.xiaohongshu.com/publish/publish?source=official",
    creatorOrigin: "https://creator.xiaohongshu.com",
    multipostPlatformName: "VIDEO_REDNOTE",
    titleMinChars: 1,
    titleMaxChars: 20,
    descriptionMaxChars: 1000,
    minTags: 0,
    maxTags: 10,
    tagMaxChars: 20,
    preferredCoverRatio: "3:4",
    helperHint: "标题 1–20 字，正文最多 1000 字，最多 10 个标签。",
  },
  bilibili: {
    platform: "bilibili",
    label: "哔哩哔哩",
    shortLabel: "B站",
    creatorUploadUrl: "https://member.bilibili.com/platform/upload/video/frame",
    creatorOrigin: "https://member.bilibili.com",
    multipostPlatformName: "VIDEO_BILIBILI",
    titleMinChars: 1,
    titleMaxChars: 80,
    descriptionMaxChars: 2000,
    minTags: 1,
    maxTags: 10,
    tagMaxChars: 20,
    preferredCoverRatio: "16:9",
    helperHint: "标题 1–80 字，需选分区且至少 1 个标签（最多 10 个），支持时间轴简介。",
  },
  kuaishou: {
    platform: "kuaishou",
    label: "快手",
    shortLabel: "快手",
    creatorUploadUrl: "https://cp.kuaishou.com/article/publish/video",
    creatorOrigin: "https://cp.kuaishou.com",
    multipostPlatformName: "VIDEO_KUAISHOU",
    titleMinChars: 0,
    titleMaxChars: 50,
    descriptionMaxChars: 500,
    minTags: 0,
    maxTags: 4,
    tagMaxChars: 20,
    preferredCoverRatio: "9:16",
    helperHint: "标题最多 50 字、作品描述最多 500 字（两者至少填一项），最多 4 个话题。",
  },
};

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
  { tid: 138, label: "生活 · 搞笑" },
  { tid: 17, label: "游戏 · 单机游戏" },
] as const;

/** 已核验可直接投稿的 B站叶子分区白名单（排除不可投稿主分区如 181）。 */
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
export function trimSocialPublishPlatformCopy(item: SocialPublishPlatformCopy): SocialPublishPlatformCopy {
  const spec = DOMESTIC_PLATFORM_SPECS[item.platform];
  return {
    ...item,
    title: item.title.trim(),
    description: item.description.trim(),
    tags: item.tags.map(tag => sanitizeTopicTag(tag, spec.tagMaxChars)).filter(Boolean),
  };
}

/** 按北京时间（UTC+8，国内五大创作者后台统一基准）将时间戳格式化为 YYYY-MM-DD HH:mm。 */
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
  readonly field: "platforms" | "title" | "description" | "tags" | "bilibiliTid" | "posterAtMs" | "scheduledPublishAt";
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

/**
 * 校验五平台数组顺序、基础结构类型安全，以及已启用（enabled）平台的业务字段规则。
 * 未启用的平台不因字数、标签数或分区限制阻断其他平台的草稿保存或投递。
 * @param requireAtLeastOneEnabled 创建外发投递时为 true，保存草稿时允许暂时全部取消勾选。
 */
export function validateSocialPublishPlatforms(
  platforms: readonly SocialPublishPlatformCopy[],
  options: {
    requireAtLeastOneEnabled: boolean;
    durationMs?: number | null;
  },
): SocialPublishValidationIssue[] {
  const issues: SocialPublishValidationIssue[] = [];
  if (platforms.length !== DOMESTIC_PLATFORM_ORDER.length) {
    issues.push({
      platform: "global",
      field: "platforms",
      message: "国内分发配置必须包含抖音、微信视频号、小红书、B站、快手五个平台。",
    });
    return issues;
  }
  for (let i = 0; i < DOMESTIC_PLATFORM_ORDER.length; i++) {
    if (platforms[i]?.platform !== DOMESTIC_PLATFORM_ORDER[i]) {
      issues.push({
        platform: "global",
        field: "platforms",
        message: `国内平台配置顺序必须固定为：${DOMESTIC_PLATFORM_ORDER.join("、")}。`,
      });
      return issues;
    }
  }

  const enabledCount = platforms.filter(item => item.enabled).length;
  if (options.requireAtLeastOneEnabled && enabledCount === 0) {
    issues.push({
      platform: "global",
      field: "platforms",
      message: "请至少勾选一个要推送的目标平台。",
    });
  }

  for (const item of platforms) {
    const spec = DOMESTIC_PLATFORM_SPECS[item.platform];
    const title = item.title.trim();
    const desc = item.description.trim();
    const titleLen = countChars(title);
    const descLen = countChars(desc);

    // 基础类型/结构安全对所有平台条目生效；平台业务上限与必填规则仅对 enabled 平台强制校验。
    if (item.posterAtMs !== null && (!Number.isSafeInteger(item.posterAtMs) || item.posterAtMs < 0)) {
      issues.push({ platform: item.platform, field: "posterAtMs", message: `${spec.label}封面时刻无效。` });
    }
    if (item.platform !== "bilibili" && item.bilibiliTid !== null) {
      issues.push({
        platform: item.platform,
        field: "bilibiliTid",
        message: `${spec.label}不支持设置 B站分区 ID。`,
      });
    }

    if (!item.enabled) continue;

    if (item.posterAtMs !== null && Number.isSafeInteger(item.posterAtMs) && item.posterAtMs >= 0) {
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
    if (item.tags.length > spec.maxTags) {
      issues.push({
        platform: item.platform,
        field: "tags",
        message: `${spec.label}最多支持 ${spec.maxTags} 个话题标签（当前 ${item.tags.length} 个）。`,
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

    if (titleLen < spec.titleMinChars) {
      issues.push({
        platform: item.platform,
        field: "title",
        message:
          item.platform === "weixin_channels"
            ? `微信视频号短标题需为 6–16 个字（当前 ${titleLen} 字）。`
            : `${spec.label}标题不能为空。`,
      });
    } else if (item.platform === "weixin_channels" && !WEIXIN_CHANNELS_TITLE_PATTERN.test(title)) {
      issues.push({
        platform: "weixin_channels",
        field: "title",
        message: "微信视频号短标题包含不支持的标点符号（建议改用空格或书名号《》）。",
      });
    }

    if (item.platform === "kuaishou" && titleLen === 0 && descLen === 0) {
      issues.push({
        platform: "kuaishou",
        field: "description",
        message: "快手标题与作品描述至少需填写一项。",
      });
    }

    if (item.tags.length < spec.minTags) {
      issues.push({
        platform: item.platform,
        field: "tags",
        message: `${spec.label}至少需要 ${spec.minTags} 个标签。`,
      });
    }

    if (item.platform === "bilibili" && item.bilibiliTid === null) {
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
  creatorUploadUrl: string;
  title: string;
  description: string;
  tags: string[];
  declareOriginal: boolean;
  bilibiliTid: number | null;
  posterUrl: string;
}

export interface FramePublisherBridgeDispatchPayload {
  dispatchId: string;
  mode: SocialPublishMode;
  scheduledPublishAt: string | null;
  videoUrl: string;
  videoFileName: string;
  mimeType: string;
  sizeBytes: number;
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
