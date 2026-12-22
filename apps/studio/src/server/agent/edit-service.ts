import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { CreationBinding, EditCandidate, EditCommand, EditDecision, EditJob, RevisionRef, SubtitleTrack, ToolEditVideo, ToolRenderProject } from "../../shared/agent/generated/contracts.js";
import { getArtifactRow, insertRevision, type RenderFileProbe } from "./artifact-store.js";
import { checkCommandReceipt, emptyReferences, insertMessage, insertQueuedRequest, nextQueueSeq, nextSeq, requireActiveConversation, storeCommandReceipt, touchConversation } from "./conversation-store.js";
import { parseCreationState, recordWorkReviewConfirmation, requireWork, workInFlight, writeWorkState } from "./creative-work.js";
import type { AgentDatabase } from "./db.js";
import { hasEffectiveHighlightsDialogueIntent, localChoices, resolveVisualSoftWindowMs, sceneChoices, speechChoices, type EditChoices, type RequiredRanges } from "./edit-analysis.js";
import { wantsTightenSpeechPauses } from "./finishing-rhythm.js";
import { judgeSelection, reconcileCraftSummary, wantsForbidEndingHold, type JudgeEdit } from "./edit-judgment.js";
import { resolveRequestMediaOutboundPolicy } from "./media-outbound-gateway.js";
import { speechSelection } from "./speech-selection.js";
import {
  compileEditPlan,
  compiledPhysicalSegmentCount,
  editOrderIntegrityIssue,
  isEditAssemblyEmpty,
  MAX_COMPILED_DURATION_MS,
  MAX_PHYSICAL_SEGMENTS,
  sameEditAssembly,
} from "../../shared/agent/edit-assembly.js";
import { captionRows, sentenceIssue } from "../../shared/agent/edit-captions.js";
import { dependencyIssue, coverageFor, goalRequirements, risksFor } from "../../shared/agent/edit-evidence.js";
import {
  batchSize,
  editCanvas,
  HIGHLIGHTS_DIALOGUE_MAX_AUDIO_MS,
  HIGHLIGHTS_DIALOGUE_TOTAL_MAX_CHARS,
  highlightsDialogueRangeStats,
  maxBatches,
  resolveSuggestMode,
  selectionIssue,
  wantsHighlightsDialogue,
} from "../../shared/agent/edit-selection.js";
import {
  formatCandidateIdsInText,
  formatDurationText,
  summarizeRemovals,
} from "../../shared/agent/edit-presentation.js";
import { AgentError } from "./errors.js";
import { insertEvent, type EventHub } from "./event-log.js";
import { probeRenderInputs, probeVideoFile, stereoWav } from "./media-probe.js";
import type { ProductionService } from "./production-service.js";
import { compileSelection, videoSource } from "./source-edit.js";
import { asrCacheKey, registerSubtitle, scopedRevision, transcribeSource, validateSubtitleCommand } from "./subtitle-service.js";
import type { SpeechTiming } from "./subtitle-track.js";
import { canonicalJson, newAgentId, type AgentClock } from "./util.js";

type Scope = { ownerId: string; conversationId: string };
type Suggest = Extract<ToolEditVideo, { action: "suggest" }>;
type Row = { owner_id: string; conversation_id: string; request_id: string; constraints_json: string; job_json: string };
const stale = () => new AgentError("STALE_REVISION", "这份选段已有变化，请查看当前版本再操作。");

// 模型精选未通过提交校验时，明确区分“模型建议未采用”与“当前仍保留的原版”，避免误导用户以为原版超限。
function modelSelectionRejectionMessage(params: {
  decision: Pick<EditDecision, "revision" | "durationMs" | "budgetMs">;
  targetMs: number;
  kept: EditCandidate[];
  compiledDurationMs: number;
  physicalSegmentCount: number;
  orderIssue: string | null;
  integrityIssue: string | null;
}): string | null {
  const { decision, targetMs, kept, compiledDurationMs, physicalSegmentCount, orderIssue, integrityIssue } = params;
  const keptNote = `已保留第 ${decision.revision} 版（${formatDurationText(decision.durationMs)}），可按当前版本继续核对或改选。`;
  if (orderIssue) {
    return `模型建议顺序无效（${orderIssue.replace(/[。！!]+$/, "")}）未采用，${keptNote}`;
  }
  const budgetMs = decision.budgetMs ?? targetMs;
  const effectiveLimitMs = Math.min(budgetMs, MAX_COMPILED_DURATION_MS);
  if (compiledDurationMs > effectiveLimitMs) {
    return `模型建议 ${formatDurationText(compiledDurationMs)}超出上限（${formatDurationText(effectiveLimitMs)}）未采用，${keptNote}`;
  }
  if (physicalSegmentCount > MAX_PHYSICAL_SEGMENTS) {
    return `模型建议合并后超过 24 段上限（共 ${physicalSegmentCount} 段）未采用，${keptNote}`;
  }
  const baseIssue = selectionIssue(kept, compiledDurationMs, budgetMs) ?? integrityIssue;
  if (baseIssue) {
    return `模型建议未采用（${baseIssue.replace(/[。！!]+$/, "")}），${keptNote}`;
  }
  return null;
}

// 分析不占聊天回合，也不创建虚构的媒体运行。每次发布的执行决定仅对应一份不可变审阅修订。
export class EditService {
  private previews = 0;
  private running: { id: string; controller: AbortController; done: Promise<void> } | undefined;
  private closing = false;
  constructor(private db: AgentDatabase, private clock: AgentClock, private hub: EventHub, private production: ProductionService,
    private transcribe: typeof transcribeSource = transcribeSource, private judge?: JudgeEdit) {}

  start() {
    // 连接是否收到在途请求不可知：不得在重启时再次发送转写或代理帧。
    this.db.prepare(`UPDATE edit_jobs SET state='ready',job_json=json_remove(json_set(job_json,
      '$.state','ready','$.stage','模型分析中断，已保留原建议。如需重新发送，请再次授权。',
      '$.revision',json_extract(job_json,'$.revision')+1),'$.contentConsent')
      WHERE state IN ('queued','running') AND json_extract(job_json,'$.contentConsent') IS NOT NULL`).run();
    this.db.prepare("UPDATE edit_jobs SET state='queued',job_json=json_set(job_json,'$.state','queued','$.stage','恢复分析') WHERE state='running'").run();
    this.next();
  }
  async close() {
    this.closing = true;
    this.running?.controller.abort();
    await this.running?.done;
  }

  suggest(scope: Scope, requestId: string, input: Suggest) {
    const job = this.db.transaction(() => {
      requireActiveConversation(this.db, scope.ownerId, scope.conversationId);
      const work = requireWork(this.db, scope.ownerId, scope.conversationId, input.workId);
      const requestRow = this.db.prepare("SELECT text, model_binding_json FROM requests WHERE id=? AND owner_id=? AND conversation_id=?")
        .get(requestId, scope.ownerId, scope.conversationId) as { text: string; model_binding_json: string | null } | undefined;
      if (!requestRow) throw new AgentError("NOT_FOUND", "未找到发起分析的请求。");
      const resolvedMode = resolveSuggestMode(input.mode, input.sources.length, requestRow.text, input.goal);
      const prior = this.db.prepare("SELECT job_json,constraints_json FROM edit_jobs WHERE request_id=? AND work_id=?").get(requestId, input.workId) as Pick<Row, "job_json" | "constraints_json"> | undefined;
      if (prior) {
        const existing = JSON.parse(prior.job_json) as EditJob;
        if (canonicalJson(input.mustKeep ?? []) !== prior.constraints_json || existing.goal !== input.goal || existing.mode !== resolvedMode || existing.targetMs !== input.targetMs
          || canonicalJson(existing.sources.map(source => source.ref)) !== canonicalJson(input.sources))
          throw new AgentError("IDEMPOTENCY_CONFLICT", "这次请求已经发起另一份选段，请核对原任务。");
        return this.read(scope, existing.id);
      }
      if (workInFlight(this.db, input.workId) || this.db.prepare("SELECT 1 FROM edit_jobs WHERE work_id=? AND state IN ('queued','running','ready','failed')").get(input.workId))
        throw new AgentError("RUN_BUSY", "这件作品还有未结束的剪辑，请先查看、改选或取消。");
      const sources = input.sources.map(ref => videoSource(this.db, this.production.blobs, scope, ref)) as EditJob["sources"];
      if (new Set(sources.map(s => s.blobId)).size !== sources.length) throw new AgentError("INVALID_INPUT", "同一原件请只选择一次。");
      const ranges = input.mustKeep ?? [];
      for (const range of ranges) if (!sources[range.slot] || range.startMs >= range.endMs || range.endMs > sources[range.slot]!.durationMs)
        throw new AgentError("INVALID_INPUT", "必留区间超出原片。");
      const now = this.clock();
      const job: EditJob = { id: newAgentId("edit"), workId: input.workId, sources, goal: input.goal, mode: resolvedMode, targetMs: input.targetMs,
        state: "queued", revision: 1, stage: "等待分析", createdAt: now, updatedAt: now };
      if (requestRow.text.trim() && requestRow.text !== input.goal) job.sourceGoal = [...requestRow.text].slice(0, 4000).join("");
      if (this.judge && requestRow.model_binding_json !== null) job.model = JSON.parse(requestRow.model_binding_json);
      this.db.prepare("INSERT INTO edit_jobs(id,owner_id,conversation_id,work_id,request_id,state,job_json,constraints_json) VALUES(?,?,?,?,?,?,?,?)")
        .run(job.id, scope.ownerId, scope.conversationId, job.workId, requestId, job.state, canonicalJson(job), canonicalJson(ranges));
      writeWorkState(this.db, now, work, { ...parseCreationState(work), editJobId: job.id });
      return job;
    }).immediate();
    this.hub.notifyCommitted(scope.conversationId);
    this.next();
    return job;
  }

