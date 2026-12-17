import { imagesForUploads } from "./conversation-uploads.js";
import type { ProductionBlobs } from "./production-blobs.js";
import type { AgentSession, AgentSessionEvent, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { ArtifactDraftStream } from "./artifact-drafts.js";
import { AgentError, AgentToolError } from "./errors.js";
import type { AgentDatabase } from "./db.js";
import { splitUtf16Safe, type EventHub } from "./event-log.js";
import type { PiModelSelection, PiRuntimeHost, ConversationSession } from "./pi-runtime.js";
import type { ActiveRequestContext, CrashPointHook } from "./pi-tools.js";
import type {
  ContextStatus, RequestProgress, RequestProgressStep, Target, ModelBinding, ModelEntry, FeedbackNote, LibrarySelection, ReviewConfirmation, ReviewContext, UploadAttachment,
} from "../../shared/agent/generated/contracts.js";
import {
  claimNextRequest, emptyReferences, finalizeRequestMessages, getConversation, insertMessage,
  markRequestTerminal, nextSeq, touchConversation, saveAssistantMessage, recordRequestProgress, type RequestRow,
} from "./conversation-store.js";
import { batchReadRevisionDigests } from "./artifact-store.js";
import { getWorkRow, listWorkRows, relatedWorkFeedback, batchWorkProjections } from "./creative-work.js";
import type { CreativeSkill, CreativeToolContext } from "./creative-runner.js";
import { confirmationWorkQuery, readTurnDirectorContext, readTurnEnvelope, referencedTurnProposals } from "./turn-context.js";
import {
  CONTINUATION_ACTIVE_TOOLS,
  finishContinuationTurn,
  getContinuationForRequest,
  listActiveContinuationsForConversation,
  markInterruptedContinuation,
  readContinuationAllowedAssets,
  startContinuationTurn,
  toActiveContinuationContext,
} from "./director/continuation.js";
import type { AgentClock } from "./util.js";
import {
  publishTurnDiagnostic,
  NativeTurnTiming,
  saveServerTurnDiagnostic,
  type ProviderFailureCategory,
} from "./turn-diagnostics.js";

// 每会话一个 runner：串行领取队列（单前台写入者），持有一个 Pi 会话。
// steer/stop 都先在事务里验证再作用到内存状态；current 在 prompt 返回后同步清空，
// 防止“旧 steer 留给下个话题”（SDK 的 steer 在非流式时会排入下一次回合）。
// 模型按每条请求的冻结绑定解析：编辑配置不影响已接收请求，缺版本如实失败。

export interface TransientRetryPolicy {
  maxRetries: number;
  delaysMs: readonly number[];
}

const DEFAULT_TRANSIENT_RETRY: TransientRetryPolicy = {
  maxRetries: 3,
  delaysMs: [1500, 3000, 5000],
};

export interface ExecutorOptions {
  blobs?: ProductionBlobs;
  db: AgentDatabase;
  clock: AgentClock;
  hub: EventHub;
  host: PiRuntimeHost;
  /** 每回合 context 构造时读取当前媒体目录；不提供时媒体不出现在回合上下文。 */
  mediaModels?: () => ModelEntry[];
  productionAvailable?: boolean;
  toolFactory: (holder: { current: ActiveRequestContext | null }) => ToolDefinition[];
  /** 隔离创作环境的 Skill 资源目录；提供时原生创作工具按当前明确作品绑定工作区。 */
  creativeSkills?: () => CreativeSkill[];
  /** 作品库选材输入准备（§11.7 来源6/7）：回合开始且动作来源消息明确指向作品时触发；不提供时无输入准备。 */
  prepareLibraryInputs?: (ownerId: string, conversationId: string, workId: string) => Promise<void>;
  limits?: { turnMs: number; maxToolCalls: number };
  /** 上游零输出瞬时 5xx / 限流自动退避策略；仅在零工具调用、零输出文本时触发。 */
  transientRetry?: TransientRetryPolicy;
  /** 实例级单行脱敏诊断日志出口（生产入口注入 console.info；测试按需注入，默认静默）。 */
  diagnosticLog?: (line: string) => void;
  /** 崩溃窗口注入（SIGKILL 测试）；after-claim / before-finalize 等点位见 runTurn。 */
  crashPoint?: CrashPointHook;
}

type AbortReason = "timeout" | "tool_limit" | "stopped_pending" | null;

interface CurrentTurn {
  requestId: string;
  epoch: number;
  abortReason: AbortReason;
}

const TOOL_NAMES = [
  "read_artifact", "deliver_artifacts", "prepare_production", "publish_project", "render_project", "edit_video",
  "read_proposal", "read_run", "list_production", "list_library_assets", "import_library_asset",
  "search_materials", "read_material_batch", "read_trends", "import_material", "dub_free", "create_subtitles",
  "start_work", "read_work", "confirm_review", "record_work_feedback", "update_work_memory", "capture_video_frame", "review_media", "read_skill_file",
] as const;

const TOOL_PROGRESS_LABELS: Record<string, string> = {
  search_materials: "搜索素材", read_material_batch: "核对素材", import_material: "导入素材",
  read_trends: "读取选题参考", read_artifact: "查看作品内容", deliver_artifacts: "交付新版本",
  edit_video: "处理剪辑请求", publish_project: "保存制作工程", render_project: "提交视频渲染", prepare_production: "准备制作提案",
  read_run: "检查制作进展", list_production: "检查制作记录", list_library_assets: "查找作品库素材", import_library_asset: "本地复用作品库素材", read_proposal: "核对制作提案",
  dub_free: "生成配音", create_subtitles: "识别音轨并生成字幕", start_work: "准备作品", read_work: "核对作品版本",
  confirm_review: "记录认可", record_work_feedback: "记录修改意见", update_work_memory: "更新作品创作记忆", capture_video_frame: "截取视频静态帧", review_media: "本机核对画面和声音", read_skill_file: "读取创作方法",
  read: "读取创作文件", write: "编写创作文件", edit: "修改创作文件", bash: "执行创作步骤",
};

export class ConversationRunner {
  current: CurrentTurn | null = null;
  private sessionHandle: ConversationSession | null = null;
  private normalActiveToolNames: string[] | null = null;
  private loopPromise: Promise<void> | null = null;
  private subscribed = false;
  private closing = false;
  private kickPending = false;
  private pendingSkillReload = false;
  private pendingSessionInvalidate = false;
  private reloadingSkills: Promise<void> | null = null;
  private readonly steering = new Map<string, Promise<"applied" | "not_running">>();

  constructor(
    readonly conversationId: string,
    private readonly options: ExecutorOptions,
    private readonly holder: { current: ActiveRequestContext | null },
  ) {}

  get session(): AgentSession | null {
    return this.sessionHandle?.session ?? null;
  }

  /** 本轮执行中（含领取循环未退出或正在刷新技能）的 Runner 不参与空闲回收。 */
  get busy(): boolean {
    return this.current !== null || this.loopPromise !== null || this.reloadingSkills !== null;
  }

  kick(): void {
    if (this.closing) return;
    if (this.loopPromise) { this.kickPending = true; return; }
    this.loopPromise = this.loop()
      .catch(error => {
        process.emitWarning(`agent runner ${this.conversationId} 异常退出: ${String(error)}`);
      })
      .finally(() => {
        this.loopPromise = null;
        if (this.kickPending && !this.closing) { this.kickPending = false; this.kick(); }
      });
  }

  private async loop(): Promise<void> {
    while (!this.closing) {
      if (this.reloadingSkills) await this.reloadingSkills;
      await this.applyDeferredSessionUpdates();
      const claimedAt = this.options.clock();
      const claimed = this.options.db.transaction(() =>
        claimNextRequest(this.options.db, claimedAt, this.conversationId))();
      if (!claimed) return;
      const claimPerfNow = performance.now();
      // 崩溃窗口：领取已提交、检查点尚未写入。
      this.options.crashPoint?.("after-claim");
      await this.runTurn(claimed.row, claimed.epoch, claimedAt, claimPerfNow);
      await this.applyDeferredSessionUpdates();
    }
  }

  private disposeSessionHandle(): void {
    this.sessionHandle?.session.dispose();
    this.sessionHandle = null;
    this.normalActiveToolNames = null;
    this.subscribed = false;
  }

  private applyTurnToolPolicy(session: AgentSession, isContinuation: boolean): void {
    const baseline = this.normalActiveToolNames ?? session.getActiveToolNames();
    this.normalActiveToolNames = baseline;
    const target = isContinuation
      ? CONTINUATION_ACTIVE_TOOLS.filter(name => baseline.includes(name))
      : baseline;
    const current = session.getActiveToolNames();
    if (current.length !== target.length || current.some((name, index) => name !== target[index])) {
      session.setActiveToolsByName([...target]);
    }
  }

  private restoreNormalTools(): void {
    const session = this.session;
    if (!session || !this.normalActiveToolNames) return;
    const current = session.getActiveToolNames();
    const baseline = this.normalActiveToolNames;
    if (current.length !== baseline.length || current.some((name, index) => name !== baseline[index])) {
      session.setActiveToolsByName([...baseline]);
    }
  }

  private async performSkillReload(): Promise<void> {
    const session = this.session;
    if (!session) return;
    // 就地暂存原生会话当前的模型与档位：reload 会清除 applyOverrides，恢复后下一条请求
    // 再按自己的冻结绑定解析；不新增 runner 长期配置缓存，也不读当前默认。
    const selection = session.model ? { model: session.model, thinkingLevel: session.thinkingLevel } : null;
    await session.reload();
    if (selection) await this.options.host.applySessionModel(session, selection);
    this.normalActiveToolNames = session.getActiveToolNames();
  }

  private async applyDeferredSessionUpdates(): Promise<void> {
    if (this.pendingSessionInvalidate) {
      this.pendingSessionInvalidate = false;
      this.pendingSkillReload = false;
      this.disposeSessionHandle();
      return;
    }
    if (this.pendingSkillReload) {
      this.pendingSkillReload = false;
      try {
        await this.performSkillReload();
      } catch (error) {
        process.emitWarning(`agent runner ${this.conversationId} 延迟刷新 Skill 失败: ${String(error)}`);
        this.disposeSessionHandle();
      }
    }
  }

  private async ensureSession(piSessionId: string, recoveryCheckpoint: string | undefined, selection: PiModelSelection): Promise<AgentSession> {
    if (this.sessionHandle) {
      // 已有会话空闲时切换到本请求的冻结模型与推理档位；同一模型也要应用本请求档位。
      await this.options.host.applySessionModel(this.sessionHandle.session, selection);
      return this.sessionHandle.session;
    }
    const handle = await this.options.host.openConversationSession(
      this.conversationId,
      piSessionId,
      this.options.toolFactory(this.holder).map(tool => ({
        ...tool,
        execute: async (...args) => {
          const current = this.current;
          if (!current || current.abortReason || !this.holder.current) throw new AgentToolError("REQUEST_NOT_RUNNING", "本回合已结束。");
          const count = this.toolCallCounts.get(current.requestId) ?? 0;
          if (count >= (this.options.limits?.maxToolCalls ?? 32)) {
            this.endEarly("tool_limit");
            throw new AgentToolError("REQUEST_NOT_RUNNING", "本回合达到工具调用上限。");
          }
          this.toolCallCounts.set(current.requestId, count + 1);
          const result = await tool.execute(...args);
          this.options.hub.notifyCommitted(this.conversationId);
          return result;
        },
      })),
      [...TOOL_NAMES],
      selection,
      recoveryCheckpoint,
      () => this.currentContext(),
      () => this.currentCreativeContext(),
      {
        onContextReady: () => this.nativeTiming?.onContextReady(),
        onProviderRequest: () => this.nativeTiming?.onProviderRequest(),
        onProviderResponse: status => this.nativeTiming?.onProviderResponse(status),
        isContinuationTurn: () => Boolean(this.holder.current?.continuation),
      },
    );
    if (!this.subscribed) {
      handle.session.subscribe(event => this.onSessionEvent(event));
      this.subscribed = true;
    }
    this.sessionHandle = handle;
    this.normalActiveToolNames = handle.session.getActiveToolNames();
    return handle.session;
  }

  private onSessionEvent(event: AgentSessionEvent): void {
    const current = this.current;
    if (!current) return;
    const { requestId } = current;
    const toolLabel = event.type === "tool_execution_start" || event.type === "tool_execution_end"
      ? (Object.hasOwn(TOOL_PROGRESS_LABELS, event.toolName) ? TOOL_PROGRESS_LABELS[event.toolName] : "处理创作步骤") : undefined;
    this.nativeTiming?.observe(event, toolLabel);
    // 最近事件仅用于告警定位；turn_end 等收尾事件无法确定失败发生在哪一层。
    if (event.type === "turn_start" || event.type === "turn_end" || event.type === "message_start"
      || event.type === "message_end" || event.type === "tool_execution_start" || event.type === "tool_execution_end"
      || event.type === "compaction_start" || event.type === "compaction_end") {
      const role = event.type === "message_start" || event.type === "message_end" ? `:${event.message.role}` : "";
      this.lastNativeBoundary = { type: `${event.type}${role}`, at: performance.now() };
    }
    // steering 的真实来源只在 Pi 原生接收这条用户消息时绑定；未被接收的 steer 不冒用。
    if (event.type === "message_start" && event.message.role === "user" && this.holder.current) {
      const text = userMessageText(event.message);
      const index = this.pendingSteerSources.findIndex(entry => entry.text === text);
      if (index !== -1) {
        const [entry] = this.pendingSteerSources.splice(index, 1);
        const messageId = entry!.accept();
        this.holder.current.actionSourceMessageId = messageId;
        // 新消息带明确作品时按它重新明确：本回合先前的激活让位（§11.6 S7）；
        // 无明确指向时保留当前激活，也不经旧 request target 拉回旧目标。
        const request = this.freshRequest(current.requestId);
        const message = this.options.db.prepare("SELECT target_json, feedback_json, review_context_json FROM messages WHERE id=?")
          .get(messageId) as { target_json: string | null; feedback_json: string | null; review_context_json: string | null } | undefined;
        if (message && request && this.explicitWorkId(request, message, messageId) !== null) {
          delete this.holder.current.activatedWorkId;
        }
      }
    }
    if (!current.abortReason) this.draftStream?.accept(event);
    if (event.type === "turn_start") {
      this.modelProgressLabel = null;
      this.reportModelProgress("等待模型响应");
    }
    if (event.type === "message_start" && event.message.role === "assistant") {
      this.replaceDelta = true;
      this.stepStreamedText = false;
      this.stepToolCalls = 0;
    }
    if (event.type === "message_update" && !current.abortReason) {
      const delta = event.assistantMessageEvent;
      if (delta.type === "thinking_start") this.reportModelProgress("分析下一步");
      if (delta.type === "text_start") this.reportModelProgress("生成回复");
      if (delta.type === "toolcall_start") this.reportModelProgress("准备工具操作");
    }
    if (!current.abortReason && (event.type === "tool_execution_start" || event.type === "tool_execution_end")) {
      if (event.type === "tool_execution_start") this.stepToolCalls += 1;
      const label = toolLabel!;
      const prior = this.progressSteps.find(step => step.id === event.toolCallId);
      const candidate: unknown = event.type === "tool_execution_start"
        ? event.args?.workId ?? (["read", "write", "edit", "bash"].includes(event.toolName) ? this.currentCreativeContext()?.workId : undefined)
        : prior?.workId ?? (event.toolName === "start_work" && !event.isError ? event.result?.details?.workId : undefined);
      const work = typeof candidate === "string" && this.holder.current
        ? getWorkRow(this.options.db, this.holder.current.actorId, candidate) : undefined;
      const workId = work?.conversation_id === this.conversationId ? work.id : undefined;
      const step: RequestProgressStep = { id: event.toolCallId, label,
        state: event.type === "tool_execution_start" ? "running" : event.isError ? "failed" : "completed",
        updatedAt: this.options.clock(), ...(workId ? { workId } : {}) };
      // 只保留最近八步；不从工具参数、输出或思考内容推测未发生的步骤。
      this.progressSteps = [...this.progressSteps.filter(item => item.id !== step.id), step].slice(-8);
      this.reportProgress(event.type === "tool_execution_start" ? "tool_running" : event.isError ? "tool_failed" : "tool_completed", label, workId);
    }
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta" && !current.abortReason) {
      const rawDelta = event.assistantMessageEvent.delta;
      if (rawDelta.length === 0) return;
      this.streamedText = true;
      this.stepStreamedText = true;
      const chunks = splitUtf16Safe(rawDelta, 16_000);
      let seq = this.deltaSequences.get(requestId) ?? 0;
      for (const chunk of chunks) {
        this.nativeTiming?.recordDelta(chunk.length);
        this.options.hub.emitDelta(this.conversationId, {
          requestId,
          messageId: `msg-${requestId.slice(4)}`,
          sequence: seq,
          text: chunk,
          ...(this.replaceDelta ? { replace: true } : {}),
        });
        this.replaceDelta = false;
        seq += 1;
      }
      this.deltaSequences.set(requestId, seq);
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      const text = event.message.content.filter(block => block.type === "text").map(block => block.text).join("");
      // durationMs/timestamp 是 pi-ai 在消息体上原生携带的单次请求时长（单调钟）；缺失就不猜。
      const timing = event.message as { durationMs?: unknown };
      this.assistantEnd = { text: text.trim() ? text : this.assistantEnd?.text ?? "",
        stopReason: event.message.stopReason,
        ...(event.message.errorMessage !== undefined ? { errorMessage: event.message.errorMessage } : {}),
        ...(typeof timing.durationMs === "number" ? { durationMs: timing.durationMs } : {}) };
    }
    if ((event.type === "compaction_start" || event.type === "compaction_end") && event.reason !== "manual") {
      const status: ContextStatus = event.type === "compaction_start"
        ? { requestId, sequence: this.contextSequence++, phase: "compacting", reason: event.reason, willRetry: null }
        : { requestId, sequence: this.contextSequence++, phase: event.aborted ? "cancelled" : event.result ? "compacted" : "failed",
          reason: event.reason, willRetry: event.willRetry };
      this.options.hub.emitContextStatus(this.conversationId, status);
      if (event.type === "compaction_end") {
        this.compactionFailed = status.phase === "failed";
        // 只有 SDK 明确进入本请求的 compact-and-retry 时，才允许同参数提案回放。
        if (event.reason === "overflow" && event.willRetry && event.result && this.holder.current) {
          this.holder.current.nativeRecovery = true;
        }
        if (event.result) this.options.crashPoint?.("after-auto-compaction");
      }
    }
  }

  private draftStream: ArtifactDraftStream | null = null;
  private contextSequence = 0;
  private progressSequence = 0;
  private progressSteps: RequestProgressStep[] = [];
  private replaceDelta = true;
  private modelProgressLabel: string | null = null;
  private reportModelProgress(label: string): void {
    if (this.current?.abortReason || this.modelProgressLabel === label) return;
    this.modelProgressLabel = label;
    this.reportProgress("thinking", label, this.currentCreativeContext()?.workId ?? undefined);
  }
  private reportProgress(phase: RequestProgress["phase"], label: string, workId?: string): void {
    if (!this.current) return;
    const progress: RequestProgress = {
      requestId: this.current.requestId, sequence: this.progressSequence++, phase, label, updatedAt: this.options.clock(),
      steps: this.progressSteps, ...(workId ? { workId } : {}),
    };
    recordRequestProgress(this.options.db, this.current.requestId, this.current.epoch, progress);
    this.options.hub.emitProgress(this.conversationId, progress);
  }
  private compactionFailed = false;
  private streamedText = false;
  private stepStreamedText = false;
  private stepToolCalls = 0;
  private assistantEnd: { text: string; stopReason: string; errorMessage?: string; durationMs?: number } | null = null;
  /** 本回合最近一次原生边界事件（失败归因用；见 onSessionEvent 顶部说明）。 */
  private lastNativeBoundary: { type: string; at: number } | null = null;
  private nativeTiming: NativeTurnTiming | null = null;
  private readonly deltaSequences = new Map<string, number>();
  private readonly toolCallCounts = new Map<string, number>();
  private retryAbort: AbortController | null = null;
  /** Pi 可能在 steer 的 Promise 返回前消费消息，以同一受理动作绑定确切的用户来源。 */
  private readonly pendingSteerSources: { text: string; accept: () => string }[] = [];

  private endEarly(reason: Exclude<AbortReason, null>): void {
    if (!this.current || this.current.abortReason) return;
    this.current.abortReason = reason;
    this.nativeTiming?.markAborted();
    this.draftStream?.close();
    this.holder.current = null;
    this.retryAbort?.abort();
    void this.abortSession();
  }

  private currentAbortReason(): AbortReason {
    return this.current?.abortReason ?? null;
  }

  private sleepRetry(delayMs: number): Promise<boolean> {
    if (this.currentAbortReason()) return Promise.resolve(false);
    if (delayMs <= 0) return Promise.resolve(true);
    return new Promise(resolve => {
      const controller = new AbortController();
      this.retryAbort = controller;
      const done = (completed: boolean) => {
        if (this.retryAbort === controller) this.retryAbort = null;
        resolve(completed);
      };
      const timer = setTimeout(() => done(true), delayMs);
      controller.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        done(false);
      }, { once: true });
    });
  }

  private async abortSession(): Promise<void> {
    try {
      await this.session?.abort();
    } catch {
      // 回合结束路径在 finalize 兜底；abort 失败只影响能否提前中断。
    }
  }

  // 用户消息直接指向的作品：新组模型认可、旧阶段确认（历史行）与消息声明的
  // reviewContext（C2/F05，继续按钮随消息指向作品与组）都是真实用户表达。
  // 原消息 target 只负责初始化：steering 被原生接收后按 steering 行的指向解析，
  // 无明确指向时不回退原消息 target 拉回旧目标（§11.6 S7）。
  private explicitWorkId(request: Pick<RequestRow, "target_json" | "message_id">, message: { target_json: string | null; feedback_json: string | null; review_context_json: string | null }, actionSourceMessageId: string, confirmedWork?: string | null): string | null {
    const note = message.feedback_json ? JSON.parse(message.feedback_json) as FeedbackNote : null;
    const messageTarget = message.target_json ? JSON.parse(message.target_json) as Target : null;
    const reviewContext = message.review_context_json ? JSON.parse(message.review_context_json) as ReviewContext : null;
    const initialTarget = actionSourceMessageId === request.message_id && request.target_json
      ? JSON.parse(request.target_json) as Target : null;
    const feedbackTarget = note ? messageTarget : messageTarget ?? initialTarget;
    const explicit = note?.workId ?? feedbackTarget?.workId ?? reviewContext?.workId;
    if (explicit) return explicit;
    if (confirmedWork !== undefined) return confirmedWork;
    const result = this.options.db.prepare(confirmationWorkQuery).pluck().get({ sourceId: actionSourceMessageId }) as string | undefined;
    return result ?? null;
  }

  private effectiveEditWorkId(request: RequestRow, message: { target_json: string | null; feedback_json: string | null; review_context_json: string | null }, actionSourceMessageId: string): string | null {
    const explicit = this.holder.current?.activatedWorkId ?? this.explicitWorkId(request, message, actionSourceMessageId);
    if (explicit) return explicit;
    const works = listWorkRows(this.options.db, this.conversationId, 2);
    return works.length === 1 ? works[0]!.id : null;
  }

  // 原生创作工具的工作区上下文：有效作品 = 本回合最近一次成功显式激活
  // （start_work / read_work activate），其次当前动作来源消息的明确指向，
  // 再次会话唯一作品。原消息 target 只负责初始化——成功激活后不能在每次
  // 原生调用时被它重新覆盖；不明确时只读 Skill 资源，不进入工程。每次原生
  // 调用重新解析，不捕获首次的作品闭包；无指向的后续调用不覆盖激活（§11.6 S7）。
  private currentCreativeContext(): CreativeToolContext | null {
    const current = this.current;
    if (!current || current.abortReason || !this.holder.current || this.holder.current.continuation) return null;
    const request = this.freshRequest(current.requestId);
    if (!request || request.state !== "running" || request.execution_epoch !== current.epoch || request.stop_requested) return null;
    const message = this.options.db.prepare("SELECT target_json, feedback_json, review_context_json FROM messages WHERE id=?")
      .get(this.holder.current.actionSourceMessageId) as { target_json: string | null; feedback_json: string | null; review_context_json: string | null } | undefined;
    if (!message) return null;
    const workId = this.effectiveEditWorkId(request, message, this.holder.current.actionSourceMessageId);
    return {
      conversationId: this.conversationId, workId, executionId: "project",
      deliveryClosed: request.delivery_closed === 1,
      ...(workId === null ? { readOnly: true } : {}),
      skills: this.options.creativeSkills?.() ?? [],
    };
  }

  private currentContext(): string | null {
    const current = this.current;
    if (!current || current.abortReason || !this.holder.current) return null;
    const sourceId = this.holder.current.actionSourceMessageId;
    const envelope = readTurnEnvelope(this.options.db, current.requestId, sourceId, current.epoch);
    if (!envelope) return null;
    const { request, message } = envelope;
    const artifacts = batchReadRevisionDigests(this.options.db, this.conversationId, request.owner_id, 50);
    const works = batchWorkProjections(this.options.db, request.owner_id, this.conversationId, 50);
    const references = JSON.parse(message.references_json) as { proposalIds: string[]; artifacts: { artifactId: string }[] };
    // 消息声明的组审阅指向（C2/F05）：与 target 互斥，双作品会话里随消息明确当前对象。
    const reviewContext = message.review_context_json ? JSON.parse(message.review_context_json) as ReviewContext : null;
    const note = message.feedback_json ? JSON.parse(message.feedback_json) as FeedbackNote : null;
    const messageTarget = message.target_json ? JSON.parse(message.target_json) as Target : null;
    const target = messageTarget ?? (this.holder.current.actionSourceMessageId === request.message_id && request.target_json
      ? JSON.parse(request.target_json) as Target : null);
    const feedbackTarget = note ? messageTarget : target;
    const explicitWorkId = this.explicitWorkId(request, message, sourceId, envelope.confirmedWork);
    const editingWorkId = this.holder.current.activatedWorkId ?? explicitWorkId ?? (works.length === 1 ? works[0]!.id : null);
    const artifactIds = new Set(references.artifacts.map(item => item.artifactId));
    if (feedbackTarget) artifactIds.add(feedbackTarget.artifactId);
    // 明确的意见归属优先；采用的独立稿没有 artifacts.work_id，按事项的真实来源识别。
    const referencedWorkIds = works.filter(work => explicitWorkId ? work.id === explicitWorkId :
      artifacts.some(artifact => artifact.workId === work.id && artifactIds.has(artifact.artifactId)) ||
      work.reviewGroups.some(group => group.items.some(item => [item.draft, item.approved].some(source =>
        source?.kind === "artifact_revision" && artifactIds.has(source.artifactId)))))
      .map(work => work.id);
    for (const work of works.filter(item => referencedWorkIds.includes(item.id))) {
      for (const group of work.reviewGroups) {
        for (const item of group.items) {
          for (const source of [item.draft, item.approved]) {
            if (source?.kind === "artifact_revision") artifactIds.add(source.artifactId);
          }
        }
      }
    }
    const feedback = relatedWorkFeedback(this.options.db, this.conversationId,
      { workIds: referencedWorkIds, artifactIds: [...artifactIds] });
    const referencedProposals = referencedTurnProposals(this.options.db, request.owner_id, this.conversationId, references.proposalIds);
    const activeContinuations = envelope.activeContinuations;
    const enabledFreeKinds = [...new Set(envelope.services.flatMap(service => service.kinds))];
    const directorContext = envelope.hasDirectorData
      ? readTurnDirectorContext(this.options.db, request.owner_id, this.conversationId, editingWorkId, enabledFreeKinds)
      : null;
    const activeCont = this.holder.current.continuation;
    const contRow = activeCont ? getContinuationForRequest(this.options.db, request.id) : undefined;
    const allowedAssets = contRow ? readContinuationAllowedAssets(this.options.db, contRow) : undefined;
    const allowedRevisionSet = allowedAssets ? new Set(allowedAssets.revisions.map(item => item.revisionId)) : null;
    const scopedWorks = activeCont ? works.filter(work => work.id === activeCont.workId) : works;
    const scopedArtifacts = activeCont && allowedRevisionSet
      ? artifacts.filter(artifact => artifact.headRevisionId !== null && allowedRevisionSet.has(artifact.headRevisionId))
      : artifacts;
    const scopedProductionIndex = activeCont
      ? {
          proposals: {
            items: envelope.productionIndex.proposals.items.filter(item => item.id === activeCont.proposalId),
            nextCursor: null,
          },
          runs: {
            items: envelope.productionIndex.runs.items.filter(item =>
              item.id === activeCont.triggerRunId
              || (contRow?.delivery_run_id !== null && item.id === contRow?.delivery_run_id)),
            nextCursor: null,
          },
        }
      : envelope.productionIndex;
    const context = {
      conversationId: this.conversationId,
      requestId: request.id,
      actionSourceMessageId: this.holder.current.actionSourceMessageId,
      reviewConfirmation: message.review_confirmation_json ? JSON.parse(message.review_confirmation_json) as ReviewConfirmation : null,
      target,
      editingWorkId,
      reviewContext,
      feedback,
      // G4-2：本条消息带入的作品库选材（来源定稿视频与准确素材/工程文件）；
      // 物化后的会话内修订已在 references.artifacts 与 artifacts 清单里，可直接 read_artifact。
      librarySelections: activeCont ? [] : (message.library_selections_json ? JSON.parse(message.library_selections_json) as LibrarySelection[] : []),
      // §11.7 来源7：当前明确作品已准备的选材输入位置（inputs/library/ 下，原字节），
      // 由持久行重新解析，不靠客户端临时 state；未准备或只读回退时为空。
      libraryInputs: activeCont ? [] : envelope.inputs.filter(input => input.work === editingWorkId).map(({ source_key, path }) => ({ source_key, path })),
      referencedProposals: activeCont ? referencedProposals.filter(item => item.id === activeCont.proposalId) : referencedProposals,
      works: scopedWorks,
      referencedWorkIds: activeCont ? [activeCont.workId] : referencedWorkIds,
      materialBatches: activeCont ? [] : envelope.batches,
      // 当前实际可用（已启用且凭据齐全）的素材来源与各自支持的类型；未启用的来源不出现在能力里。
      materialServices: activeCont ? [] : envelope.services,
      mediaModels: activeCont ? [] : (this.options.mediaModels?.() ?? []),
      productionAvailable: this.options.productionAvailable ?? false,
      productionIndex: scopedProductionIndex,
      lockedArtifactIds: envelope.locks,
      artifacts: scopedArtifacts,
      proposalsPreparedThisRequest: envelope.prepared,
      deliveryClosed: request.delivery_closed === 1,
      ...(activeCont ? { activeContinuation: allowedAssets ? { ...activeCont, allowedAssets } : activeCont } : {}),
      ...(activeContinuations.length > 0 ? { activeContinuations } : {}),
      ...(directorContext ? { directorContext } : {}),
    };
    return `[frame-current-state]${JSON.stringify(context)}\n这是本请求的当前业务状态，历史状态记录不代表当前事实；业务工具仍以数据库校验为准，模型输出不是制作授权。`;
  }

  private async runTurn(request: RequestRow, epoch: number, claimedAt: string, claimPerfNow = performance.now()): Promise<void> {
    const conversation = getConversation(this.options.db, request.owner_id, this.conversationId)!;
    this.current = { requestId: request.id, epoch, abortReason: null };
    this.assistantEnd = null; this.contextSequence = 0; this.compactionFailed = false; this.streamedText = false;
    this.stepStreamedText = false; this.stepToolCalls = 0;
    this.progressSequence = 0; this.progressSteps = []; this.replaceDelta = true;
    this.lastNativeBoundary = null;
    const timing = this.nativeTiming = new NativeTurnTiming(
      claimPerfNow,
      this.options.clock,
      rawError => classifyProviderFailure(rawError)?.category ?? null,
    );
    let outcome: "completed" | "stopped" | "failed" = "completed";
    let assistantText = "";
    let abortReason: AbortReason = null;
    // 仅接收本应用在解析冻结配置时明确构造的错误说明；供应商未知正文仍走通用失败出口。
    let failureNotice: string | null = null;
    let turnElapsedMs: number | null = null;
    let finalRawError: string | undefined;
    let finalStopReason: string | undefined;
    try {
      this.reportProgress("thinking", "准备请求");
      this.draftStream = new ArtifactDraftStream(request.id, draft => this.options.hub.emitDraft(this.conversationId, draft));
      const pendingContinuation = getContinuationForRequest(this.options.db, request.id);
      const startedContinuation = pendingContinuation
        ? this.options.db.transaction(() => startContinuationTurn(this.options.db, claimedAt, request.id))()
        : null;
      if (pendingContinuation && !startedContinuation) {
        outcome = "stopped";
        return;
      }
      this.holder.current = {
        actorId: request.owner_id,
        conversationId: this.conversationId,
        requestId: request.id,
        executionEpoch: epoch,
        target: request.target_json ? (JSON.parse(request.target_json) as Target) : null,
        actionSourceMessageId: request.message_id,
        ...(startedContinuation ? {
          activatedWorkId: startedContinuation.work_id,
          continuation: toActiveContinuationContext(startedContinuation),
        } : {}),
      };
      this.pendingSteerSources.length = 0;

      // §11.7 来源7：动作来源消息明确指向作品时，回合开始即补齐该作品的选材输入
      // （覆盖“先发送选材、之后回合才明确作品”）；无明确指向的只读回退不写入任何作品。
      // 准备失败如实告警并继续：上下文只披露实际已准备的输入，需要工作区的操作会在自身边界失败。
      if (this.options.prepareLibraryInputs) {
        const message = this.options.db.prepare("SELECT target_json, feedback_json, review_context_json FROM messages WHERE id=?")
          .get(request.message_id) as { target_json: string | null; feedback_json: string | null; review_context_json: string | null } | undefined;
        const workId = message ? this.explicitWorkId(request, message, request.message_id) : null;
        if (workId) {
          try {
            await this.options.prepareLibraryInputs(request.owner_id, this.conversationId, workId);
          } catch (error) {
            process.emitWarning(`agent turn ${request.id} 作品库输入准备失败（work ${workId}）: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }

      // 领取后按请求冻结绑定解析模型与推理档位；绑定缺失或版本不存在都如实失败，不猜默认、不暗换当前配置。
      const binding = request.model_binding_json ? JSON.parse(request.model_binding_json) as ModelBinding : null;
      if (!binding) throw new Error("请求缺少冻结的模型绑定，不能执行；请重新发送消息。");
      const selection = await this.options.host.modelForBinding(binding);
      timing.setModel({
        providerId: binding.providerId,
        connectionId: binding.connectionId,
        modelId: binding.modelId,
        api: selection.model.api,
        thinkingLevel: selection.thinkingLevel,
      });
      let recovery: string | undefined;
      if (conversation.pi_needs_recovery) {
        if (!conversation.pi_checkpoint_json) throw new Error("中断会话缺少安全续接位置，请新建会话；已有产物仍可读取。");
        // 归属核对：保存检查点的回合必须已终结（崩溃回合已被恢复流程标记 failed），
        // 且属于本会话；不匹配就不续接，原始记录保留。
        const saved = JSON.parse(conversation.pi_checkpoint_json) as { requestId?: unknown; conversationId?: unknown; sessionSeq?: unknown; executionEpoch?: unknown; queueSeq?: unknown };
        const owner = typeof saved.requestId === "string"
          ? this.options.db.prepare("SELECT conversation_id, state, execution_epoch, queue_seq FROM requests WHERE id = ?").get(saved.requestId) as { conversation_id: string; state: string; execution_epoch: number; queue_seq: number } | undefined
          : undefined;
        if (saved.conversationId !== this.conversationId || typeof saved.requestId !== "string"
          || !owner || owner.conversation_id !== this.conversationId || owner.state === "queued" || owner.state === "running"
          || saved.sessionSeq !== conversation.pi_session_id || saved.queueSeq !== owner.queue_seq || saved.executionEpoch !== owner.execution_epoch) {
          throw new Error("Pi 安全续接位置与中断回合不匹配；原始记录保留，请新建会话继续。");
        }
        recovery = conversation.pi_checkpoint_json;
      }
      const session = await this.ensureSession(conversation.pi_session_id, recovery, selection);
      this.applyTurnToolPolicy(session, Boolean(startedContinuation));
      const before = this.freshRequest(request.id);
      if (!before || before.state !== "running" || before.execution_epoch !== epoch || before.stop_requested) {
        outcome = "stopped";
      } else {
        // 正常对话交给 Pi 与各 I/O 自身的超时；不因工具等待超过两分钟取消整轮。
        // 显式注入的期限只供有意设置了回合预算的调用方使用。
        const timer = this.options.limits ? setTimeout(() => {
          if (this.current?.requestId === request.id && this.current.abortReason === null) {
            this.endEarly("timeout");
          }
        }, this.options.limits.turnMs) : undefined;
        let thrownErrorMessage: string | undefined;
        let preOutputRetryTimedOut = false;
        let preOutputRetryError: string | undefined;
        try {
          const skill = before.skill_id ? (await this.options.host.listSkills()).find(item => item.id === before.skill_id) : null;
          if (before.skill_id && !skill) throw new Error("指定 Skill 已不可用");
          const ready = this.freshRequest(request.id);
          if (!ready || ready.state !== "running" || ready.execution_epoch !== epoch || ready.stop_requested) {
            outcome = "stopped";
          } else if (!this.current?.abortReason) {
            const message = this.options.db.prepare("SELECT uploads_json FROM messages WHERE id=?").get(ready.message_id) as { uploads_json: string | null };
            const uploads: UploadAttachment[] = message.uploads_json ? JSON.parse(message.uploads_json) : [];
            const prompt = uploads.length ? `${ready.text}\n[本条消息附带的创作者素材] ${JSON.stringify(uploads)}` : ready.text;
            if (uploads.length && !this.options.blobs) throw new Error("上传素材存储未装配。");
            const images = uploads.length ? await imagesForUploads(this.options.blobs!, ready.owner_id, uploads) : [];
            if (this.current?.abortReason) throw new AgentError("REQUEST_NOT_RUNNING", "该请求已停止。");
            const leafBeforePrompt = session.sessionManager.getLeafId();
            const promptText = skill ? `/skill:${skill.name} ${prompt}` : prompt;
            const promptOptions = images.length ? { images } : undefined;
            const retryPolicy = this.options.transientRetry ?? DEFAULT_TRANSIENT_RETRY;
            this.options.db.prepare("UPDATE conversations SET pi_checkpoint_json=?, pi_needs_recovery=0 WHERE id=?")
              .run(JSON.stringify({
                leafId: leafBeforePrompt,
                requestId: request.id, executionEpoch: epoch, conversationId: this.conversationId,
                sessionSeq: conversation.pi_session_id, queueSeq: request.queue_seq,
              }), this.conversationId);
            const promptStarted = performance.now();
            timing.startPrompt(promptStarted);
            try {
              let useContinuation = false;
              let stepRetryCount = 0;
              let lastStepToolCount = 0;
              let totalRecoveries = 0;
              const maxTotalRecoveries = retryPolicy.maxRetries + 3;
              for (;;) {
                thrownErrorMessage = undefined;
                let thrownError: unknown = null;
                this.stepStreamedText = false;
                this.stepToolCalls = 0;
                try {
                  if (useContinuation) {
                    await session.agent.continue();
                  } else if (startedContinuation) {
                    // 主动接续以 custom_message 触发 Pi 回合，绝不在原生会话树里伪造 user 发言。
                    await session.sendCustomMessage(
                      {
                        customType: "frame_continuation",
                        content: promptText,
                        display: false,
                        details: {
                          continuationId: startedContinuation.id,
                          workId: startedContinuation.work_id,
                          triggerRunId: startedContinuation.run_id,
                          proposalId: startedContinuation.proposal_id,
                        },
                      },
                      { triggerTurn: true },
                    );
                  } else {
                    await session.prompt(promptText, promptOptions);
                  }
                } catch (error) {
                  thrownError = error;
                  thrownErrorMessage = error instanceof Error ? error.message : undefined;
                  const abortedNow = (this.current?.requestId === request.id && this.current.abortReason !== null)
                    || Boolean(this.freshRequest(request.id)?.stop_requested);
                  timing.closeOpenUpstreamOnThrow(thrownErrorMessage, abortedNow);
                }
                const currentToolCount = this.toolCallCounts.get(request.id) ?? 0;
                if (currentToolCount > lastStepToolCount) {
                  lastStepToolCount = currentToolCount;
                  stepRetryCount = 0;
                }
                const end = this.assistantEnd as { text: string; stopReason: string; errorMessage?: string; durationMs?: number } | null;
                const selfAborted = this.current?.requestId === request.id && this.current.abortReason !== null;
                const stopRequested = Boolean(this.freshRequest(request.id)?.stop_requested);
                const noPendingSteer = this.pendingSteerSources.length === 0
                  && this.steering.size === 0
                  && this.holder.current?.actionSourceMessageId === request.message_id;
                const hadSideEffects = currentToolCount > 0
                  || this.streamedText
                  || Boolean(end?.text.trim())
                  || !noPendingSteer;
                const stepHadNoOutput = this.stepToolCalls === 0 && !this.stepStreamedText;
                const rawError = end?.stopReason === "error" ? end.errorMessage : thrownErrorMessage;
                const failureCategory = !selfAborted && !stopRequested
                  ? classifyProviderFailure(rawError)?.category
                  : undefined;
                const isRecoverableCategory = failureCategory === "upstream_unavailable"
                  || failureCategory === "rate_limited"
                  || failureCategory === "network_interrupted"
                  || failureCategory === "malformed_tool_call";
                const maxStepRetries = failureCategory === "malformed_tool_call"
                  ? Math.min(2, retryPolicy.maxRetries)
                  : retryPolicy.maxRetries;
                const canRetryPreOutput = !hadSideEffects && isRecoverableCategory;
                const canContinueMidTurn = hadSideEffects
                  && noPendingSteer
                  && stepHadNoOutput
                  && isRecoverableCategory
                  && (
                    failureCategory === "malformed_tool_call"
                    || failureCategory === "network_interrupted"
                    || ((failureCategory === "upstream_unavailable" || failureCategory === "rate_limited")
                      && this.freshRequest(request.id)?.delivery_closed === 0)
                  );
                if (canRetryPreOutput || canContinueMidTurn) {
                  const rewound = canRetryPreOutput
                    ? (await rewindPreOutputAttempt(session, leafBeforePrompt), true)
                    : await rewindTrailingFailedStep(session, leafBeforePrompt);
                  if (canRetryPreOutput) {
                    this.options.hub.clearDeltas(this.conversationId, request.id);
                    this.deltaSequences.delete(request.id);
                  }
                  if (this.currentAbortReason() === "timeout") {
                    preOutputRetryTimedOut = true;
                    preOutputRetryError = rawError;
                    break;
                  }
                  if (rewound && stepRetryCount < maxStepRetries && totalRecoveries < maxTotalRecoveries) {
                    const baseDelayMs = retryPolicy.delaysMs[Math.min(stepRetryCount, retryPolicy.delaysMs.length - 1)] ?? 2000;
                    const delayMs = failureCategory === "malformed_tool_call" ? Math.min(baseDelayMs, 800) : baseDelayMs;
                    stepRetryCount += 1;
                    totalRecoveries += 1;
                    const waitSec = Math.max(1, Math.round(delayMs / 1000));
                    const reasonLabel = failureCategory === "malformed_tool_call"
                      ? "模型工具调用格式异常"
                      : failureCategory === "network_interrupted"
                        ? "文本模型连接中途断开"
                        : failureCategory === "rate_limited"
                          ? "文本模型触发限流"
                          : "文本模型上游繁忙";
                    const actionLabel = canContinueMidTurn ? "自动继续" : "自动重试";
                    this.modelProgressLabel = null;
                    this.reportModelProgress(
                      delayMs >= 1000
                        ? `${reasonLabel}，${waitSec} 秒后${actionLabel}（第 ${stepRetryCount}/${maxStepRetries} 次）`
                        : `${reasonLabel}，正在${actionLabel}（第 ${stepRetryCount}/${maxStepRetries} 次）`,
                    );
                    process.emitWarning(`agent turn ${request.id} ${canContinueMidTurn ? "步骤" : "上游"}瞬时异常 [category=${failureCategory}]，${delayMs}ms 后${actionLabel} (${stepRetryCount}/${maxStepRetries})`);
                    const pendingRetry = timing.beginRetry({
                      kind: canContinueMidTurn ? "mid_turn_continue" : "pre_output_retry",
                      attempt: stepRetryCount,
                      maxAttempts: maxStepRetries,
                      failureCategory: failureCategory!,
                      plannedDelayMs: delayMs,
                    });
                    const waited = await this.sleepRetry(delayMs);
                    const abortedAfterWait = !waited || Boolean(this.currentAbortReason()) || Boolean(this.freshRequest(request.id)?.stop_requested);
                    timing.endRetry(pendingRetry, !abortedAfterWait);
                    if (abortedAfterWait) {
                      if (this.currentAbortReason() === "timeout") {
                        preOutputRetryTimedOut = true;
                        preOutputRetryError = rawError;
                      }
                      break;
                    }
                    if (canContinueMidTurn) {
                      const priorText = end?.text ?? "";
                      this.assistantEnd = priorText ? { text: priorText, stopReason: "toolUse" } : null;
                      useContinuation = true;
                    } else {
                      this.assistantEnd = null;
                      this.streamedText = false;
                      useContinuation = false;
                    }
                    this.replaceDelta = true;
                    this.modelProgressLabel = null;
                    this.reportModelProgress(`正在${actionLabel}（第 ${stepRetryCount}/${maxStepRetries} 次）`);
                    continue;
                  }
                }
                if (thrownError !== null) throw thrownError;
                break;
              }
            } finally {
              turnElapsedMs = Math.round(performance.now() - promptStarted);
            }
          }
          // 答案以 message_end 事件为准：压缩会重建 Pi 会话消息数组，
          // 事后切片取不到正确窗口；最后一条 assistant 消息胜出。
          const end = this.assistantEnd as { text: string; stopReason: string; errorMessage?: string; durationMs?: number } | null;
          // 自身超限/停止引发的中止可能以 error stopReason 收尾，不算供应商失败；结局由下方 abortReason 归类。
          const selfAborted = this.current?.requestId === request.id && this.current.abortReason !== null;
          if (preOutputRetryTimedOut) {
            // 零输出瞬时上游失败后在回卷/退避窗口内触达超时：如实落 failed 并保留上游失败提示，不可误判 completed。
            outcome = "failed";
            finalRawError = preOutputRetryError;
            finalStopReason = "error";
            failureNotice = noticeFor("failed", null, preOutputRetryError);
          } else if (end) {
            assistantText = end.text;
            if (!selfAborted && (end.stopReason === "error" || end.stopReason === "length")) {
              outcome = "failed";
              finalRawError = end.errorMessage;
              finalStopReason = end.stopReason;
              // stopReason=error 可能来自模型、运行时或回调。只记录 SDK 固定文本或脱敏分类标签。
              process.emitWarning(`agent turn ${request.id} 失败: ${end.stopReason === "length" ? "输出长度超限" : safeErrorText(end.errorMessage)}${turnFailureDetail(epoch, turnElapsedMs, this.lastNativeBoundary, end.durationMs)}`);
            }
          }
        } catch (error) {
          // prompt 抛出时上面的赋值未到达，这里按当前回合状态直接判定。
          assistantText = (this.assistantEnd as { text: string } | null)?.text ?? "";
          thrownErrorMessage = error instanceof Error ? error.message : undefined;
          const aborted = this.current?.requestId === request.id && this.current.abortReason !== null;
          if (!aborted) {
            outcome = "failed";
            finalRawError = thrownErrorMessage;
            finalStopReason = "error";
            process.emitWarning(`agent turn ${request.id} 失败: ${safeErrorText(thrownErrorMessage)}${turnFailureDetail(epoch, turnElapsedMs, this.lastNativeBoundary, undefined, error)}`);
          }
        } finally {
          clearTimeout(timer);
        }
        abortReason = this.current?.requestId === request.id ? this.current.abortReason : null;
        const after = this.freshRequest(request.id);
        if (after?.stop_requested || abortReason === "stopped_pending") outcome = "stopped";
        else if (outcome !== "failed" && (abortReason === "timeout" || abortReason === "tool_limit")) {
          // 超限保存已发生事实并结束本回合；不自动新开回合补做。
          outcome = "completed";
        }
        const finalEnd = this.assistantEnd as { errorMessage?: string } | null;
        if (outcome === "failed" && failureNotice === null && !finalEnd?.errorMessage && thrownErrorMessage) {
          failureNotice = noticeFor(outcome, abortReason, thrownErrorMessage);
        }
      }
    } catch (error) {
      outcome = "failed";
      if (error instanceof AgentError) failureNotice = error.message;
      process.emitWarning(`agent turn ${request.id} 初始化失败: ${String(error)}`);
    } finally {
      await Promise.allSettled(this.steering.values());
      this.session?.clearQueue();
      this.restoreNormalTools();
      this.pendingSteerSources.length = 0;
      // 同步摘除当前回合上下文：之后的 steer 不可能落进本回合，工具调用立刻失去上下文。
      if (this.current?.requestId === request.id) this.current = null;
      this.nativeTiming = null;
      this.holder.current = null;
      this.draftStream?.close(); this.draftStream = null;
      this.deltaSequences.delete(request.id);
      this.toolCallCounts.delete(request.id);
      this.options.hub.clearProgress(this.conversationId, request.id);

      // 崩溃窗口：回合事实已产生、finalize 事务尚未执行。
      this.options.crashPoint?.("before-finalize");
      const finalizedAt = this.finalizeTurn(request, epoch, outcome, assistantText, abortReason, failureNotice);
      if (!finalizedAt) {
        this.options.hub.clearDeltas(this.conversationId, request.id);
      } else {
        const rawDiagnostic = timing.buildDiagnostic({
          requestId: request.id,
          conversationId: this.conversationId,
          messageId: request.message_id,
          epoch,
          acceptedAt: request.created_at,
          claimedAt,
          finalizedAt,
          finalizedPerfMs: performance.now(),
          turnElapsedMs,
          outcome,
          abortReason,
          finalRawError,
          finalStopReason,
        });
        const mergedDiagnostic = saveServerTurnDiagnostic(this.options.db, finalizedAt, request.owner_id, rawDiagnostic);
        publishTurnDiagnostic(mergedDiagnostic, "finalized", this.options.diagnosticLog);
      }
    }
  }

  private freshRequest(requestId: string): RequestRow | undefined {
    return this.options.db.prepare("SELECT * FROM requests WHERE id = ?").get(requestId) as RequestRow | undefined;
  }

  private finalizeTurn(
    request: RequestRow, epoch: number,
    outcome: "completed" | "stopped" | "failed", assistantText: string, abortReason: AbortReason,
    failureNotice: string | null = null,
  ): string | undefined {
    const now = this.options.clock();
    const committed = this.options.db.transaction(() => {
      const fresh = this.freshRequest(request.id);
      if (!fresh || fresh.state !== "running" || fresh.execution_epoch !== epoch) return false;
      const completionReason = outcome === "completed"
        ? abortReason === "timeout" || abortReason === "tool_limit" ? abortReason : "finished"
        : undefined;
      saveAssistantMessage(this.options.db, now, request, assistantText, outcome);
      markRequestTerminal(this.options.db, now, request, outcome, completionReason);
      finalizeRequestMessages(this.options.db, now, request, outcome);
      finishContinuationTurn(this.options.db, now, request.id, outcome, abortReason ?? undefined);
      const notice = failureNotice ?? noticeFor(outcome, abortReason, this.assistantEnd?.errorMessage, this.assistantEnd?.stopReason) ?? (this.compactionFailed ? "上下文整理未完成；本回合已完成的答复和成果保留，可以继续讨论。" : null);
      if (notice) {
        insertMessage(this.options.db, now, {
          id: `ntc-${request.id.slice(4)}`, conversationId: this.conversationId, ownerId: request.owner_id,
          requestId: request.id, role: "system_notice", kind: "notice", state: "completed",
          text: notice, target: null, createdSeq: nextSeq(this.options.db, "messages", this.conversationId),
          references: emptyReferences(),
        });
      }
      touchConversation(this.options.db, now, this.conversationId);
      return true;
    })();
    if (committed) {
      this.options.hub.clearDeltas(this.conversationId, request.id);
    }
    this.options.hub.notifyCommitted(this.conversationId);
    return committed ? now : undefined;
  }

  // steer：只在会话确实流式时生效；否则返回未运行且不落任何消息。
  // 同步检查与调用之间没有 await，状态不会漂移。来源消息ID只在 Pi 原生 message_start 接收后绑定。
  async steerActive(requestId: string, commandId: string, text: string, persist: () => string, replay: () => boolean): Promise<"applied" | "not_running"> {
    const prior = this.steering.get(commandId);
    if (prior) {
      await prior;
      return replay() ? "applied" : "not_running";
    }
    const session = this.session;
    const live = () => this.current?.requestId === requestId && !this.current.abortReason
      && (session?.isStreaming === true || session?.agent.state.isStreaming === true);
    if (!session || !live()) return "not_running";
    const admit = async (): Promise<"applied" | "not_running"> => {
      let messageId: string | undefined;
      const source = { text, accept: () => {
        if (messageId === undefined) messageId = persist();
        return messageId;
      } };
      this.pendingSteerSources.push(source);
      let accepted = false;
      try {
        const disposition = await session.steer(text);
        if (disposition !== "queued" || (messageId === undefined && !live())) return "not_running";
        source.accept();
        accepted = true;
        return "applied";
      } finally {
        const index = this.pendingSteerSources.indexOf(source);
        if (!accepted && index >= 0) this.pendingSteerSources.splice(index, 1);
      }
    };
    const pending = admit();
    this.steering.set(commandId, pending);
    try { return await pending; }
    finally { this.steering.delete(commandId); }
  }

  stopIfRunning(requestId: string): void {
    if (this.current?.requestId === requestId) {
      this.endEarly("stopped_pending");
    }
  }

  async reloadSkills(): Promise<void> {
    if (this.current !== null || this.loopPromise !== null) {
      this.pendingSkillReload = true;
      return;
    }
    if (this.reloadingSkills) {
      await this.reloadingSkills;
      return;
    }
    if (!this.session) return;
    const task = this.performSkillReload().finally(() => {
      if (this.reloadingSkills === task) this.reloadingSkills = null;
    });
    this.reloadingSkills = task;
    await task;
  }

  invalidateSession(): void {
    if (this.current !== null || this.loopPromise !== null || this.reloadingSkills !== null) {
      this.pendingSessionInvalidate = true;
      return;
    }
    this.disposeSessionHandle();
  }

  async dispose(): Promise<void> {
    this.closing = true;
    if (this.current) this.endEarly("stopped_pending");
    await this.loopPromise;
    const session = this.session;
    this.sessionHandle = null;
    if (session) session.dispose();
  }
}

// 零输出且零工具调用的瞬时上游失败后，将本轮追加的 user -> assistant(error) 分支回卷到 prompt 前的叶节点。
async function rewindPreOutputAttempt(session: AgentSession, leafBeforePrompt: string | null): Promise<void> {
  if (session.isStreaming || session.isCompacting) return;
  const branch = session.sessionManager.getBranch();
  const startIdx = leafBeforePrompt === null
    ? 0
    : branch.findIndex(entry => entry.id === leafBeforePrompt) + 1;
  if (leafBeforePrompt !== null && startIdx === 0) return;
  const addedUser = branch.slice(startIdx).find(entry =>
    (entry.type === "message" && entry.message.role === "user")
    || (entry.type === "custom_message" && entry.customType === "frame_continuation"),
  );
  if (!addedUser) return;
  await session.navigateTree(addedUser.id);
}

// 工具续轮中某次模型调用在零输出、零新工具调用时失败（如 MALFORMED_FUNCTION_CALL / 流中断 / 503）：
// 仅回卷末尾这条失败的 assistant(error) 节点到紧邻的 toolResult，绝不重跑已提交的前序工具。
async function rewindTrailingFailedStep(session: AgentSession, leafBeforePrompt: string | null): Promise<boolean> {
  if (session.isStreaming || session.agent.state.isStreaming || session.isCompacting) return false;
  const branch = session.sessionManager.getBranch();
  const startIdx = leafBeforePrompt === null
    ? 0
    : branch.findIndex(entry => entry.id === leafBeforePrompt) + 1;
  if (leafBeforePrompt !== null && startIdx === 0) return false;
  if (branch.length <= startIdx) return false;
  const leaf = branch[branch.length - 1];
  if (!leaf || leaf.type !== "message" || leaf.message.role !== "assistant" || leaf.message.stopReason !== "error") return false;
  const hasVisibleOutputOrTool = leaf.message.content.some(block =>
    block.type === "toolCall" || (block.type === "text" && block.text.trim().length > 0),
  );
  if (hasVisibleOutputOrTool || !leaf.parentId) return false;
  const parent = session.sessionManager.getEntry(leaf.parentId);
  if (!parent || parent.type !== "message" || parent.message.role !== "toolResult") return false;
  const result = await session.navigateTree(parent.id);
  return !result.cancelled;
}

// 原生用户消息的文本形状（string 或内容块）；只用于把 steering 文本匹配回已持久化消息。
function userMessageText(message: { content: unknown }): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((block): block is { type: "text"; text: string } =>
    typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text")
    .map(block => block.text).join("");
}

export interface ClassifiedProviderFailure {
  category: ProviderFailureCategory;
  notice: string;
}

// 供应商正文和回调错误都可能回显凭据或私有内容。日志只放行 SDK 固定错误文本或脱敏分类标签。
const SAFE_ERROR_TEXTS = new Set(["Request timed out.", "Connection error.", "Request was aborted."]);

// 脱敏分类上游文本模型失败原因：不回显任何原文、凭据、URL 或提示词，只映射为固定分类与可操作提示。
export function classifyProviderFailure(providerError: string | undefined): ClassifiedProviderFailure | null {
  if (!providerError) return null;
  const text = providerError.trim();
  if (!text || SAFE_ERROR_TEXTS.has(text)) return null;
  if (/(?<![a-z0-9])429(?![a-z0-9])|RESOURCE_EXHAUSTED|rate[_\s-]?limit|too many requests|quota/i.test(text)) {
    if (/free[_\s-]?tier|exceeded your current quota|billing|insufficient[_\s-]?quota|limit:\s*0/i.test(text)) {
      return {
        category: "quota_exceeded",
        notice: "本回合执行失败（当前文本模型配额耗尽或仍处于免费层 HTTP 429），已提交的内容保持不变；请在供应商后台绑定计费额度，或在模型配置中切换文本模型。",
      };
    }
    return {
      category: "rate_limited",
      notice: "本回合执行失败（文本模型触发请求速率限制 HTTP 429），已提交的内容保持不变；请稍后重试，或在模型配置中切换备选模型。",
    };
  }
  if (/(?<![a-z0-9])(?:401|403)(?![a-z0-9])|UNAUTHENTICATED|PERMISSION_DENIED|invalid[_\s-]?api[_\s-]?key|API key not valid|authentication failed|incorrect api key/i.test(text)) {
    return {
      category: "auth_failed",
      notice: "本回合执行失败（文本模型鉴权未通过 HTTP 401/403），已提交的内容保持不变；请前往模型配置检查 API Key 或服务权限。",
    };
  }
  if (/(?<![a-z0-9])404(?![a-z0-9])|NOT_FOUND|model[_\s-]?not[_\s-]?found|does not exist|not found for API version/i.test(text)) {
    return {
      category: "model_not_found",
      notice: "本回合执行失败（文本模型不存在或当前账号不可用 HTTP 404），已提交的内容保持不变；请前往模型配置核对型号。",
    };
  }
  if (/(?<![a-z0-9])413(?![a-z0-9])|context[_\s-]?length[_\s-]?exceeded|maximum context length|too many tokens|token count exceeds|payload too large/i.test(text)) {
    return {
      category: "context_too_long",
      notice: "本回合执行失败（会话上下文超出文本模型上限），已提交的内容保持不变；请新建会话或切换更大窗口的文本模型。",
    };
  }
  if (/content[_\s-]?filter|PROHIBITED_CONTENT|content[_\s-]?policy|finish_reason:\s*content_filter|stopped with:\s*(?:SAFETY|PROHIBITED_CONTENT|BLOCKLIST)/i.test(text)) {
    return {
      category: "content_filtered",
      notice: "本回合执行失败（内容触发上游模型安全策略拦截），已提交的内容保持不变；请调整表述后重试。",
    };
  }
  if (/MALFORMED_FUNCTION_CALL|UNEXPECTED_TOOL_CALL|TOO_MANY_TOOL_CALLS/i.test(text)) {
    return {
      category: "malformed_tool_call",
      notice: "本回合执行失败（文本模型生成的工具调用格式异常），已提交的内容保持不变；请重试本轮或切换备选文本模型。",
    };
  }
  if (/(?<![a-z0-9])400(?![a-z0-9])|INVALID_ARGUMENT|invalid[_\s-]?request|bad[_\s-]?request|thought_signature|reasoning_content/i.test(text)) {
    if (/thought_signature/i.test(text)) {
      return {
        category: "bad_request",
        notice: "本回合执行失败（文本模型工具调用缺少推理签名 HTTP 400），已提交的内容保持不变；请重试或切换文本模型。",
      };
    }
    return {
      category: "bad_request",
      notice: "本回合执行失败（文本模型拒绝了当前请求参数 HTTP 400），已提交的内容保持不变；请重试或切换备选文本模型。",
    };
  }
  if (/(?<![a-z0-9])(?:500|502|503|504)(?![a-z0-9])|UNAVAILABLE|overloaded|high demand|at capacity|server_busy|internal error|bad gateway|service unavailable/i.test(text)) {
    return {
      category: "upstream_unavailable",
      notice: "本回合执行失败（文本模型上游服务暂时不可用 HTTP 5xx），已提交的内容保持不变；请稍后重试或切换备选模型。",
    };
  }
  if (/ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|fetch failed|ended before message_stop|ended without a finish reason|finish_reason:\s*network_error|other side closed/i.test(text)) {
    return {
      category: "network_interrupted",
      notice: "本回合执行失败（文本模型流式连接中途断开），已提交的内容保持不变；请稍后重试。",
    };
  }
  return null;
}

export function noticeFor(
  outcome: "completed" | "stopped" | "failed",
  abortReason: AbortReason,
  providerError: string | undefined,
  stopReason?: string,
): string | null {
  if (outcome === "stopped") return "本回合已停止；停止前已完成的事实保持不变。";
  if (abortReason === "tool_limit") return "本回合达到工具调用上限，已提前结束；已完成的交付与提案保持不变，可继续发起新请求。";
  if (abortReason === "timeout") return "本回合超过时间上限，已提前结束；已完成的交付与提案保持不变，可继续发起新请求。";
  if (outcome === "failed" && stopReason === "length") return "本回合输出长度达到上限，已提交的内容保持不变；请拆分任务或调大最大输出长度后重试。";
  if (outcome === "failed" && providerError === "Request timed out.") return "文本模型请求超时，消息已保留；请稍后重试，或检查网络与代理。";
  if (outcome === "failed") {
    if (providerError === "Connection error.") return "暂时无法连接文本模型，消息已保留；请稍后重试。";
    const classified = classifyProviderFailure(providerError);
    if (classified) return classified.notice;
    return "本回合执行失败，已提交的内容保持不变；请稍后重试。";
  }
  return null;
}

export function safeErrorText(message: string | undefined): string {
  if (message !== undefined && SAFE_ERROR_TEXTS.has(message)) return message;
  const classified = classifyProviderFailure(message);
  return classified ? `本回合执行失败 [category=${classified.category}]` : "本回合执行失败";
}

function turnFailureDetail(epoch: number, turnElapsedMs: number | null, lastBoundary: { type: string; at: number } | null, assistantDurationMs?: number, error?: unknown): string {
  const parts = [`epoch=${epoch}`, `turnElapsedMs=${turnElapsedMs ?? "unknown"}`];
  if (lastBoundary) parts.push(`lastEvent=${lastBoundary.type}`, `sinceLastEventMs=${Math.round(performance.now() - lastBoundary.at)}`);
  if (assistantDurationMs !== undefined) parts.push(`assistantDurationMs=${assistantDurationMs}`);
  if (error instanceof Error) {
    parts.push(`errorName=${error.constructor.name}`);
    if (error.cause instanceof Error) {
      parts.push(`cause=${error.cause.constructor.name}`);
      if (error.cause.cause instanceof Error) parts.push(`cause2=${error.cause.cause.constructor.name}`);
    }
  }
  return ` (${parts.join(" ")})`;
}

export interface RunnerRecyclingOptions {
  /** 闲置多久后释放会话内存句柄；默认 10 分钟（审计第二阶段）。 */
  idleMs?: number;
  /** 空闲扫描周期，默认 60 秒；测试注入假时钟后可直接调用 sweepIdle()。 */
  sweepIntervalMs?: number;
  nowMs?: () => number;
}

export class ConversationRunnerRegistry {
  private readonly runners = new Map<string, ConversationRunner>();
  private readonly lastActivity = new Map<ConversationRunner, number>();
  private readonly recycling: Required<RunnerRecyclingOptions>;
  private readonly sweepTimer: NodeJS.Timeout;

  constructor(private readonly options: ExecutorOptions, recycling: RunnerRecyclingOptions = {}) {
    this.recycling = {
      idleMs: recycling.idleMs ?? 10 * 60_000,
      sweepIntervalMs: recycling.sweepIntervalMs ?? 60_000,
      nowMs: recycling.nowMs ?? (() => Date.now()),
    };
    // 闲置 Runner 只驻留 Pi AgentSession 内存句柄；持久状态都在数据库检查点里，
    // 回收后下一次请求照常从检查点重建会话（与服务重启同一恢复路径）。
    this.sweepTimer = setInterval(() => this.sweepIdle(), this.recycling.sweepIntervalMs);
    this.sweepTimer.unref();
  }

  for(conversationId: string): ConversationRunner {
    const existing = this.runners.get(conversationId);
    if (existing) return existing;
    const runner = new ConversationRunner(conversationId, this.options, { current: null });
    this.runners.set(conversationId, runner);
    this.lastActivity.set(runner, this.recycling.nowMs());
    return runner;
  }

  kick(conversationId: string): void {
    const runner = this.for(conversationId);
    this.lastActivity.set(runner, this.recycling.nowMs());
    runner.kick();
  }

  /** 释放闲置超时的会话 Runner，返回本次回收数量；忙碌中的 Runner 只刷新活跃时间。 */
  sweepIdle(): number {
    let disposed = 0;
    for (const [conversationId, runner] of this.runners) {
      if (runner.busy) { this.lastActivity.set(runner, this.recycling.nowMs()); continue; }
      if (this.recycling.nowMs() - (this.lastActivity.get(runner) ?? 0) < this.recycling.idleMs) continue;
      // 先摘除映射再释放：并发的 for() 会直接建新 Runner，不会把请求路由进正在关闭的实例。
      this.runners.delete(conversationId);
      this.lastActivity.delete(runner);
      void runner.dispose().catch(error => {
        process.emitWarning(`agent runner ${conversationId} 空闲回收异常: ${String(error)}`);
      });
      disposed += 1;
    }
    return disposed;
  }

  kickAllWithQueued(): void {
    const rows = this.options.db.prepare(
      "SELECT DISTINCT conversation_id FROM requests WHERE state = 'queued'",
    ).all() as { conversation_id: string }[];
    for (const row of rows) this.kick(row.conversation_id);
  }

  /** 归档会话后及时释放闲置 Runner，避免已归档会话长期占住 Pi 内存句柄。 */
  evictIfIdle(conversationId: string): void {
    const runner = this.runners.get(conversationId);
    if (!runner || runner.busy) return;
    this.runners.delete(conversationId);
    this.lastActivity.delete(runner);
    void runner.dispose().catch(error => {
      process.emitWarning(`agent runner ${conversationId} 归档释放异常: ${String(error)}`);
    });
  }

  async reloadIdleSkills(): Promise<void> {
    for (const runner of this.runners.values()) await runner.reloadSkills();
  }

  invalidateIdleSessions(): void {
    for (const runner of this.runners.values()) runner.invalidateSession();
  }

  async close(): Promise<void> {
    clearInterval(this.sweepTimer);
    await Promise.all([...this.runners.values()].map(runner => runner.dispose()));
    this.runners.clear();
    this.lastActivity.clear();
  }
}

// 服务重启后的诚实中断：running@crash 的请求标记 failed + 系统通知 + Pi 安全分支；
// queued 请求保留，由 kickAllWithQueued 继续执行。
export function recoverInterruptedRequests(db: AgentDatabase, clock: AgentClock): string[] {
  const interrupted: string[] = [];
  const rows = db.prepare("SELECT * FROM requests WHERE state = 'running' ORDER BY queue_seq ASC").all() as RequestRow[];
  for (const request of rows) {
    db.transaction(() => {
      const fresh = db.prepare("SELECT * FROM requests WHERE id = ?").get(request.id) as RequestRow | undefined;
      if (!fresh || fresh.state !== "running") return;
      markRequestTerminal(db, clock(), fresh, "failed");
      finalizeRequestMessages(db, clock(), fresh, "failed");
      markInterruptedContinuation(db, clock(), fresh.id);
      // 不伪造 toolResult，也不丢掉整条会话。下次显式请求在 Pi 原生树上从本轮开始前分支。
      const conversation = getConversation(db, fresh.owner_id, fresh.conversation_id)!;
      const checkpoint = conversation.pi_checkpoint_json ? JSON.parse(conversation.pi_checkpoint_json) as { requestId?: string; conversationId?: string; queueSeq?: number } : null;
      // 新格式的上轮检查点证明本轮尚未进入 prompt（写当前检查点是第一项历史变更之前的动作）。
      // 旧格式无法证明归属，保留恢复标记，下一请求会明确报告不能安全续接。
      const beforePrompt = checkpoint === null || (checkpoint.conversationId === fresh.conversation_id
        && checkpoint.requestId !== fresh.id && typeof checkpoint.queueSeq === "number" && checkpoint.queueSeq < fresh.queue_seq);
      db.prepare("UPDATE conversations SET pi_needs_recovery=? WHERE id=?").run(beforePrompt ? conversation.pi_needs_recovery : 1, fresh.conversation_id);
      insertMessage(db, clock(), {
        id: `ntc-${fresh.id.slice(4)}`, conversationId: fresh.conversation_id, ownerId: fresh.owner_id,
        requestId: fresh.id, role: "system_notice", kind: "notice", state: "completed",
        text: "服务重启导致本回合中断；已提交的成果保留。下一条请求会保留此前对话，从中断前的安全位置继续。",
        target: null, createdSeq: nextSeq(db, "messages", fresh.conversation_id), references: emptyReferences(),
      });
      interrupted.push(fresh.id);
    })();
  }
  return interrupted;
}
