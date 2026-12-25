// 前后端共用的「仍待核实」条目语义归一化与去重纯函数（单一真源）。
// 约束：
// 1. 显式提取结构化锚点（镜号、口型段号、起止时段、单点秒数），任意同维锚点非空冲突时严禁合并；
// 2. 多锚点概括句绝不桥接合并独立锚点簇；仅当其每个具体锚点均已被已有簇覆盖且无新事实时忽略该冗余概括句；
// 3. 口型回退按具体原因细分，不同具体原因严禁互吞，仅 generic_fallback 可被同锚点具体回退吸收；
// 4. 规范化子串包含检查前置锚点冲突与数字/小数点词界守卫，防止 5.0s 被 15.0s 或 4.50-18.00s 被 14.50-18.00s 吞没。

export type LipFallbackReason = "multi_face" | "occluded" | "pose" | "uncovered" | "generic_fallback";
export type LipDefectKind = "fallback" | "static_mouth" | "corrupted" | "missing_roi";

export interface UnresolvedAnchors {
  shots: Set<string>;
  lipSegs: Set<string>;
  spans: Array<[number, number]>;
  points: number[];
}

export interface UnresolvedTopicMeta {
  exactKey: string;
  anchors: UnresolvedAnchors;
  hasSpecificAnchor: boolean;
  isMultiAnchor: boolean;
  lipKind: LipDefectKind | null;
  fallbackReasons: Set<LipFallbackReason>;
  generalTopics: Set<string>;
  hasFrameCount: boolean;
  isGenericFinalCheckFail: boolean;
  isConcreteDefect: boolean;
  score: number;
}

const TIME_TOLERANCE_SEC = 0.15;
const DIGIT_RE = /[0-9]/;
const DIGIT_OR_DOT_RE = /[0-9.]/;

export function normalizeUnresolvedItemText(raw: string): string {
  return raw
    .trim()
    .replace(/^[-*•·]\s+/u, "")
    .replace(/\s+/gu, " ")
    .replace(/[。；;]+$/u, "")
    .trim();
}

