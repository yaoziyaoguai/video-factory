/**
 * 选镜持久证据、成对帧摘要、授权边界与五要素作用域的统一纯函数模块。
 * 供 work-memory.ts（落库/更新/重读）与 shot-selection.ts（核验/审查）共用，保证口径完全一致。
 */

export interface TimeRangeMs {
  startMs: number;
  endMs: number;
}

export type DirectorShotTimeRangeMs = TimeRangeMs;

export interface NormalizedDecisionWindow {
  startMs?: number;
  endMs?: number;
}

export type DirectorShotUsagePurpose =
  | "shot_selection"
  | "visual_read"
  | "cutaway"
  | "reference"
  | "replenishment"
  | "qc_review"
  | "general";

export type DirectorShotVisualAuthMode = "full" | "ranges" | "points" | "none";

export interface DirectorShotEvidenceFrameEntry {
  timeMs: number;
  frameDigest: string;
  /** 仅在服务端真实发送图像块给模型后记录；历史旧摘要或未发送帧严禁补造。 */
  sentAt?: string;
  role?: string;
  authScope?: string;
}

export interface NormalizedEvidenceFramesResult {
  /** 结构化持久成对帧（仅当输入包含显式 frames 时保留；不替旧摘要凭空补造）。 */
  frames?: DirectorShotEvidenceFrameEntry[];
  /** 向后兼容字段：成对输入时与 frameDigests 严格按同一时点顺序对齐。 */
  sampledTimesMs: number[];
  frameDigests: string[];
  /** 历史旧格式数据是否存在时点与摘要长度不匹配或缺失摘要。 */
  unpairedLegacy: boolean;
}

export const VALID_SHOT_USAGE_PURPOSES = new Set<DirectorShotUsagePurpose>([
  "shot_selection",
  "visual_read",
  "cutaway",
  "reference",
  "replenishment",
  "qc_review",
  "general",
]);

export const VALID_VISUAL_AUTH_MODES = new Set<DirectorShotVisualAuthMode>([
  "full",
  "ranges",
  "points",
  "none",
]);

const trimText = (value: string | undefined | null): string => (value ?? "").trim();

export function isNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export function normalizeShotTimeRange(
  range: { startMs?: unknown; endMs?: unknown } | null | undefined,
): DirectorShotTimeRangeMs | undefined {
  if (!range || !isNonNegInt(range.startMs) || !isNonNegInt(range.endMs) || range.endMs <= range.startMs) {
    return undefined;
  }
  return { startMs: range.startMs, endMs: range.endMs };
}

export function normalizeShotTimeRanges(
  ranges: readonly { startMs?: unknown; endMs?: unknown }[] | null | undefined,
): DirectorShotTimeRangeMs[] | undefined {
  if (!Array.isArray(ranges)) return undefined;
  const valid: DirectorShotTimeRangeMs[] = [];
  for (const r of ranges) {
    const norm = normalizeShotTimeRange(r);
    if (norm) valid.push(norm);
  }
  valid.sort((a, b) => (a.startMs !== b.startMs ? a.startMs - b.startMs : a.endMs - b.endMs));
  const deduped: DirectorShotTimeRangeMs[] = [];
  for (const r of valid) {
    const prev = deduped.at(-1);
    if (prev && prev.startMs === r.startMs && prev.endMs === r.endMs) continue;
    deduped.push(r);
  }
  return deduped;
}

export function normalizeShotTimesMs(times: readonly unknown[] | null | undefined): number[] | undefined {
  if (!Array.isArray(times)) return undefined;
  return [...new Set(times.filter(isNonNegInt))].sort((a, b) => a - b);
}

export function normalizeShotUsage(usage: unknown): DirectorShotUsagePurpose {
  if (typeof usage === "string" && VALID_SHOT_USAGE_PURPOSES.has(usage as DirectorShotUsagePurpose)) {
    return usage as DirectorShotUsagePurpose;
  }
  return "shot_selection";
}

/**
 * 判断一条服务端收据的真实用途是否允许充当选镜（shot_selection）视觉核验收据：
 * - 允许：shot_selection（显式选镜收据）、visual_read（获准 read_artifact 真帧兼容）、以及未写 usage 的历史旧收据；
 * - 禁止：reference / qc_review / cutaway / replenishment / general 绝不得冒充选镜视觉核验收据。
 */
export function isReceiptEligibleForShotSelection(
  receiptUsage: DirectorShotUsagePurpose | undefined,
): boolean {
  return receiptUsage === undefined || receiptUsage === "shot_selection" || receiptUsage === "visual_read";
}

/**
 * 依据服务端真实收据用途派生并限制一条选镜判定的有效 usage（禁止自报越权或冒充）：
 * - reference / qc_review 收据：不可缺省当选镜，仅允许显式声明同用途；
 * - cutaway / replenishment / general 收据：缺省派生为收据自身用途，且仅允许同用途；
 * - shot_selection 收据：缺省派生为 shot_selection，仅允许选镜域用途（shot_selection / cutaway / replenishment）；
 * - visual_read（获准 read_artifact 真帧兼容）或历史旧收据：缺省兼容派生为 shot_selection，禁止冒充 reference / qc_review。
 */
