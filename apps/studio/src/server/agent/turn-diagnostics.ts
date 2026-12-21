import { channel } from "node:diagnostics_channel";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "../../shared/agent/generated/contracts.js";
import { stmt, type AgentDatabase } from "./db.js";
import { AgentError } from "./errors.js";
import type { AgentClock } from "./util.js";

export const turnDiagnostics = channel("frame.agent.turn");

export type ProviderFailureCategory =
  | "quota_exceeded"
  | "rate_limited"
  | "auth_failed"
  | "model_not_found"
  | "upstream_unavailable"
  | "context_too_long"
  | "content_filtered"
  | "malformed_tool_call"
  | "bad_request"
  | "network_interrupted";

export type DiagnosticFailureCategory =
  | ProviderFailureCategory
  | "request_timeout"
  | "connection_error"
  | "output_length_limit"
  | "tool_loop"
  | "init_error"
  | "unknown_error";

type NativeTiming = { offsetMs: number } & (
  | { event: "turn_start" | "turn_end" | "assistant_start" | "assistant_first_text_delta" }
  | { event: "assistant_end"; sdkDurationMs: number | null; stopReason: string }
  | { event: "tool_execution_start" | "tool_execution_end"; ordinal: number; label?: string; sdkDurationMs?: number | null; failed?: boolean }
  | { event: "compaction_start" | "compaction_end"; reason: string; outcome?: "completed" | "failed" | "stopped"; willRetry?: boolean }
);

export interface TurnModelDiagnostic {
  providerId: string;
  connectionId: string;
  modelId: string;
  api: string;
  thinkingLevel: ThinkingLevel;
}

interface TextWindow {
  textChunks: number;
  lastTextOffsetMs: number | null;
  longestGapMs: number | null;
  gapBeforeChunk: number | null;
}
const emptyWindow = (): TextWindow => ({ textChunks: 0, lastTextOffsetMs: null, longestGapMs: null, gapBeforeChunk: null });

export type UpstreamContentKind = "text" | "thinking" | "toolcall";

export interface UpstreamCallDiagnostic extends Partial<TextWindow> {
  ordinal: number;
  purpose: "assistant" | "compaction";
  attempt: number;
  /** 本次上游调用实际使用的模型信息（自动切换时逐次记录真实线路，与顶层最终 model 区分）。 */
  model?: TurnModelDiagnostic | null;
  startedAt: string;
  startOffsetMs: number;
  responseStatus: number | null;
  responseOffsetMs: number | null;
  responseLatencyMs: number | null;
  streamStartOffsetMs: number | null;
  firstContentOffsetMs: number | null;
  firstContentKind: UpstreamContentKind | null;
  firstTextOffsetMs: number | null;
  endOffsetMs: number;
  durationMs: number;
  sdkDurationMs: number | null;
  stopReason: string;
  failureCategory: DiagnosticFailureCategory | null;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number } | null;
}

export interface ToolCallDiagnostic {
  ordinal: number;
  label: string;
  startOffsetMs: number;
  endOffsetMs: number;
  durationMs: number;
  sdkDurationMs: number | null;
  failed: boolean;
}

export type RouteSwitchReason =
  | "rate_limited"
  | "quota_exceeded"
  | "balance_exhausted"
  | "upstream_unavailable";

export interface RouteSwitchDiagnostic {
  ordinal: number;
  kind: "cooldown_avoidance" | "provider_failover";
  reason: RouteSwitchReason;
  fromModel: TurnModelDiagnostic | null;
  toModel: TurnModelDiagnostic;
  responseStatus: number | null;
  offsetMs: number;
  switchDurationMs: number;
}

export interface RetryBackoffDiagnostic {
  ordinal: number;
  kind: "pre_output_retry" | "mid_turn_continue";
  attempt: number;
  maxAttempts: number;
  failureCategory: DiagnosticFailureCategory;
  plannedDelayMs: number;
  actualBackoffMs: number;
  startOffsetMs: number;
  endOffsetMs: number;
  completed: boolean;
}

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

export interface TurnDiagnosticSummary {
  upstreamCallCount: number;
  upstreamTotalMs: number;
  toolCallCount: number;
  toolTotalMs: number;
  retryCount: number;
  retryBackoffTotalMs: number;
  deltaCount: number;
  outputChars: number;
}

export interface TurnDiagnostic {
  requestId: string;
  conversationId: string;
  messageId: string;
  epoch: number;
  model: TurnModelDiagnostic | null;
  acceptedAt: string;
  claimedAt: string;
  promptStartedAt: string | null;
  serverFirstTextAt: string | null;
  finalizedAt: string;
  queueMs: number;
  prepareMs: number | null;
  firstTextOffsetMs: number | null;
  serverTtftMs: number | null;
  turnElapsedMs: number | null;
  totalServerMs: number;
  outcome: "completed" | "failed" | "stopped";
  abortReason: string | null;
  failureCategory: DiagnosticFailureCategory | null;
  upstreamCalls: UpstreamCallDiagnostic[];
  tools: ToolCallDiagnostic[];
  retries: RetryBackoffDiagnostic[];
  routeSwitches?: RouteSwitchDiagnostic[];
  summary: TurnDiagnosticSummary;
  client: ClientFirstDisplayTiming | null;
  native: NativeTiming[];
}

