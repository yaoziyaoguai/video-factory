import type { EditCandidate, EditJob } from "./generated/contracts.js";
import { formatSecondsShort } from "./edit-presentation.js";

export function cutCount(rows: EditCandidate[]) {
  return rows.reduce((count, row, i) => {
    const prev = rows[i - 1];
    return count + Number(!prev || prev.slot !== row.slot || prev.endMs !== row.startMs);
  }, 0);
}

export function selectionIssue(rows: EditCandidate[], durationMs: number, targetMs: number) {
  if (!rows.length) return "还没有合适的完整片段，请从未选中区间恢复。";
  const count = cutCount(rows);
  if (count > 24) return `相邻区间合并后仍有 ${count} 段，最多 24 段。请恢复相邻片段或减少剪点。`;
  if (durationMs > targetMs) {
    const over = formatSecondsShort(durationMs - targetMs);
    return targetMs === 120_000
      ? `超出本版上限（最长 2 分钟）${over} 秒，请改选后再确认。`
      : `超出本版上限 ${over} 秒，请改选后再确认。`;
  }
  if (rows.every(item => item.kind === "pause" || item.kind === "ambient")) return "没有选中口播，请恢复需要的语句。";
  return null;
}

export function batchSize(mode: EditJob["mode"]) {
  return mode === "highlights" ? 6 : 48;
}

export const maxBatches = 11;

export function editCanvas(sources: EditJob["sources"], rows: Pick<EditCandidate,"slot"|"startMs"|"endMs">[],
  mode: NonNullable<EditJob["decision"]>["canvas"]) {
  if (mode === "portrait") return { width: 720, height: 1280 };
  if (mode === "landscape") return { width: 1280, height: 720 };
  const groups = new Map<string, { width: number; height: number; total: number; first: number }>();
  for (const { slot, startMs, endMs } of rows) {
    const source = sources[slot];
    if (!source || !source.width || !source.height) continue;
    const { width, height } = source;
    const ratios = [[16,9],[9,16],[1,1],[4,3],[3,4]] as const;
    const distance = ([w,h]: readonly number[]) => Math.abs(Math.log(width * h! / height / w!));
    const [w,h] = mode === "source" ? [width, height] : ratios.reduce((a,b) => distance(a) <= distance(b) ? a : b);
    const key = String(w/h);
    const tier = Math.min(width,height) >= 1080 ? 1080 : 720;
    const scale = Math.min(tier/Math.min(w,h),1920/Math.max(w,h));
    const group = groups.get(key) ?? { width: 0, height: 0, first: slot, total: 0 };
    group.width = Math.max(group.width, Math.max(360, Math.floor(w*scale/2)*2));
    group.height = Math.max(group.height, Math.max(360, Math.floor(h*scale/2)*2));
    group.first = Math.min(group.first, slot);
    group.total += endMs - startMs;
    groups.set(key,group);
  }
  const best = [...groups.values()].sort((a,b) => b.total - a.total || a.first - b.first)[0];
  return best && { width: best.width, height: best.height };
}