export function resolveDecisionUsageFromReceipt(
  requestedUsage: DirectorShotUsagePurpose | undefined,
  receiptUsage: DirectorShotUsagePurpose | undefined,
): { ok: true; usage: DirectorShotUsagePurpose } | { ok: false; error: string } {
  if (requestedUsage !== undefined && !VALID_SHOT_USAGE_PURPOSES.has(requestedUsage)) {
    return { ok: false, error: `包含不支持的用途：${String(requestedUsage)}。` };
  }
  if (receiptUsage === "reference" || receiptUsage === "qc_review") {
    if (requestedUsage === undefined) {
      return {
        ok: false,
        error: `引用的收据用途为 ${receiptUsage}，不能缺省按选镜（shot_selection）写入判定；如需记录该用途结论请显式声明 usage="${receiptUsage}"。`,
      };
    }
    if (requestedUsage !== receiptUsage) {
      return {
        ok: false,
        error: `引用的收据用途为 ${receiptUsage}，不能越权声明为 usage="${requestedUsage}"。`,
      };
    }
    return { ok: true, usage: receiptUsage };
  }
  if (receiptUsage === "cutaway" || receiptUsage === "replenishment" || receiptUsage === "general") {
    if (requestedUsage !== undefined && requestedUsage !== receiptUsage) {
      return {
        ok: false,
        error: `引用的收据用途为 ${receiptUsage}，不能越权声明为 usage="${requestedUsage}"。`,
      };
    }
    return { ok: true, usage: receiptUsage };
  }
  if (receiptUsage === "shot_selection") {
    const effective = requestedUsage ?? "shot_selection";
    if (effective !== "shot_selection" && effective !== "cutaway" && effective !== "replenishment") {
      return {
        ok: false,
        error: `引用的收据用途为 shot_selection，不能冒充 usage="${effective}"。`,
      };
    }
    return { ok: true, usage: effective };
  }
  // receiptUsage === "visual_read"（获准 read_artifact 真帧兼容）或历史未写 usage 的旧收据
  const effective = requestedUsage ?? "shot_selection";
  if (effective === "qc_review" || effective === "reference") {
    return {
      ok: false,
      error: `引用的收据用途为 ${receiptUsage ?? "visual_read"}，不能冒充 usage="${effective}"。`,
    };
  }
  return { ok: true, usage: effective };
}

/**
 * 规范化选镜决定声明的源窗（半开区间 [startMs, endMs)）：
 * - 仅给 endMs（> 0）时归为 { startMs: 0, endMs }，避免退化为全片；
 * - 同时给 startMs/endMs 且 endMs > startMs 时返回 { startMs, endMs }；
 * - 仅给 startMs（>= 0）时保留 { startMs }（兼容旧版 [startMs, +∞)）。
 */
export function normalizeDecisionWindow(
  window: { startMs?: unknown; endMs?: unknown } | null | undefined,
): NormalizedDecisionWindow {
  if (!window) return {};
  const hasStart = window.startMs !== undefined;
  const hasEnd = window.endMs !== undefined;
  if (hasEnd) {
    const startMs = hasStart ? window.startMs : 0;
    if (isNonNegInt(startMs) && isNonNegInt(window.endMs) && window.endMs > startMs) {
      return { startMs, endMs: window.endMs };
    }
    return {};
  }
  if (hasStart && isNonNegInt(window.startMs)) {
    return { startMs: window.startMs };
  }
  return {};
}

/** 严格校验并正规化选镜决定声明的源窗（半开区间，仅给 endMs 归为 [0, endMs)，兼容仅给 startMs）。 */
export function validateDecisionWindow(
  window: { startMs?: unknown; endMs?: unknown },
): { ok: true; window: NormalizedDecisionWindow } | { ok: false; error: string } {
  if (window.startMs !== undefined && !isNonNegInt(window.startMs)) {
    return { ok: false, error: "startMs 必须是非负整数毫秒。" };
  }
  if (window.endMs !== undefined) {
    const effectiveStart = window.startMs ?? 0;
    if (!isNonNegInt(window.endMs) || window.endMs <= effectiveStart) {
      return { ok: false, error: "endMs 必须是大于 startMs 的整数毫秒。" };
    }
    return { ok: true, window: { startMs: effectiveStart, endMs: window.endMs } };
  }
  if (window.startMs !== undefined) {
    return { ok: true, window: { startMs: window.startMs } };
  }
  return { ok: true, window: {} };
}

export function normalizeReferenceDigests(digests: readonly unknown[] | null | undefined): string[] {
  if (!Array.isArray(digests)) return [];
  return [...new Set(digests.map(x => (typeof x === "string" ? x.trim() : "")).filter(Boolean))].sort();
}

export function normalizeScriptDigest(digest: string | null | undefined): string | null {
  if (digest === null || digest === undefined) return null;
  const trimmed = digest.trim();
  return trimmed ? trimmed : null;
}

/**
 * 规范化证据帧，严格维护 (timeMs, frameDigest) 一一成对关系，绝不独立排序导致错配，也不做 16 帧截断。
 * 对于不含结构化 frames 的历史旧格式数据，仅做诚实成对规范化，绝不补造 frames 或 sentAt。
 */