  list(scope: Scope) {
    requireActiveConversation(this.db, scope.ownerId, scope.conversationId);
    const rows = this.db.prepare(`SELECT job_json, (SELECT decision_json FROM edit_decisions WHERE job_id=j.id
      ORDER BY version DESC LIMIT 1) AS decision FROM edit_jobs j WHERE owner_id=? AND conversation_id=? ORDER BY j.rowid DESC LIMIT 100`)
      .all(scope.ownerId, scope.conversationId) as { job_json: string; decision: string | null }[];
    return { items: rows.map(row => {
      const job: EditJob = JSON.parse(row.job_json);
      if (row.decision !== null) job.decision = JSON.parse(row.decision);
      return job;
    }) };
  }
  read(scope: Scope, id: string, version?: number): EditJob {
    const json = this.db.prepare("SELECT job_json FROM edit_jobs WHERE owner_id=? AND conversation_id=? AND id=?").pluck().get(scope.ownerId, scope.conversationId, id) as string | undefined;
    if (!json) throw new AgentError("NOT_FOUND", "没有找到这次分析。");
    const job = JSON.parse(json) as EditJob;
    const stored = this.db.prepare("SELECT decision_json FROM edit_decisions WHERE job_id=? AND (? IS NULL OR version=?) ORDER BY version DESC LIMIT 1").pluck()
      .get(id, version ?? null, version ?? null) as string | undefined;
    if (version !== undefined && !stored) throw new AgentError("NOT_FOUND", "没有找到这版选段。");
    if (stored) job.decision = JSON.parse(stored);
    return job;
  }
  async previewJoin(scope: Scope, id: string, version: number, right: number, signal: AbortSignal) {
    requireActiveConversation(this.db, scope.ownerId, scope.conversationId);
    if (!Number.isSafeInteger(version) || version < 1 || !Number.isSafeInteger(right) || right < 1)
      throw new AgentError("INVALID_INPUT", "请选择准确版本和接点。");
    const job = this.read(scope, id, version);
    const plan = job.decision!;
    if (right >= plan.order.length) throw new AgentError("INVALID_INPUT", "接点超出这版选段。");
    if (this.previews >= 2) throw new AgentError("QUEUE_FULL", "正在准备其他试听，请稍后再试。");
    this.previews++;
    try {
      const itemMap = new Map(plan.items.map(c => [c.id, c]));
      const audioSpanById = new Map<string, { slot: number; startMs: number; endMs: number }>();
      if (!isEditAssemblyEmpty(plan.assembly)) {
        const keptForJoin = plan.order.map(k => itemMap.get(k)).filter((c): c is EditCandidate => Boolean(c));
        const compiled = compileEditPlan(job.sources, plan.items, plan.order, plan.assembly, editCanvas(job.sources, keptForJoin, plan.canvas ?? "auto"));
        for (const seg of compiled.segments) {
          const existing = audioSpanById.get(seg.candidateId);
          if (existing && existing.slot === seg.audioSlot && existing.endMs === seg.audioStartMs) {
            existing.endMs = seg.audioEndMs;
          } else if (!existing) {
            audioSpanById.set(seg.candidateId, { slot: seg.audioSlot, startMs: seg.audioStartMs, endMs: seg.audioEndMs });
          }
        }
      }
      const inputs: string[] = [], filters: string[] = [];
      for (const [i, key] of plan.order.slice(right - 1, right + 1).entries()) {
        const item = itemMap.get(key)!;
        const span = audioSpanById.get(key) ?? { slot: item.slot, startMs: item.startMs, endMs: item.endMs };
        const source = job.sources[span.slot]!;
        if (!source.hasAudio) throw new AgentError("INVALID_INPUT", "接点有无声素材，请看原片核对。");
        const blob = this.production.blobs.get(scope.ownerId, source.previewBlobId);
        const duration = Math.min(1000, span.endMs - span.startMs);
        const at = i ? span.startMs : span.endMs - duration;
        inputs.push("-protocol_whitelist","file,pipe","-ss",String(at/1000),"-t",String(duration/1000),"-i",this.production.blobs.filePath(blob.digest));
        filters.push(`[${i}:a:0]aresample=48000:async=1:first_pts=0,aformat=channel_layouts=stereo,apad=whole_len=${duration*48},atrim=end_sample=${duration*48},asetpts=N/SR/TB[a${i}]`);
      }
      const {stdout} = await promisify(execFile)("ffmpeg", ["-nostdin","-v","error",...inputs,"-filter_complex",
        [...filters,"[a0][a1]concat=n=2:v=0:a=1[out]"].join(";"),"-map","[out]","-c:a","pcm_s16le","-f","s16le","pipe:1"],
        { signal, encoding:"buffer", timeout:15000, maxBuffer:512*1024 });
      return stereoWav(stdout);
    } finally { this.previews--; }
  }

  private save(job: EditJob, progressOnly = false) {
    if (!progressOnly) job.revision++;
    job.updatedAt = this.clock();
    const { decision, ...summary } = job;
    this.db.prepare("UPDATE edit_jobs SET state=?,job_json=? WHERE id=?").run(job.state, canonicalJson(summary), job.id);
  }
  private next() {
    if (this.closing || this.running) return;
    const row = this.db.prepare("SELECT * FROM edit_jobs WHERE state='queued' ORDER BY rowid LIMIT 1").get() as Row | undefined;
    if (!row) return;
    const job: EditJob = JSON.parse(row.job_json);
    const scope = { ownerId: row.owner_id, conversationId: row.conversation_id };
    const controller = new AbortController();
    const done = this.analyze(scope, job, row, controller.signal).catch(error => {
      if (controller.signal.aborted) return;
      job.state = job.contentConsent ? "ready" : "failed";
      delete job.contentConsent;
      job.stage = error instanceof AgentError ? error.message : "分析没有完成。原片未改，可重试。";
      this.save(job);
      if (!(error instanceof AgentError)) process.emitWarning(`剪辑分析异常：${error instanceof Error ? error.name : "unknown"}`);
    }).finally(() => { this.running = undefined; this.next(); });
    this.running = { id: job.id, controller, done };
  }

  private projected(scope: Scope, job: EditJob, refs: RevisionRef[], items: EditCandidate[]) {
    if (job.mode !== "speech") return items;
    const tracks = refs.map((ref, slot) => {
      const { artifact, content } = scopedRevision(this.db, scope, ref);
      if (artifact.head_revision_id !== ref.revisionId || artifact.work_id !== job.workId || content.format !== "subtitles" ||
          canonicalJson(content.source) !== canonicalJson(job.sources[slot]!.ref)) throw stale();
      return content;
    });
    const projected = captionRows(items, tracks);
    if (projected.issue) throw new AgentError("INVALID_INPUT", projected.issue);
    return projected.rows;
  }