export type TurnDiagnosticEvent = TurnDiagnostic & { record: "finalized" | "client_update" };

interface OpenUpstreamCall {
  ordinal: number;
  purpose: "assistant" | "compaction";
  attempt: number;
  model: TurnModelDiagnostic | null;
  startedAt: string;
  startPerfMs: number;
  startOffsetMs: number;
  responseStatus: number | null;
  responseOffsetMs: number | null;
  responseLatencyMs: number | null;
  streamStartOffsetMs: number | null;
  firstContentOffsetMs: number | null;
  firstContentKind: UpstreamContentKind | null;
  firstTextOffsetMs: number | null;
}

interface OpenToolCall {
  ordinal: number;
  label: string;
  startPerfMs: number;
  startOffsetMs: number;
}

export interface PendingRetryDiagnostic {
  ordinal: number;
  kind: "pre_output_retry" | "mid_turn_continue";
  attempt: number;
  maxAttempts: number;
  failureCategory: DiagnosticFailureCategory;
  plannedDelayMs: number;
  startPerfMs: number;
  startOffsetMs: number;
}

// 收集回合端到端脱敏计时：相对耗时全部取自本机 performance.now()，绝对时刻统一使用注入的服务端 clock()。
// 严禁记录用户提示词、回复正文、思考内容、工具参数与返回值、API Key 或原始上游报错明文。
export class NativeTurnTiming {
  private promptStart: number | null = null;
  promptStartedAt: string | null = null;
  prepareMs: number | null = null;
  serverFirstTextAt: string | null = null;
  firstTextOffsetMs: number | null = null;
  model: TurnModelDiagnostic | null = null;
  readonly native: NativeTiming[] = [];
  readonly upstreamCalls: UpstreamCallDiagnostic[] = [];
  readonly toolCalls: ToolCallDiagnostic[] = [];
  readonly retries: RetryBackoffDiagnostic[] = [];
  readonly routeSwitches: RouteSwitchDiagnostic[] = [];

  private textWindow = emptyWindow();
  private textObserved = false;
  private aborted = false;
  private inCompaction = false;
  private currentStepAttempt = 1;
  private nextUpstream = 0;
  private nextTool = 0;
  private nextRetry = 0;
  private deltaCount = 0;
  private outputChars = 0;
  private pendingContextReadyPerfMs: number | null = null;
  private pendingCompactionStart: { startedAt: string; startPerfMs: number; startOffsetMs: number } | null = null;
  private openUpstream: OpenUpstreamCall | null = null;
  private lastAssistantResponseStatus: number | null = null;
  private readonly tools = new Map<string, number>();
  private readonly openTools = new Map<string, OpenToolCall>();

  constructor(
    private readonly claimPerfMs: number,
    private readonly clock: AgentClock,
    private readonly classifyProvider: (rawError: string | undefined, responseStatus?: number | null) => ProviderFailureCategory | null,
  ) {}

  get lastResponseStatus(): number | null {
    return this.openUpstream?.purpose === "assistant"
      ? this.openUpstream.responseStatus
      : this.lastAssistantResponseStatus;
  }

  setModel(info: TurnModelDiagnostic): void {
    this.model = info;
  }

  recordRouteSwitch(input: {
    kind: "cooldown_avoidance" | "provider_failover";
    reason: RouteSwitchReason;
    fromModel: TurnModelDiagnostic | null;
    toModel: TurnModelDiagnostic;
    responseStatus: number | null;
    switchDurationMs: number;
  }): void {
    const now = performance.now();
    // 切换线路后立即清空上一线路残留的 HTTP 状态码，防止下一线路无 onResponse 回调时延用旧状态。
    this.lastAssistantResponseStatus = null;
    this.routeSwitches.push({
      ordinal: this.routeSwitches.length + 1,
      kind: input.kind,
      reason: input.reason,
      fromModel: input.fromModel ? { ...input.fromModel } : null,
      toModel: { ...input.toModel },
      responseStatus: input.responseStatus,
      offsetMs: this.offsetAt(now),
      switchDurationMs: Math.max(0, Math.round(input.switchDurationMs)),
    });
  }

  markAborted(): void {
    this.aborted = true;
  }

  startPrompt(at: number): void {
    this.promptStart = at;
    this.promptStartedAt = this.clock();
    this.prepareMs = Math.max(0, Math.round(at - this.claimPerfMs));
  }

  onContextReady(): void {
    if (this.promptStart === null) return;
    this.pendingContextReadyPerfMs = performance.now();
  }

  onProviderRequest(): void {
    this.textWindow = emptyWindow();
    this.textObserved = false;
    if (this.promptStart === null) return;
    const now = performance.now();
    this.pendingContextReadyPerfMs = null;
    if (this.inCompaction) {
      this.pendingCompactionStart = null;
    } else {
      this.lastAssistantResponseStatus = null;
    }
    if (this.openUpstream !== null) {
      this.closeOpenUpstreamAt(now, "aborted", null, null, null);
    }
    const purpose = this.inCompaction ? "compaction" : "assistant";
    const attempt = purpose === "compaction" ? 1 : this.currentStepAttempt;
    this.openUpstream = {
      ordinal: ++this.nextUpstream,
      purpose,
      attempt,
      model: this.model ? { ...this.model } : null,
      startedAt: this.clock(),
      startPerfMs: now,
      startOffsetMs: this.offsetAt(now),
      responseStatus: null,
      responseOffsetMs: null,
      responseLatencyMs: null,
      streamStartOffsetMs: null,
      firstContentOffsetMs: null,
      firstContentKind: null,
      firstTextOffsetMs: null,
    };
  }