export function normalizeEvidenceFrames(raw: {
  frames?: readonly Partial<DirectorShotEvidenceFrameEntry>[] | null | undefined;
  sampledTimesMs?: readonly unknown[] | null | undefined;
  frameDigests?: readonly unknown[] | null | undefined;
}): NormalizedEvidenceFramesResult {
  if (Array.isArray(raw.frames)) {
    const validFrames: Array<{ entry: DirectorShotEvidenceFrameEntry; origIdx: number }> = [];
    for (let i = 0; i < raw.frames.length; i++) {
      const f = raw.frames[i];
      if (!f || !isNonNegInt(f.timeMs)) continue;
      const digest = trimText(f.frameDigest);
      if (!digest) continue;
      const sentAt = trimText(f.sentAt);
      const role = trimText(f.role);
      const authScope = trimText(f.authScope);
      validFrames.push({
        origIdx: i,
        entry: {
          timeMs: f.timeMs,
          frameDigest: digest,
          ...(sentAt ? { sentAt } : {}),
          ...(role ? { role } : {}),
          ...(authScope ? { authScope } : {}),
        },
      });
    }
    validFrames.sort((a, b) => (a.entry.timeMs !== b.entry.timeMs ? a.entry.timeMs - b.entry.timeMs : a.origIdx - b.origIdx));
    const deduped: DirectorShotEvidenceFrameEntry[] = [];
    const seenIdxByPair = new Map<string, number>();
    for (const { entry } of validFrames) {
      const pairKey = `${entry.timeMs}\0${entry.frameDigest}`;
      const existingIdx = seenIdxByPair.get(pairKey);
      if (existingIdx !== undefined) {
        const prev = deduped[existingIdx]!;
        if ((!prev.sentAt && entry.sentAt) || (!prev.authScope && entry.authScope)) {
          deduped[existingIdx] = {
            ...prev,
            ...(entry.sentAt ? { sentAt: entry.sentAt } : {}),
            ...(entry.role && !prev.role ? { role: entry.role } : {}),
            ...(entry.authScope ? { authScope: entry.authScope } : {}),
          };
        }
        continue;
      }
      seenIdxByPair.set(pairKey, deduped.length);
      deduped.push(entry);
    }
    return {
      frames: deduped,
      sampledTimesMs: deduped.map(f => f.timeMs),
      frameDigests: deduped.map(f => f.frameDigest),
      unpairedLegacy: false,
    };
  }

  const rawTimes = Array.isArray(raw.sampledTimesMs) ? raw.sampledTimesMs : [];
  const rawDigests = Array.isArray(raw.frameDigests) ? raw.frameDigests : [];
  if (rawTimes.length === 0 && rawDigests.length === 0) {
    return { sampledTimesMs: [], frameDigests: [], unpairedLegacy: false };
  }

  // 当旧字段长度完全相等且每对均合法时，先按原下标配对，再按 timeMs 升序重排并按 (timeMs, frameDigest) 去重。
  if (rawTimes.length === rawDigests.length) {
    const pairs: Array<{ timeMs: number; frameDigest: string; origIdx: number }> = [];
    let allValid = true;
    for (let i = 0; i < rawTimes.length; i++) {
      const t = rawTimes[i];
      const d = typeof rawDigests[i] === "string" ? rawDigests[i].trim() : "";
      if (!isNonNegInt(t) || !d) {
        allValid = false;
        break;
      }
      pairs.push({ timeMs: t, frameDigest: d, origIdx: i });
    }
    if (allValid) {
      pairs.sort((a, b) => (a.timeMs !== b.timeMs ? a.timeMs - b.timeMs : a.origIdx - b.origIdx));
      const deduped: Array<{ timeMs: number; frameDigest: string }> = [];
      const seen = new Set<string>();
      for (const p of pairs) {
        const key = `${p.timeMs}\0${p.frameDigest}`;
        if (seen.has(key)) continue;
        seen.add(key);
        deduped.push({ timeMs: p.timeMs, frameDigest: p.frameDigest });
      }
      return {
        sampledTimesMs: deduped.map(p => p.timeMs),
        frameDigests: deduped.map(p => p.frameDigest),
        unpairedLegacy: false,
      };
    }
  }

  // 长度不一致或包含缺摘要项的损坏/旧格式记录：不强行错配，保持原始合法值并标记 unpairedLegacy。
  return {
    sampledTimesMs: [...new Set(rawTimes.filter(isNonNegInt))].sort((a, b) => a - b),
    frameDigests: rawDigests.map(x => (typeof x === "string" ? x.trim() : "")).filter(Boolean),
    unpairedLegacy: true,
  };
}

/**
 * 判断时刻是否命中用户的「查看授权」边界（读取前校验、收据持久化验证与渲染前授权校验共用同一判断）：
 * - 独立精确点（authorizedTimesMs）精确命中即放行；
 * - 查看授权区间（authorizedRangesMs）与既有看帧契约一致（如「看 1 到 2 秒」含 [1000, 2000] 两端，超 1ms 必拒）；
 * - 注意：此判断仅用于查看授权轴；素材剪辑源窗、选镜判定窗、滑窗与对白归属始终使用半开 isTimeInDeclaredDecisionWindow / sourceWindowsOverlap。
 */
