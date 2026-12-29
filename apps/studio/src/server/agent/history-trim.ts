import type { AgentDatabase } from "./db.js";

export interface HistoryTrimResult {
  eventsDeleted: number;
}

export interface HistoryTrimOptions {
  /** 保留窗口（毫秒）；默认 7 天。 */
  retentionMs?: number;
  /** 每会话除时间窗外额外保底的事件条数；默认 2,000。 */
  perConversationEvents?: number;
  /** 每会话除时间窗外额外保底的请求诊断条数；默认 500。 */
  perConversationDiagnostics?: number;
  now?: () => Date;
}

// 审计第三阶段：events 只增不减会让 agent.db 无界增长。
// 并集保留：事件满足“在保留窗口内”或“属于该会话最新 perConversationEvents 条”之一即保留。
// SSE 客户端遇到裁剪产生的 seq 空洞走既有 CURSOR_EXPIRED 全量重同步，不依赖被删行存在。
// command_receipts 是业务幂等凭据，不属于历史：删除会让同命令在窗口外重放成重复创建
// （P1 回执到期后重复创建），因此这里不动它，由业务记录自身的生命周期管理。
// created_at 为固定宽度 UTC ISO 字符串，字典序即时间序。
export function trimAgentHistory(db: AgentDatabase, options: HistoryTrimOptions = {}): HistoryTrimResult {
  const retentionMs = options.retentionMs ?? 7 * 24 * 60 * 60 * 1000;
  const perConversationEvents = options.perConversationEvents ?? 2_000;
  const perConversationDiagnostics = options.perConversationDiagnostics ?? 500;
  const nowDate = (options.now ?? (() => new Date()))();
  const nowIso = nowDate.toISOString();
  const cutoff = new Date(nowDate.getTime() - retentionMs).toISOString();
  const socialReceiptCutoff = new Date(nowDate.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const eventsDeleted = db.prepare(`DELETE FROM events WHERE created_at < ? AND seq IN (
    SELECT seq FROM (
      SELECT seq, ROW_NUMBER() OVER (PARTITION BY conversation_id ORDER BY seq DESC) AS recency FROM events
    ) WHERE recency > ?
  )`).run(cutoff, perConversationEvents).changes;
  db.prepare(`DELETE FROM turn_diagnostics WHERE created_at < ? AND request_id IN (
    SELECT request_id FROM (
      SELECT request_id, ROW_NUMBER() OVER (PARTITION BY conversation_id ORDER BY created_at DESC, request_id DESC) AS recency
      FROM turn_diagnostics
    ) WHERE recency > ?
  )`).run(cutoff, perConversationDiagnostics);
  // 定期回收已过期的社媒分发票据与超过 30 天的社媒命令回执，避免长期运行后表体积无界增长。
  db.prepare("DELETE FROM social_publish_tickets WHERE expires_at < ?").run(nowIso);
  db.prepare("DELETE FROM social_publish_command_receipts WHERE created_at < ?").run(socialReceiptCutoff);
  return { eventsDeleted };
}

/** 后台定时裁剪：启动后先延迟执行一次，再按 intervalMs 周期执行。返回停止句柄。 */
export function scheduleHistoryTrim(
  db: AgentDatabase,
  log: { info: (message: string) => void; warn: (message: string) => void },
  options: HistoryTrimOptions & { intervalMs?: number; firstRunDelayMs?: number } = {},
): () => void {
  const intervalMs = options.intervalMs ?? 60 * 60 * 1000;
  const firstRunDelayMs = options.firstRunDelayMs ?? 30_000;
  const run = () => {
    try {
      const result = trimAgentHistory(db, options);
      if (result.eventsDeleted > 0) {
        log.info(`历史裁剪完成：删除事件 ${result.eventsDeleted} 条。`);
      }
    } catch (error) {
      log.warn(`历史裁剪失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const firstRun = setTimeout(run, firstRunDelayMs);
  firstRun.unref();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return () => { clearTimeout(firstRun); clearInterval(timer); };
}