  onProviderResponse(status: number): void {
    if (this.openUpstream !== null) {
      this.openUpstream.responseStatus = status;
      if (this.openUpstream.responseOffsetMs === null) {
        const now = performance.now();
        this.openUpstream.responseOffsetMs = this.offsetAt(now);
        this.openUpstream.responseLatencyMs = Math.max(0, Math.round(now - this.openUpstream.startPerfMs));
      }
      if (this.openUpstream.purpose === "assistant") {
        this.lastAssistantResponseStatus = status;
      }
    }
  }

  recordDelta(charCount: number): void {
    this.deltaCount += 1;
    this.outputChars += charCount;
  }

  beginRetry(input: {
    kind: "pre_output_retry" | "mid_turn_continue";
    attempt: number;
    maxAttempts: number;
    failureCategory: DiagnosticFailureCategory;
    plannedDelayMs: number;
  }): PendingRetryDiagnostic {
    const now = performance.now();
    return {
      ordinal: ++this.nextRetry,
      kind: input.kind,
      attempt: input.attempt,
      maxAttempts: input.maxAttempts,
      failureCategory: input.failureCategory,
      plannedDelayMs: input.plannedDelayMs,
      startPerfMs: now,
      startOffsetMs: this.offsetAt(now),
    };
  }

  endRetry(pending: PendingRetryDiagnostic, completed: boolean): void {
    const now = performance.now();
    this.retries.push({
      ordinal: pending.ordinal,
      kind: pending.kind,
      attempt: pending.attempt,
      maxAttempts: pending.maxAttempts,
      failureCategory: pending.failureCategory,
      plannedDelayMs: pending.plannedDelayMs,
      actualBackoffMs: Math.max(0, Math.round(now - pending.startPerfMs)),
      startOffsetMs: pending.startOffsetMs,
      endOffsetMs: this.offsetAt(now),
      completed,
    });
    if (completed) {
      this.currentStepAttempt = pending.attempt + 1;
    }
  }

  closeOpenUpstreamOnThrow(rawError: string | undefined, aborted: boolean): void {
    this.pendingContextReadyPerfMs = null;
    if (this.openUpstream === null) return;
    const now = performance.now();
    const isAborted = aborted || this.aborted;
    const responseStatus = this.openUpstream.responseStatus;
    this.closeOpenUpstreamAt(
      now,
      isAborted ? "aborted" : "error",
      null,
      isAborted ? null : this.classifyError(rawError, "error", responseStatus),
      null,
    );
  }