export function isTimeInVisualAuthBounds(
  timeMs: number,
  bounds: {
    authorizedRangesMs?: readonly { startMs?: unknown; endMs?: unknown }[] | null | undefined;
    authorizedTimesMs?: readonly number[] | null | undefined;
  },
): boolean {
  if (!isNonNegInt(timeMs)) return false;
  if (Array.isArray(bounds.authorizedTimesMs) && bounds.authorizedTimesMs.includes(timeMs)) {
    return true;
  }
  if (Array.isArray(bounds.authorizedRangesMs) && bounds.authorizedRangesMs.length > 0) {
    return bounds.authorizedRangesMs.some(r => {
      const norm = normalizeShotTimeRange(r);
      return Boolean(norm && timeMs >= norm.startMs && timeMs <= norm.endMs);
    });
  }
  return false;
}

/**
 * 按实发状态与受限范围/点推导规范化的视觉授权模式：
 * - 有范围（含点+范围并存）统一归 "ranges"（调用方同时保留 authorizedTimesMs）；
 * - 仅点授权或显式空受限数组绝不允许膨胀为 "full"。
 */
export function resolveEffectiveVisualAuthMode(
  visualSent: boolean,
  auth: {
    visualAuthMode?: DirectorShotVisualAuthMode;
    authorizedRangesMs?: readonly { startMs?: unknown; endMs?: unknown }[] | null;
    authorizedTimesMs?: readonly unknown[] | null;
  },
): DirectorShotVisualAuthMode {
  if (!visualSent) return "none";
  const ranges = normalizeShotTimeRanges(auth.authorizedRangesMs);
  const times = normalizeShotTimesMs(auth.authorizedTimesMs);
  if (ranges && ranges.length > 0) return "ranges";
  if (times && times.length > 0) return "points";
  if (Array.isArray(auth.authorizedRangesMs)) return "ranges";
  if (Array.isArray(auth.authorizedTimesMs)) return "points";
  if (auth.visualAuthMode === "ranges" || auth.visualAuthMode === "points") {
    return auth.visualAuthMode;
  }
  return "full";
}

/**
 * 判断一条持久化证据摘要是否具备真实可核视觉帧与完整授权边界。
 * 历史旧摘要（无 frames、无每帧 sentAt、或无 visualAuthMode）返回 false，绝不可假装真帧。
 */
export function hasVerifiablePersistedVisualEvidence(summary: {
  visualSentToModel: boolean;
  visualAuthMode?: DirectorShotVisualAuthMode;
  authorizedRangesMs?: readonly DirectorShotTimeRangeMs[] | null;
  authorizedTimesMs?: readonly number[] | null;
  frames?: readonly DirectorShotEvidenceFrameEntry[];
}): boolean {
  if (!summary.visualSentToModel) return false;
  if (!summary.visualAuthMode || summary.visualAuthMode === "none") return false;
  if (summary.visualAuthMode === "ranges" && (!summary.authorizedRangesMs || summary.authorizedRangesMs.length === 0)) {
    return false;
  }
  if (summary.visualAuthMode === "points" && (!summary.authorizedTimesMs || summary.authorizedTimesMs.length === 0)) {
    return false;
  }
  if (!Array.isArray(summary.frames) || summary.frames.length === 0) return false;
  return summary.frames.some(
    f => isNonNegInt(f.timeMs) && Boolean(f.frameDigest.trim()) && Boolean(f.sentAt?.trim()) && isFrameTimeWithinReceiptAuth(f.timeMs, summary),
  );
}

/** 判断某时刻是否在收据自身持久化的视觉授权边界内（范围半开、支持点+范围并存、仅点/空受限绝不膨胀成全片）。 */
export function isFrameTimeWithinReceiptAuth(
  timeMs: number,
  auth: {
    visualAuthMode?: DirectorShotVisualAuthMode;
    authorizedRangesMs?: readonly DirectorShotTimeRangeMs[] | null;
    authorizedTimesMs?: readonly number[] | null;
  },
): boolean {
  if (!isNonNegInt(timeMs)) return false;
  if (auth.visualAuthMode === "none" || auth.visualAuthMode === undefined) {
    return false;
  }
  const hasRanges = Array.isArray(auth.authorizedRangesMs) && auth.authorizedRangesMs.length > 0;
  const hasPoints = Array.isArray(auth.authorizedTimesMs) && auth.authorizedTimesMs.length > 0;
  if (auth.visualAuthMode === "points") {
    if (!hasPoints) return false;
    return isTimeInVisualAuthBounds(timeMs, {
      authorizedTimesMs: auth.authorizedTimesMs,
      ...(hasRanges ? { authorizedRangesMs: auth.authorizedRangesMs } : {}),
    });
  }
  if (auth.visualAuthMode === "ranges") {
    if (!hasRanges) return false;
    return isTimeInVisualAuthBounds(timeMs, {
      authorizedRangesMs: auth.authorizedRangesMs,
      ...(hasPoints ? { authorizedTimesMs: auth.authorizedTimesMs } : {}),
    });
  }
  // visualAuthMode === "full"：若同时存在受限范围、受限点或显式空受限数组，绝不膨胀成全片！
  if (hasRanges || hasPoints) {
    return isTimeInVisualAuthBounds(timeMs, auth);
  }
  if (Array.isArray(auth.authorizedRangesMs) || Array.isArray(auth.authorizedTimesMs)) {
    return false;
  }
  return true;
}