export function unresolvedExactKey(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[–—~～\-]+/gu, "-")
    .replace(/[\s,，。；;：:、（）()【】[\]「」『』“”"'`·•]+/gu, "");
}

function normalizeIntId(raw: string): string {
  const n = Number(raw);
  return Number.isFinite(n) ? String(n) : raw;
}

function setsEqual<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function spanMatches(a: readonly [number, number], b: readonly [number, number]): boolean {
  return Math.abs(a[0] - b[0]) <= TIME_TOLERANCE_SEC && Math.abs(a[1] - b[1]) <= TIME_TOLERANCE_SEC;
}

function spansEqual(a: readonly [number, number][], b: readonly [number, number][]): boolean {
  return a.every(sa => b.some(sb => spanMatches(sa, sb)))
    && b.every(sb => a.some(sa => spanMatches(sa, sb)));
}

function pointMatches(a: number, b: number): boolean {
  return Math.abs(a - b) <= TIME_TOLERANCE_SEC;
}

function pointsEqual(a: readonly number[], b: readonly number[]): boolean {
  return a.every(pa => b.some(pb => pointMatches(pa, pb)))
    && b.every(pb => a.some(pa => pointMatches(pa, pb)));
}

function dedupeSpans(spans: readonly [number, number][]): Array<[number, number]> {
  const unique: Array<[number, number]> = [];
  for (const span of spans) {
    if (!unique.some(existing => spanMatches(existing, span))) {
      unique.push([span[0], span[1]]);
    }
  }
  return unique;
}

function dedupePoints(points: readonly number[]): number[] {
  const unique: number[] = [];
  for (const point of points) {
    if (!unique.some(existing => pointMatches(existing, point))) {
      unique.push(point);
    }
  }
  return unique;
}

function extractAnchors(normalized: string): UnresolvedAnchors {
  const shots = new Set<string>();
  for (const match of normalized.matchAll(/第\s*(\d+)\s*镜/gu)) {
    if (match[1]) shots.add(normalizeIntId(match[1]));
  }

  const lipSegs = new Set<string>();
  for (const match of normalized.matchAll(/(?:口型段|唇音段|对口型段|嘴部段)\s*#?\s*(\d+)/giu)) {
    if (match[1]) lipSegs.add(normalizeIntId(match[1]));
  }

  const rawSpans: Array<[number, number]> = [];
  const spanRegex = /(\d+(?:\.\d+)?)\s*(?:s|秒)?\s*(?:[–—~～\-]|至|到)\s*(\d+(?:\.\d+)?)\s*(?:s|秒)(?![a-z0-9_])/giu;
  for (const match of normalized.matchAll(spanRegex)) {
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (Number.isFinite(start) && Number.isFinite(end)) {
      rawSpans.push([start, end]);
    }
  }
  const spans = dedupeSpans(rawSpans);

  // 在按 UTF-16 等长剥离时间区间后的副本中提取单点秒数（如 5.0s / 15.0s / 5秒），避免 Emoji 等辅助平面前缀导致掩码偏移漏出区间端点。
  const withoutSpans = normalized.replace(spanRegex, matched => " ".repeat(matched.length));
  const rawPoints: number[] = [];
  const pointRegex = /(?<![\d.])(\d+(?:\.\d+)?)\s*(?:s|秒)(?![a-z0-9_])/giu;
  for (const match of withoutSpans.matchAll(pointRegex)) {
    const value = Number(match[1]);
    if (Number.isFinite(value)) rawPoints.push(value);
  }
  const points = dedupePoints(rawPoints);

  return { shots, lipSegs, spans, points };
}

function hasAnchorConflict(a: UnresolvedAnchors, b: UnresolvedAnchors): boolean {
  if (a.shots.size > 0 && b.shots.size > 0 && !setsEqual(a.shots, b.shots)) return true;
  if (a.lipSegs.size > 0 && b.lipSegs.size > 0 && !setsEqual(a.lipSegs, b.lipSegs)) return true;
  if (a.spans.length > 0 && b.spans.length > 0 && !spansEqual(a.spans, b.spans)) return true;
  if (a.points.length > 0 && b.points.length > 0 && !pointsEqual(a.points, b.points)) return true;
  // 若一方仅有单点秒数而另一方仅有起止时段，且单点明显落在全部时段之外，视为锚点冲突。
  if (a.points.length > 0 && a.spans.length === 0 && b.spans.length > 0 && b.points.length === 0) {
    if (a.points.some(p => !b.spans.some(([s, e]) => p >= s - TIME_TOLERANCE_SEC && p <= e + TIME_TOLERANCE_SEC))) {
      return true;
    }
  }
  if (b.points.length > 0 && b.spans.length === 0 && a.spans.length > 0 && a.points.length === 0) {
    if (b.points.some(p => !a.spans.some(([s, e]) => p >= s - TIME_TOLERANCE_SEC && p <= e + TIME_TOLERANCE_SEC))) {
      return true;
    }
  }
  return false;
}

function sharesAtLeastOneAnchor(a: UnresolvedAnchors, b: UnresolvedAnchors): boolean {
  for (const shot of a.shots) {
    if (b.shots.has(shot)) return true;
  }
  for (const seg of a.lipSegs) {
    if (b.lipSegs.has(seg)) return true;
  }
  if (a.spans.some(sa => b.spans.some(sb => spanMatches(sa, sb)))) return true;
  if (a.points.some(pa => b.points.some(pb => pointMatches(pa, pb)))) return true;
  return false;
}

function isGenericFallbackOnly(reasons: ReadonlySet<LipFallbackReason>): boolean {
  return reasons.size === 1 && reasons.has("generic_fallback");
}

function hasConcreteFallbackReason(reasons: ReadonlySet<LipFallbackReason>): boolean {
  for (const reason of reasons) {
    if (reason !== "generic_fallback") return true;
  }
  return false;
}

function hasLipConflict(
  a: Pick<UnresolvedTopicMeta, "lipKind" | "fallbackReasons">,
  b: Pick<UnresolvedTopicMeta, "lipKind" | "fallbackReasons">,
): boolean {
  if (a.lipKind && b.lipKind) {
    if (a.lipKind !== b.lipKind) return true;
    if (a.lipKind === "fallback") {
      const aGeneric = isGenericFallbackOnly(a.fallbackReasons);
      const bGeneric = isGenericFallbackOnly(b.fallbackReasons);
      if (!aGeneric && !bGeneric && !setsEqual(a.fallbackReasons, b.fallbackReasons)) {
        return true;
      }
    }
  }
  return false;
}

function hasDigitBoundarySubstringMatch(longer: string, shorter: string): boolean {
  if (shorter.length < 8 || shorter.length > longer.length) return false;
  const startsWithDigit = DIGIT_RE.test(shorter[0]!);
  const endsWithDigit = DIGIT_RE.test(shorter[shorter.length - 1]!);
  let fromIndex = 0;
  while (fromIndex <= longer.length - shorter.length) {
    const idx = longer.indexOf(shorter, fromIndex);
    if (idx === -1) return false;
    const prevChar = idx > 0 ? longer[idx - 1]! : "";
    const nextChar = idx + shorter.length < longer.length ? longer[idx + shorter.length]! : "";
    const leftOk = !startsWithDigit || !DIGIT_OR_DOT_RE.test(prevChar);
    const rightOk = !endsWithDigit || !DIGIT_OR_DOT_RE.test(nextChar);
    if (leftOk && rightOk) return true;
    fromIndex = idx + 1;
  }
  return false;
}

export function extractUnresolvedTopicMeta(text: string): UnresolvedTopicMeta {
  const normalized = text.normalize("NFKC");
  const exactKey = unresolvedExactKey(normalized);
  const anchors = extractAnchors(normalized);
  const hasFrameCount = /\d+\s*帧/u.test(normalized);
  const hasSpecificAnchor =
    anchors.shots.size > 0
    || anchors.lipSegs.size > 0
    || anchors.spans.length > 0
    || anchors.points.length > 0;
  const isMultiAnchor =
    anchors.shots.size >= 2
    || anchors.lipSegs.size >= 2
    || anchors.spans.length >= 2
    || anchors.points.length >= 2;

  let lipKind: LipDefectKind | null = null;
  const fallbackReasons = new Set<LipFallbackReason>();
  const generalTopics = new Set<string>();

  // 1) 口型/唇音相关条目：细分回退子类型，不同具体原因严禁互吞。
  const mentionsLip = /(?:口型|唇音|嘴部|mouthroi|lip[\s_-]?sync)/iu.test(normalized);
  if (mentionsLip) {
    if (/(?:多人同框|多人脸|多张脸|multi[\s_-]?face)/iu.test(normalized)) {
      fallbackReasons.add("multi_face");
    }
    if (/(?:遮挡|被挡|挡住|occlud)/iu.test(normalized)) {
      fallbackReasons.add("occluded");
    }
    if (/(?:侧脸|转头|姿态|大角度|低头|仰头|背影|pose)/iu.test(normalized)) {
      fallbackReasons.add("pose");
    }
    if (/(?:未覆盖|缺失|无口型|未生成口型|尾段未|uncovered)/iu.test(normalized)) {
      fallbackReasons.add("uncovered");
    }

    if (fallbackReasons.size > 0) {
      lipKind = "fallback";
    } else if (/(?:静止|静态嘴部|未真实对口型)/iu.test(normalized)) {
      lipKind = "static_mouth";
    } else if (/(?:花屏|色块|损坏)/iu.test(normalized)) {
      lipKind = "corrupted";
    } else if (/(?:mouthroi|坐标).*(?:缺|未|无效)/iu.test(normalized)) {
      lipKind = "missing_roi";
    } else if (/(?:保护|回退|fallback|部分帧|跳回原帧)/iu.test(normalized)) {
      lipKind = "fallback";
      fallbackReasons.add("generic_fallback");
    } else if (
      !hasSpecificAnchor
      && /(?:未认证唇音|尚未.*认证唇音|未.*视觉.*认证唇音|仅完成.*活跃度信号)/iu.test(normalized)
    ) {
      generalTopics.add("topic:lip_sync_unaudited");
    }
  }

  // 2) 未直接听审音频 / 多音字 / 音素读音说明（仅合并通用披露，不合并带具体锚点的音轨缺陷）。
  if (
    !hasSpecificAnchor
    && (
      /(?:未|无法|没|不).{0,12}(?:听审|听取|人耳|试听|核听).{0,16}(?:音频|波形|声音|读音|发音|多音字|音素|口播)/iu.test(normalized)
      || /(?:未直接听审|未做音素认证|不承诺音素认证|未核听多音字|未听审.*音频)/iu.test(normalized)
    )
  ) {
    generalTopics.add("topic:audio_unaudited");
  }

  // 3) 通用视觉身份/错人未核披露（不合并带具体锚点的画面问题）。
  if (
    !hasSpecificAnchor
    && /(?:未获.*看帧授权|仅本地处理.*未.*外发视频帧|禁止向模型外发画面).{0,24}(?:未.*视觉核对|错人|画面语义)/iu.test(normalized)
  ) {
    generalTopics.add("topic:visual_identity_unaudited");
  }

  // 4) 通用“未取得该版画面接收证据”。
  if (exactKey === unresolvedExactKey("本轮未取得该版画面接收证据")) {
    generalTopics.add("topic:missing_frame_receipt");
  }

  const isGenericFinalCheckFail = exactKey === unresolvedExactKey("本机终剪检查未通过");
  const isConcreteDefect = !isGenericFinalCheckFail && (
    hasSpecificAnchor
    || /(?:阻断|黑屏|静音|爆音|花屏|色块|截断|不同步|错位|回退|超界|溢出|穿帮|缺失)/iu.test(normalized)
  );

  // 信息丰富度打分：具体回退原因权重高于泛指回退，确保同锚点合并时优先保留信息更完整的一条。
  const anchorRichness =
    anchors.spans.length
    + anchors.lipSegs.size
    + anchors.shots.size
    + anchors.points.length
    + (hasFrameCount ? 1 : 0);
  const concreteReasonBonus = hasConcreteFallbackReason(fallbackReasons) ? 40 : 0;
  const score = anchorRichness * 30 + concreteReasonBonus + normalized.length;

  return {
    exactKey,
    anchors,
    hasSpecificAnchor,
    isMultiAnchor,
    lipKind,
    fallbackReasons,
    generalTopics,
    hasFrameCount,
    isGenericFinalCheckFail,
    isConcreteDefect,
    score,
  };
}

interface UnresolvedCluster {
  text: string;
  meta: UnresolvedTopicMeta;
  anchors: UnresolvedAnchors;
  lipKind: LipDefectKind | null;
  fallbackReasons: Set<LipFallbackReason>;
  generalTopics: Set<string>;
  hasFrameCount: boolean;
}

function cloneAnchors(anchors: UnresolvedAnchors): UnresolvedAnchors {
  return {
    shots: new Set(anchors.shots),
    lipSegs: new Set(anchors.lipSegs),
    spans: anchors.spans.map(([s, e]) => [s, e] as [number, number]),
    points: [...anchors.points],
  };
}

function mergeAnchorsInto(target: UnresolvedAnchors, source: UnresolvedAnchors): void {
  for (const shot of source.shots) target.shots.add(shot);
  for (const seg of source.lipSegs) target.lipSegs.add(seg);
  for (const span of source.spans) {
    if (!target.spans.some(existing => spanMatches(existing, span))) {
      target.spans.push([span[0], span[1]]);
    }
  }
  for (const point of source.points) {
    if (!target.points.some(existing => pointMatches(existing, point))) {
      target.points.push(point);
    }
  }
}

function mergeFallbackReasonsInto(
  target: Set<LipFallbackReason>,
  source: ReadonlySet<LipFallbackReason>,
): void {
  if (hasConcreteFallbackReason(source)) {
    target.delete("generic_fallback");
    for (const reason of source) {
      if (reason !== "generic_fallback") target.add(reason);
    }
  } else if (target.size === 0 && source.has("generic_fallback")) {
    target.add("generic_fallback");
  }
}

function createCluster(text: string, meta: UnresolvedTopicMeta): UnresolvedCluster {
  return {
    text,
    meta,
    anchors: cloneAnchors(meta.anchors),
    lipKind: meta.lipKind,
    fallbackReasons: new Set(meta.fallbackReasons),
    generalTopics: new Set(meta.generalTopics),
    hasFrameCount: meta.hasFrameCount,
  };
}

function canMergeItemWithCluster(meta: UnresolvedTopicMeta, cluster: UnresolvedCluster): boolean {
  if (meta.exactKey === cluster.meta.exactKey) return true;
  if (hasAnchorConflict(meta.anchors, cluster.anchors)) return false;
  if (hasLipConflict(meta, cluster)) return false;

  // 多锚点概括句绝不直接并入单锚点簇，防止将不同独立锚点桥接合并。
  if (meta.isMultiAnchor || cluster.meta.isMultiAnchor) return false;

  // 1) 锚点一致且同属口型缺陷（且已通过具体回退子类型冲突检查）
  if (
    meta.lipKind
    && cluster.lipKind === meta.lipKind
    && meta.hasSpecificAnchor
    && sharesAtLeastOneAnchor(meta.anchors, cluster.anchors)
  ) {
    return true;
  }

  // 2) 同属通用披露主题（无具体锚点）
  for (const topic of meta.generalTopics) {
    if (cluster.generalTopics.has(topic)) return true;
  }

  // 3) 规范化子串包含关系（已前置锚点互斥与口型子类型互斥，并施加数字/小数点边界守卫）
  const [shorter, longer] =
    meta.exactKey.length <= cluster.meta.exactKey.length
      ? [meta.exactKey, cluster.meta.exactKey]
      : [cluster.meta.exactKey, meta.exactKey];
  return hasDigitBoundarySubstringMatch(longer, shorter);
}

function clustersPairwiseCompatible(a: UnresolvedCluster, b: UnresolvedCluster): boolean {
  if (hasAnchorConflict(a.anchors, b.anchors)) return false;
  if (hasLipConflict(a, b)) return false;
  if (a.meta.isMultiAnchor || b.meta.isMultiAnchor) return false;
  return true;
}

/**
 * 判断一条多锚点概括句（如“第 3 镜与第 15 镜均存在部分帧口型回退原画面”）
 * 是否其涉及的每一个具体锚点均已被已有具体簇覆盖且无新增具体事实。
 */
function isRedundantMultiAnchorSummary(
  summary: UnresolvedTopicMeta,
  clusters: readonly UnresolvedCluster[],
  skipClusterIndex?: number,
): boolean {
  if (!summary.isMultiAnchor || !summary.lipKind) return false;
  // 若概括句携带了具体帧数统计，仅当所有覆盖簇也已记录帧数时才视为无新事实。
  const summaryHasConcreteReason = summary.lipKind === "fallback" && hasConcreteFallbackReason(summary.fallbackReasons);

  const clusterCoversAnchor = (cluster: UnresolvedCluster): boolean => {
    if (cluster.meta.isMultiAnchor) return false;
    if (cluster.lipKind !== summary.lipKind) return false;
    if (summary.lipKind === "fallback") {
      if (summaryHasConcreteReason) {
        if (!setsEqual(cluster.fallbackReasons, summary.fallbackReasons)) return false;
      } else if (cluster.fallbackReasons.size === 0) {
        return false;
      }
    }
    if (summary.hasFrameCount && !cluster.hasFrameCount) return false;
    return true;
  };

  const candidates = clusters.filter((cluster, idx) => idx !== skipClusterIndex && clusterCoversAnchor(cluster));
  if (candidates.length === 0) return false;

  for (const shot of summary.anchors.shots) {
    if (!candidates.some(c => c.anchors.shots.has(shot))) return false;
  }
  for (const seg of summary.anchors.lipSegs) {
    if (!candidates.some(c => c.anchors.lipSegs.has(seg))) return false;
  }
  for (const span of summary.anchors.spans) {
    if (!candidates.some(c => c.anchors.spans.some(cs => spanMatches(cs, span)))) return false;
  }
  for (const point of summary.anchors.points) {
    if (!candidates.some(c => c.anchors.points.some(cp => pointMatches(cp, point)))) return false;
  }
  return true;
}

/**
 * 当一条泛指/无新锚点的条目同时命中多个互相冲突的具体簇（例如同一镜同时有“多人同框回退”与“遮挡回退”，
 * 后到一条“第 15 镜存在口型回退”）时，判断该新条目是否已完全被已有簇覆盖且无新事实。
 */
function isSubsumedByMatchedClusters(
  meta: UnresolvedTopicMeta,
  matchedClusters: readonly UnresolvedCluster[],
): boolean {
  const isGenericLip = meta.lipKind === "fallback" && isGenericFallbackOnly(meta.fallbackReasons);
  const isUnanchoredGeneric = !meta.hasSpecificAnchor;
  if (!isGenericLip && !isUnanchoredGeneric) return false;
  if (meta.hasFrameCount && !matchedClusters.every(c => c.hasFrameCount)) return false;
  for (const shot of meta.anchors.shots) {
    if (!matchedClusters.some(c => c.anchors.shots.has(shot))) return false;
  }
  for (const seg of meta.anchors.lipSegs) {
    if (!matchedClusters.some(c => c.anchors.lipSegs.has(seg))) return false;
  }
  for (const span of meta.anchors.spans) {
    if (!matchedClusters.some(c => c.anchors.spans.some(cs => spanMatches(cs, span)))) return false;
  }
  for (const point of meta.anchors.points) {
    if (!matchedClusters.some(c => c.anchors.points.some(cp => pointMatches(cp, point)))) return false;
  }
  return true;
}

function absorbClusterInto(target: UnresolvedCluster, source: UnresolvedCluster): void {
  mergeAnchorsInto(target.anchors, source.anchors);
  if (!target.lipKind && source.lipKind) target.lipKind = source.lipKind;
  mergeFallbackReasonsInto(target.fallbackReasons, source.fallbackReasons);
  for (const topic of source.generalTopics) target.generalTopics.add(topic);
  if (source.hasFrameCount) target.hasFrameCount = true;
  if (source.meta.score > target.meta.score) {
    target.text = source.text;
    target.meta = source.meta;
  }
}

/**
 * 语义归一化去重「仍待核实」清单：
 * - 锚点互斥硬守卫：不同镜号 / 不同口型段 / 不兼容时段 / 不同单点秒数严禁合并；
 * - 多锚点概括句绝不桥接合并已有独立簇，仅在每个具体锚点已被覆盖且无新事实时忽略；
 * - 口型回退细分原因（多人同框 / 遮挡 / 姿态侧脸 / 未覆盖 / 泛指回退）严禁跨具体原因互吞；
 * - 带数字与小数点边界守卫的规范化子串包含合并；
 * - 若已存在具体阻塞/缺陷条目，收敛冗余的笼统“本机终剪检查未通过”；
 * - 保留所有独立真实缺口与首次出现顺序。
 */
export function dedupeUnresolvedItems(
  items: readonly string[],
  options?: { hasConcreteBlockingDefects?: boolean },
): string[] {
  const clusters: UnresolvedCluster[] = [];

  for (const raw of items) {
    const cleaned = normalizeUnresolvedItemText(raw);
    if (!cleaned) continue;
    const meta = extractUnresolvedTopicMeta(cleaned);
    if (!meta.exactKey) continue;

    // 多锚点概括句绝不参与跨簇桥接：若各具体锚点已被已有具体簇覆盖且无新事实则忽略，否则独立保留。
    if (meta.isMultiAnchor) {
      if (isRedundantMultiAnchorSummary(meta, clusters)) continue;
      if (clusters.some(c => c.meta.exactKey === meta.exactKey)) continue;
      clusters.push(createCluster(cleaned, meta));
      continue;
    }

    const matchedIndices: number[] = [];
    for (let i = 0; i < clusters.length; i++) {
      if (canMergeItemWithCluster(meta, clusters[i]!)) {
        matchedIndices.push(i);
      }
    }

    if (matchedIndices.length === 0) {
      clusters.push(createCluster(cleaned, meta));
      continue;
    }

    if (matchedIndices.length === 1) {
      absorbClusterInto(clusters[matchedIndices[0]!]!, createCluster(cleaned, meta));
      continue;
    }

    // 命中多个已有簇时，仅当这些已有簇彼此之间完全兼容（无锚点与回退原因冲突）时才允许合并；
    // 否则严禁把独立簇 splice 坍缩为一个。
    let allPairwiseCompatible = true;
    for (let a = 0; a < matchedIndices.length && allPairwiseCompatible; a++) {
      for (let b = a + 1; b < matchedIndices.length; b++) {
        if (!clustersPairwiseCompatible(clusters[matchedIndices[a]!]!, clusters[matchedIndices[b]!]!)) {
          allPairwiseCompatible = false;
          break;
        }
      }
    }

    if (allPairwiseCompatible) {
      const primary = clusters[matchedIndices[0]!]!;
      absorbClusterInto(primary, createCluster(cleaned, meta));
      for (let j = matchedIndices.length - 1; j >= 1; j--) {
        const mergeIndex = matchedIndices[j]!;
        absorbClusterInto(primary, clusters[mergeIndex]!);
        clusters.splice(mergeIndex, 1);
      }
    } else {
      const matchedClusters = matchedIndices.map(idx => clusters[idx]!);
      if (!isSubsumedByMatchedClusters(meta, matchedClusters)) {
        clusters.push(createCluster(cleaned, meta));
      }
    }
  }

  // 后置清理：若早先出现的多锚点概括句在后续具体簇全部入列后已完全被覆盖且无新事实，则移除该冗余概括句。
  const pruned = clusters.filter((cluster, idx) =>
    !(cluster.meta.isMultiAnchor && isRedundantMultiAnchorSummary(cluster.meta, clusters, idx)),
  );

  const hasConcreteDefect = Boolean(options?.hasConcreteBlockingDefects)
    || pruned.some(cluster => cluster.meta.isConcreteDefect);
  return pruned
    .filter(cluster => !(hasConcreteDefect && cluster.meta.isGenericFinalCheckFail))
    .map(cluster => cluster.text);
}