  observe(event: AgentSessionEvent, toolLabel?: string): void {
    if (this.promptStart === null) return;
    const now = performance.now();
    const offsetMs = this.offsetAt(now);
    switch (event.type) {
      case "turn_start":
      case "turn_end":
        this.native.push({ event: event.type, offsetMs });
        break;
      case "compaction_start":
        this.inCompaction = true;
        this.pendingCompactionStart = {
          startedAt: this.clock(),
          startPerfMs: now,
          startOffsetMs: offsetMs,
        };
        this.native.push({ event: event.type, offsetMs, reason: event.reason });
        break;
      case "compaction_end": {
        this.inCompaction = false;
        const fallbackStart = this.pendingCompactionStart;
        this.pendingCompactionStart = null;
        this.native.push({
          event: event.type,
          offsetMs,
          reason: event.reason,
          willRetry: event.willRetry,
          outcome: event.aborted ? "stopped" : event.result ? "completed" : "failed",
        });
        const u = event.result?.usage;
        const tokens = u
          ? { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite }
          : null;
        const stopReason = event.aborted ? "aborted" : event.result ? "stop" : "error";
        const compactionStatus = this.openUpstream?.purpose === "compaction" ? this.openUpstream.responseStatus : null;
        const failureCategory = !event.aborted && !event.result
          ? this.classifyError(event.errorMessage, "error", compactionStatus)
          : null;
        if (this.openUpstream?.purpose === "compaction") {
          this.closeOpenUpstreamAt(now, stopReason, null, failureCategory, tokens);
        } else if (fallbackStart !== null) {
          // Pi 原生 compact() 直接调用底层 streamFn 而不经 agent.onPayload（不触发 before_provider_request），用 compaction 边界补齐上游摘要调用耗时。
          this.upstreamCalls.push({
            ordinal: ++this.nextUpstream,
            purpose: "compaction",
            attempt: 1,
            model: this.model ? { ...this.model } : null,
            startedAt: fallbackStart.startedAt,
            startOffsetMs: fallbackStart.startOffsetMs,
            responseStatus: null,
            responseOffsetMs: null,
            responseLatencyMs: null,
            streamStartOffsetMs: null,
            firstContentOffsetMs: null,
            firstContentKind: null,
            firstTextOffsetMs: null,
            endOffsetMs: offsetMs,
            durationMs: Math.max(0, Math.round(now - fallbackStart.startPerfMs)),
            sdkDurationMs: null,
            stopReason,
            failureCategory,
            tokens,
          });
        }
        break;
      }
      case "message_start":
        if (event.message.role === "assistant") {
          this.textWindow = emptyWindow();
          this.textObserved = false;
          this.native.push({ event: "assistant_start", offsetMs });
          if (this.openUpstream === null) {
            // fauxProvider 不触发 before_provider_request，用最近一次未消费的 context_with_system 时间戳补齐起点，
            // 并清空上一轮 assistant 的响应状态，防止残留上一状态干扰本轮错误分类。
            const startPerf = this.pendingContextReadyPerfMs ?? now;
            this.pendingContextReadyPerfMs = null;
            this.lastAssistantResponseStatus = null;
            this.openUpstream = {
              ordinal: ++this.nextUpstream,
              purpose: "assistant",
              attempt: this.currentStepAttempt,
              model: this.model ? { ...this.model } : null,
              startedAt: this.clock(),
              startPerfMs: startPerf,
              startOffsetMs: this.offsetAt(startPerf),
              responseStatus: null,
              responseOffsetMs: null,
              responseLatencyMs: null,
              streamStartOffsetMs: offsetMs,
              firstContentOffsetMs: null,
              firstContentKind: null,
              firstTextOffsetMs: null,
            };
          } else if (this.openUpstream.streamStartOffsetMs === null) {
            this.openUpstream.streamStartOffsetMs = offsetMs;
          }
        }
        break;
      case "message_update": {
        const sub = event.assistantMessageEvent;
        if (sub.type === "thinking_start" || (sub.type === "thinking_delta" && sub.delta.length > 0)) {
          this.noteFirstContent(offsetMs, "thinking");
        } else if (sub.type === "toolcall_start" || sub.type === "toolcall_delta" || sub.type === "toolcall_end") {
          this.noteFirstContent(offsetMs, "toolcall");
        } else if (sub.type === "text_delta" && sub.delta.trim()) {
          this.noteFirstContent(offsetMs, "text");
          const stream = this.textWindow;
          stream.textChunks++;
          if (stream.lastTextOffsetMs !== null && offsetMs - stream.lastTextOffsetMs > (stream.longestGapMs ?? -1)) {
            stream.longestGapMs = offsetMs - stream.lastTextOffsetMs;
            stream.gapBeforeChunk = stream.textChunks;
          }
          stream.lastTextOffsetMs = offsetMs;
          if (this.textObserved) break;
          this.textObserved = true;
          this.native.push({ event: "assistant_first_text_delta", offsetMs });
          this.noteFirstText(offsetMs);
        }
        break;
      }
      case "message_end":
        if (event.message.role === "assistant") {
          const sdkDurationMs = event.message.durationMs ?? null;
          const stopReason = event.message.stopReason;
          this.native.push({ event: "assistant_end", offsetMs, sdkDurationMs, stopReason });
          const u = event.message.usage;
          const hasTokens = u && (stopReason !== "error" || u.input > 0 || u.output > 0 || u.cacheRead > 0 || u.cacheWrite > 0);
          const tokens = hasTokens
            ? { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite }
            : null;
          // 若 openUpstream 尚未开启（如 setup 阶段直接报错），视为新一次未拿到 HTTP 响应的调用，绝不沿用上一轮状态码。
          if (this.openUpstream === null) {
            this.lastAssistantResponseStatus = null;
          }
          const responseStatus = this.openUpstream?.purpose === "assistant"
            ? this.openUpstream.responseStatus
            : null;
          const failureCategory = !this.aborted && (stopReason === "error" || stopReason === "length")
            ? this.classifyError(event.message.errorMessage, stopReason, responseStatus)
            : null;
          if (this.openUpstream === null) {
            const startPerf = this.pendingContextReadyPerfMs ?? now;
            this.pendingContextReadyPerfMs = null;
            this.openUpstream = {
              ordinal: ++this.nextUpstream,
              purpose: "assistant",
              attempt: this.currentStepAttempt,
              model: this.model ? { ...this.model } : null,
              startedAt: this.clock(),
              startPerfMs: startPerf,
              startOffsetMs: this.offsetAt(startPerf),
              responseStatus: null,
              responseOffsetMs: null,
              responseLatencyMs: null,
              streamStartOffsetMs: null,
              firstContentOffsetMs: null,
              firstContentKind: null,
              firstTextOffsetMs: null,
            };
          }
          if (this.openUpstream.firstContentOffsetMs === null) {
            for (const block of event.message.content) {
              if (block.type === "text" && block.text.trim().length > 0) {
                this.noteFirstContent(offsetMs, "text");
                break;
              }
              if (block.type === "thinking") {
                this.noteFirstContent(offsetMs, "thinking");
                break;
              }
              if (block.type === "toolCall") {
                this.noteFirstContent(offsetMs, "toolcall");
                break;
              }
            }
          }
          if (!this.textObserved && event.message.content.some(block => block.type === "text" && block.text.trim().length > 0)) {
            this.noteFirstText(offsetMs);
          }
          this.closeOpenUpstreamAt(now, stopReason, sdkDurationMs, failureCategory, tokens);
        }
        break;
      case "tool_execution_start":
      case "tool_execution_end": {
        const ordinal = this.tools.get(event.toolCallId) ?? ++this.nextTool;
        if (event.type === "tool_execution_start") {
          this.tools.set(event.toolCallId, ordinal);
          this.openTools.set(event.toolCallId, {
            ordinal,
            label: toolLabel ?? "处理创作步骤",
            startPerfMs: now,
            startOffsetMs: offsetMs,
          });
        } else {
          this.tools.delete(event.toolCallId);
          const openTool = this.openTools.get(event.toolCallId);
          this.openTools.delete(event.toolCallId);
          this.toolCalls.push({
            ordinal,
            label: openTool?.label ?? toolLabel ?? "处理创作步骤",
            startOffsetMs: openTool?.startOffsetMs ?? offsetMs,
            endOffsetMs: offsetMs,
            durationMs: openTool ? Math.max(0, Math.round(now - openTool.startPerfMs)) : Math.max(0, Math.round(event.durationMs ?? 0)),
            sdkDurationMs: event.durationMs ?? null,
            failed: event.isError,
          });
          this.currentStepAttempt = 1;
        }
        this.native.push({
          event: event.type,
          offsetMs,
          ordinal,
          ...(toolLabel ? { label: toolLabel } : {}),
          ...(event.type === "tool_execution_end" ? { sdkDurationMs: event.durationMs ?? null, failed: event.isError } : {}),
        });
        break;
      }
    }
  }

