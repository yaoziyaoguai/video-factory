import { AgentError } from "./errors.js";

// 游标是 opaque 字符串（契约 Cursor：1..512）。两类：
// - 列表游标：绑定 owner 会话、集合与不可变创建序列位置 + 读取时 watermark；
// - 事件游标：绑定会话与 events.seq，供 snapshot→SSE 严格续读。
// 越权（跨会话）拒绝为 FORBIDDEN，伪造/损坏按 INVALID_INPUT。

type ListCursorPayload = { v: 1; c: string; k: string; p: number; w: number };
type EventCursorPayload = { v: 1; c: string; s: number };

export type CollectionKind = "conversations" | "messages" | "artifacts" | "proposals" | "runs" | "library" | "library_assets" | "review_approvals" | "works";

type LibraryAssetCursorPayload = { v: 1; c: string; k: "library_assets"; f: string; t: string; i: string };

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decode(cursor: string): unknown {
  try {
    if (typeof cursor !== "string" || !cursor.length || cursor.length > 512) throw new Error("Invalid cursor length");
    return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new AgentError("INVALID_INPUT", "游标格式不正确，请重新获取快照。");
  }
}

export function encodeListCursor(payload: ListCursorPayload): string {
  return encode(payload);
}

const PHASE_SIZE = 2 ** 32;

export function encodePhasedPos(phase: 0 | 1, rowId: number): number {
  if (!Number.isSafeInteger(rowId) || rowId < 0 || rowId >= PHASE_SIZE) {
    throw new AgentError("INVALID_INPUT", "作品库分页位置超出范围。");
  }
  return phase * PHASE_SIZE + rowId;
}

export function decodePhasedPos(position: number): { phase: 0 | 1; rowId: number } {
  if (!Number.isSafeInteger(position) || position < 0 || position >= 2 * PHASE_SIZE) {
    throw new AgentError("INVALID_INPUT", "作品库分页位置无效，请重新读取。");
  }
  return position < PHASE_SIZE ? { phase: 0, rowId: position } : { phase: 1, rowId: position - PHASE_SIZE };
}

export function decodeListCursor(cursor: string, conversationId: string, collection: CollectionKind): ListCursorPayload {
  const value = decode(cursor) as Partial<ListCursorPayload>;
  if (!value || typeof value !== "object" || value.v !== 1 || typeof value.c !== "string" || typeof value.k !== "string"
    || typeof value.p !== "number" || typeof value.w !== "number" || !Number.isSafeInteger(value.p) || !Number.isSafeInteger(value.w)) {
    throw new AgentError("INVALID_INPUT", "列表游标格式不正确，请重新获取。");
  }
  if (collection === "library" && value.k === collection && value.c !== conversationId) throw new AgentError("NOT_FOUND", "没有找到这页作品。");
  if (value.c !== conversationId || value.k !== collection) {
    throw new AgentError("FORBIDDEN", "游标不属于这个会话或集合。");
  }
  return { v: 1, c: value.c, k: value.k, p: value.p, w: value.w };
}

export function encodeEventCursor(conversationId: string, seq: number): string {
  return encode({ v: 1, c: conversationId, s: seq } satisfies EventCursorPayload);
}

export function decodeEventCursor(cursor: string, conversationId: string): number {
  const value = decode(cursor) as Partial<EventCursorPayload>;
  if (!value || typeof value !== "object" || value.v !== 1 || typeof value.c !== "string" || typeof value.s !== "number" || !Number.isSafeInteger(value.s) || value.s < 0) {
    throw new AgentError("INVALID_INPUT", "事件游标格式不正确，请重新获取快照。");
  }
  if (value.c !== conversationId) {
    throw new AgentError("FORBIDDEN", "事件游标不属于这个会话。");
  }
  return value.s;
}

export function encodeLibraryAssetCursor(ownerId: string, filterDigest: string, createdAt: string, id: string): string {
  return encode({ v: 1, c: ownerId, k: "library_assets", f: filterDigest, t: createdAt, i: id } satisfies LibraryAssetCursorPayload);
}

export function decodeLibraryAssetCursor(cursor: string, ownerId: string, filterDigest: string): { createdAt: string; id: string } {
  const value = decode(cursor) as Partial<LibraryAssetCursorPayload>;
  if (
    !value || typeof value !== "object" || value.v !== 1 || value.k !== "library_assets"
    || typeof value.c !== "string" || typeof value.f !== "string"
    || typeof value.t !== "string" || typeof value.i !== "string"
    || !value.t.length || !value.i.length
  ) {
    throw new AgentError("INVALID_INPUT", "素材分页游标格式不正确，请重新读取。");
  }
  if (value.c !== ownerId) {
    throw new AgentError("NOT_FOUND", "没有找到这页素材。");
  }
  if (value.f !== filterDigest) {
    throw new AgentError("INVALID_INPUT", "筛选条件已变化，请从第一页重新读取素材。");
  }
  return { createdAt: value.t, id: value.i };
}
