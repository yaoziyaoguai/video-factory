import { stmt, type AgentDatabase } from "./db.js";
import { newAgentId } from "./util.js";

export type BusinessEventKind = "message.changed" | "artifact.delivered" | "proposal.changed" | "run.changed" | "conversation.changed"
  | "work.changed" | "material.changed";

interface EventRow {
  seq: number;
  event_id: string;
  conversation_id: string;
  owner_id: string;
  kind: BusinessEventKind;
  entity_id: string;
  entity_version: number;
  notification: "quiet" | "new_output";
  created_at: string;
}

const insertStatement = (db: AgentDatabase) => stmt(db,
  `INSERT INTO events(event_id, conversation_id, owner_id, kind, entity_id, entity_version, notification, created_at)
   VALUES (@event_id, @conversation_id, @owner_id, @kind, @entity_id, @entity_version, @notification, @created_at)`,
);

export interface EventDraft {
  conversationId: string;
  ownerId: string;
  kind: BusinessEventKind;
  entityId: string;
  entityVersion: number;
  notification?: "quiet" | "new_output";
}

// 只在业务事务内调用；事件随业务提交落库，提交后再由 EventHub 广播。
export function insertEvent(db: AgentDatabase, now: string, draft: EventDraft): number {
  const row: EventRow = {
    seq: 0,
    event_id: newAgentId("ev"),
    conversation_id: draft.conversationId,
    owner_id: draft.ownerId,
    kind: draft.kind,
    entity_id: draft.entityId,
    entity_version: draft.entityVersion,
    notification: draft.notification ?? "quiet",
    created_at: now,
  };
  const info = insertStatement(db).run(row);
  return Number(info.lastInsertRowid);
}