  buildDiagnostic(input: {
    requestId: string;
    conversationId: string;
    messageId: string;
    epoch: number;
    acceptedAt: string;
    claimedAt: string;
    finalizedAt: string;
    finalizedPerfMs: number;
    turnElapsedMs: number | null;
    outcome: "completed" | "failed" | "stopped";
    abortReason: string | null;
    finalRawError?: string | undefined;
    finalStopReason?: string | undefined;
  }): TurnDiagnostic {
    const now = input.finalizedPerfMs;
    if (this.openUpstream !== null) {
      const isAborted = input.outcome === "stopped" || input.abortReason !== null || this.aborted;
      const responseStatus = this.openUpstream.responseStatus;
      this.closeOpenUpstreamAt(
        now,
        isAborted ? "aborted" : "error",
        null,
        isAborted ? null : this.classifyError(input.finalRawError, "error", responseStatus),
        null,
      );
    }
    if (this.openTools.size > 0) {
      const endOffsetMs = this.offsetAt(now);
      for (const openTool of this.openTools.values()) {
        this.toolCalls.push({
          ordinal: openTool.ordinal,
          label: openTool.label,
          startOffsetMs: openTool.startOffsetMs,
          endOffsetMs,
          durationMs: Math.max(0, Math.round(now - openTool.startPerfMs)),
          sdkDurationMs: null,
          failed: true,
        });
      }
      this.openTools.clear();
      this.toolCalls.sort((a, b) => a.ordinal - b.ordinal);
    }

    const queueMs = Math.max(0, Date.parse(input.claimedAt) - Date.parse(input.acceptedAt));
    const totalServerMs = queueMs + Math.max(0, Math.round(now - this.claimPerfMs));
    const serverTtftMs = this.prepareMs !== null && this.firstTextOffsetMs !== null
      ? queueMs + this.prepareMs + this.firstTextOffsetMs
      : null;
    const failureCategory: DiagnosticFailureCategory | null = input.outcome !== "failed"
      ? null
      : input.abortReason === "tool_loop"
        ? "tool_loop"
        : this.promptStart === null
          ? "init_error"
          : this.classifyError(input.finalRawError, input.finalStopReason, this.lastAssistantResponseStatus);

    const summary: TurnDiagnosticSummary = {
      upstreamCallCount: this.upstreamCalls.length,
      upstreamTotalMs: this.upstreamCalls.reduce((sum, call) => sum + call.durationMs, 0),
      toolCallCount: this.toolCalls.length,
      toolTotalMs: this.toolCalls.reduce((sum, tool) => sum + tool.durationMs, 0),
      retryCount: this.retries.length,
      retryBackoffTotalMs: this.retries.reduce((sum, retry) => sum + retry.actualBackoffMs, 0),
      deltaCount: this.deltaCount,
      outputChars: this.outputChars,
    };

    return {
      requestId: input.requestId,
      conversationId: input.conversationId,
      messageId: input.messageId,
      epoch: input.epoch,
      model: this.model,
      acceptedAt: input.acceptedAt,
      claimedAt: input.claimedAt,
      promptStartedAt: this.promptStartedAt,
      serverFirstTextAt: this.serverFirstTextAt,
      finalizedAt: input.finalizedAt,
      queueMs,
      prepareMs: this.prepareMs,
      firstTextOffsetMs: this.firstTextOffsetMs,
      serverTtftMs,
      turnElapsedMs: input.turnElapsedMs,
      totalServerMs,
      outcome: input.outcome,
      abortReason: input.abortReason,
      failureCategory,
      upstreamCalls: [...this.upstreamCalls],
      tools: [...this.toolCalls],
      retries: [...this.retries],
      routeSwitches: [...this.routeSwitches],
      summary,
      client: null,
      native: [...this.native],
    };
  }

  private offsetAt(perfNow: number): number {
    if (this.promptStart === null) return 0;
    return Math.max(0, Math.round(perfNow - this.promptStart));
  }

