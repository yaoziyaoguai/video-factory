import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { CreationBinding, EditCandidate, EditCommand, EditDecision, EditJob, RevisionRef, SubtitleTrack, ToolEditVideo, ToolRenderProject } from "../../shared/agent/generated/contracts.js";
import { getArtifactRow, insertRevision, type RenderFileProbe } from "./artifact-store.js";
import { checkCommandReceipt, emptyReferences, insertMessage, insertQueuedRequest, nextQueueSeq, nextSeq, requireActiveConversation, storeCommandReceipt, touchConversation } from "./conversation-store.js";
import { parseCreationState, recordWorkReviewConfirmation, requireWork, workInFlight, writeWorkState } from "./creative-work.js";
import type { AgentDatabase } from "./db.js";
import { localChoices, sceneChoices, speechChoices, type EditChoices, type RequiredRanges } from "./edit-analysis.js";
import { judgeSelection, type JudgeEdit } from "./edit-judgment.js";
import { speechSelection } from "./speech-selection.js";
import { captionRows, sentenceIssue } from "../../shared/agent/edit-captions.js";
import { dependencyIssue, coverageFor, goalRequirements, risksFor } from "../../shared/agent/edit-evidence.js";
import { batchSize, maxBatches, selectionIssue } from "../../shared/agent/edit-selection.js";
import { AgentError } from "./errors.js";
import { insertEvent, type EventHub } from "./event-log.js";
import { probeRenderInputs, probeVideoFile, stereoWav } from "./media-probe.js";
import type { ProductionService } from "./production-service.js";
import { compileSelection, videoSource } from "./source-edit.js";
import { registerSubtitle, scopedRevision, transcribeSource, validateSubtitleCommand } from "./subtitle-service.js";
import type { SpeechTiming } from "./subtitle-track.js";
import { canonicalJson, digestOf, newAgentId, type AgentClock } from "./util.js";