/** 选镜五要素规范作用域（素材版本、实际源窗、用途、脚本、参考范围）。 */
export interface ShotDecisionScopeFields {
  revisionId?: string | null | undefined;
  blobId?: string | null | undefined;
  digest: string;
  startMs?: number | undefined;
  endMs?: number | undefined;
  usage?: DirectorShotUsagePurpose | undefined;
  scriptDigest?: string | null | undefined;
  referenceDigests?: readonly string[] | undefined;
}

export function buildMediaVersionKey(fields: Pick<ShotDecisionScopeFields, "revisionId" | "blobId" | "digest">): string {
  const rev = trimText(fields.revisionId);
  const blob = trimText(fields.blobId);
  const digest = trimText(fields.digest);
  return `${rev ? `rev:${rev}` : blob ? `blob:${blob}` : "raw"}\0${digest}`;
}

export function buildSourceWindowKey(fields: Pick<ShotDecisionScopeFields, "startMs" | "endMs">): string {
  const win = normalizeDecisionWindow(fields);
  if (win.startMs !== undefined && win.endMs !== undefined) {
    return `win:${win.startMs}-${win.endMs}`;
  }
  if (win.startMs !== undefined) {
    return `start:${win.startMs}`;
  }
  return "full";
}

export function buildDecisionScopeKey(fields: ShotDecisionScopeFields): string {
  const mediaKey = buildMediaVersionKey(fields);
  const winKey = buildSourceWindowKey(fields);
  const usageKey = normalizeShotUsage(fields.usage);
  const scriptKey = fields.scriptDigest === undefined
    ? "<legacy-unset>"
    : (normalizeScriptDigest(fields.scriptDigest) ?? "<none>");
  const refKey = fields.referenceDigests === undefined
    ? "<legacy-unset>"
    : normalizeReferenceDigests(fields.referenceDigests).join(",");
  return JSON.stringify([mediaKey, winKey, usageKey, scriptKey, refKey]);
}

/** 判断两个源窗是否存在时间交集（半开区间；无界 full 视为覆盖全片，仅给 endMs 归为 [0, endMs)，兼容仅 startMs）。 */
export function sourceWindowsOverlap(
  a: Pick<ShotDecisionScopeFields, "startMs" | "endMs">,
  b: DirectorShotTimeRangeMs,
): boolean {
  if (!(b.endMs > b.startMs)) return false;
  const win = normalizeDecisionWindow(a);
  if (win.startMs !== undefined && win.endMs !== undefined) {
    return win.startMs < b.endMs && win.endMs > b.startMs;
  }
  if (win.startMs !== undefined) {
    return b.endMs > win.startMs;
  }
  return true;
}

const NON_DISCLOSED_DIALOGUE_STATUSES = new Set<string>([
  "not_authorized",
  "unavailable",
  "no_speech",
]);

/**
 * 判断一条收据是否具备可核的真实已披露对白时段，且与目标声明源窗存在半开交集：
 * - 必须 transcriptExposed === true 且 dialogueStatus 非未授权/不可用/无语音；
 * - 必须具备显式非空的规范化 transcriptRangesMs（缺失代表历史未知范围、空数组代表无披露对白，均不放行）；
 * - 至少有一个实际披露的对白时段与声明源窗（复用 sourceWindowsOverlap 半开逻辑）存在交集。
 */
export function hasVerifiableTranscriptEvidenceForWindow(
  receipt: {
    transcriptExposed: boolean;
    dialogueStatus?: string | undefined;
    transcriptRangesMs?: readonly DirectorShotTimeRangeMs[] | null | undefined;
  },
  window: Pick<ShotDecisionScopeFields, "startMs" | "endMs">,
): boolean {
  if (!receipt.transcriptExposed) return false;
  if (receipt.dialogueStatus && NON_DISCLOSED_DIALOGUE_STATUSES.has(receipt.dialogueStatus)) {
    return false;
  }
  const ranges = normalizeShotTimeRanges(receipt.transcriptRangesMs);
  if (!ranges || ranges.length === 0) return false;
  return ranges.some(range => sourceWindowsOverlap(window, range));
}

/** 判断一条决定的素材版本标识是否命中当前待审素材。 */
export function decisionMatchesMediaTarget(
  decision: Pick<ShotDecisionScopeFields, "revisionId" | "blobId" | "digest">,
  target: { revisionId?: string | null; blobId?: string | null; blobDigest: string },
): boolean {
  const dRev = trimText(decision.revisionId);
  const tRev = trimText(target.revisionId);
  if (dRev && tRev && dRev !== tRev) {
    return false;
  }
  if (dRev && tRev && dRev === tRev) {
    return decision.digest === target.blobDigest || !decision.digest;
  }
  const dBlob = trimText(decision.blobId);
  const tBlob = trimText(target.blobId);
  if (dBlob && tBlob && dBlob === tBlob) {
    return decision.digest === target.blobDigest;
  }
  return decision.digest === target.blobDigest;
}