  private async analyze(scope: Scope, job: EditJob, row: Row, signal: AbortSignal) {
    const start = performance.now(), items: EditCandidate[] = [], tracks: SubtitleTrack[] = [];
    const signatures = new Map<string, Buffer>();
    job.analysisQueueMs = Math.max(0, Date.parse(this.clock()) - Date.parse(job.updatedAt));
    job.state = "running";
    if (job.contentConsent) {
      const consent = job.contentConsent;
      const contentScope = consent.contentScope ?? "visual_only";
      const { decision } = this.read(scope, job.id);
      if (!decision || !job.model || !this.judge || canonicalJson(decision.plan) !== canonicalJson(consent.plan)) throw stale();
      const range = consent.range;
      if (range && (range.first < 0 || range.last < range.first || range.last >= decision.items.length)) throw stale();
      const candidates = this.projected(scope, job, consent.captions, range ? decision.items.slice(range.first, range.last + 1) : decision.items);
      if (contentScope === "visual_and_dialogue") {
        if (job.mode !== "highlights") throw stale();
        const dialogueStats = highlightsDialogueRangeStats(candidates);
        if (dialogueStats.dialogueCount === 0 || dialogueStats.exceedsCharLimit) throw stale();
      }
      const authorize = () => {
        signal.throwIfAborted();
        requireActiveConversation(this.db, scope.ownerId, scope.conversationId);
        if (resolveRequestMediaOutboundPolicy(this.db, { ownerId: scope.ownerId, conversationId: scope.conversationId }) === "local_only") {
          throw new AgentError("AUTHORIZATION_REQUIRED", "当前会话处于仅本地隐私模式，禁止向云端视觉模型发送选段画面，保留本地画质筛选。");
        }
        const active = this.read(scope, job.id);
        if (
          active.revision !== job.revision
          || active.contentConsent?.commandId !== consent.commandId
          || (active.contentConsent?.contentScope ?? "visual_only") !== contentScope
          || canonicalJson(active.contentConsent?.range ?? null) !== canonicalJson(consent.range ?? null)
          || canonicalJson(active.model) !== canonicalJson(job.model)
          || canonicalJson(active.decision?.plan) !== canonicalJson(consent.plan)
          || consent.captions.some(ref => getArtifactRow(this.db, scope.ownerId, ref.artifactId)?.head_revision_id !== ref.revisionId)
        ) throw stale();
        for (const source of job.sources) if (this.production.blobs.get(scope.ownerId, source.blobId).digest !== source.digest) throw stale();
      };
      const isFullRange = !range || candidates.length === decision.items.length;
      const allowAssembly = job.mode === "highlights" && contentScope === "visual_and_dialogue" && isFullRange;
      authorize();
      const choice = await judgeSelection(
        { ...job, targetMs: decision.budgetMs ?? job.targetMs },
        candidates,
        job.model,
        async (model, brief, images, requestSignal) => {
          authorize();
          const response = await this.judge!(model, brief, images, requestSignal, () => {
            authorize();
            job.sentCalls = (job.sentCalls ?? 0) + 1;
            this.save(job, true);
          });
          authorize();
          return response;
        },
        slot => {
          const source = job.sources[slot]!;
          const blob = this.production.blobs.get(scope.ownerId, source.blobId);
          if (blob.digest !== source.digest) throw stale();
          return this.production.blobs.filePath(blob.digest);
        },
        stage => { signal.throwIfAborted(); job.stage = stage; this.save(job, true); },
        signal,
        job.mode === "highlights"
          ? { contentScope, allowAssembly, canvasMode: decision.canvas ?? "auto" }
          : undefined,
      );
      signal.throwIfAborted();
      if (range && candidates.length < decision.items.length) {
        // 选中区间以外的镜头不发送、不重新排序，也不因模型只收到一批就被删除；局部授权不产出不继承 assembly。
        delete choice.assembly;
        const covered = new Set(candidates.map(c => c.id));
        const order = decision.order.filter(id => !covered.has(id));
        const first = decision.order.findIndex(id => covered.has(id));
        order.splice(first < 0 ? order.length : first, 0, ...choice.order);
        choice.order = order;
        // 外发范围已经单独校验。合并时仅在本地同步其他区间的校对文字，避免把老文字存入新字幕版本。
        const local = this.projected(scope, job, consent.captions, decision.items);
        choice.items = [...local.slice(0, range.first), ...choice.items, ...local.slice(range.last + 1)];
        choice.summary = `本次只分析第 ${range.first + 1}–${range.last + 1} 项，范围外保留之前的选择。请核对整片顺序与时长。`;
        choice.semantic = false;
        if (job.mode === "highlights") {
          choice.semanticScope = contentScope;
        }
      }
      this.db.transaction(() => {
        requireActiveConversation(this.db, scope.ownerId, scope.conversationId);
        const current = this.read(scope, job.id);
        if (
          current.revision !== job.revision
          || current.contentConsent?.commandId !== consent.commandId
          || (current.contentConsent?.contentScope ?? "visual_only") !== contentScope
          || canonicalJson(current.contentConsent?.range ?? null) !== canonicalJson(consent.range ?? null)
          || consent.captions.some(ref => getArtifactRow(this.db, scope.ownerId, ref.artifactId)?.head_revision_id !== ref.revisionId)
        ) throw stale();
        // 队列行只存进度。必须以获准的不可变决定为基准升版，不能把异步结果另建为 v1。
        const orderIssue = editOrderIntegrityIssue(job.sources, choice.items, choice.order);
        if (orderIssue) {
          throw new AgentError(
            "INVALID_INPUT",
            modelSelectionRejectionMessage({
              decision,
              targetMs: job.targetMs,
              kept: [],
              compiledDurationMs: 0,
              physicalSegmentCount: 0,
              orderIssue,
              integrityIssue: null,
            })!,
          );
        }
        const byId = new Map(choice.items.map(c => [c.id, c]));
        const kept = choice.order.map(id => byId.get(id)!);
        const compiled = compileEditPlan(
          job.sources,
          choice.items,
          choice.order,
          allowAssembly ? choice.assembly : undefined,
          editCanvas(job.sources, kept, decision.canvas ?? "auto"),
        );
        const rejection = modelSelectionRejectionMessage({
          decision,
          targetMs: job.targetMs,
          kept,
          compiledDurationMs: compiled.totalDurationMs,
          physicalSegmentCount: compiledPhysicalSegmentCount(compiled.segments),
          orderIssue: null,
          integrityIssue: sentenceIssue(choice.items, choice.order) ?? dependencyIssue(choice.items, choice.order),
        });
        if (rejection) throw new AgentError("INVALID_INPUT", rejection);
        job.decision = decision;
        job.contentAnalysisMs = Math.round(performance.now() - start);
        this.publish(scope, job, choice, consent.captions, null);
      }).immediate();
      this.hub.notifyCommitted(scope.conversationId);
      return;
    }
    job.cacheHits = 0;
    let highlightsAsrStatus: EditDecision["asrStatus"];
    let highlightsAsrNote: string | undefined;
    const highlightsTimings = new Map<number, SpeechTiming>();
    const ranges = JSON.parse(row.constraints_json) as RequiredRanges;
    if (job.mode === "highlights") {
      // 立即落盘 running 态，避免首个异步 probe 前状态仍停在 queued 导致轮询误判未启动。
      job.stage = `扫描镜头 1/${job.sources.length} · 准备分析`;
      this.save(job, true);
      // 实拍模式先探测全部原片，以克制规则决定是否复用本地 ASR（多段有声 + 对白/短剧意图 + 有声总长 ≤ 2 分钟；不产字幕产物）。
      const probed: Array<{ slot: number; source: EditJob["sources"][number]; file: string; audioLeadMs: number | undefined }> = [];
      for (const [slot, source] of job.sources.entries()) {
        signal.throwIfAborted();
        const blob = this.production.blobs.get(scope.ownerId, source.blobId);
        if (blob.digest !== source.digest) throw stale();
        const file = this.production.blobs.filePath(blob.digest);
        const facts = await probeVideoFile(file, undefined, signal);
        source.width = facts.displayWidth ?? facts.width;
        source.height = facts.displayHeight ?? facts.height;
        source.hasAudio = facts.hasAudio;
        source.durationMs = facts.videoDurationMs;
        probed.push({ slot, source, file, audioLeadMs: facts.audioLeadMs });
      }
      const audioSources = probed.filter(entry => entry.source.hasAudio);
      const totalAudioMs = audioSources.reduce((sum, entry) => sum + entry.source.durationMs, 0);
      const dialogueIntent = wantsHighlightsDialogue(job.goal, job.sourceGoal);
      const effectiveDialogueIntent = hasEffectiveHighlightsDialogueIntent(job.goal, job.sourceGoal);
      const shouldTryAsr = dialogueIntent && audioSources.length >= 2 && totalAudioMs <= HIGHLIGHTS_DIALOGUE_MAX_AUDIO_MS;
      if (dialogueIntent && audioSources.length >= 2 && totalAudioMs > HIGHLIGHTS_DIALOGUE_MAX_AUDIO_MS) {
        highlightsAsrStatus = "skipped_limit";
        highlightsAsrNote = "有声素材总时长超过 2 分钟，未自动执行本地识音；已保留画面与原声特征初筛，无对白文字依据。";
      }

      let asrSucceeded = 0;
      let asrDegraded: "unavailable" | "busy" | "degraded" | null = null;
      let asrDegradedMessage = "";
      let asrAnyWords = false;
      let asrAnyUncertain = false;

      // 先完成本地识音阶段，再统一决策短多源无对白自适应软窗：
      // 即使目标中写“不加旁白”等触发了本地 ASR，只要全部有声源均成功识音且无任何可定位对白/存疑语音，仍安全放行缩窗；
      // 任何识音失败/降级/超限跳过、存在真实词或存疑语音均保守维持 6000ms。
      if (shouldTryAsr) {
        for (const { slot, source, file, audioLeadMs } of probed) {
          signal.throwIfAborted();
          if (!source.hasAudio || asrDegraded === "unavailable" || asrDegraded === "busy") continue;
          let timing: SpeechTiming | undefined;
          const key = asrCacheKey(source.digest, audioLeadMs);
          const cached = this.db.prepare("SELECT timing_json FROM edit_speech WHERE owner_id=? AND conversation_id=? AND key=?")
            .pluck()
            .get(scope.ownerId, scope.conversationId, key) as string | undefined;
          if (cached !== undefined) {
            job.cacheHits++;
            timing = JSON.parse(cached) as SpeechTiming;
            asrSucceeded++;
          } else {
            const asrProgress = (ms: number) => {
              if (signal.aborted) return;
              job.stage = `本地识别对白 ${slot + 1}/${job.sources.length} · ${Math.round(ms / 1000)}/${Math.ceil(source.durationMs / 1000)} 秒`;
              this.save(job, true);
            };
            asrProgress(0);
            try {
              timing = await this.transcribe(file, signal, asrProgress, audioLeadMs);
              signal.throwIfAborted();
              this.db.prepare("INSERT OR IGNORE INTO edit_speech VALUES(?,?,?,?)")
                .run(scope.ownerId, scope.conversationId, key, canonicalJson(timing));
              asrSucceeded++;
            } catch (error) {
              // 取消立即中止；未知异常绝不吞没，仅对明确的本地识音不可用/并发占满/暂时不可用降级保普通路径。
              if (signal.aborted) throw error;
              if (
                error instanceof AgentError
                && (error.code === "CAPABILITY_UNAVAILABLE" || error.code === "QUEUE_FULL" || error.code === "TEMPORARILY_UNAVAILABLE")
              ) {
                asrDegraded = error.code === "CAPABILITY_UNAVAILABLE"
                  ? "unavailable"
                  : error.code === "QUEUE_FULL"
                    ? "busy"
                    : "degraded";
                asrDegradedMessage = error.message;
              } else {
                throw error;
              }
            }
          }
          if (timing) {
            highlightsTimings.set(slot, timing);
            if (timing.words.some(w => w.durationMs > 0 && w.offsetMs < source.durationMs && w.text.trim())) {
              asrAnyWords = true;
            }
            if (timing.uncertainMs?.length) asrAnyUncertain = true;
          }
        }
      }

      const asrProvenNoDialogue =
        shouldTryAsr
        && asrDegraded === null
        && asrSucceeded === audioSources.length
        && !asrAnyWords
        && !asrAnyUncertain;
      const adaptiveSoftWindowMs = resolveVisualSoftWindowMs({
        mode: job.mode,
        sources: probed.map(entry => entry.source),
        targetMs: job.targetMs,
        dialogueIntent: effectiveDialogueIntent && !asrProvenNoDialogue,
        hasAsrDialogue: asrAnyWords || asrAnyUncertain || (shouldTryAsr && !asrProvenNoDialogue),
      });

      for (const { slot, source, file } of probed) {
        signal.throwIfAborted();
        const timing = highlightsTimings.get(slot);
        const progress = (ms: number) => {
          if (signal.aborted) return;
          job.stage = `扫描镜头 ${slot + 1}/${job.sources.length} · ${Math.round(ms / 1000)}/${Math.ceil(source.durationMs / 1000)} 秒`;
          this.save(job, true);
        };
        progress(0);
        const isLastDramaSourceWithBreath =
          probed.length >= 2
          && slot === probed.length - 1
          && dialogueIntent
          && timing !== undefined
          && !wantsForbidEndingHold(job.goal, job.sourceGoal);
        let sceneOptions: Parameters<typeof sceneChoices>[7];
        if (adaptiveSoftWindowMs < 6000) {
          sceneOptions = { softWindowMs: adaptiveSoftWindowMs };
        }
        if (isLastDramaSourceWithBreath) {
          const priorFixedMs = items
            .filter(c =>
              c.slot < slot && (
                Boolean(c.dialogue?.trim())
                || c.audioState === "speech"
                || c.audioState === "speech_unverified"
                || ranges.some(r => r.slot === c.slot && Math.min(r.endMs, c.endMs) > Math.max(r.startMs, c.startMs))
              ),
            )
            .reduce((sum, c) => sum + (c.endMs - c.startMs), 0);
          const maxSegmentDurationMs = Math.max(0, Math.min(job.targetMs, MAX_COMPILED_DURATION_MS) - priorFixedMs);
          sceneOptions = {
            ...sceneOptions,
            finalDialogueBreath: {
              maxSegmentDurationMs,
              protectedRanges: ranges.filter(r => r.slot === slot),
            },
          };
        }
        items.push(...await sceneChoices(file, slot, source, signatures, signal, progress, timing, sceneOptions));
      }

      if (shouldTryAsr) {
        if (asrDegraded) {
          highlightsAsrStatus = asrSucceeded > 0 ? "partial" : asrDegraded;
          highlightsAsrNote = asrSucceeded > 0
            ? `部分素材本地识音未完成（${asrDegradedMessage}），其余已保留画面与原声初筛，局部对白证据不足。`
            : `${asrDegradedMessage} 已保留普通画面与原声初筛，无对白文字依据。`;
        } else if (!asrAnyWords) {
          highlightsAsrStatus = "skipped_silent";
          highlightsAsrNote = "本地识音未检出可定位对白，已保留普通画面初筛。";
        } else {
          highlightsAsrStatus = "ready";
          if (asrAnyUncertain) {
            highlightsAsrNote = "已完成本地对白识别（仅保存在本地），其中部分片段识音存疑，请回听核对。";
          }
        }
      }
    } else {
      for (const [slot, source] of job.sources.entries()) {
        const progress = (ms: number) => {
          if (signal.aborted) return;
          job.stage = `识别语音 ${slot + 1}/${job.sources.length} · ${Math.round(ms / 1000)}/${Math.ceil(source.durationMs / 1000)} 秒`;
          this.save(job, true);
        };
        progress(0);
        const blob = this.production.blobs.get(scope.ownerId, source.blobId);
        if (blob.digest !== source.digest) throw stale();
        const file = this.production.blobs.filePath(blob.digest);
        const facts = await probeVideoFile(file, undefined, signal);
        source.width = facts.displayWidth ?? facts.width;
        source.height = facts.displayHeight ?? facts.height;
        source.hasAudio = facts.hasAudio;
        source.durationMs = facts.videoDurationMs;
        if (!source.hasAudio) throw new AgentError("INVALID_INPUT", `第 ${slot + 1} 个视频没有声音轨，请改用实拍选段。`);
        const key = asrCacheKey(source.digest, facts.audioLeadMs);
        const cached = this.db.prepare("SELECT timing_json FROM edit_speech WHERE owner_id=? AND conversation_id=? AND key=?").pluck().get(scope.ownerId, scope.conversationId, key) as string | undefined;
        if (cached !== undefined) job.cacheHits++;
        const timing: SpeechTiming = cached === undefined ? await this.transcribe(file, signal, progress, facts.audioLeadMs) : JSON.parse(cached);
        signal.throwIfAborted();
        const analysis = speechChoices(slot, source, timing, {
          tightenPauses: wantsTightenSpeechPauses(job.goal, job.sourceGoal),
        });
        if (cached === undefined) this.db.prepare("INSERT OR IGNORE INTO edit_speech VALUES(?,?,?,?)").run(scope.ownerId, scope.conversationId, key, canonicalJson(timing));
        items.push(...analysis.items);
        tracks.push({ format: "subtitles", source: source.ref, stylePreset: "clean_bottom", alignment: "local_asr", words: timing.words, cues: analysis.cues });
      }
    }
    signal.throwIfAborted();
    const selectionStart = performance.now();
    job.decodeMs = Math.round(selectionStart - start);
    const choice = localChoices(
      job,
      items,
      ranges,
      highlightsTimings.size ? highlightsTimings : undefined,
    );
    if (highlightsAsrStatus) choice.asrStatus = highlightsAsrStatus;
    if (highlightsAsrNote) choice.asrNote = highlightsAsrNote;
    job.selectMs = Math.round(performance.now() - selectionStart);
    this.db.transaction(() => {
      requireActiveConversation(this.db, scope.ownerId, scope.conversationId);
      const captions = tracks.map(track => registerSubtitle(this.db, this.clock(), scope,
        requireWork(this.db, scope.ownerId, scope.conversationId, job.workId), track.source, track, row.request_id).artifact);
      job.analysisMs = Math.round(performance.now() - start);
      this.publish(scope, job, choice, captions, row.request_id);
    }).immediate();
    this.hub.notifyCommitted(scope.conversationId);
  }