type Scope = { ownerId: string; conversationId: string };
type Suggest = Extract<ToolEditVideo, { action: "suggest" }>;
type Row = { owner_id: string; conversation_id: string; request_id: string; constraints_json: string; job_json: string };
const stale = () => new AgentError("STALE_REVISION", "这份选段已有变化，请查看当前版本再操作。");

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
      const prior = this.db.prepare("SELECT job_json,constraints_json FROM edit_jobs WHERE request_id=? AND work_id=?").get(requestId, input.workId) as Pick<Row, "job_json" | "constraints_json"> | undefined;
      if (prior) {
        const existing = JSON.parse(prior.job_json) as EditJob;
        if (canonicalJson(input.mustKeep ?? []) !== prior.constraints_json || existing.goal !== input.goal || existing.mode !== input.mode || existing.targetMs !== input.targetMs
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
      const job: EditJob = { id: newAgentId("edit"), workId: input.workId, sources, goal: input.goal, mode: input.mode, targetMs: input.targetMs,
        state: "queued", revision: 1, stage: "等待分析", createdAt: now, updatedAt: now };
      const binding = this.db.prepare("SELECT model_binding_json FROM requests WHERE id=? AND owner_id=? AND conversation_id=?").pluck()
        .get(requestId, scope.ownerId, scope.conversationId) as string | null | undefined;
      if (binding === undefined) throw new AgentError("NOT_FOUND", "未找到发起分析的请求。");
      const text = this.db.prepare("SELECT text FROM requests WHERE id=? AND owner_id=? AND conversation_id=?").pluck()
        .get(requestId, scope.ownerId, scope.conversationId) as string;
      if (text.trim() && text !== input.goal) job.sourceGoal = [...text].slice(0, 4000).join("");
      if (this.judge && binding !== null) job.model = JSON.parse(binding);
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
      const inputs: string[] = [], filters: string[] = [];
      for (const [i, key] of plan.order.slice(right - 1, right + 1).entries()) {
        const item = plan.items.find(c => c.id === key)!;
        const source = job.sources[item.slot]!;
        if (!source.hasAudio) throw new AgentError("INVALID_INPUT", "接点有无声素材，请看原片核对。");
        const blob = this.production.blobs.get(scope.ownerId, source.previewBlobId);
        const duration = Math.min(1000, item.endMs - item.startMs);
        const at = i ? item.startMs : item.endMs - duration;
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
      const { decision } = this.read(scope, job.id);
      if (!decision || !job.model || !this.judge || canonicalJson(decision.plan) !== canonicalJson(consent.plan)) throw stale();
      const range = consent.range;
      const candidates = this.projected(scope, job, consent.captions, range ? decision.items.slice(range.first, range.last + 1) : decision.items);
      const authorize = () => {
        signal.throwIfAborted();
        requireActiveConversation(this.db, scope.ownerId, scope.conversationId);
        const active = this.read(scope, job.id);
        if (active.revision !== job.revision || active.contentConsent?.commandId !== consent.commandId ||
          canonicalJson(active.model) !== canonicalJson(job.model) || canonicalJson(active.decision?.plan) !== canonicalJson(consent.plan)
          || consent.captions.some(ref => getArtifactRow(this.db, scope.ownerId, ref.artifactId)?.head_revision_id !== ref.revisionId)) throw stale();
        for (const source of job.sources) if (this.production.blobs.get(scope.ownerId, source.blobId).digest !== source.digest) throw stale();
      };
      authorize();
      const choice = await judgeSelection({ ...job, targetMs: decision.budgetMs ?? job.targetMs }, candidates, job.model, async (model, brief, images, requestSignal) => {
        authorize();
        const response = await this.judge!(model, brief, images, requestSignal, () => {
          authorize();
          job.sentCalls = (job.sentCalls ?? 0) + 1;
          this.save(job, true);
        });
        authorize();
        return response;
      }, slot => {
        const source = job.sources[slot]!;
        const blob = this.production.blobs.get(scope.ownerId, source.blobId);
        if (blob.digest !== source.digest) throw stale();
        return this.production.blobs.filePath(blob.digest);
      }, stage => { signal.throwIfAborted(); job.stage = stage; this.save(job, true); }, signal);
      signal.throwIfAborted();
      if (range && candidates.length < decision.items.length) {
        // 选中区间以外的镜头不发送、不重新排序，也不因模型只收到一批就被删除。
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
      }
      this.db.transaction(() => {
        requireActiveConversation(this.db, scope.ownerId, scope.conversationId);
        const current = this.read(scope, job.id);
        if (current.revision !== job.revision || current.contentConsent?.commandId !== consent.commandId ||
            consent.captions.some(ref => getArtifactRow(this.db, scope.ownerId, ref.artifactId)?.head_revision_id !== ref.revisionId)) throw stale();
        // 队列行只存进度。必须以获准的不可变决定为基准升版，不能把异步结果另建为 v1。
        const byId = new Map(choice.items.map(c => [c.id, c]));
        const kept = choice.order.map(id => byId.get(id)!);
        const issue = selectionIssue(kept, kept.reduce((ms,c)=>ms+c.endMs-c.startMs,0), decision.budgetMs ?? job.targetMs)
          ?? sentenceIssue(choice.items, choice.order) ?? dependencyIssue(choice.items, choice.order);
        if (issue) throw new AgentError("INVALID_INPUT", issue);
        job.decision = decision;
        job.contentAnalysisMs = Math.round(performance.now() - start);
        this.publish(scope, job, choice, consent.captions, null);
      }).immediate();
      this.hub.notifyCommitted(scope.conversationId);
      return;
    }
    job.cacheHits = 0;
    for (const [slot, source] of job.sources.entries()) {
      const progress = (ms: number) => {
        if (signal.aborted) return;
        job.stage = `${job.mode === "speech" ? "识别语音" : "扫描镜头"} ${slot + 1}/${job.sources.length} · ${Math.round(ms / 1000)}/${Math.ceil(source.durationMs / 1000)} 秒`;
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
      if (job.mode === "highlights") {
        items.push(...await sceneChoices(file, slot, source, signatures, signal, progress));
        continue;
      }
      if (!source.hasAudio) throw new AgentError("INVALID_INPUT", `第 ${slot + 1} 个视频没有声音轨，请改用实拍选段。`);
      const key = digestOf([source.digest, "a:0", process.env.FRAME_ASR_MODEL_ID ?? "Systran/faster-whisper-base", process.env.FRAME_ASR_MODEL_REVISION ?? "default", process.env.FRAME_ASR_LANGUAGE ?? "auto", facts.audioLeadMs, "words-vad-v4"]);
      const cached = this.db.prepare("SELECT timing_json FROM edit_speech WHERE owner_id=? AND conversation_id=? AND key=?").pluck().get(scope.ownerId, scope.conversationId, key) as string | undefined;
      if (cached !== undefined) job.cacheHits++;
      const timing: SpeechTiming = cached === undefined ? await this.transcribe(file, signal, progress, facts.audioLeadMs) : JSON.parse(cached);
      signal.throwIfAborted();
      const analysis = speechChoices(slot, source, timing);
      if (cached === undefined) this.db.prepare("INSERT INTO edit_speech VALUES(?,?,?,?)").run(scope.ownerId, scope.conversationId, key, canonicalJson(timing));
      items.push(...analysis.items);
      tracks.push({ format: "subtitles", source: source.ref, stylePreset: "clean_bottom", alignment: "local_asr", words: timing.words, cues: analysis.cues });
    }
    signal.throwIfAborted();
    const selectionStart = performance.now();
    job.decodeMs = Math.round(selectionStart - start);
    const choice = localChoices(job, items, JSON.parse(row.constraints_json) as RequiredRanges);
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
    const artifactId = previous ? previous.plan.artifactId : newAgentId("art");
    const title = job.mode === "speech" ? "口播选段" : "实拍选段";
    if (!previous) {
      db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'analysis',?,0,?,?,?)")
        .run(artifactId, scope.conversationId, scope.ownerId, title, work.id, nextSeq(db, "artifacts", scope.conversationId), now, now);
      state.groups.push({ id: newAgentId("grp"), title, revision: 1, nextIntent: null, items: [{ id: newAgentId("item"), label: "选段建议", role: "plan", required: true,
        draft: null, approved: null, confirmationId: null, approvedAt: null }] });
    }
    const group = previous ? state.groups.find(g => g.items.some(i => i.draft?.kind === "artifact_revision" && i.draft.revisionId === previous.plan.revisionId)) : state.groups.at(-1);
    if (!group) throw stale();
    if (previous) group.revision++;
    const item = previous ? group.items.find(i => i.draft?.kind === "artifact_revision" && i.draft.revisionId === previous.plan.revisionId)! : group.items[0]!;
    const binding: CreationBinding = { workId: work.id, groupId: group.id, itemId: item.id, purpose: "draft", reviewInputs: [],
      inputSources: job.sources.map(({ ref }) => ({ kind: "artifact_revision", ...ref, digest: scopedRevision(db, scope, ref).row.digest })) };
    const byId = new Map(choice.items.map(c => [c.id, c]));
    const durationMs = choice.order.reduce((sum, id) => { const c = byId.get(id)!; return sum + c.endMs - c.startMs; }, 0);
    const version = previous ? previous.revision + 1 : 1;
    const head = getArtifactRow(db, scope.ownerId, artifactId)!;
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
    const decision = { ...choice, durationMs, revision: version, captions,
      canvas: choice.canvas ?? previous?.canvas ?? "auto" as const,
      variant: choice.variant ?? "custom" as const, budgetMs: choice.budgetMs ?? previous?.budgetMs ?? job.targetMs,
      ...(job.mode === "speech" ? { coverage: coverageFor(choice.items, choice.order, requirements) } : {}) };
    const text = `${job.goal}\n\n${choice.summary}\n\n选段 v${version}，共 ${choice.order.length} 段，预计 ${durationMs / 1000} 秒。请回到对话查看原片、调整或确认选段。`;
    const rev = insertRevision(db, now, head, head.head_revision_id, { title, kind: "analysis", content: { format: "markdown", text } }, requestId, "tool_auxiliary", binding);
    item.draft = { kind: "artifact_revision", artifactId, revisionId: rev.id, digest: rev.digest };
    writeWorkState(db, now, work, state);
    insertEvent(db, now, { ...scope, kind: "artifact.delivered", entityId: artifactId, entityVersion: rev.revision_number, notification: "new_output" });
    job.decision = { ...decision, items: choice.items as EditDecision["items"], plan: { artifactId, revisionId: rev.id } };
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
      const projected = this.projected(scope, job, plan.captions, plan.items);
      const problem = sentenceIssue(projected, plan.order) ?? dependencyIssue(projected, plan.order);
      if (problem) throw new AgentError("INVALID_INPUT", problem);
      const requirements = plan.coverage?.map(c => c.requirement) ?? goalRequirements(job.sourceGoal ?? job.goal);
      const coverage = coverageFor(projected, plan.order, requirements);
      if (job.mode === "speech" && coverage.some(c => c.state === "omitted" || c.state === "missing" || (c.state === "conflict" && !c.candidates.some(id => used.has(id)))))
        throw new AgentError("INVALID_INPUT", "要求中有缺项，请恢复原句、校对或更改要求。");
      if (job.mode === "speech" && coverage.some(c => /金额|批准/.test(c.requirement) || c.state === "conflict") && !body.reviewed)
        throw new AgentError("INVALID_INPUT", "请先回听并核对金额、批准状态和结论。");
      const intent = compileSelection(db, scope, { ...job, decision: { ...job.decision, captions: body.captions } }, body.subtitleMode);
      submission = { intent, probes: await probeRenderInputs(db, this.production.blobs, scope, intent) };
    }
    const result = db.transaction(() => {
      const { replay, job } = current();
      if (replay) return job;
      const decision = job.decision;
      if (body.action === "cancel" && job.state !== "submitted" && job.state !== "cancelled") {
        delete job.contentConsent;
        job.state = "cancelled"; job.stage = "已取消"; this.save(job);
      } else if (body.action === "analyze_content" && decision && job.state === "ready") {
        if (!job.model || !this.judge || canonicalJson(body.model) !== canonicalJson(job.model) || canonicalJson(body.plan) !== canonicalJson(decision.plan)) throw stale();
        if (body.captions.length !== decision.captions.length || body.captions.some((ref, i) =>
          ref.artifactId !== decision.captions[i]!.artifactId || getArtifactRow(db, scope.ownerId, ref.artifactId)?.head_revision_id !== ref.revisionId)) throw stale();
        const range = body.range;
        const size = range ? range.last - range.first + 1 : decision.items.length;
        if (size < 1 || size > batchSize(job.mode) * maxBatches || (range && range.last >= decision.items.length))
          throw new AgentError("INVALID_INPUT", "分析范围超出候选或本次授权上限，请重新选择。没有发起模型请求。");
        this.projected(scope, job, body.captions, range ? decision.items.slice(range.first, range.last + 1) : decision.items);
        job.sentCalls = 0;
        job.contentConsent = { commandId: body.commandId, plan: decision.plan, captions: body.captions, ...(range ? { range } : {}) };
        job.state = "queued"; job.stage = "等待内容判断"; this.save(job);
      } else if ((body.action === "choose" || body.action === "canvas" || body.action === "requirements") && decision && job.state === "ready") {
        if (canonicalJson(body.plan) !== canonicalJson(decision.plan) || body.captions.length !== decision.captions.length
            || body.captions.some((ref,i) => ref.artifactId !== decision.captions[i]!.artifactId)) throw stale();
        const items = this.projected(scope, job, body.captions, decision.items);
        const base: EditChoices = { items, order: decision.order, semantic: false, summary: "已更新，请核对本版字幕和剪点。" };
        if (body.action === "canvas") {
          if (canonicalJson(body.captions) !== canonicalJson(decision.captions)) throw stale();
          this.publish(scope, job, { ...base, canvas: body.canvas, semantic: decision.semantic,
            ...(decision.complete ? { complete: decision.complete } : {}) }, body.captions, null);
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
        delete job.runId;
        delete job.confirmedCaptions;
        delete job.confirmedMode;
        delete job.confirmedReview;
        delete job.contentConsent;
        if (decision) {
          this.publish(scope, job, { items: decision.items, order: decision.order, semantic: decision.semantic, summary: "已重开建议，请重新核对并确认。",
            ...(decision.complete ? { complete: decision.complete } : {}) }, decision.captions, null);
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
        const part = (startMs: number, endMs: number) => ({
          ...item, id: `v${item.slot}-${startMs}`, startMs, endMs, frameMs: Math.floor((startMs + endMs) / 2),
          label: `分割片段 · ${item.label.replace(/^分割片段 · /, "")}`, reason: "按指定时间分割，请回看片段内容"
        });
        const halves = [part(item.startMs, body.atMs), part(body.atMs, item.endMs)];
        const items = decision.items.flatMap(c => c === item ? halves : [c]);
        const order = decision.order.flatMap(id => id === item.id ? halves.map(c => c.id) : [id]);
        this.publish(scope, job, { items, order, semantic: false, summary: "已分割镜头，两侧保留原选择。可分别删去或恢复。" }, decision.captions, null);
      } else if (body.action === "revise" && job.state === "ready" && decision) {
        const ids = new Set(decision.items.map(c => c.id)), locked = new Set(body.locked), order = new Set(body.order);
        if (order.size !== body.order.length || !order.size || body.order.some(id => !ids.has(id)) || body.locked.some(id => !order.has(id))
          || decision.items.some(c => c.locked && !order.has(c.id))) throw new AgentError("INVALID_INPUT", "保留项必须来自这版建议，不能重复。请先解锁再删减。");
        if (decision.items.some(c => c.requiredRange && !locked.has(c.id))) throw new AgentError("INVALID_INPUT", "原请求明确必留的时段不可解除。");
        const items = this.projected(scope, job, decision.captions, decision.items).map(c => ({ ...c, locked: locked.has(c.id) }));
        const problem = sentenceIssue(items, body.order) ?? dependencyIssue(items, body.order);
        if (problem) throw new AgentError("INVALID_INPUT", problem);
        this.publish(scope, job, { items, order: body.order, semantic: decision.semantic, summary: "已按你的改选更新，保留原声。" }, decision.captions, null);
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
        if (decision.captions.some(ref => getArtifactRow(db, scope.ownerId, ref.artifactId)?.head_revision_id !== ref.revisionId)) throw stale();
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