/** 判断时刻是否落在决定声明的半开源窗内（仅给 endMs 归为 [0, endMs)，仅给 startMs 为 [startMs, +∞)，未声明放行）。 */
export function isTimeInDeclaredDecisionWindow(
  timeMs: number,
  window: Pick<ShotDecisionScopeFields, "startMs" | "endMs">,
): boolean {
  if (!isNonNegInt(timeMs)) return false;
  const win = normalizeDecisionWindow(window);
  if (win.startMs !== undefined && win.endMs !== undefined) {
    return timeMs >= win.startMs && timeMs < win.endMs;
  }
  if (win.startMs !== undefined) {
    return timeMs >= win.startMs;
  }
  return true;
}

const VISUAL_ISSUE_CODES = new Set<string>([
  "wrong_person",
  "wrong_wardrobe",
  "motion_discontinuity",
  "visual_defect",
]);

export interface DecisionOverrideCheckLike extends ShotDecisionScopeFields {
  verdict: "selected" | "rejected" | "needs_replenishment" | "unverifiable";
  checkedTimesMs: readonly number[];
  issues?: readonly string[] | undefined;
  visualVerified?: boolean | undefined;
  decidedAt?: string | undefined;
}

/** 判断 issues 是否明确声称人物/服装/动作/画面等目视缺陷。 */
export function hasVisualIssueCodes(issues: readonly string[] | undefined): boolean {
  return Boolean(issues?.some(code => VISUAL_ISSUE_CODES.has(code)));
}

/**
 * 判断一条声明已核对画面的裁决是否绑定真实窗内实测帧：
 * 要求 visualVerified === true、checkedTimesMs 非空且全部时刻落在声明半开源窗内。
 */
export function hasVerifiedInWindowVisualFrames(
  d: Pick<DecisionOverrideCheckLike, "checkedTimesMs" | "visualVerified" | "startMs" | "endMs">,
): boolean {
  if (d.visualVerified !== true || d.checkedTimesMs.length === 0) return false;
  return d.checkedTimesMs.every(t => isTimeInDeclaredDecisionWindow(t, d));
}

/** 判断一条淘汰决定是否包含视觉否决证据（仅明确非视觉且无视觉缺陷码的淘汰视作纯文字/对白否决）。 */
export function isVisualRejectionDecision(d: Pick<DecisionOverrideCheckLike, "verdict" | "checkedTimesMs" | "issues" | "visualVerified">): boolean {
  if (d.verdict !== "rejected") return false;
  if (d.visualVerified === true) return true;
  if (hasVisualIssueCodes(d.issues)) return true;
  if (d.visualVerified === false) return false;
  // 历史旧淘汰未写 visualVerified 时，只要有核对时刻或未标注为纯对白问题，保守视作视觉否决以防被文字改判抹掉。
  if (d.checkedTimesMs.length > 0) return true;
  return !(d.issues && d.issues.length > 0 && d.issues.every(code => code === "stale_dialogue"));
}

/** 判断一条 selected 是否具备合法视觉核验证据（含窗内实测时刻）。 */
export function isVisuallyVerifiedSelection(
  d: Pick<DecisionOverrideCheckLike, "verdict" | "checkedTimesMs" | "visualVerified" | "startMs" | "endMs">,
): boolean {
  return d.verdict === "selected" && hasVerifiedInWindowVisualFrames(d);
}

/**
 * 判断一条同范围/同缺口 selected 是否有权覆写先前的 rejected 或解决 needs_replenishment：
 * - 已有视觉否决或补镜缺口，必须经真实视觉帧核验的 selected 才可改判/消警；
 * - 纯文字/对白否决（无视觉否决）允许经合规对白/选镜 selected 改判。
 */
export function canSelectedOverrideDecision(
  selected: Pick<DecisionOverrideCheckLike, "verdict" | "checkedTimesMs" | "visualVerified" | "startMs" | "endMs">,
  prior: Pick<DecisionOverrideCheckLike, "verdict" | "checkedTimesMs" | "issues" | "visualVerified">,
): boolean {
  if (selected.verdict !== "selected") return false;
  if (prior.verdict === "needs_replenishment" || isVisualRejectionDecision(prior)) {
    return isVisuallyVerifiedSelection(selected);
  }
  return true;
}

/**
 * 统一判断同作用域内后发裁决 next（rejected/selected）是否有权取代当前有效裁决 prev：
 * - 已有视觉否决时，仅允许同范围新的视觉否决或经真实画面帧核验的 selected 取代，
 *   绝不允许无帧对白否决、无帧/空时刻 selected、补镜或 unverifiable 降级或抹掉已有视觉否决；
 * - 其余情形（无视觉否决、或纯文字/对白否决后的合规改判）按时序生效。
 */
export function canDecisionOverrideActive(
  next: Pick<DecisionOverrideCheckLike, "verdict" | "checkedTimesMs" | "issues" | "visualVerified" | "startMs" | "endMs">,
  prev: Pick<DecisionOverrideCheckLike, "verdict" | "checkedTimesMs" | "issues" | "visualVerified">,
): boolean {
  if (next.verdict !== "rejected" && next.verdict !== "selected") {
    return false;
  }
  if (isVisualRejectionDecision(prev)) {
    if (next.verdict === "rejected") {
      return isVisualRejectionDecision(next);
    }
    return isVisuallyVerifiedSelection(next);
  }
  if (next.verdict === "selected" && prev.verdict === "rejected") {
    return canSelectedOverrideDecision(next, prev);
  }
  return true;
}