export function readEventsAfter(db: AgentDatabase, conversationId: string, afterSeq: number, limit: number): EventRow[] {
  return stmt(db,
    `SELECT seq, event_id, conversation_id, owner_id, kind, entity_id, entity_version, notification, created_at
     FROM events WHERE conversation_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
  ).all(conversationId, afterSeq, limit) as EventRow[];
}

export function minEventSeq(db: AgentDatabase, conversationId: string): number | null {
  const row = stmt(db, "SELECT MIN(seq) AS seq FROM events WHERE conversation_id = ?").get(conversationId) as { seq: number | null };
  return row.seq;
}

export function maxEventSeq(db: AgentDatabase, conversationId: string): number {
  const row = stmt(db, "SELECT MAX(seq) AS seq FROM events WHERE conversation_id = ?").get(conversationId) as { seq: number | null };
  return row.seq ?? 0;
}

export function toBusinessEventPayload(row: EventRow, cursor: string): {
  eventId: string;
  cursor: string;
  conversationId: string;
  kind: BusinessEventKind;
  entityId: string;
  entityVersion: number;
  notification: "quiet" | "new_output";
  createdAt: string;
} {
  return {
    eventId: row.event_id,
    cursor,
    conversationId: row.conversation_id,
    kind: row.kind,
    entityId: row.entity_id,
    entityVersion: row.entity_version,
    notification: row.notification,
    createdAt: row.created_at,
  };
}

export type TransientDelta = import("../../shared/agent/generated/contracts.js").TextDelta;
type RequestProgress = import("../../shared/agent/generated/contracts.js").RequestProgress;

// 暂态事件（artifact.draft / context.status / request.progress）没有持久 ID、不落库、不推进游标，
// 只描述“正在发生的回合内过程”；正式事实仍由业务事务产生的持久事件承载。
export type TransientDraft = import("../../shared/agent/generated/contracts.js").ArtifactDraft;
export type TransientContextStatus = import("../../shared/agent/generated/contracts.js").ContextStatus;

interface ActiveDeltaSegment {
  requestId: string;
  messageId: string;
  lastSequence: number;
  text: string;
}

// 按 UTF-16 码元上限切分长文本，且绝不在高低代理项（0xD800..0xDBFF / 0xDC00..0xDFFF）之间切断。
export function splitUtf16Safe(text: string, maxUnits = 16_000): string[] {
  if (text.length === 0) return [];
  if (text.length <= maxUnits) return [text];
  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(offset + maxUnits, text.length);
    if (end < text.length && end > offset + 1) {
      const prev = text.charCodeAt(end - 1);
      const next = text.charCodeAt(end);
      if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        end -= 1;
      }
    }
    chunks.push(text.slice(offset, end));
    offset = end;
  }
  return chunks;
}

// 进程内广播器：DB 是事件权威，这里只负责“提交后尽快推送”与暂态通道。
// SSE 连接同时依赖低频轮询兜底，hub 丢失不丢业务事实。
export class EventHub {
  private readonly subscribers = new Map<string, Set<() => void>>();
  private readonly deltaListeners = new Map<string, Set<(delta: TransientDelta) => void>>();
  private readonly activeSegments = new Map<string, ActiveDeltaSegment>();
  private readonly draftListeners = new Map<string, Set<(draft: TransientDraft) => void>>();
  private readonly contextListeners = new Map<string, Set<(status: TransientContextStatus) => void>>();
  private readonly progressListeners = new Map<string, Set<(progress: RequestProgress) => void>>();
  private readonly progress = new Map<string, RequestProgress>();
  private closed = false;

  subscribe(conversationId: string, notify: () => void): () => void {
    const set = this.subscribers.get(conversationId) ?? new Set();
    set.add(notify);
    this.subscribers.set(conversationId, set);
    return () => {
      set.delete(notify);
      if (set.size === 0) this.subscribers.delete(conversationId);
    };
  }

  // 事务提交后调用；同一会话的订阅者自行回读增量，避免二次转发覆盖。
  notifyCommitted(conversationId: string): void {
    if (this.closed) return;
    for (const notify of this.subscribers.get(conversationId) ?? []) notify();
  }

  // 暂态增量没有持久 ID；只分发给订阅 delta 的连接，不触发持久事件轮询。
  emitDelta(conversationId: string, delta: TransientDelta): void {
    if (this.closed) return;
    const existing = this.activeSegments.get(conversationId);
    if (delta.replace === true || !existing || existing.requestId !== delta.requestId) {
      if (delta.text.length > 0 || delta.replace === true) {
        this.activeSegments.set(conversationId, {
          requestId: delta.requestId,
          messageId: delta.messageId,
          lastSequence: delta.sequence,
          text: delta.text,
        });
      }
    } else if (delta.text.length > 0 && delta.sequence > existing.lastSequence) {
      existing.text += delta.text;
      existing.lastSequence = delta.sequence;
      existing.messageId = delta.messageId;
    }
    for (const listener of this.deltaListeners.get(conversationId) ?? []) listener(delta);
  }

  // 支持续片的页面用小帧尽早显示正文。同段共享接管时的尾序号，给实时增量保留原序号空间。
  *replayDeltas(conversationId: string, continuation = false): Generator<TransientDelta | undefined, void> {
    let segment: ActiveDeltaSegment | undefined;
    let segmentSequence = 0;
    let sentSegmentStart: boolean = false;
    let offset = 0;
    for (;;) {
      const active = this.activeSegments.get(conversationId);
      if (!active) { yield undefined; continue; }
      if (active !== segment) {
        const clearPrefix: boolean = sentSegmentStart && active.text.length === 0;
        segment = active;
        segmentSequence = active.lastSequence;
        sentSegmentStart = clearPrefix;
        offset = 0;
        if (clearPrefix) {
          yield { requestId: active.requestId, messageId: active.messageId, sequence: segmentSequence, replace: true, text: "" };
          continue;
        }
      }
      if (offset === active.text.length) { yield undefined; continue; }
      const chunks = splitUtf16Safe(active.text.slice(offset), continuation ? 1024 : 16_000);
      const legacyStart = Math.max(0, active.lastSequence - chunks.length + 1);
      for (const [index, text] of chunks.entries()) {
        // drain 期间同段可继续追加；换段或完成时丢弃上一段未写出的正文。
        if (this.activeSegments.get(conversationId) !== active) break;
        const first = !sentSegmentStart;
        sentSegmentStart = true;
        offset += text.length;
        yield { requestId: active.requestId, messageId: active.messageId,
          sequence: continuation ? segmentSequence : legacyStart + index, text,
          ...(first ? { replace: true } : continuation ? { continuation: true } : {}) };
      }
    }
  }

  subscribeDeltas(conversationId: string, listener: (delta: TransientDelta) => void, replay = true): () => void {
    if (replay) {
      for (const delta of this.replayDeltas(conversationId)) {
        if (delta === undefined) break;
        listener(delta);
      }
    }
    const set = this.deltaListeners.get(conversationId) ?? new Set();
    set.add(listener);
    this.deltaListeners.set(conversationId, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.deltaListeners.delete(conversationId);
    };
  }

  clearDeltas(conversationId: string, requestId: string): void {
    if (this.activeSegments.get(conversationId)?.requestId === requestId) {
      this.activeSegments.delete(conversationId);
    }
  }

  emitDraft(conversationId: string, draft: TransientDraft): void {
    if (this.closed) return;
    for (const listener of this.draftListeners.get(conversationId) ?? []) listener(draft);
  }

  subscribeDrafts(conversationId: string, listener: (draft: TransientDraft) => void): () => void {
    const set = this.draftListeners.get(conversationId) ?? new Set();
    set.add(listener);
    this.draftListeners.set(conversationId, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.draftListeners.delete(conversationId);
    };
  }

  emitContextStatus(conversationId: string, status: TransientContextStatus): void {
    if (this.closed) return;
    for (const listener of this.contextListeners.get(conversationId) ?? []) listener(status);
  }

  subscribeContextStatus(conversationId: string, listener: (status: TransientContextStatus) => void): () => void {
    const set = this.contextListeners.get(conversationId) ?? new Set();
    set.add(listener);
    this.contextListeners.set(conversationId, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.contextListeners.delete(conversationId);
    };
  }

  emitProgress(conversationId: string, progress: RequestProgress): void {
    if (this.closed) return;
    this.progress.set(conversationId, progress);
    for (const listener of this.progressListeners.get(conversationId) ?? []) listener(progress);
  }

  clearProgress(conversationId: string, requestId: string): void {
    if (this.progress.get(conversationId)?.requestId === requestId) this.progress.delete(conversationId);
  }

  currentProgress(conversationId: string): RequestProgress | undefined {
    return this.progress.get(conversationId);
  }

  subscribeProgress(conversationId: string, listener: (progress: RequestProgress) => void): () => void {
    const set = this.progressListeners.get(conversationId) ?? new Set();
    set.add(listener);
    this.progressListeners.set(conversationId, set);
    // 断线重连先给当前真实步骤；进程重启后没有旧暂态，不伪造恢复后的执行进度。
    const latest = this.progress.get(conversationId);
    if (latest) listener(latest);
    return () => {
      set.delete(listener);
      if (!set.size) this.progressListeners.delete(conversationId);
    };
  }

  close(): void {
    this.closed = true;
    this.subscribers.clear();
    this.deltaListeners.clear();
    this.activeSegments.clear();
    this.draftListeners.clear();
    this.contextListeners.clear();
    this.progressListeners.clear();
    this.progress.clear();
  }
}
