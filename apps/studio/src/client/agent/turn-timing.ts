export interface ClientFirstDisplayTiming {
  source: "submitted" | "reconnected";
  /** 本页发送意图到首字 DOM 提交后第一次 rAF 渲染机会的单调钟耗时。 */
  clientTtftMs: number | null;
  /** 预约点击到最后一个待上传附件就绪。 */
  attachmentWaitMs?: number;
  submitToAckMs: number | null;
  ackToFirstDeltaMs: number | null;
  streamOpenToFirstDeltaMs: number | null;
  /** 可读正文抵达至渲染机会，包含抽屉隐藏、流式节流和 React 提交。 */
  deltaToPaintMs: number;
  firstBatchChars: number;
}

interface SubmitTiming {
  at: number;
  attachment?: { clickedAt: number; readyAt: number };
}

interface TrackedTurn {
  conversationId: string;
  submitted: (SubmitTiming & { ack: number }) | null;
  arrival: { at: number; chars: number; via: "delta" | "persisted"; streamOpen: number | null } | null;
  frameAt: number | null;
}

const MAX_TRACKED_ENTRIES = 64;
const MAX_REPORTED_IDS = 128;
const MAX_MEASUREMENT = 3_600_000;

export async function reportClientTurnTiming(requestId: string, timing: ClientFirstDisplayTiming, signal?: AbortSignal): Promise<void> {
  const url = `/api/agent/v1/requests/${encodeURIComponent(requestId)}/client-timing`;
  const body = JSON.stringify(timing);
  for (let attempt = 0; attempt < 2 && !signal?.aborted; attempt++) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-video-factory-request": "studio" },
        body,
        ...(signal ? { signal } : {}),
      });
      if (response.status < 500) return;
    } catch (error) {
      if (signal?.aborted) return;
      if (!(error instanceof TypeError)) throw error;
    }
    if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 150));
  }
}

function remember<K, V>(map: Map<K, V>, key: K, value: V, capacity = MAX_TRACKED_ENTRIES): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > capacity) map.delete(map.keys().next().value!);
}

function elapsed(start: number | null, end: number): number | null {
  return start === null || start > end ? null : Math.min(MAX_MEASUREMENT, Math.round(end - start));
}

export class TurnClientTimingTracker {
  private readonly now: () => number;
  private readonly report: (requestId: string, timing: ClientFirstDisplayTiming) => void | Promise<void>;
  private readonly isDocumentHidden: () => boolean;
  private readonly pendingCommands = new Map<string, SubmitTiming & { conversationId: string }>();
  private readonly streams = new Map<string, { at: number; activeRequestId: string | null } | null>();
  private readonly entries = new Map<string, TrackedTurn>();
  private readonly reported = new Map<string, true>();
  private lifetime = new AbortController();

  constructor(options: {
    now?: () => number;
    report?: (requestId: string, timing: ClientFirstDisplayTiming) => void | Promise<void>;
    isDocumentHidden?: () => boolean;
  } = {}) {
    this.now = options.now ?? (() => performance.now());
    this.report = options.report ?? ((id, timing) => reportClientTurnTiming(id, timing, this.lifetime.signal));
    this.isDocumentHidden = options.isDocumentHidden ?? (() => typeof document !== "undefined" && document.visibilityState === "hidden");
  }

  // 浏览器切后台会挂起 rAF：正处于首字到达至绘制窗口的请求记为不可测并抑制上报，
  // 既不把后台停留冒充前台卡死，也不伪造提速样本。
  handleVisibilityChange(): void {
    if (!this.isDocumentHidden()) return;
    for (const [requestId, entry] of [...this.entries]) {
      if (entry.arrival && entry.frameAt === null) {
        this.suppress(requestId);
      }
    }
  }

  private suppress(requestId: string): void {
    this.entries.delete(requestId);
    remember(this.reported, requestId, true, MAX_REPORTED_IDS);
  }

  markSubmitStart(commandId: string, conversationId: string, at = this.now(), attachment?: SubmitTiming["attachment"]): void {
    if (this.streams.get(conversationId) !== null) {
      remember(this.pendingCommands, commandId, { conversationId, at, ...(attachment ? { attachment } : {}) });
    }
  }

  forgetCommand(commandId: string): void {
    const command = this.pendingCommands.get(commandId);
    if (!command) return;
    this.pendingCommands.delete(commandId);
    this.flush(command.conversationId);
  }

  bindRequest(commandId: string, conversationId: string, requestId: string): void {
    const command = this.pendingCommands.get(commandId);
    if (command?.conversationId !== conversationId) return;
    if (!this.reported.has(requestId)) {
      const entry = this.entry(conversationId, requestId);
      if (!entry.arrival || command.at <= entry.arrival.at) {
        const { at, attachment } = command;
        entry.submitted = { at, ack: this.now(), ...(attachment ? { attachment } : {}) };
      }
    }
    this.forgetCommand(commandId);
  }