  private classifyError(
    rawError: string | undefined,
    stopReason: string | undefined,
    responseStatus?: number | null,
  ): DiagnosticFailureCategory {
    if (stopReason === "length") return "output_length_limit";
    if (rawError === "Request timed out.") return "request_timeout";
    if (rawError === "Connection error.") return "connection_error";
    const classified = this.classifyProvider(rawError, responseStatus);
    return classified ?? "unknown_error";
  }

  private noteFirstContent(offsetMs: number, kind: UpstreamContentKind): void {
    if (this.openUpstream && this.openUpstream.firstContentOffsetMs === null) {
      this.openUpstream.firstContentOffsetMs = offsetMs;
      this.openUpstream.firstContentKind = kind;
    }
  }

  private noteFirstText(offsetMs: number): void {
    this.noteFirstContent(offsetMs, "text");
    if (this.openUpstream) this.openUpstream.firstTextOffsetMs ??= offsetMs;
    if (this.firstTextOffsetMs === null) {
      this.firstTextOffsetMs = offsetMs;
      this.serverFirstTextAt = this.clock();
    }
  }

  private closeOpenUpstreamAt(
    endPerfMs: number,
    stopReason: string,
    sdkDurationMs: number | null,
    failureCategory: DiagnosticFailureCategory | null,
    tokens: UpstreamCallDiagnostic["tokens"],
  ): void {
    const open = this.openUpstream;
    if (!open) return;
    this.openUpstream = null;
    if (open.purpose === "assistant") {
      this.currentStepAttempt = 1;
      this.lastAssistantResponseStatus = open.responseStatus;
    }
    this.upstreamCalls.push({
      ordinal: open.ordinal,
      purpose: open.purpose,
      attempt: open.attempt,
      model: open.model,
      startedAt: open.startedAt,
      startOffsetMs: open.startOffsetMs,
      responseStatus: open.responseStatus,
      responseOffsetMs: open.responseOffsetMs,
      responseLatencyMs: open.responseLatencyMs,
      streamStartOffsetMs: open.streamStartOffsetMs,
      firstContentOffsetMs: open.firstContentOffsetMs,
      firstContentKind: open.firstContentKind,
      firstTextOffsetMs: open.firstTextOffsetMs,
      ...(open.purpose === "assistant" ? this.textWindow : {}),
      endOffsetMs: this.offsetAt(endPerfMs),
      durationMs: Math.max(0, Math.round(endPerfMs - open.startPerfMs)),
      sdkDurationMs,
      stopReason,
      failureCategory,
      tokens,
    });
  }
}

const REQUIRED_CLIENT_TIMING_KEYS = new Set([
  "source",
  "clientTtftMs",
  "submitToAckMs",
  "ackToFirstDeltaMs",
  "streamOpenToFirstDeltaMs",
  "deltaToPaintMs",
  "firstBatchChars",
]);

const MAX_CLIENT_TIMING_INT = 3_600_000;

function parseBoundedInt(value: unknown, field: string, allowNull: true): number | null;
function parseBoundedInt(value: unknown, field: string, allowNull: false): number;
function parseBoundedInt(value: unknown, field: string, allowNull: boolean): number | null {
  if (value === null && allowNull) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_CLIENT_TIMING_INT) {
    throw new AgentError("INVALID_INPUT", `${field} 必须是 0..${MAX_CLIENT_TIMING_INT} 的整数${allowNull ? "或 null" : ""}。`);
  }
  return value;
}

export function parseClientFirstDisplayTiming(raw: unknown): ClientFirstDisplayTiming {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AgentError("INVALID_INPUT", "首字计时上报必须是 JSON 对象。");
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!REQUIRED_CLIENT_TIMING_KEYS.has(key) && key !== "attachmentWaitMs") {
      throw new AgentError("INVALID_INPUT", `首字计时包含未知字段：${key}。`);
    }
  }
  for (const key of REQUIRED_CLIENT_TIMING_KEYS) {
    if (!Object.hasOwn(record, key)) {
      throw new AgentError("INVALID_INPUT", `首字计时缺少必填字段：${key}。`);
    }
  }
  const source = record.source;
  if (source !== "submitted" && source !== "reconnected") {
    throw new AgentError("INVALID_INPUT", "source 必须是 submitted 或 reconnected。");
  }
  const clientTtftMs = parseBoundedInt(record.clientTtftMs, "clientTtftMs", true);
  const submitToAckMs = parseBoundedInt(record.submitToAckMs, "submitToAckMs", true);
  const ackToFirstDeltaMs = parseBoundedInt(record.ackToFirstDeltaMs, "ackToFirstDeltaMs", true);
  if (source === "reconnected" && (clientTtftMs !== null || submitToAckMs !== null || ackToFirstDeltaMs !== null)) {
    throw new AgentError("INVALID_INPUT", "重连样本的发送及回执耗时必须为 null。");
  }
  const attachmentWaitMs = Object.hasOwn(record, "attachmentWaitMs")
    ? parseBoundedInt(record.attachmentWaitMs, "attachmentWaitMs", false) : undefined;
  if (attachmentWaitMs !== undefined && (source !== "submitted" || clientTtftMs === null || attachmentWaitMs > clientTtftMs)) {
    throw new AgentError("INVALID_INPUT", "attachmentWaitMs 必须属于本页发送，且不超过本页首字耗时。");
  }
  const streamOpenToFirstDeltaMs = parseBoundedInt(record.streamOpenToFirstDeltaMs, "streamOpenToFirstDeltaMs", true);
  const deltaToPaintMs = parseBoundedInt(record.deltaToPaintMs, "deltaToPaintMs", false);
  const firstBatchChars = parseBoundedInt(record.firstBatchChars, "firstBatchChars", false);
  return {
    source,
    clientTtftMs,
    ...(attachmentWaitMs === undefined ? {} : { attachmentWaitMs }),
    submitToAckMs,
    ackToFirstDeltaMs,
    streamOpenToFirstDeltaMs,
    deltaToPaintMs,
    firstBatchChars,
  };
}