  private publish(scope: Scope, job: EditJob, choice: EditChoices, captions: RevisionRef[], requestId: string | null) {
    const db = this.db, now = this.clock(), work = requireWork(db, scope.ownerId, scope.conversationId, job.workId);
    const state = parseCreationState(work), previous = job.decision;
    const derivedPlan = !previous && job.derivedFrom ? job.derivedFrom.plan : null;
    const artifactId = previous ? previous.plan.artifactId : derivedPlan ? derivedPlan.artifactId : newAgentId("art");
    const title = job.mode === "speech" ? "口播选段" : "实拍选段";
    let group: ReturnType<typeof parseCreationState>["groups"][number] | undefined;
    let item: ReturnType<typeof parseCreationState>["groups"][number]["items"][number] | undefined;
    if (previous) {
      group = state.groups.find(g => g.items.some(i => i.draft?.kind === "artifact_revision" && i.draft.revisionId === previous.plan.revisionId));
      item = group?.items.find(i => i.draft?.kind === "artifact_revision" && i.draft.revisionId === previous.plan.revisionId);
      if (!group || !item) throw stale();
      group.revision++;
    } else if (derivedPlan) {
      // 从已提交选段回到原片调整时复用原选段审阅事项并追加新修订，不重复创建同组事项，也不改写旧认可记录。
      const parentPlan = scopedRevision(db, scope, derivedPlan);
      const parentBinding = parentPlan.row.creation_binding_json ? JSON.parse(parentPlan.row.creation_binding_json) as CreationBinding : null;
      group = parentBinding ? state.groups.find(g => g.id === parentBinding.groupId) : undefined;
      item = parentBinding && group ? group.items.find(i => i.id === parentBinding.itemId) : undefined;
      if (!group || !item) throw stale();
      group.revision++;
    } else {
      db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'analysis',?,0,?,?,?)")
        .run(artifactId, scope.conversationId, scope.ownerId, title, work.id, nextSeq(db, "artifacts", scope.conversationId), now, now);
      group = { id: newAgentId("grp"), title, revision: 1, nextIntent: null, items: [{ id: newAgentId("item"), label: "选段建议", role: "plan", required: true,
        draft: null, approved: null, confirmationId: null, approvedAt: null }] };
      state.groups.push(group);
      item = group.items[0]!;
    }
    const binding: CreationBinding = { workId: work.id, groupId: group.id, itemId: item.id, purpose: "draft", reviewInputs: [],
      inputSources: job.sources.map(({ ref }) => ({ kind: "artifact_revision", ...ref, digest: scopedRevision(db, scope, ref).row.digest })) };
    const byId = new Map(choice.items.map(c => [c.id, c]));
    if (choice.order.length > 0) {
      const orderIssue = editOrderIntegrityIssue(job.sources, choice.items, choice.order);
      if (orderIssue) throw new AgentError("INVALID_INPUT", orderIssue);
    }
    const version = previous ? previous.revision + 1 : 1;
    const head = getArtifactRow(db, scope.ownerId, artifactId)!;
    if (!head || head.work_id !== work.id) throw stale();
    if (previous && head.head_revision_id !== previous.plan.revisionId) throw stale();
    const requirements = (choice.coverage ?? previous?.coverage)?.map(c => c.requirement) ?? goalRequirements(job.sourceGoal ?? job.goal);
    if (job.mode === "speech" && previous && !choice.coverage) {
      const changed = canonicalJson(captions) !== canonicalJson(previous.captions)
        || choice.items.some((row, i) => row.locked !== previous.items[i]?.locked || row.label !== previous.items[i]?.label);
      if (changed) for (const item of choice.items) item.risks = risksFor(item);
      // 改顺序可沿用保全版。锁定或校对改变时重新求解，不能覆盖用户顺序和模型给的理由。
      const complete = changed && requirements.length
        ? speechSelection(job, choice.items.map(item => ({ ...item })), requirements).complete
        : previous.complete;
      if (complete) choice.complete = complete;
    }
    const readableItems = choice.items.map(candidate => ({
      ...candidate,
      reason: formatCandidateIdsInText(candidate.reason, choice.items),
    }));
    const keptForText = choice.order.map(id => byId.get(id)).filter((c): c is EditCandidate => Boolean(c));
    const removalSummary = summarizeRemovals(job.sources, keptForText);
    const semanticScope = job.mode === "highlights"
      ? (choice.semantic
        ? (choice.semanticScope ?? previous?.semanticScope ?? "visual_only")
        : (choice.semanticScope ?? "none"))
      : choice.semanticScope;
    const effectiveCanvas = choice.canvas ?? previous?.canvas ?? "auto" as const;
    const allowAssembly = job.mode === "highlights"
      && semanticScope === "visual_and_dialogue"
      && choice.semantic === true
      && !isEditAssemblyEmpty(choice.assembly);
    const compiled = compileEditPlan(
      job.sources,
      readableItems,
      choice.order,
      allowAssembly ? choice.assembly : undefined,
      editCanvas(job.sources, keptForText, effectiveCanvas),
    );
    const durationMs = compiled.totalDurationMs;
    const appliedAssembly = allowAssembly ? compiled.appliedAssembly : undefined;
    let readableSummary = formatCandidateIdsInText(choice.summary, readableItems);
    if (allowAssembly && !sameEditAssembly(choice.assembly, appliedAssembly)) {
      readableSummary = reconcileCraftSummary(readableSummary, appliedAssembly, { droppedCraft: true });
    }
    const asrStatus = choice.asrStatus ?? previous?.asrStatus;
    const asrNote = choice.asrNote ?? previous?.asrNote;
    const { assembly: _droppedRawAssembly, ...choiceWithoutAssembly } = choice;
    const decision = { ...choiceWithoutAssembly, items: readableItems, summary: readableSummary, durationMs, revision: version, captions,
      canvas: effectiveCanvas,
      variant: choice.variant ?? "custom" as const, budgetMs: choice.budgetMs ?? previous?.budgetMs ?? job.targetMs,
      ...(appliedAssembly ? { assembly: appliedAssembly } : {}),
      ...(semanticScope ? { semanticScope } : {}),
      ...(asrStatus ? { asrStatus } : {}),
      ...(asrNote ? { asrNote } : {}),
      ...(job.mode === "speech" ? { coverage: coverageFor(readableItems, choice.order, requirements) } : {}) };
    // 防旁路泄露对白：「画面+对白」联合精选的聊天可读方案稿仅写中性摘要，完整取舍留在工作台 EditDecision。
    const artifactSummary = job.mode === "highlights" && semanticScope === "visual_and_dialogue"
      ? "已按授权完成「画面+对白」联合精选，请在工作台审片区查看本版取舍与逐段依据。"
      : readableSummary;
    const text = `${job.goal}\n\n${removalSummary}\n\n${artifactSummary}\n\n选段第 ${version} 版，共 ${choice.order.length} 段，预计 ${formatDurationText(durationMs)}。请在工作台查看预览、调整或确认剪辑。`;
    const rev = insertRevision(db, now, head, head.head_revision_id, { title, kind: "analysis", content: { format: "markdown", text } }, requestId, "tool_auxiliary", binding);
    item.draft = { kind: "artifact_revision", artifactId, revisionId: rev.id, digest: rev.digest };
    writeWorkState(db, now, work, state);
    insertEvent(db, now, { ...scope, kind: "artifact.delivered", entityId: artifactId, entityVersion: rev.revision_number, notification: "new_output" });
    job.decision = { ...decision, items: readableItems as EditDecision["items"], plan: { artifactId, revisionId: rev.id } };
    validateSubtitleCommand("EditDecision", job.decision);
    db.prepare("INSERT INTO edit_decisions VALUES(?,?,?,?)").run(job.id, version, rev.id, canonicalJson(job.decision));
    delete job.contentConsent;
    job.state = "ready"; job.stage = "等待确认选段";
    this.save(job);
  }

  async command(scope: Scope, id: string, body: EditCommand) {
    validateSubtitleCommand("EditCommand", body);
    const db = this.db, key = { ownerId: scope.ownerId, operation: "changeEdit", targetId: id, commandId: body.commandId };
    const current = () => {
      requireActiveConversation(db, scope.ownerId, scope.conversationId);
      const job = this.read(scope, id);
      const replay = checkCommandReceipt<EditJob>(db, key, body);
      if (replay.kind === "replay") return { replay: true as const, job: replay.receipt };
      if (job.revision !== body.expectedRevision) throw stale();
      return { replay: false as const, job };
    };
    const prior = current();
    if (prior.replay) return prior.job;
    let submission: { intent: ToolRenderProject; probes: Map<string, RenderFileProbe> } | undefined;
    if (body.action === "confirm") {
      const { job } = prior;
      if (job.state !== "ready" || !job.decision || canonicalJson(job.decision.plan) !== canonicalJson(body.plan)) throw stale();
      const used = new Set(job.decision.order);
      const slots = new Set(job.decision.items.filter(c => used.has(c.id)).map(c => c.slot));
      const tracks = job.decision.captions.filter((_, i) => slots.has(i));
      if (tracks.length !== body.captions.length || tracks.some((track, i) => body.captions[i]!.artifactId !== track.artifactId)) throw stale();
      const plan = job.decision;
      if (canonicalJson(body.captions) !== canonicalJson(tracks)) throw stale();
      const orderIssue = editOrderIntegrityIssue(job.sources, plan.items, plan.order);
      if (orderIssue) throw new AgentError("STALE_REVISION", orderIssue);
      const planById = new Map(plan.items.map(item => [item.id, item]));
      const planKept = plan.order.map(itemId => planById.get(itemId)!);
      const compiledConfirm = compileEditPlan(
        job.sources,
        plan.items,
        plan.order,
        plan.assembly,
        editCanvas(job.sources, planKept, plan.canvas ?? "auto"),
      );
      if (compiledConfirm.totalDurationMs !== plan.durationMs || !sameEditAssembly(compiledConfirm.appliedAssembly, plan.assembly)) {
        throw new AgentError("STALE_REVISION", "冻结选段的声画方案或时长与当前编译结果不一致，请刷新重新核对后再确认。");
      }
      if (compiledPhysicalSegmentCount(compiledConfirm.segments) > MAX_PHYSICAL_SEGMENTS) {
        throw new AgentError("INVALID_INPUT", "相邻区间合并后超过 24 段上限，请减少剪点后再确认。");
      }
      if (compiledConfirm.totalDurationMs > Math.min(plan.budgetMs ?? job.targetMs, MAX_COMPILED_DURATION_MS)) {
        throw new AgentError("INVALID_INPUT", "成片时长超过本版上限，请改选后再确认。");
      }
      const projected = this.projected(scope, job, plan.captions, plan.items);
      const problem = sentenceIssue(projected, plan.order) ?? dependencyIssue(projected, plan.order);
      if (problem) throw new AgentError("INVALID_INPUT", problem);
      const requirements = plan.coverage?.map(c => c.requirement) ?? goalRequirements(job.sourceGoal ?? job.goal);
      const coverage = coverageFor(projected, plan.order, requirements);
      if (job.mode === "speech" && coverage.some(c => c.state === "omitted" || c.state === "missing" || (c.state === "conflict" && !c.candidates.some(id => used.has(id)))))
        throw new AgentError("INVALID_INPUT", "要求中有缺项，请恢复原句、校对或更改要求。");
      if (job.mode === "speech" && coverage.some(c => /金额|批准/.test(c.requirement) || c.state === "conflict") && !body.reviewed)
        throw new AgentError("INVALID_INPUT", "请先回听并核对金额、批准状态和结论。");
      if (job.derivedFrom) {
        const work = requireWork(db, scope.ownerId, scope.conversationId, job.workId);
        const videoItem = parseCreationState(work).groups
          .find(g => g.id === job.derivedFrom!.target.groupId)
          ?.items.find(i => i.id === job.derivedFrom!.target.itemId);
        const currentDraft = videoItem?.draft?.kind === "artifact_revision" ? videoItem.draft : null;
        const head = getArtifactRow(db, scope.ownerId, job.derivedFrom.baseVideo.artifactId);
        if (!currentDraft || currentDraft.artifactId !== job.derivedFrom.baseVideo.artifactId
          || currentDraft.revisionId !== job.derivedFrom.baseVideo.revisionId
          || !head || head.head_revision_id !== job.derivedFrom.baseVideo.revisionId) {
          throw new AgentError("STALE_REVISION", "当前成片已更新，这份续改草稿基于旧版本创建。请先刷新查看当前成片后再继续调整。");
        }
      }
      const intent = compileSelection(db, scope, { ...job, decision: { ...job.decision, captions: body.captions } }, body.subtitleMode);
      submission = { intent, probes: await probeRenderInputs(db, this.production.blobs, scope, intent) };
    }
    const result = db.transaction(() => {
      const { replay, job } = current();
      if (replay) return job;
      if (body.action === "derive") {
        // 仅允许从已成功出片的提交任务派生新待确认草稿；旧 job、run、选段、已认可内容与定稿均不可改写。
        if (job.state !== "submitted" || !job.runId) {
          throw new AgentError("STALE_REVISION", "只有已提交成片的选段才能回到原片调整。");
        }
        const parentRun = this.production.get(scope.ownerId, job.runId);
        if (parentRun.state !== "succeeded") {
          throw new AgentError("STALE_REVISION", "原剪辑任务尚未成功出片，请等待完成或直接重开原建议。");
        }
        const sourceSnapshot = this.read(scope, job.id, body.decisionRevision);
        const sourceDecision = sourceSnapshot.decision;
        if (!sourceDecision || canonicalJson(sourceDecision.plan) !== canonicalJson(body.plan)) {
          throw stale();
        }
        const planScoped = scopedRevision(db, scope, body.plan);
        if (planScoped.artifact.work_id !== job.workId || !planScoped.row.creation_binding_json) {
          throw stale();
        }
        const work = requireWork(db, scope.ownerId, scope.conversationId, job.workId);
        if (workInFlight(db, work.id)) {
          throw new AgentError("RUN_BUSY", "这件作品正在制作中，请等待当前渲染完成后再回到原片调整。");
        }
        if (db.prepare("SELECT 1 FROM edit_jobs WHERE work_id=? AND state IN ('queued','running','ready','failed')").get(work.id)) {
          throw new AgentError("RUN_BUSY", "这件作品已有待确认的原片调整草稿，请先查看、继续调整或取消该草稿。");
        }
        const videoOutputs = parentRun.outputRevisions.flatMap(ref => {
          try {
            const scoped = scopedRevision(db, scope, ref);
            if (scoped.artifact.kind === "video" && scoped.content.format === "media" && scoped.row.creation_binding_json) {
              return [scoped];
            }
          } catch { /* 忽略非视频或不可用辅助产出 */ }
          return [];
        });
        const matchedVideo = videoOutputs.find(v => v.artifact.id === body.baseVideo.artifactId)
          ?? (videoOutputs.length === 1 ? videoOutputs[0] : undefined);
        if (!matchedVideo) {
          throw new AgentError("NOT_FOUND", "找不到原剪辑产出的视频审阅事项，无法建立续改绑定。");
        }
        if (body.baseVideo.artifactId !== matchedVideo.artifact.id) {
          throw new AgentError("INVALID_INPUT", "所选视频基准与原剪辑产出不是同一视频产物，请刷新后重试。");
        }
        const videoBinding = JSON.parse(matchedVideo.row.creation_binding_json!) as CreationBinding;
        if (videoBinding.workId !== work.id) throw stale();
        const workState = parseCreationState(work);
        const videoGroup = workState.groups.find(g => g.id === videoBinding.groupId);
        const videoItem = videoGroup?.items.find(i => i.id === videoBinding.itemId);
        if (!videoGroup || !videoItem) {
          throw new AgentError("NOT_FOUND", "原成片对应的作品审阅事项不存在，无法回到原片调整。");
        }
        const currentVideoDraft = videoItem.draft?.kind === "artifact_revision" ? videoItem.draft : null;
        const videoHead = getArtifactRow(db, scope.ownerId, body.baseVideo.artifactId);
        if (!currentVideoDraft || currentVideoDraft.artifactId !== body.baseVideo.artifactId
          || currentVideoDraft.revisionId !== body.baseVideo.revisionId
          || !videoHead || videoHead.head_revision_id !== body.baseVideo.revisionId) {
          throw new AgentError("STALE_REVISION", "当前成片已更新为更新的版本，请刷新查看当前成片后再回到原片调整。");
        }
        // 核验全部原始素材与预览媒体均仍在磁盘，绝不偷偷丢段。
        for (const [slot, src] of job.sources.entries()) {
          try {
            const rev = scopedRevision(db, scope, src.ref);
            if (rev.content.format !== "media" || !rev.content.mimeType.startsWith("video/")) {
              throw new AgentError("MEDIA_ARCHIVED", "素材类型不可用");
            }
            const rawBlob = this.production.blobs.get(scope.ownerId, src.blobId);
            if (rawBlob.digest !== src.digest) throw new AgentError("MEDIA_ARCHIVED", "原片校验不一致");
            this.production.blobs.verify(rawBlob);
            const previewBlob = this.production.blobs.get(scope.ownerId, src.previewBlobId);
            this.production.blobs.verify(previewBlob);
          } catch (error) {
            if (error instanceof AgentError && (error.code === "MEDIA_ARCHIVED" || error.code === "NOT_FOUND")) {
              throw new AgentError(
                "MEDIA_ARCHIVED",
                `原片「素材 ${slot + 1} · ${src.name}」已被清理或不可用，无法回到原片调整。请重新上传原素材或基于当前成片微调。`,
              );
            }
            throw error;
          }
        }
        const derivedCaptions: RevisionRef[] = [];
        const driftedCaptions: number[] = [];
        for (const [slot, capRef] of sourceDecision.captions.entries()) {
          const capArt = getArtifactRow(db, scope.ownerId, capRef.artifactId);
          if (!capArt || capArt.conversation_id !== scope.conversationId || capArt.work_id !== job.workId) {
            throw new AgentError("NOT_FOUND", `素材 ${slot + 1} 对应的字幕轨已缺失，无法回到原片调整。请先核对字幕后再试。`);
          }
          const capRev = scopedRevision(db, scope, capRef);
          if (capRev.content.format !== "subtitles") {
            throw new AgentError("NOT_FOUND", `素材 ${slot + 1} 对应的字幕修订无效，无法回到原片调整。`);
          }
          if (capArt.head_revision_id !== capRef.revisionId) {
            driftedCaptions.push(slot + 1);
          }
          derivedCaptions.push(capRef);
        }
        const parentRow = db.prepare("SELECT request_id, constraints_json FROM edit_jobs WHERE id=? AND owner_id=? AND conversation_id=?")
          .get(job.id, scope.ownerId, scope.conversationId) as { request_id: string; constraints_json: string } | undefined;
        if (!parentRow) throw stale();
        const parentReq = db.prepare("SELECT message_id, model_binding_json FROM requests WHERE id=?")
          .get(parentRow.request_id) as { message_id: string; model_binding_json: string | null } | undefined;
        const now = this.clock();
        const derivedRequestId = newAgentId("req");
        insertQueuedRequest(db, now, {
          ...scope,
          id: derivedRequestId,
          messageId: parentReq?.message_id ?? newAgentId("msg"),
          commandId: body.commandId,
          text: `回到原片调整（基于第 ${sourceDecision.revision} 版选段）`,
          skillId: null,
          modelId: null,
          target: null,
          queueSeq: nextQueueSeq(db, scope.conversationId),
        });
        db.prepare("UPDATE requests SET state='completed', delivery_closed=1, model_binding_json=? WHERE id=?")
          .run(parentReq?.model_binding_json ?? null, derivedRequestId);
        // 创建独立待确认草稿：保留全部未选候选与硬性必留，重置外发、字幕与回听许可。
        const derivedJob: EditJob = {
          id: newAgentId("edit"),
          workId: job.workId,
          revision: 1,
          mode: job.mode,
          goal: job.goal,
          ...(job.sourceGoal ? { sourceGoal: job.sourceGoal } : {}),
          targetMs: job.targetMs,
          sources: structuredClone(job.sources),
          state: "ready",
          stage: "等待确认选段",
          createdAt: now,
          updatedAt: now,
          ...(job.model ? { model: structuredClone(job.model) } : {}),
          derivedFrom: {
            jobId: job.id,
            decisionRevision: sourceDecision.revision,
            plan: sourceDecision.plan,
            runId: job.runId,
            baseVideo: body.baseVideo,
            target: { groupId: videoGroup.id, itemId: videoItem.id },
          },
        };
        db.prepare("INSERT INTO edit_jobs(id,owner_id,conversation_id,work_id,request_id,state,job_json,constraints_json) VALUES(?,?,?,?,?,?,?,?)")
          .run(derivedJob.id, scope.ownerId, scope.conversationId, derivedJob.workId, derivedRequestId, derivedJob.state, canonicalJson(derivedJob), parentRow.constraints_json);
        writeWorkState(db, now, work, { ...workState, editJobId: derivedJob.id });
        this.publish(
          scope,
          derivedJob,
          {
            items: structuredClone(sourceDecision.items),
            order: [...sourceDecision.order],
            semantic: sourceDecision.semantic,
            summary: driftedCaptions.length
              ? `已从第 ${sourceDecision.revision} 版选段回到原片。注意：素材 ${driftedCaptions.join("、")} 的字幕在出片后已校对更新，请先选择「更新字幕依据，保留选段」或「用校对稿重新选段」同步最新字幕，再调整或确认剪辑。`
              : `已从第 ${sourceDecision.revision} 版选段回到原片，保留全部未选片段与必留约束。请调整后重新核对并确认剪辑。`,
            canvas: sourceDecision.canvas ?? "auto",
            variant: sourceDecision.variant ?? "custom",
            budgetMs: sourceDecision.budgetMs ?? job.targetMs,
            ...(sourceDecision.semanticScope ? { semanticScope: sourceDecision.semanticScope } : {}),
            ...(sourceDecision.asrStatus ? { asrStatus: sourceDecision.asrStatus } : {}),
            ...(sourceDecision.asrNote ? { asrNote: sourceDecision.asrNote } : {}),
            ...(sourceDecision.semantic && sourceDecision.semanticScope === "visual_and_dialogue" && sourceDecision.assembly
              ? { assembly: structuredClone(sourceDecision.assembly) }
              : {}),
            ...(sourceDecision.complete ? { complete: structuredClone(sourceDecision.complete) } : {}),
            ...(sourceDecision.coverage ? { coverage: structuredClone(sourceDecision.coverage) } : {}),
          },
          derivedCaptions,
          derivedRequestId,
        );
        touchConversation(db, now, scope.conversationId);
        storeCommandReceipt(db, this.clock(), key, body, derivedJob);
        return derivedJob;
      }
      const decision = job.decision;
      if (body.action === "cancel" && job.state !== "submitted" && job.state !== "cancelled") {
        delete job.contentConsent;
        job.state = "cancelled"; job.stage = "已取消"; this.save(job);
      } else if (body.action === "analyze_content" && decision && job.state === "ready") {
        if (resolveRequestMediaOutboundPolicy(db, { ownerId: scope.ownerId, conversationId: scope.conversationId }) === "local_only") {
          throw new AgentError("AUTHORIZATION_REQUIRED", "当前会话处于仅本地隐私模式，禁止向云端视觉模型发送选段画面，保留本地画质筛选。");
        }
        if (!job.model || !this.judge || canonicalJson(body.model) !== canonicalJson(job.model) || canonicalJson(body.plan) !== canonicalJson(decision.plan)) throw stale();
        if (body.captions.length !== decision.captions.length || body.captions.some((ref, i) =>
          ref.artifactId !== decision.captions[i]!.artifactId || getArtifactRow(db, scope.ownerId, ref.artifactId)?.head_revision_id !== ref.revisionId)) throw stale();
        const range = body.range;
        const size = range ? range.last - range.first + 1 : decision.items.length;
        if (size < 1 || size > batchSize(job.mode) * maxBatches || (range && (range.first < 0 || range.last >= decision.items.length)))
          throw new AgentError("INVALID_INPUT", "分析范围超出候选或本次授权上限，请重新选择。没有发起模型请求。");
        const contentScope = body.contentScope ?? "visual_only";
        const scopedItems = range ? decision.items.slice(range.first, range.last + 1) : decision.items;
        if (contentScope === "visual_and_dialogue") {
          if (job.mode !== "highlights") {
            throw new AgentError("INVALID_INPUT", "「画面+对白」联合精选仅适用于实拍选段。没有发起模型请求。");
          }
          const stats = highlightsDialogueRangeStats(scopedItems);
          if (stats.dialogueCount === 0) {
            throw new AgentError("INVALID_INPUT", "当前范围内没有本地识别的对白摘录，请调整范围或改用仅画面精选。没有发起模型请求。");
          }
          if (stats.exceedsCharLimit) {
            throw new AgentError(
              "INVALID_INPUT",
              `当前范围对白共 ${stats.totalChars} 字，超过单次授权上限（${HIGHLIGHTS_DIALOGUE_TOTAL_MAX_CHARS} 字）。请缩小分析范围或改用仅画面精选。没有发起模型请求。`,
            );
          }
        }
        this.projected(scope, job, body.captions, scopedItems);
        job.sentCalls = 0;
        job.contentConsent = {
          commandId: body.commandId,
          plan: decision.plan,
          captions: body.captions,
          ...(range ? { range } : {}),
          ...(job.mode === "highlights" ? { contentScope } : {}),
        };
        job.state = "queued"; job.stage = "等待内容判断"; this.save(job);
      } else if ((body.action === "choose" || body.action === "canvas" || body.action === "requirements") && decision && job.state === "ready") {
        if (canonicalJson(body.plan) !== canonicalJson(decision.plan) || body.captions.length !== decision.captions.length
            || body.captions.some((ref,i) => ref.artifactId !== decision.captions[i]!.artifactId)) throw stale();
        const items = this.projected(scope, job, body.captions, decision.items);
        const base: EditChoices = { items, order: decision.order, semantic: false, summary: "已更新，请核对本版字幕和剪点。" };
        if (body.action === "canvas") {
          if (canonicalJson(body.captions) !== canonicalJson(decision.captions)) throw stale();
          this.publish(scope, job, {
            ...base,
            canvas: body.canvas,
            semantic: decision.semantic,
            ...(decision.semanticScope ? { semanticScope: decision.semanticScope } : {}),
            ...(decision.semantic && decision.semanticScope === "visual_and_dialogue" && decision.assembly
              ? { assembly: decision.assembly }
              : {}),
            ...(decision.complete ? { complete: decision.complete } : {}),
          }, body.captions, null);
        } else if (body.action === "choose" && body.variant === "refresh" && job.mode !== "speech") {
          // 非口播模式若带有已更新的字幕轨，同样允许显式同步最新字幕依据而不丢弃用户校对。
          body.captions.forEach((ref, slot) => {
            const { artifact, content } = scopedRevision(db, scope, ref);
            if (artifact.head_revision_id !== ref.revisionId || artifact.work_id !== job.workId || content.format !== "subtitles"
              || canonicalJson(content.source) !== canonicalJson(job.sources[slot]!.ref)) throw stale();
          });
          this.publish(scope, job, {
            ...base,
            semantic: decision.semantic,
            ...(decision.semanticScope ? { semanticScope: decision.semanticScope } : {}),
            ...(decision.semantic && decision.semanticScope === "visual_and_dialogue" && decision.assembly
              ? { assembly: decision.assembly }
              : {}),
            canvas: decision.canvas ?? "auto",
            variant: "custom",
            budgetMs: decision.budgetMs ?? job.targetMs,
            ...(decision.complete ? { complete: decision.complete } : {}),
            ...(decision.coverage ? { coverage: decision.coverage } : {}),
          }, body.captions, null);
        } else {
          if (job.mode !== "speech") throw stale();
          const requirements = body.action === "requirements" ? [...new Set(body.requirements.map(s=>s.trim()))]
            : decision.coverage?.map(c => c.requirement) ?? goalRequirements(job.sourceGoal ?? job.goal);
          if (requirements.some(r => !r)) throw new AgentError("INVALID_INPUT", "核对事项不能为空白。");
          const choice = speechSelection(job, items, requirements);
          if (body.action === "choose" && body.variant === "complete") {
            if (!decision.complete || !choice.complete || canonicalJson(decision.complete) !== canonicalJson(choice.complete)
              || canonicalJson(body.captions) !== canonicalJson(decision.captions)) throw stale();
            choice.variant = "complete";
            choice.order = choice.complete.order;
            choice.budgetMs = choice.complete.durationMs;
            choice.summary = "已选当前最短候选，保留待听原句，尚未核实。";
          } else if (body.action === "choose" && body.variant === "refresh") {
            choice.order = decision.order;
            choice.variant = "custom";
            choice.budgetMs = decision.budgetMs ?? job.targetMs;
            choice.summary = base.summary;
          }
          this.publish(scope, job, choice, body.captions, null);
        }
      } else if (body.action === "retry" && job.state === "failed") {
        job.state = "queued"; job.stage = "等待重新分析"; this.save(job);
      } else if (body.action === "reopen" && (job.state === "cancelled" || (decision && job.state === "submitted"))) {
        const work = requireWork(db, scope.ownerId, scope.conversationId, job.workId);
        if (parseCreationState(work).editJobId !== job.id || workInFlight(db, work.id)) throw stale();
        if (job.runId && !["failed", "cancelled"].includes(this.production.get(scope.ownerId, job.runId).state)) throw stale();
        if (job.derivedFrom) {
          const workState = parseCreationState(work);
          const videoGroup = workState.groups.find(g => g.id === job.derivedFrom!.target.groupId);
          const videoItem = videoGroup?.items.find(i => i.id === job.derivedFrom!.target.itemId);
          const currentVideoDraft = videoItem?.draft?.kind === "artifact_revision" ? videoItem.draft : null;
          const videoHead = getArtifactRow(db, scope.ownerId, job.derivedFrom.baseVideo.artifactId);
          if (!videoGroup || !videoItem || !currentVideoDraft
            || currentVideoDraft.artifactId !== job.derivedFrom.baseVideo.artifactId
            || currentVideoDraft.revisionId !== job.derivedFrom.baseVideo.revisionId
            || !videoHead || videoHead.head_revision_id !== job.derivedFrom.baseVideo.revisionId) {
            throw new AgentError("STALE_REVISION", "当前成片已更新为更新的版本，不能重开基于旧成片的原片草稿。请刷新后基于最新成片重新进入「回到原片调整」。");
          }
        }
        delete job.runId;
        delete job.confirmedCaptions;
        delete job.confirmedMode;
        delete job.confirmedReview;
        delete job.contentConsent;
        if (decision) {
          this.publish(scope, job, {
            items: decision.items,
            order: decision.order,
            semantic: decision.semantic,
            ...(decision.semanticScope ? { semanticScope: decision.semanticScope } : {}),
            ...(decision.semantic && decision.semanticScope === "visual_and_dialogue" && decision.assembly
              ? { assembly: decision.assembly }
              : {}),
            summary: "已重开建议，请重新核对并确认。",
            ...(decision.complete ? { complete: decision.complete } : {}),
          }, decision.captions, null);
        } else {
          job.state = "queued";
          job.stage = "等待重新分析";
          this.save(job);
        }
      } else if (body.action === "split" && job.state === "ready" && decision) {
        const item = decision.items.find(c => c.id === body.candidateId);
        if (!item || item.kind !== "scene" || item.locked || decision.items.length >= 10000 ||
            body.atMs - item.startMs < 250 || item.endMs - body.atMs < 250)
          throw new AgentError("INVALID_INPUT", "请选择未锁定的实拍镜头，两侧各保留至少 0.25 秒。");
        const hadDialogueText = Boolean(item.dialogue?.trim());
        const hadDialogueChars = item.dialogue?.trim().length ?? 0;
        const hadSpeechAudio = hadDialogueText || item.audioState === "speech" || item.audioState === "speech_unverified";
        const part = (startMs: number, endMs: number) => {
          const { dialogue: _hadDialogue, modelRecommended: _rec, craftSignals: _staleSignals, ...rest } = item;
          return {
            ...rest,
            ...(hadSpeechAudio ? {
              audioState: "speech_unverified" as const,
              reviewHint: "low_confidence" as const,
            } : {}),
            id: `v${item.slot}-${startMs}`,
            startMs,
            endMs,
            frameMs: Math.floor((startMs + endMs) / 2),
            label: `分割片段 · ${item.label.replace(/^分割片段 · /, "")}`,
            reason: hadDialogueText
              ? `原段含 ${hadDialogueChars} 字本地对白，人工分割后未附对白摘录，请回听核对新切点与台词完整度`
              : hadSpeechAudio
                ? "原段含对白或待核对原声，人工分割后未附对白摘录，请回听核对新切点与台词完整度"
                : "按指定时间分割，请回看片段内容",
          };
        };
        const halves = [part(item.startMs, body.atMs), part(body.atMs, item.endMs)];
        const items = decision.items.flatMap(c => c === item ? halves : [c]);
        const order = decision.order.flatMap(id => id === item.id ? halves.map(c => c.id) : [id]);
        const priorModelScope = decision.semantic
          ? (decision.semanticScope && decision.semanticScope !== "none" ? decision.semanticScope : "visual_only")
          : (decision.semanticScope && decision.semanticScope !== "none" ? decision.semanticScope : "none");
        const dialogueSplitNote = hadDialogueText
          ? `原段 ${hadDialogueChars} 字本地对白未附到分割后的两半，请回听核对；重新联合精选时这两半不附对白文字。`
          : "";
        const splitSummary = priorModelScope !== "none"
          ? `已人工分割镜头（原稿来自模型精选，新切点未经模型重新分析），两侧保留原选择，可分别删去或恢复。${dialogueSplitNote}`
          : `已分割镜头，两侧保留原选择。可分别删去或恢复。${dialogueSplitNote}`;
        this.publish(scope, job, { items, order, semantic: false, semanticScope: priorModelScope, summary: splitSummary }, decision.captions, null);
      } else if (body.action === "revise" && job.state === "ready" && decision) {
        const ids = new Set(decision.items.map(c => c.id)), locked = new Set(body.locked), order = new Set(body.order);
        if (order.size !== body.order.length || !order.size || body.order.some(id => !ids.has(id)) || body.locked.some(id => !order.has(id))
          || decision.items.some(c => c.locked && !order.has(c.id))) throw new AgentError("INVALID_INPUT", "保留项必须来自这版建议，不能重复。请先解锁再删减。");
        if (decision.items.some(c => c.requiredRange && !locked.has(c.id))) throw new AgentError("INVALID_INPUT", "原请求明确必留的时段不可解除。");
        if (decision.captions.some(ref => getArtifactRow(db, scope.ownerId, ref.artifactId)?.head_revision_id !== ref.revisionId)) {
          throw new AgentError("STALE_REVISION", "字幕已更新为新的校对版，当前选段仍引用旧版字幕依据。请先点击「更新字幕依据，保留选段」或「用校对稿重新选段」同步最新字幕后再调整。");
        }
        const items = this.projected(scope, job, decision.captions, decision.items).map(c => ({ ...c, locked: locked.has(c.id) }));
        const problem = sentenceIssue(items, body.order) ?? dependencyIssue(items, body.order);
        if (problem) throw new AgentError("INVALID_INPUT", problem);
        this.publish(scope, job, {
          items,
          order: body.order,
          semantic: decision.semantic,
          ...(decision.semanticScope ? { semanticScope: decision.semanticScope } : {}),
          summary: "已按你的改选更新，保留原声。",
        }, decision.captions, null);
      } else if (body.action === "confirm" && job.state === "ready" && decision && submission) {
        const now = this.clock(), requestId = newAgentId("req"), messageId = newAgentId("msg");
        const text = `确认选段 v${decision.revision} 并剪辑${body.captions.length ? "，同时认可所选字幕版本" : ""}${body.reviewed ? "，已回听核对本版事实和原声" : ""}。`;
        insertMessage(db, now, { ...scope, id: messageId, requestId, role: "user", kind: "chat", text, state: "completed", target: null,
          createdSeq: nextSeq(db, "messages", scope.conversationId), references: emptyReferences() });
        insertQueuedRequest(db, now, { ...scope, id: requestId, messageId, commandId: body.commandId, text, skillId: null, modelId: null, target: null, queueSeq: nextQueueSeq(db, scope.conversationId) });
        db.prepare("UPDATE requests SET state='completed', delivery_closed=1 WHERE id=?").run(requestId);
        const { intent, probes } = submission;
        for (const ref of [body.plan, ...body.captions]) {
          const { artifact, row } = scopedRevision(db, scope, ref);
          if (artifact.work_id !== job.workId || artifact.head_revision_id !== ref.revisionId || !row.creation_binding_json) throw stale();
          const { groupId, itemId } = JSON.parse(row.creation_binding_json) as CreationBinding;
          const source = { kind: "artifact_revision" as const, ...ref, digest: row.digest };
          const approval = recordWorkReviewConfirmation(db, now, scope, { workId: job.workId, groupId, items: [{ itemId, source }], action: "approve" }, { kind: "user_message", messageId });
          intent.reviewInputs.push({ groupId, itemId, source, confirmationId: approval.items[0]!.confirmationId });
        }
        // 状态切换、准确版本认可、冻结运行与命令回执在同一写事务，任一步失败整笔回滚。
        if (decision.captions.some(ref => getArtifactRow(db, scope.ownerId, ref.artifactId)?.head_revision_id !== ref.revisionId)) {
          throw new AgentError("STALE_REVISION", "字幕已更新为新的校对版，请先点击「更新字幕依据，保留选段」或「用校对稿重新选段」同步最新字幕后再确认剪辑。");
        }
        job.confirmedCaptions = body.captions;
        job.confirmedMode = body.subtitleMode;
        if (body.reviewed) job.confirmedReview = true;
        job.state = "submitted"; job.stage = "已确认，正在剪辑";
        db.prepare("UPDATE edit_jobs SET state='submitted' WHERE id=?").run(job.id);
        job.runId = this.production.admitLocalRender(scope.ownerId, scope.conversationId, { requestId, messageId }, intent, probes).run.id;
        this.save(job);
        touchConversation(db, now, scope.conversationId);
      } else throw stale();
      if (body.action === "cancel" || body.action === "retry" || body.action === "analyze_content" || (body.action === "reopen" && !decision)) {
        const work = requireWork(db, scope.ownerId, scope.conversationId, job.workId);
        writeWorkState(db, this.clock(), work, parseCreationState(work));
      }
      storeCommandReceipt(db, this.clock(), key, body, job);
      return job;
    }).immediate();
    if (result.state === "cancelled" && this.running?.id === id) this.running.controller.abort();
    this.hub.notifyCommitted(scope.conversationId);
    this.next();
    return result;
  }
}