  markStreamSubscribed(conversationId: string, activeRequestId: string | null): void {
    remember(this.streams, conversationId, { at: this.now(), activeRequestId });
  }

  abandonConversation(conversationId: string): void {
    this.streams.delete(conversationId);
    for (const [id, command] of this.pendingCommands) {
      if (command.conversationId === conversationId) this.pendingCommands.delete(id);
    }
    for (const [id, entry] of this.entries) {
      if (entry.conversationId === conversationId) this.entries.delete(id);
    }
  }

  handleStreamReset(conversationId: string): void {
    this.abandonConversation(conversationId);
    remember(this.streams, conversationId, null);
  }

  endPage(): void {
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.pendingCommands.clear();
    this.streams.clear();
    this.entries.clear();
  }

  needsFirstArrival(conversationId: string, requestId: string, via: "delta" | "persisted"): boolean {
    if (this.reported.has(requestId)) return false;
    const entry = this.entries.get(requestId);
    return !entry?.arrival && (via === "delta" || entry !== undefined || this.awaitingAck(conversationId));
  }

  forgetUnpaintedDelta(requestId: string): void {
    const entry = this.entries.get(requestId);
    if (entry?.frameAt === null && entry.arrival?.via === "delta") entry.arrival = null;
  }

  markFirstVisibleArrival(conversationId: string, requestId: string, chars: number, via: "delta" | "persisted", at = this.now()): void {
    if (chars <= 0 || !this.needsFirstArrival(conversationId, requestId, via)) return;
    if (this.isDocumentHidden()) {
      this.suppress(requestId);
      return;
    }
    const entry = this.entry(conversationId, requestId);
    const stream = this.streams.get(conversationId);
    entry.arrival = { at, chars: Math.min(MAX_MEASUREMENT, chars), via, streamOpen: stream?.at ?? null };
  }

  hasPendingPaint(requestId: string): boolean {
    const entry = this.entries.get(requestId);
    return !!entry?.arrival && entry.frameAt === null;
  }

  markFirstPainted(requestId: string): void {
    const entry = this.entries.get(requestId);
    if (!entry?.arrival || entry.frameAt !== null) return;
    if (this.isDocumentHidden()) {
      this.suppress(requestId);
      return;
    }
    entry.frameAt = this.now();
    this.flush(entry.conversationId);
  }

  private entry(conversationId: string, requestId: string): TrackedTurn {
    let entry = this.entries.get(requestId);
    if (!entry) {
      entry = { conversationId, submitted: null, arrival: null, frameAt: null };
      remember(this.entries, requestId, entry);
    }
    return entry;
  }

  private awaitingAck(conversationId: string): boolean {
    return [...this.pendingCommands.values()].some(command => command.conversationId === conversationId);
  }

  private flush(conversationId: string): void {
    const awaiting = this.awaitingAck(conversationId);
    for (const [requestId, entry] of this.entries) {
      const { arrival, submitted, frameAt } = entry;
      if (entry.conversationId !== conversationId || !arrival) continue;
      // 渲染可早于 HTTP 回执。只让匹配的新请求认领点击；历史落库文字不能单独成为恢复样本。
      if (!submitted && awaiting) continue;
      if (!submitted && arrival.via === "persisted") {
        this.entries.delete(requestId);
        continue;
      }
      if (frameAt === null) continue;
      const open = arrival.streamOpen;
      const measuredStream = submitted ? open !== null && open >= submitted.at
        : this.streams.get(conversationId)?.activeRequestId === requestId;
      const attachment = submitted?.attachment;
      const attachmentWaitMs = attachment ? elapsed(attachment.clickedAt, attachment.readyAt) : null;
      this.entries.delete(requestId);
      remember(this.reported, requestId, true, MAX_REPORTED_IDS);
      void this.report(requestId, {
        source: submitted ? "submitted" : "reconnected",
        clientTtftMs: submitted ? elapsed(attachment?.clickedAt ?? submitted.at, frameAt) : null,
        ...(attachmentWaitMs !== null ? { attachmentWaitMs } : {}),
        submitToAckMs: submitted ? elapsed(submitted.at, submitted.ack) : null,
        ackToFirstDeltaMs: submitted ? elapsed(submitted.ack, arrival.at) : null,
        streamOpenToFirstDeltaMs: arrival.via === "delta" && measuredStream ? elapsed(open, arrival.at) : null,
        deltaToPaintMs: Math.min(MAX_MEASUREMENT, Math.round(frameAt - arrival.at)),
        firstBatchChars: arrival.chars,
      });
    }
  }
}