/**
 * 按时序与五要素作用域汇总每个作用域当前有效裁决（供 work-memory merge/replace 保护与 shot-selection 核验/审查共用）。
 * 绝不允许无帧对白否决、无帧/空时刻 selected 或补镜记录抹掉已有视觉否决。
 */
export function resolveActiveDecisionByScope<T extends DecisionOverrideCheckLike>(
  decisions: readonly T[],
): { ordered: Array<{ decision: T; origIdx: number }>; activeByScope: Map<string, { decision: T; order: number }> } {
  const ordered = decisions
    .map((decision, origIdx) => ({ decision, origIdx }))
    .sort((a, b) => {
      const ta = a.decision.decidedAt ?? "";
      const tb = b.decision.decidedAt ?? "";
      if (ta !== tb) return ta.localeCompare(tb);
      return a.origIdx - b.origIdx;
    });
  const activeByScope = new Map<string, { decision: T; order: number }>();
  for (let order = 0; order < ordered.length; order++) {
    const d = ordered[order]!.decision;
    if (d.verdict !== "rejected" && d.verdict !== "selected") continue;
    const scopeKey = buildDecisionScopeKey(d);
    const prev = activeByScope.get(scopeKey);
    if (prev && !canDecisionOverrideActive(d, prev.decision)) {
      continue;
    }
    activeByScope.set(scopeKey, { decision: d, order });
  }
  return { ordered, activeByScope };
}

export interface ShotDecisionRecordLike extends DecisionOverrideCheckLike {
  shotLabel: string;
  lockCut?: boolean | undefined;
}

/**
 * 基于统一的 resolveActiveDecisionByScope 结果，找出所有尚未被更晚的同标签同用途同基线有效真帧 selected 解决的补镜缺口。
 * 供 work-memory replace 保护、validateShotDecisions 与 auditMixedCutSelection 共用。
 */
export function resolveUnresolvedReplenishments<T extends ShotDecisionRecordLike>(
  decisions: readonly T[],
  baselineScope?: { scriptDigest: string | null; referenceDigests: readonly string[] },
): T[] {
  const { ordered, activeByScope } = resolveActiveDecisionByScope(decisions);
  const isSameGapBaseline = (other: T, gap: T): boolean => {
    if (normalizeShotUsage(other.usage) !== normalizeShotUsage(gap.usage)) return false;
    if (baselineScope) {
      return decisionMatchesBaselineScope(other, baselineScope, "select_or_gap");
    }
    return normalizeScriptDigest(other.scriptDigest) === normalizeScriptDigest(gap.scriptDigest)
      && normalizeReferenceDigests(other.referenceDigests).join(",") === normalizeReferenceDigests(gap.referenceDigests).join(",");
  };
  const unresolved: T[] = [];
  for (let gapOrder = 0; gapOrder < ordered.length; gapOrder++) {
    const gap = ordered[gapOrder]!.decision;
    if (gap.verdict !== "needs_replenishment") continue;
    if (baselineScope && !decisionMatchesBaselineScope(gap, baselineScope, "select_or_gap")) continue;
    const resolved = ordered.some((otherEntry, otherOrder) => {
      if (otherOrder <= gapOrder) return false;
      const other = otherEntry.decision;
      if (other.shotLabel !== gap.shotLabel || other.verdict !== "selected") return false;
      if (!isSameGapBaseline(other, gap)) return false;
      if (!canSelectedOverrideDecision(other, gap)) return false;
      return activeByScope.get(buildDecisionScopeKey(other))?.decision.verdict === "selected";
    });
    if (!resolved) {
      unresolved.push(gap);
    }
  }
  return unresolved;
}

/**
 * 统一合并选镜判定（merge/replace 共享唯一权威：完全复用 resolveActiveDecisionByScope 与 resolveUnresolvedReplenishments，
 * 不维护第二份重播规则）：
 * - 每个作用域仅落库唯一当前有效裁决（继承该作用域既有 lockCut），并严格按 resolveActiveDecisionByScope 的全局 order 排列，
 *   彻底避免同时间戳跨标签 ABA 顺序反转及历史视觉否决借尸还魂；
 * - 仅保留未解决的补镜缺口 needs_replenishment（按 (shotLabel, scopeKey) 保留最新一条）；
 * - unverifiable 独立分槽保留（replace 模式仅保留本次新写入）。
 */