interface TurnDiagnosticRow {
  server_json: string | null;
  client_json: string | null;
}

function mergeRow(row: TurnDiagnosticRow): TurnDiagnostic | null {
  if (!row.server_json) return null;
  const server = JSON.parse(row.server_json) as TurnDiagnostic;
  const upstreamCalls = Array.isArray(server.upstreamCalls)
    ? server.upstreamCalls.map(call => ({
        ...call,
        model: call.model ?? null,
        responseOffsetMs: call.responseOffsetMs ?? null,
        responseLatencyMs: call.responseLatencyMs ?? null,
        firstContentOffsetMs: call.firstContentOffsetMs ?? null,
        firstContentKind: call.firstContentKind ?? null,
      }))
    : [];
  const routeSwitches = Array.isArray(server.routeSwitches) ? server.routeSwitches : [];
  const client = row.client_json ? (JSON.parse(row.client_json) as ClientFirstDisplayTiming) : null;
  return { ...server, upstreamCalls, routeSwitches, client };
}

export function saveServerTurnDiagnostic(
  db: AgentDatabase,
  now: string,
  ownerId: string,
  diagnostic: TurnDiagnostic,
): TurnDiagnostic {
  const serverPayload: TurnDiagnostic = { ...diagnostic, client: null };
  return db.transaction(() => {
    stmt(
      db,
      `INSERT INTO turn_diagnostics(request_id, conversation_id, owner_id, server_json, client_json, created_at, updated_at)
       VALUES (@request_id, @conversation_id, @owner_id, @server_json, NULL, @now, @now)
       ON CONFLICT(request_id) DO UPDATE SET
         server_json = excluded.server_json,
         client_json = CASE WHEN @has_model_text THEN turn_diagnostics.client_json END,
         updated_at = excluded.updated_at`,
    ).run({
      request_id: diagnostic.requestId,
      conversation_id: diagnostic.conversationId,
      owner_id: ownerId,
      server_json: JSON.stringify(serverPayload),
      has_model_text: Number(diagnostic.serverFirstTextAt !== null),
      now,
    });
    const row = stmt(db, "SELECT server_json, client_json FROM turn_diagnostics WHERE request_id = ?")
      .get(diagnostic.requestId) as TurnDiagnosticRow;
    return mergeRow(row)!;
  })();
}

export function saveClientTurnTiming(
  db: AgentDatabase,
  now: string,
  scope: { requestId: string; conversationId: string; ownerId: string },
  timing: ClientFirstDisplayTiming,
): TurnDiagnostic | null {
  // 两个标签可能先后上报同一回合。只有更完整的本页发送样本才能提升已有恢复样本。
  // 仅有工具成果的回合可以有业务助手消息；服务端观察到模型正文才接纳首字计时。
  const row = stmt(db, `INSERT INTO turn_diagnostics(request_id, conversation_id, owner_id, client_json, created_at, updated_at)
    VALUES (@requestId, @conversationId, @ownerId, @client, @now, @now)
    ON CONFLICT(request_id) DO UPDATE SET client_json = excluded.client_json, updated_at = excluded.updated_at
    WHERE (server_json IS NULL OR json_extract(server_json, '$.serverFirstTextAt') IS NOT NULL)
      AND (client_json IS NULL OR (json_extract(client_json, '$.source') = 'reconnected' AND @promote))
    RETURNING server_json, client_json`).get({
    ...scope, now, client: JSON.stringify(timing), promote: Number(timing.source === "submitted" && timing.clientTtftMs !== null),
  }) as TurnDiagnosticRow | undefined;
  return row ? mergeRow(row) : null;
}

export function publishTurnDiagnostic(diag: TurnDiagnostic, record: TurnDiagnosticEvent["record"], log?: (line: string) => void): void {
  // 同一 requestId 的后到计时更新原记录；回合计数只消费 finalized。
  if (turnDiagnostics.hasSubscribers) turnDiagnostics.publish({ ...diag, record });
  log?.(`${formatTurnDiagnostic(diag)} record=${record}`);
}

export function readTurnDiagnosticRecord(db: AgentDatabase, requestId: string): TurnDiagnostic | null {
  const row = stmt(db, "SELECT server_json, client_json FROM turn_diagnostics WHERE request_id = ?")
    .get(requestId) as TurnDiagnosticRow | undefined;
  if (!row) return null;
  return mergeRow(row);
}

function cleanToken(value: string): string {
  return value.replace(/\s+/g, "_");
}

export function formatTurnDiagnostic(diag: TurnDiagnostic): string {
  const modelPart = diag.model
    ? `${cleanToken(diag.model.connectionId)}/${cleanToken(diag.model.modelId)}(api=${cleanToken(diag.model.api)},thinking=${diag.model.thinkingLevel})`
    : "none";
  const client = diag.client;
  const ms = (value: number | null) => value === null ? "na" : `${value}ms`;
  const clientPart = client === null ? "na" : `${client.clientTtftMs === null ? "null" : ms(client.clientTtftMs)}`
    + `(${client.attachmentWaitMs === undefined ? "" : `attachment_wait=${ms(client.attachmentWaitMs)},`}`
    + `submit_to_ack=${ms(client.submitToAckMs)},ack_to_first=${ms(client.ackToFirstDeltaMs)},`
    + `stream_open_to_first=${ms(client.streamOpenToFirstDeltaMs)},first_to_raf=${ms(client.deltaToPaintMs)},src=${client.source})`;
  const routeSwitches = Array.isArray(diag.routeSwitches) ? diag.routeSwitches : [];
  const upstreamItems = diag.upstreamCalls.map(call => {
    const resp = call.responseOffsetMs != null && call.responseLatencyMs != null
      ? ` resp=+${call.responseOffsetMs}ms(${call.responseLatencyMs}ms)`
      : "";
    const firstContent = call.firstContentOffsetMs != null && call.firstContentKind != null
      ? ` 1st_content=${call.firstContentKind}@+${call.firstContentOffsetMs}ms`
      : "";
    const firstText = call.firstTextOffsetMs != null ? ` 1st_text=+${call.firstTextOffsetMs}ms` : "";
    const status = call.responseStatus !== null ? String(call.responseStatus) : "na";
    const err = call.failureCategory ? ` err=${call.failureCategory}` : "";
    const tok = call.tokens ? ` in=${call.tokens.input} out=${call.tokens.output}` : "";
    const callModel = call.model && (routeSwitches.length > 0 || call.model.modelId !== diag.model?.modelId)
      ? ` model=${cleanToken(call.model.connectionId)}/${cleanToken(call.model.modelId)}`
      : "";
    return `[#${call.ordinal} ${call.purpose}#${call.attempt}${callModel} @+${call.startOffsetMs}ms..${call.endOffsetMs}ms dur=${call.durationMs}ms${resp}${firstContent}${firstText} status=${status} stop=${cleanToken(call.stopReason)}${err}${tok}]`;
  }).join(",");
  const switchItems = routeSwitches.map(sw => {
    const fromPart = sw.fromModel ? `${cleanToken(sw.fromModel.connectionId)}/${cleanToken(sw.fromModel.modelId)}` : "none";
    const toPart = `${cleanToken(sw.toModel.connectionId)}/${cleanToken(sw.toModel.modelId)}`;
    const statusPart = sw.responseStatus !== null ? ` status=${sw.responseStatus}` : "";
    return `[#${sw.ordinal} ${sw.kind} reason=${sw.reason} ${fromPart}->${toPart}${statusPart} @+${sw.offsetMs}ms dur=${sw.switchDurationMs}ms]`;
  }).join(",");
  const toolItems = diag.tools.map(tool =>
    `[#${tool.ordinal} ${cleanToken(tool.label)} @+${tool.startOffsetMs}ms..${tool.endOffsetMs}ms dur=${tool.durationMs}ms ${tool.failed ? "fail" : "ok"}]`,
  ).join(",");
  const retryItems = diag.retries.map(retry =>
    `[#${retry.ordinal} ${retry.kind} attempt=${retry.attempt}/${retry.maxAttempts} cat=${retry.failureCategory} plan=${retry.plannedDelayMs}ms actual=${retry.actualBackoffMs}ms${retry.completed ? "" : " aborted"}]`,
  ).join(",");

  const parts = [
    "[frame.turn.diagnostic]",
    `req=${cleanToken(diag.requestId)}`,
    `conv=${cleanToken(diag.conversationId)}`,
    `msg=${cleanToken(diag.messageId)}`,
    `epoch=${diag.epoch}`,
    `model=${modelPart}`,
    `outcome=${diag.outcome}`,
    ...(diag.abortReason ? [`abort=${cleanToken(diag.abortReason)}`] : []),
    ...(diag.failureCategory ? [`failure=${diag.failureCategory}`] : []),
    `queue=${diag.queueMs}ms`,
    `prepare=${diag.prepareMs !== null ? `${diag.prepareMs}ms` : "na"}`,
    `server_ttft=${diag.serverTtftMs !== null ? `${diag.serverTtftMs}ms` : "na"}`,
    `client_ttft=${clientPart}`,
    `turn=${diag.turnElapsedMs !== null ? `${diag.turnElapsedMs}ms` : "na"}`,
    `total=${diag.totalServerMs}ms`,
    `upstream=${diag.summary.upstreamCallCount}(total=${diag.summary.upstreamTotalMs}ms:${upstreamItems})`,
    `tools=${diag.summary.toolCallCount}(total=${diag.summary.toolTotalMs}ms:${toolItems})`,
    `retries=${diag.summary.retryCount}(backoff=${diag.summary.retryBackoffTotalMs}ms:${retryItems})`,
    ...(routeSwitches.length > 0 ? [`route_switches=${routeSwitches.length}(${switchItems})`] : []),
    `output={deltas:${diag.summary.deltaCount},chars:${diag.summary.outputChars}}`,
  ];
  return parts.join(" ");
}