function reconcileShotDecisions<T extends ShotDecisionRecordLike, U extends ShotDecisionRecordLike = T>(
  priorDecisions: readonly T[],
  incomingDecisions: readonly U[],
  mode: "merge" | "replace",
): Array<T | U> {
  const combined: Array<T | U> = [...priorDecisions, ...incomingDecisions];
  const priorCount = priorDecisions.length;
  const { ordered, activeByScope } = resolveActiveDecisionByScope(combined);

  const lockedScopes = new Set<string>();
  for (const { decision: d } of ordered) {
    if (d.lockCut === true) {
      lockedScopes.add(buildDecisionScopeKey(d));
    }
  }

  const unresolvedGapSet = new Set(resolveUnresolvedReplenishments(combined));
  const latestGapByKey = new Map<string, { decision: T | U; order: number }>();
  const latestUnverifiableByKey = new Map<string, { decision: T | U; order: number }>();
  for (let order = 0; order < ordered.length; order++) {
    const { decision: d, origIdx } = ordered[order]!;
    if (d.verdict === "needs_replenishment" && unresolvedGapSet.has(d)) {
      latestGapByKey.set(`${d.shotLabel}\0${buildDecisionScopeKey(d)}`, { decision: d, order });
    } else if (d.verdict === "unverifiable") {
      if (mode === "replace" && origIdx < priorCount) continue;
      latestUnverifiableByKey.set(`${d.shotLabel}\0${buildDecisionScopeKey(d)}`, { decision: d, order });
    }
  }

  const kept: Array<{ decision: T | U; order: number }> = [];
  for (const [scopeKey, entry] of activeByScope.entries()) {
    const fromPrior = ordered[entry.order]!.origIdx < priorCount;
    const scopeLocked = lockedScopes.has(scopeKey);
    if (mode === "replace" && fromPrior && entry.decision.verdict !== "rejected" && !scopeLocked) {
      continue;
    }
    const decision: T | U = scopeLocked && !entry.decision.lockCut
      ? { ...entry.decision, lockCut: true }
      : entry.decision;
    kept.push({ decision, order: entry.order });
  }
  for (const entry of latestGapByKey.values()) {
    kept.push(entry);
  }
  for (const entry of latestUnverifiableByKey.values()) {
    kept.push(entry);
  }

  kept.sort((a, b) => a.order - b.order);
  return kept.map(item => item.decision);
}

/** merge 模式合并选镜判定（与 resolveActiveDecisionByScope 共用同一有效判定与时序）。 */
export function mergeShotDecisions<T extends ShotDecisionRecordLike, U extends ShotDecisionRecordLike = T>(
  priorDecisions: readonly T[],
  incomingDecisions: readonly U[],
): Array<T | U> {
  return reconcileShotDecisions(priorDecisions, incomingDecisions, "merge");
}

/** replace 模式合并选镜判定（与 resolveActiveDecisionByScope 共用同一有效判定与时序）。 */
export function replaceShotDecisions<T extends ShotDecisionRecordLike, U extends ShotDecisionRecordLike = T>(
  priorDecisions: readonly T[],
  incomingDecisions: readonly U[],
): Array<T | U> {
  return reconcileShotDecisions(priorDecisions, incomingDecisions, "replace");
}

/** 判断一条决定是否匹配当前作品的脚本与参考图基线范围（旧数据缺字段时：旧淘汰继续生效，旧选用不可跨新基线消警或覆写）。 */
export function decisionMatchesBaselineScope(
  decision: Pick<ShotDecisionScopeFields, "scriptDigest" | "referenceDigests">,
  baseline: { scriptDigest: string | null; referenceDigests: readonly string[] },
  mode: "reject" | "select_or_gap",
): boolean {
  const baseScript = normalizeScriptDigest(baseline.scriptDigest);
  const baseRefsKey = normalizeReferenceDigests(baseline.referenceDigests).join(",");

  if (decision.scriptDigest === undefined) {
    if (mode !== "reject" && baseScript !== null) return false;
  } else if (normalizeScriptDigest(decision.scriptDigest) !== baseScript) {
    return false;
  }

  if (decision.referenceDigests === undefined) {
    if (mode !== "reject" && baseRefsKey.length > 0) return false;
  } else if (normalizeReferenceDigests(decision.referenceDigests).join(",") !== baseRefsKey) {
    return false;
  }

  return true;
}

/** 判断两条证据摘要规范化后是否完全等价（用于 syncShotEvidenceReceipt 幂等去重）。 */
export function canonicalEvidenceReceiptKey(receipt: {
  receiptId: string;
  artifactId: string | null;
  revisionId: string | null;
  blobId: string;
  blobDigest: string;
  mediaKind: "video" | "image";
  sampledTimesMs: readonly number[];
  frameDigests: readonly string[];
  frames?: readonly DirectorShotEvidenceFrameEntry[];
  visualAuthMode?: DirectorShotVisualAuthMode;
  authorizedRangesMs?: readonly DirectorShotTimeRangeMs[];
  authorizedTimesMs?: readonly number[];
  authScope?: string;
  sourceWindowMs?: DirectorShotTimeRangeMs;
  usage?: DirectorShotUsagePurpose;
  visualSentToModel: boolean;
  transcriptExposed: boolean;
  transcriptRangesMs?: readonly DirectorShotTimeRangeMs[];
  dialogueStatus: string;
  referenceDigests: readonly string[];
  scriptDigest: string | null;
}): string {
  return JSON.stringify([
    receipt.receiptId,
    receipt.artifactId ?? "",
    receipt.revisionId ?? "",
    receipt.blobId,
    receipt.blobDigest,
    receipt.mediaKind,
    receipt.sampledTimesMs,
    receipt.frameDigests,
    receipt.frames ?? null,
    receipt.visualAuthMode ?? null,
    receipt.authorizedRangesMs ?? null,
    receipt.authorizedTimesMs ?? null,
    receipt.authScope ?? null,
    receipt.sourceWindowMs ?? null,
    receipt.usage ?? null,
    receipt.visualSentToModel ? 1 : 0,
    receipt.transcriptExposed ? 1 : 0,
    receipt.transcriptRangesMs ?? null,
    receipt.dialogueStatus,
    receipt.referenceDigests,
    receipt.scriptDigest ?? null,
  ]);
}
