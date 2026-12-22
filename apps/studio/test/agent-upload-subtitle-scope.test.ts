import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type {
  MediaContent,
  OperationSpec,
  ProductionSpec,
  RevisionRef,
  SpeechBoundary,
  SubtitleTrack,
  Target,
  UploadAttachment,
} from "../src/shared/agent/generated/contracts.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { getArtifactRow, getRevisionRow, insertRevision, rowToArtifactRevision } from "../src/server/agent/artifact-store.js";
import { emptyReferences, insertMessage, insertQueuedRequest, nextQueueSeq, nextSeq } from "../src/server/agent/conversation-store.js";
import { createWork, parseCreationState, recordWorkReviewConfirmation, requireWork, writeWorkState } from "../src/server/agent/creative-work.js";
import { resolveWorkScriptBaseline } from "../src/server/agent/director/shot-selection.js";
import { BusinessTools } from "../src/server/agent/pi-tools.js";
import { OFFLINE_QUOTE_CATALOG } from "../src/server/agent/offline.js";
import { SPEECH_CALIBRATION_NOTICE_PREFIX } from "../src/server/agent/speech-subtitle-calibration.js";
import { createSubtitle, editSubtitles, registerSubtitle } from "../src/server/agent/subtitle-service.js";
import type { SpeechTiming } from "../src/server/agent/subtitle-track.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const STUB_ASR_PYTHON = `#!/bin/sh
echo "$$ $4" >> "$FRAME_TEST_SCOPE_CAL_DIR/calls.log"
if [ -n "$FRAME_TEST_SCOPE_HOLD_FILE" ]; then
  touch "$FRAME_TEST_SCOPE_HOLD_FILE.started"
  i=0
  while [ ! -f "$FRAME_TEST_SCOPE_HOLD_FILE.release" ] && [ "$i" -lt 150 ]; do
    sleep 0.02
    i=$((i + 1))
  done
fi
cat "$FRAME_TEST_SCOPE_CAL_DIR/timing.json"
`;

function synthesizeAsrTiming(
  segments: ReadonlyArray<{ tokens: readonly string[]; startMs: number; stepMs: number }>,
): SpeechTiming {
  const words: SpeechBoundary[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  for (const seg of segments) {
    let cursor = seg.startMs;
    starts.push(cursor);
    for (const tok of seg.tokens) {
      const durationMs = Math.max(120, Math.round(seg.stepMs * Math.max(1, tok.length)));
      words.push({ text: tok, offsetMs: cursor, durationMs });
      cursor += durationMs + 10;
    }
    ends.push(cursor - 10);
  }
  return { words, starts, ends };
}

const SCRIPT_B_SENTENCES: readonly string[] = [
  "欢迎了解青岚智造的云汐净水系统。",
  "机身搭载双核滤芯，每日08:30自动启动循环自洁。",
  "单次精滤可稳定输出300毫升直饮温水。",
  "每批滤材微孔精度严格控制在500毫克级配标准内。",
  "高负荷模式下瞬时加热功率达到15千瓦。",
  "过去五年，团队累计完成超过120次极限耐候测试。",
  "这套方案不依赖化学添加剂，确保全家日常饮水更安心。",
  "感谢大家观看本期青岚智造产品演示。",
];
const SCRIPT_B = SCRIPT_B_SENTENCES.join("");

function buildScriptBAsrTiming(): SpeechTiming {
  return synthesizeAsrTiming([
    { tokens: ["欢迎", "了解", "清蓝", "制造", "的", "云溪", "净水", "系统"], startMs: 180, stepMs: 220 },
    { tokens: ["机身", "搭载", "双核", "滤芯", "每日", "09:30", "自动", "启动", "循环", "自洁"], startMs: 7200, stepMs: 210 },
    { tokens: ["单次", "精滤", "可", "稳定", "输出", "300", "豪生", "直饮", "温水"], startMs: 14800, stepMs: 220 },
    { tokens: ["每批", "滤材", "微孔", "精度", "严格", "控制", "在", "500", "克", "级配", "标准", "内"], startMs: 22600, stepMs: 210 },
    { tokens: ["高负荷", "模式", "下", "瞬时", "加热", "功率", "达到", "15", "瓦"], startMs: 31200, stepMs: 220 },
    { tokens: ["过去", "五年", "团队", "累计", "完成", "超过", "一百二十", "次", "极限", "耐候", "测试"], startMs: 39400, stepMs: 210 },
    { tokens: ["这套", "方案", "不", "依赖", "化学", "添加剂", "确保", "全家", "日常", "饮水", "更", "安心"], startMs: 47800, stepMs: 200 },
    { tokens: ["感谢", "大家", "观看", "本期", "清蓝", "制造", "产品", "演示"], startMs: 54200, stepMs: 200 },
  ]);
}

async function setupScopeEnv(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "frame-sub-scope-"));
  const asrHome = path.join(root, "asr-home");
  const records = path.join(root, "records");
  await mkdir(path.join(asrHome, "bin"), { recursive: true });
  await mkdir(path.join(asrHome, "model"));
  await mkdir(records);
  await writeFile(path.join(asrHome, "transcribe.py"), "# stub\n");
  await writeFile(path.join(asrHome, "bin", "python"), STUB_ASR_PYTHON, { mode: 0o755 });

  const saved = {
    FRAME_ASR_HOME: process.env.FRAME_ASR_HOME,
    FRAME_TEST_SCOPE_CAL_DIR: process.env.FRAME_TEST_SCOPE_CAL_DIR,
    FRAME_TEST_SCOPE_HOLD_FILE: process.env.FRAME_TEST_SCOPE_HOLD_FILE,
  };
  process.env.FRAME_ASR_HOME = asrHome;
  process.env.FRAME_TEST_SCOPE_CAL_DIR = records;
  delete process.env.FRAME_TEST_SCOPE_HOLD_FILE;

  const runtime = await buildLocalRuntime(root);
  t.after(async () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const owner = "owner-scope";
  let tick = 0;
  const clock = () => `2026-12-22T08:${String(Math.floor(tick / 60)).padStart(2, "0")}:${String((tick++) % 60).padStart(2, "0")}.000Z`;
  const conversationId = runtime.service.createConversation(owner, { commandId: "conv-scope", title: "跨作品与上传字幕边界" }).conversation.id;
  const scope = { ownerId: owner, conversationId };
  const workA = seedConfirmedWork(db, clock(), scope, "作品甲").workId;
  const workB = createWork(db, clock(), scope, "作品乙").id;
  const tools = new BusinessTools(db, clock, () => OFFLINE_QUOTE_CATALOG, undefined, blobs);

  const setTiming = (timing: SpeechTiming) =>
    writeFile(path.join(records, "timing.json"), JSON.stringify(timing));

  const callCount = async () => {
    try {
      return (await readFile(path.join(records, "calls.log"), "utf8")).split("\n").filter(Boolean).length;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
  };

  const seedAudio = async (options: {
    tag: string;
    workId: string | null;
    origin?: "user_upload" | "production_output";
    durationMs?: number;
    runId?: string | null;
  }): Promise<RevisionRef> => {
    const now = clock();
    const durationMs = options.durationMs ?? 60000;
    const origin = options.origin ?? "user_upload";
    const file = path.join(root, `${options.tag}.mp3`);
    await writeFile(file, `ID3-${options.tag}-${now}`);
    const blob = await blobs.persistFromFileAsync(owner, conversationId, file, "audio/mpeg", durationMs);
    const artId = newAgentId("art");
    db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'audio',?,0,?,?,?)",
    ).run(artId, conversationId, owner, options.tag, options.workId, nextSeq(db, "artifacts", conversationId), now, now);
    const content: MediaContent = {
      format: "media",
      blobId: blob.id,
      mimeType: "audio/mpeg",
      durationMs,
      ...(origin === "user_upload"
        ? { upload: { fileName: `${options.tag}.mp3`, sizeBytes: 2048, rights: "owned_or_licensed" as const } }
        : {}),
    };
    const rev = insertRevision(
      db,
      now,
      getArtifactRow(db, owner, artId)!,
      null,
      { title: options.tag, kind: "audio", content },
      null,
      origin,
      null,
      options.runId ?? null,
    );
    return { artifactId: artId, revisionId: rev.id };
  };

  const seedRunForWork = (targetWorkId: string, tag: string): string => {
    const now = clock();
    const opId = `op-${tag}`;
    const op: OperationSpec = {
      operationId: opId,
      kind: "speech",
      outputSlot: "audio",
      model: { providerId: "minimax", modelId: "speech-2.6-hd", connectionId: "conn-1", configurationRevisionId: "cfg-1" },
      inputs: [{ kind: "text", text: "旧运行占位稿。" }],
      parameters: { voiceId: "v1", format: "mp3" },
      quotePerAttempt: { currency: "CNY", amountMinor: 100 },
      priceKind: "estimate",
      maxCreateAttempts: 1,
    };
    const spec: ProductionSpec = {
      type: "paid_production",
      workId: targetWorkId,
      title: `运行 ${tag}`,
      requestSource: { requestId: newAgentId("req"), messageId: newAgentId("msg") },
      scope: "test",
      purpose: "production",
      inputSources: [],
      reviewInputs: [],
      maxSpend: { currency: "CNY", amountMinor: 100 },
      operations: [op],
      finalOutput: { operationId: opId, outputSlot: "audio" },
    };
    const snapId = newAgentId("snap");
    const runId = newAgentId("run");
    db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
      .run(snapId, canonicalJson(spec), digestOf(spec), now);
    const runSeq = db.prepare("SELECT COALESCE(MAX(created_seq), 0) + 1 FROM production_runs WHERE conversation_id=?").pluck().get(conversationId) as number;
    db.prepare(
      "INSERT INTO production_runs(id,conversation_id,owner_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,'succeeded',1,?,?,?)",
    ).run(runId, conversationId, owner, targetWorkId, snapId, spec.title, runSeq, now, now);
    return runId;
  };

  const makeUploadAttachment = (ref: RevisionRef, fileName?: string): UploadAttachment => {
    const rev = getRevisionRow(db, ref.artifactId, ref.revisionId)!;
    const content = rowToArtifactRevision(rev).content as MediaContent;
    return {
      source: ref,
      blobId: content.blobId,
      mimeType: content.mimeType as UploadAttachment["mimeType"],
      durationMs: content.durationMs,
      facts: {
        fileName: fileName ?? content.upload?.fileName ?? "audio.mp3",
        sizeBytes: content.upload?.sizeBytes ?? 2048,
        rights: "owned_or_licensed",
      },
    };
  };

  const seedTurn = (options: {
    text: string;
    target?: Target | null;
    rawReqTargetJson?: string | null;
    rawMsgTargetJson?: string | null;
    rawFeedbackJson?: string | null;
    rawReviewContextJson?: string | null;
    uploads?: UploadAttachment[];
    activatedWorkId?: string;
    contextTarget?: Target | null;
    steer?: {
      text: string;
      state: "running" | "queued";
      rawTargetJson?: string | null;
      rawFeedbackJson?: string | null;
    };
  }) => {
    const now = clock();
    const requestId = newAgentId("req");
    const messageId = newAgentId("msg");
    insertQueuedRequest(db, now, {
      id: requestId,
      conversationId,
      ownerId: owner,
      commandId: `cmd-${requestId}`,
      text: options.text,
      target: options.target ?? null,
      skillId: null,
      modelId: null,
      queueSeq: nextQueueSeq(db, conversationId),
      messageId,
    });
    db.prepare("UPDATE requests SET state='running', execution_epoch=1 WHERE id=?").run(requestId);
    if (options.rawReqTargetJson !== undefined) {
      db.prepare("UPDATE requests SET target_json=? WHERE id=?").run(options.rawReqTargetJson, requestId);
    }
    insertMessage(db, now, {
      id: messageId,
      conversationId,
      ownerId: owner,
      requestId,
      role: "user",
      kind: "chat",
      state: "running",
      text: options.text,
      target: options.target ?? null,
      references: emptyReferences(),
      createdSeq: nextSeq(db, "messages", conversationId),
      ...(options.uploads ? { uploads: options.uploads } : {}),
    });
    if (options.rawMsgTargetJson !== undefined) {
      db.prepare("UPDATE messages SET target_json=? WHERE id=?").run(options.rawMsgTargetJson, messageId);
    }
    if (options.rawFeedbackJson !== undefined) {
      db.prepare("UPDATE messages SET feedback_json=? WHERE id=?").run(options.rawFeedbackJson, messageId);
    }
    if (options.rawReviewContextJson !== undefined) {
      db.prepare("UPDATE messages SET review_context_json=? WHERE id=?").run(options.rawReviewContextJson, messageId);
    }

    let steerMessageId: string | undefined;
    if (options.steer) {
      steerMessageId = newAgentId("msg");
      insertMessage(db, clock(), {
        id: steerMessageId,
        conversationId,
        ownerId: owner,
        requestId,
        role: "user",
        kind: "chat",
        state: options.steer.state,
        text: options.steer.text,
        target: null,
        references: emptyReferences(),
        createdSeq: nextSeq(db, "messages", conversationId),
      });
      if (options.steer.rawTargetJson !== undefined) {
        db.prepare("UPDATE messages SET target_json=? WHERE id=?").run(options.steer.rawTargetJson, steerMessageId);
      }
      if (options.steer.rawFeedbackJson !== undefined) {
        db.prepare("UPDATE messages SET feedback_json=? WHERE id=?").run(options.steer.rawFeedbackJson, steerMessageId);
      }
    }

    const makeCtx = (actionMsgId = messageId): RequestContext & { activatedWorkId?: string } => ({
      actorId: owner,
      conversationId,
      requestId,
      executionEpoch: 1,
      toolCallId: newAgentId("tc"),
      target: options.contextTarget ?? options.target ?? null,
      actionSourceMessageId: actionMsgId,
      ...(options.activatedWorkId ? { activatedWorkId: options.activatedWorkId } : {}),
    } as unknown as RequestContext & { activatedWorkId?: string });

    return { requestId, messageId, steerMessageId, makeCtx };
  };

  const subtitleItemCount = (targetWorkId: string) =>
    parseCreationState(requireWork(db, owner, conversationId, targetWorkId))
      .groups.flatMap((g) => g.items)
      .filter((i) => i.role === "subtitle").length;

  const readTrack = (ref: RevisionRef): SubtitleTrack => {
    const rev = getRevisionRow(db, ref.artifactId, ref.revisionId);
    assert.ok(rev);
    const content = rowToArtifactRevision(rev).content;
    assert.equal(content.format, "subtitles");
    return content;
  };

  return {
    root,
    db,
    blobs,
    owner,
    conversationId,
    scope,
    workA,
    workB,
    clock,
    tools,
    setTiming,
    callCount,
    seedAudio,
    seedRunForWork,
    makeUploadAttachment,
    seedTurn,
    subtitleItemCount,
    readTrack,
  };
}

test("pi-tools createSubtitles：回合绑定甲或私有源跨作时在 ASR/落库副作用前拒绝，且保留提交前动态复检", async (t) => {
  const fx = await setupScopeEnv(t);
  await fx.setTiming(buildScriptBAsrTiming());

  const sharedVoice = await fx.seedAudio({ tag: "shared-voice", workId: null });
  const privateVoiceA = await fx.seedAudio({ tag: "private-voice-a", workId: fx.workA });
  const runA = fx.seedRunForWork(fx.workA, "legacy-a");
  const legacyRunVoiceA = await fx.seedAudio({ tag: "legacy-run-voice-a", workId: null, runId: runA });
  const turnText = `请用上传配音生成同步字幕。\n\n配音稿：\n${SCRIPT_B}`;
  const workBRevBefore = requireWork(fx.db, fx.owner, fx.conversationId, fx.workB).revision;

  // 1) 回合绑定甲的多种形态：用共享上传给乙写字幕草稿，全部必须在 ASR 前以 TARGET_SCOPE_MISMATCH 阻断
  const boundToACases: Array<{ name: string; turn: ReturnType<typeof fx.seedTurn> }> = [
    {
      name: "target.workId=甲",
      turn: fx.seedTurn({
        text: turnText,
        target: { artifactId: sharedVoice.artifactId, revisionId: sharedVoice.revisionId, workId: fx.workA },
      }),
    },
    {
      name: "target.artifactId=甲私有产物(无revisionId)",
      turn: fx.seedTurn({
        text: turnText,
        rawMsgTargetJson: JSON.stringify({ artifactId: privateVoiceA.artifactId }),
        rawReqTargetJson: JSON.stringify({ artifactId: privateVoiceA.artifactId }),
      }),
    },
    {
      name: "target.artifactId=甲旧run产物(work_id=null)",
      turn: fx.seedTurn({
        text: turnText,
        rawMsgTargetJson: JSON.stringify({ artifactId: legacyRunVoiceA.artifactId, revisionId: legacyRunVoiceA.revisionId, workId: null }),
        rawReqTargetJson: JSON.stringify({ artifactId: legacyRunVoiceA.artifactId, revisionId: legacyRunVoiceA.revisionId, workId: null }),
      }),
    },
    {
      name: "target.segment.runId指甲且workId=null(共享上传)",
      turn: fx.seedTurn({
        text: turnText,
        rawMsgTargetJson: JSON.stringify({
          artifactId: sharedVoice.artifactId,
          revisionId: sharedVoice.revisionId,
          workId: null,
          segment: { runId: runA, segmentId: "seg-1" },
        }),
        rawReqTargetJson: JSON.stringify({
          artifactId: sharedVoice.artifactId,
          revisionId: sharedVoice.revisionId,
          workId: null,
          segment: { runId: runA, segmentId: "seg-1" },
        }),
      }),
    },
    {
      name: "feedback.contentSource指甲私有产物且workId=null",
      turn: fx.seedTurn({
        text: turnText,
        rawFeedbackJson: JSON.stringify({
          applied: false,
          disposition: "noted",
          workId: null,
          contentSource: {
            kind: "artifact_revision",
            artifactId: privateVoiceA.artifactId,
            revisionId: privateVoiceA.revisionId,
            digest: getRevisionRow(fx.db, privateVoiceA.artifactId, privateVoiceA.revisionId)!.digest,
          },
        }),
      }),
    },
    {
      name: "feedback.contentSource指甲旧run产物且workId=null",
      turn: fx.seedTurn({
        text: turnText,
        rawFeedbackJson: JSON.stringify({
          applied: false,
          disposition: "noted",
          workId: null,
          contentSource: {
            kind: "artifact_revision",
            artifactId: legacyRunVoiceA.artifactId,
            revisionId: legacyRunVoiceA.revisionId,
            digest: getRevisionRow(fx.db, legacyRunVoiceA.artifactId, legacyRunVoiceA.revisionId)!.digest,
          },
        }),
      }),
    },
    {
      name: "feedback_json绑定甲",
      turn: fx.seedTurn({
        text: turnText,
        rawFeedbackJson: JSON.stringify({ applied: false, disposition: "noted", workId: fx.workA, contentSource: null }),
      }),
    },
    {
      name: "review_context_json绑定甲",
      turn: fx.seedTurn({
        text: turnText,
        rawReviewContextJson: JSON.stringify({ workId: fx.workA, groupId: "grp-a" }),
      }),
    },
    {
      name: "首条请求绑甲后已消费无target steer",
      turn: fx.seedTurn({
        text: "先基于作品甲继续处理。",
        rawReqTargetJson: JSON.stringify({ artifactId: sharedVoice.artifactId, revisionId: sharedVoice.revisionId, workId: fx.workA }),
        rawMsgTargetJson: JSON.stringify({ artifactId: sharedVoice.artifactId, revisionId: sharedVoice.revisionId, workId: fx.workA }),
        steer: {
          text: turnText,
          state: "running",
        },
      }),
    },
    {
      name: "首条feedback绑甲后已消费无target steer",
      turn: fx.seedTurn({
        text: "先记录作品甲意见。",
        rawFeedbackJson: JSON.stringify({ applied: false, disposition: "noted", workId: fx.workA, contentSource: null }),
        steer: {
          text: turnText,
          state: "running",
        },
      }),
    },
    {
      name: "首条绑甲与已消费steer绑乙跨作冲突",
      turn: fx.seedTurn({
        text: "先处理作品甲。",
        rawMsgTargetJson: JSON.stringify({ workId: fx.workA }),
        steer: {
          text: turnText,
          state: "running",
          rawTargetJson: JSON.stringify({ workId: fx.workB }),
        },
      }),
    },
    {
      name: "同消息target绑乙但feedback绑甲冲突",
      turn: fx.seedTurn({
        text: turnText,
        rawMsgTargetJson: JSON.stringify({ workId: fx.workB }),
        rawFeedbackJson: JSON.stringify({ applied: false, disposition: "noted", workId: fx.workA, contentSource: null }),
      }),
    },
    {
      name: "activatedWorkId=甲",
      turn: fx.seedTurn({ text: turnText, activatedWorkId: fx.workA }),
    },
    {
      name: "损坏target_json(fail-closed)",
      turn: fx.seedTurn({ text: turnText, rawMsgTargetJson: "{broken-json" }),
    },
  ];

  const sharedRev = getRevisionRow(fx.db, sharedVoice.artifactId, sharedVoice.revisionId)!;
  for (const tc of boundToACases) {
    const ctx = tc.turn.makeCtx(tc.turn.steerMessageId ?? tc.turn.messageId);
    await assert.rejects(
      fx.tools.createSubtitles(ctx, {
        workId: fx.workB,
        source: sharedVoice,
        stylePreset: "clean_bottom",
      }),
      (err: { code?: string }) => err.code === "TARGET_SCOPE_MISMATCH",
      `[${tc.name}] createSubtitles 绑定甲/冲突时不得用共享上传给乙写字幕草稿`,
    );
    await assert.rejects(
      fx.tools.planMixedCut(ctx, {
        workId: fx.workB,
        inputs: [{ kind: "artifact_revision", artifactId: sharedVoice.artifactId, revisionId: sharedVoice.revisionId, digest: sharedRev.digest }],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000 }],
      }),
      (err: { code?: string }) => err.code === "TARGET_SCOPE_MISMATCH",
      `[${tc.name}] planMixedCut 必须同门禁在探测前以 TARGET_SCOPE_MISMATCH 阻断`,
    );
  }
  assert.equal(await fx.callCount(), 0, "错作品拦截必须发生在 ASR 副作用之前");
  assert.equal(fx.subtitleItemCount(fx.workB), 0, "作品乙不得写入任何字幕草稿");
  assert.equal(requireWork(fx.db, fx.owner, fx.conversationId, fx.workB).revision, workBRevBefore);

  // 2) 合法乙目标也绝不能跨用甲的私有音频（artifact.work_id=甲 或 run_id->甲）
  const turnForB = fx.seedTurn({
    text: turnText,
    target: { artifactId: sharedVoice.artifactId, revisionId: sharedVoice.revisionId, workId: fx.workB },
  });
  for (const [label, privateSource] of [
    ["work_id=甲", privateVoiceA],
    ["run_id->甲", legacyRunVoiceA],
  ] as const) {
    await assert.rejects(
      fx.tools.createSubtitles(turnForB.makeCtx(), {
        workId: fx.workB,
        source: privateSource,
        stylePreset: "clean_bottom",
      }),
      (err: { code?: string }) => err.code === "TARGET_SCOPE_MISMATCH",
      `[${label}] 甲的私有音频绝不能跨到乙生成字幕`,
    );
  }
  assert.equal(await fx.callCount(), 0, "私有来源跨作拦截必须发生在 ASR 之前");
  assert.equal(fx.subtitleItemCount(fx.workB), 0);

  // 3) 动态前后检查：ASR 途中回合作用域被切至甲（activatedWorkId=甲），入库事务前复检必须拒绝写入乙
  const holdPrefix = path.join(fx.root, "asr-hold");
  process.env.FRAME_TEST_SCOPE_HOLD_FILE = holdPrefix;
  const dynamicTurn = fx.seedTurn({ text: turnText });
  const dynamicCtx = dynamicTurn.makeCtx();
  const inFlight = fx.tools.createSubtitles(dynamicCtx, {
    workId: fx.workB,
    source: sharedVoice,
    stylePreset: "clean_bottom",
  });
  const waitStarted = async () => {
    for (let i = 0; i < 150; i++) {
      try {
        await access(`${holdPrefix}.started`);
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    throw new Error("ASR stub 未进入等待态");
  };
  await waitStarted();
  dynamicCtx.activatedWorkId = fx.workA;
  await writeFile(`${holdPrefix}.release`, "go");
  delete process.env.FRAME_TEST_SCOPE_HOLD_FILE;
  await assert.rejects(
    inFlight,
    (err: { code?: string }) => err.code === "TARGET_SCOPE_MISMATCH",
    "ASR 完成后写库前动态复检必须拦截中途变更的错作品作用域",
  );
  assert.equal(fx.subtitleItemCount(fx.workB), 0, "动态复检拒绝后作品乙不得写入字幕草稿");
});

test("合法乙目标可复用先前在甲用过的共享上传并按乙的真实新稿校准（含已消费 steer 传递 actionSourceMessageId）", async (t) => {
  const fx = await setupScopeEnv(t);
  await fx.setTiming(buildScriptBAsrTiming());

  const sharedVoice = await fx.seedAudio({ tag: "reusable-shared-voice", workId: null });
  const sharedRev = getRevisionRow(fx.db, sharedVoice.artifactId, sharedVoice.revisionId)!;

  // 先在作品甲中同时以 voice 项和 subtitle 项使用这条共享上传（复现旧 isSourceBoundToOtherWork 误拦）
  const workARow = requireWork(fx.db, fx.owner, fx.conversationId, fx.workA);
  const stateA = parseCreationState(workARow);
  stateA.groups.push({
    id: newAgentId("grp"),
    title: "配音与字幕",
    revision: 1,
    nextIntent: null,
    items: [
      {
        id: newAgentId("item"),
        label: "甲用过的共享配音",
        role: "voice",
        required: false,
        draft: { kind: "artifact_revision", ...sharedVoice, digest: sharedRev.digest },
        approved: null,
        confirmationId: null,
        approvedAt: null,
      },
    ],
  });
  writeWorkState(fx.db, fx.clock(), workARow, stateA);
  registerSubtitle(
    fx.db,
    fx.clock(),
    fx.scope,
    requireWork(fx.db, fx.owner, fx.conversationId, fx.workA),
    sharedVoice,
    {
      format: "subtitles",
      source: sharedVoice,
      alignment: "local_asr",
      stylePreset: "clean_bottom",
      cues: [{ id: "a-1", startMs: 180, endMs: 2200, text: "作品甲原先使用过的字幕。" }],
    },
    "req-work-a-prev",
  );

  // 1) 合法乙目标（前序已上传后空附件）：复用甲用过的共享上传，按乙的真实新稿校准成功，且不影响甲
  const turnB = fx.seedTurn({
    text: `请用之前上传的配音给作品乙生成同步字幕。\n\n配音稿：\n${SCRIPT_B}`,
    target: { artifactId: sharedVoice.artifactId, revisionId: sharedVoice.revisionId, workId: fx.workB },
    uploads: [],
  });
  const receiptB = await fx.tools.createSubtitles(turnB.makeCtx(), {
    workId: fx.workB,
    source: sharedVoice,
    stylePreset: "clean_bottom",
  });
  assert.equal(receiptB.workId, fx.workB);
  assert.equal(fx.readTrack(receiptB.artifact).cues.map((c) => c.text).join(""), SCRIPT_B);
  const groupB = parseCreationState(requireWork(fx.db, fx.owner, fx.conversationId, fx.workB))
    .groups.find((g) => g.items.some((i) => i.draft?.kind === "artifact_revision" && i.draft.revisionId === receiptB.artifact.revisionId))!;
  assert.match(groupB.nextIntent ?? "", new RegExp(`^${SPEECH_CALIBRATION_NOTICE_PREFIX}`));
  assert.equal(fx.subtitleItemCount(fx.workA), 1, "作品甲原有字幕项保持不变");

  // 2) 合法乙目标通过已消费 steer 补充字幕委托与新稿（验证 pi-tools 传递 actionSourceMessageId）
  const sharedVoice2 = await fx.seedAudio({ tag: "reusable-shared-steer", workId: null });
  const turnSteer = fx.seedTurn({
    text: "先基于作品乙核对一下之前上传的素材。",
    target: { artifactId: sharedVoice2.artifactId, revisionId: sharedVoice2.revisionId, workId: fx.workB },
    steer: {
      text: `顺便给这条上传配音生成同步字幕。\n\n配音稿：\n${SCRIPT_B}`,
      state: "running",
    },
  });
  const receiptSteer = await fx.tools.createSubtitles(turnSteer.makeCtx(turnSteer.steerMessageId!), {
    workId: fx.workB,
    source: sharedVoice2,
    stylePreset: "clean_bottom",
  });
  assert.equal(
    fx.readTrack(receiptSteer.artifact).cues.map((c) => c.text).join(""),
    SCRIPT_B,
    "pi-tools 必须传递 actionSourceMessageId，使已消费 steer 的乙新稿可校准",
  );

  // 3) 同作人工手改草稿保护与已认可字幕不可变，不退化
  const manualV2 = editSubtitles(
    fx.db,
    fx.clock,
    getArtifactRow(fx.db, fx.owner, receiptB.artifact.artifactId)!,
    {
      commandId: "cmd-b-manual-v2",
      expectedRevision: receiptB.revisionNumber,
      baseRevisionId: receiptB.artifact.revisionId,
      stylePreset: "clean_bottom",
      cues: [{ id: "cue-1", startMs: 180, endMs: 3000, text: "作品乙人工校对稿。" }],
    },
  );
  const callsBeforeManual = await fx.callCount();
  const keptManual = await fx.tools.createSubtitles(turnB.makeCtx(), {
    workId: fx.workB,
    source: sharedVoice,
    stylePreset: "clean_bottom",
  });
  assert.equal(await fx.callCount(), callsBeforeManual, "本作未认可人工手改草稿应短路保留且不重跑 ASR");
  assert.equal(keptManual.artifact.revisionId, manualV2.artifact.revisionId);

  const steerRev = getRevisionRow(fx.db, receiptSteer.artifact.artifactId, receiptSteer.artifact.revisionId)!;
  const steerBind = JSON.parse(steerRev.creation_binding_json!) as { groupId: string; itemId: string };
  recordWorkReviewConfirmation(
    fx.db,
    fx.clock(),
    fx.scope,
    {
      workId: fx.workB,
      groupId: steerBind.groupId,
      action: "approve",
      items: [{ itemId: steerBind.itemId, source: { kind: "artifact_revision", ...receiptSteer.artifact, digest: steerRev.digest } }],
    },
    { kind: "pi_tool", sourceId: "approve-b-sub" },
  );
  const afterApproved = await fx.tools.createSubtitles(turnSteer.makeCtx(turnSteer.steerMessageId!), {
    workId: fx.workB,
    source: sharedVoice2,
    stylePreset: "clean_bottom",
  });
  assert.notEqual(afterApproved.artifact.artifactId, receiptSteer.artifact.artifactId, "不得覆盖本作已认可字幕");
  assert.equal(fx.readTrack(receiptSteer.artifact).cues.map((c) => c.text).join(""), SCRIPT_B);
});

test("服务层权威目标/消息检查：补齐无revisionId/旧run/损坏/冲突/排队未消费插话阻断，且保留独立手工流程与续剪原授权", async (t) => {
  const fx = await setupScopeEnv(t);
  await fx.setTiming(buildScriptBAsrTiming());

  const sharedVoice = await fx.seedAudio({ tag: "svc-shared", workId: null });
  const privateArtA = await fx.seedAudio({ tag: "svc-priv-a", workId: fx.workA });
  const runA = fx.seedRunForWork(fx.workA, "svc-old-run-a");
  const legacyRunArtA = await fx.seedAudio({ tag: "svc-legacy-a", workId: null, runId: runA });
  const turnText = `请用上传配音生成同步字幕。\n\n配音稿：\n${SCRIPT_B}`;

  const assertRawFallback = async (
    label: string,
    source: RevisionRef,
    request?: { id: string; actionSourceMessageId?: string },
  ) => {
    const revBefore = requireWork(fx.db, fx.owner, fx.conversationId, fx.workB).revision;
    const receipt = await createSubtitle(
      fx.db,
      fx.blobs,
      fx.clock,
      fx.owner,
      fx.workB,
      {
        commandId: `cmd-svc-${label}`,
        expectedRevision: revBefore,
        source,
        stylePreset: "clean_bottom",
      },
      request ? { id: request.id, check: () => {}, ...(request.actionSourceMessageId ? { actionSourceMessageId: request.actionSourceMessageId } : {}) } : undefined,
    );
    const joined = fx.readTrack(receipt.artifact).cues.map((c) => c.text).join("");
    assert.ok(joined.includes("清蓝") && !joined.includes("青岚智造"), `[${label}] 应保守退回原 ASR 而不注入新稿: ${joined}`);
  };

  // 1) target_json 仅含 artifactId（无 revisionId）指向甲 -> 复用权威检查必须拦截
  const tNoRev = fx.seedTurn({
    text: turnText,
    rawReqTargetJson: JSON.stringify({ artifactId: privateArtA.artifactId }),
    rawMsgTargetJson: JSON.stringify({ artifactId: privateArtA.artifactId }),
  });
  await assertRawFallback("target-artifact-no-rev", sharedVoice, { id: tNoRev.requestId, actionSourceMessageId: tNoRev.messageId });

  // 2) target_json 指向 work_id=null 但 revision.run_id 归属甲的旧 run 产物 -> 必须拦截
  const tOldRun = fx.seedTurn({
    text: turnText,
    rawReqTargetJson: JSON.stringify({ artifactId: legacyRunArtA.artifactId, revisionId: legacyRunArtA.revisionId, workId: null }),
    rawMsgTargetJson: JSON.stringify({ artifactId: legacyRunArtA.artifactId, revisionId: legacyRunArtA.revisionId, workId: null }),
  });
  await assertRawFallback("target-old-run", sharedVoice, { id: tOldRun.requestId, actionSourceMessageId: tOldRun.messageId });

  // 3) target_json 类型损坏（workId 非字符串）与 segment.runId 归属甲 -> 必须拦截
  const tCorruptType = fx.seedTurn({
    text: turnText,
    rawMsgTargetJson: JSON.stringify({ workId: 12345 }),
  });
  await assertRawFallback("target-corrupt-type", sharedVoice, { id: tCorruptType.requestId, actionSourceMessageId: tCorruptType.messageId });

  const tSegRun = fx.seedTurn({
    text: turnText,
    rawMsgTargetJson: JSON.stringify({
      artifactId: sharedVoice.artifactId,
      revisionId: sharedVoice.revisionId,
      workId: null,
      segment: { runId: runA, segmentId: "seg-1" },
    }),
  });
  await assertRawFallback("target-segment-run-a", sharedVoice, { id: tSegRun.requestId, actionSourceMessageId: tSegRun.messageId });

  // 4) 排队未消费插话（state='queued'）绝不能授予字幕校准权限，也不能绕过选镜基线授权
  const tQueuedAuth = fx.seedTurn({
    text: "先聊聊整体节奏，暂时不加字幕。",
    steer: {
      text: `请马上按新稿生成同步字幕。\n\n配音稿：\n${SCRIPT_B}`,
      state: "queued",
    },
  });
  await assertRawFallback("queued-steer-as-action", sharedVoice, { id: tQueuedAuth.requestId, actionSourceMessageId: tQueuedAuth.steerMessageId! });
  await assertRawFallback("queued-steer-initial-action", sharedVoice, { id: tQueuedAuth.requestId, actionSourceMessageId: tQueuedAuth.messageId });
  await assertRawFallback("queued-steer-no-action", sharedVoice, { id: tQueuedAuth.requestId });
  assert.equal(
    resolveWorkScriptBaseline(fx.db, fx.scope, fx.workB, undefined, { context: tQueuedAuth.makeCtx(tQueuedAuth.steerMessageId!) }).currentText,
    null,
    "排队未消费插话不得通过 resolveWorkScriptBaseline 授权新稿",
  );

  // 5) 初始消息有授权但后面有排队未消费插话 -> 不得盲按旧消息校准
  const tQueuedLater = fx.seedTurn({
    text: turnText,
    steer: {
      text: "等一下先别按这版新稿做字幕",
      state: "queued",
    },
  });
  await assertRawFallback("queued-later-with-action", sharedVoice, { id: tQueuedLater.requestId, actionSourceMessageId: tQueuedLater.messageId });
  await assertRawFallback("queued-later-no-action", sharedVoice, { id: tQueuedLater.requestId });

  // 6) 初始消息绑甲、已消费 steer 绑乙（跨作品冲突）-> 不能串稿
  const tCrossConflict = fx.seedTurn({
    text: "先处理作品甲。",
    rawMsgTargetJson: JSON.stringify({ workId: fx.workA }),
    steer: {
      text: turnText,
      state: "running",
      rawTargetJson: JSON.stringify({ workId: fx.workB }),
    },
  });
  await assertRawFallback("cross-work-steer-conflict", sharedVoice, { id: tCrossConflict.requestId, actionSourceMessageId: tCrossConflict.steerMessageId! });

  // 7) 私有来源不能跨（服务层不注入乙新稿，同时保留直接独立手工 createSubtitle 流程可用）
  const tValidB = fx.seedTurn({
    text: turnText,
    target: { artifactId: sharedVoice.artifactId, revisionId: sharedVoice.revisionId, workId: fx.workB },
  });
  await assertRawFallback("service-private-work-a", privateArtA, { id: tValidB.requestId, actionSourceMessageId: tValidB.messageId });
  await assertRawFallback("service-legacy-run-a", legacyRunArtA, { id: tValidB.requestId, actionSourceMessageId: tValidB.messageId });
  await assertRawFallback("service-standalone-manual", sharedVoice, undefined);

  // 8) 续剪仍按原授权：director_continuations 指向源用户消息时，resolveWorkScriptBaseline 仍沿用原授权新稿
  const srcTurn = fx.seedTurn({
    text: turnText,
    target: { artifactId: sharedVoice.artifactId, revisionId: sharedVoice.revisionId, workId: fx.workB },
  });
  const wakeReqId = newAgentId("req");
  const now = fx.clock();
  insertQueuedRequest(fx.db, now, {
    id: wakeReqId,
    conversationId: fx.conversationId,
    ownerId: fx.owner,
    commandId: `cmd-wake-${wakeReqId}`,
    text: "生产已完成，请按原目标继续。",
    target: null,
    skillId: null,
    modelId: null,
    queueSeq: nextQueueSeq(fx.db, fx.conversationId),
    messageId: srcTurn.messageId,
  });
  fx.db.prepare("UPDATE requests SET state='running', execution_epoch=1 WHERE id=?").run(wakeReqId);
  const srcSeq = (fx.db.prepare("SELECT created_seq FROM messages WHERE id=?").pluck().get(srcTurn.messageId) as number);
  const propId = newAgentId("prop");
  const runB = fx.seedRunForWork(fx.workB, "cont-b");
  const snapId = fx.db.prepare("SELECT snapshot_id FROM production_runs WHERE id=?").pluck().get(runB) as string;
  const specJson = fx.db.prepare("SELECT spec_json FROM production_snapshots WHERE id=?").pluck().get(snapId) as string;
  fx.db.prepare(
    "INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,accepted_run_id,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,'accepted','¥1','2026-12-23T00:00:00.000Z',?,1,?,?,?)",
  ).run(propId, fx.conversationId, fx.owner, digestOf(specJson), specJson, runB, nextSeq(fx.db, "proposals", fx.conversationId), now, now);
  fx.db.prepare(
    `INSERT INTO director_continuations(
       id, owner_id, conversation_id, work_id, source_request_id, source_message_id, source_message_seq,
       proposal_id, run_id, continuation_request_id, state, attempt_count, max_attempts, delegation_json, created_at, updated_at
     ) VALUES(?,?,?,?,?,?,?,?,?,?,'running',1,1,?,?,?)`,
  ).run(
    newAgentId("cont"),
    fx.owner,
    fx.conversationId,
    fx.workB,
    srcTurn.requestId,
    srcTurn.messageId,
    srcSeq,
    propId,
    runB,
    wakeReqId,
    JSON.stringify({ mode: "full_film_after_approval", sourceText: turnText, workId: fx.workB }),
    now,
    now,
  );
  const contCtx = {
    actorId: fx.owner,
    conversationId: fx.conversationId,
    requestId: wakeReqId,
    executionEpoch: 1,
    toolCallId: newAgentId("tc"),
    target: null,
    actionSourceMessageId: srcTurn.messageId,
  } as unknown as RequestContext;
  const contBaseline = resolveWorkScriptBaseline(fx.db, fx.scope, fx.workB, undefined, { context: contCtx });
  assert.equal(contBaseline.sourceKind, "turn_script", "续剪仍按原授权读取源消息新稿");
  assert.equal(contBaseline.currentText, SCRIPT_B.normalize("NFKC"));
  const contWrongWork = resolveWorkScriptBaseline(fx.db, fx.scope, fx.workA, undefined, { context: contCtx });
  assert.notEqual(contWrongWork.sourceKind, "turn_script", "续剪不得把乙的新稿串入甲");
  assert.ok(!contWrongWork.currentText?.includes("青岚智造"), "续剪不得跨作品串稿");
});

test("pi-tools createSubtitles 非退化：同发配音+主题乐、错源保护与弱锚点保守退回", async (t) => {
  const fx = await setupScopeEnv(t);
  await fx.setTiming(buildScriptBAsrTiming());

  const voice = await fx.seedAudio({ tag: "bundle-voice", workId: null });
  const bgm = await fx.seedAudio({ tag: "bundle-bgm", workId: null });
  const staleOther = await fx.seedAudio({ tag: "bundle-stale-old", workId: null });

  const turnBundle = fx.seedTurn({
    text: `请用本轮上传的配音和主题曲生成同步字幕。\n\n配音稿：\n${SCRIPT_B}`,
    uploads: [
      fx.makeUploadAttachment(voice, "voice.mp3"),
      fx.makeUploadAttachment(bgm, "theme_song.mp3"),
    ],
  });

  // 1) 同发配音 -> 强锚点校准成功
  const rVoice = await fx.tools.createSubtitles(turnBundle.makeCtx(), {
    workId: fx.workB,
    source: voice,
    stylePreset: "clean_bottom",
  });
  assert.equal(fx.readTrack(rVoice.artifact).cues.map((c) => c.text).join(""), SCRIPT_B);

  // 2) 同发主题乐（无关人声）-> 强锚点不足，保守保留原 ASR
  await fx.setTiming(synthesizeAsrTiming([
    { tokens: ["清晨", "的", "海风", "吹过", "山谷", "远方", "歌声", "缓缓", "回响"], startMs: 300, stepMs: 240 },
    { tokens: ["星光", "点亮", "整片", "夜空", "梦境", "随", "旋律", "起舞"], startMs: 5200, stepMs: 240 },
  ]));
  const rBgm = await fx.tools.createSubtitles(turnBundle.makeCtx(), {
    workId: fx.workB,
    source: bgm,
    stylePreset: "clean_bottom",
  });
  const bgmText = fx.readTrack(rBgm.artifact).cues.map((c) => c.text).join("");
  assert.ok(bgmText.includes("海风") && !bgmText.includes("青岚智造"));

  // 3) 错源保护：未在本轮显式上传列表里的旧音频 -> 即使 ASR 像配音也不得套用本轮新稿
  await fx.setTiming(buildScriptBAsrTiming());
  const rStale = await fx.tools.createSubtitles(turnBundle.makeCtx(), {
    workId: fx.workB,
    source: staleOther,
    stylePreset: "clean_bottom",
  });
  const staleText = fx.readTrack(rStale.artifact).cues.map((c) => c.text).join("");
  assert.ok(staleText.includes("清蓝") && !staleText.includes("青岚智造"), "显式上传音频时列表外旧音频不得套用新稿");

  // 4) 弱锚点短配音：仅在长配音 ASR 强锚点时校准，单句短配音保守留原 ASR 待核
  const shortVoice = await fx.seedAudio({ tag: "bundle-short-weak", workId: null, durationMs: 6000 });
  await fx.setTiming(synthesizeAsrTiming([
    { tokens: ["欢迎", "了解", "清蓝", "制造", "的", "云溪", "净水", "系统"], startMs: 180, stepMs: 220 },
  ]));
  const turnWeak = fx.seedTurn({
    text: "请给这条上传配音生成同步字幕。\n\n配音稿：\n欢迎了解青岚智造的云汐净水系统。",
    uploads: [],
  });
  const rWeak = await fx.tools.createSubtitles(turnWeak.makeCtx(), {
    workId: fx.workB,
    source: shortVoice,
    stylePreset: "clean_bottom",
  });
  const weakText = fx.readTrack(rWeak.artifact).cues.map((c) => c.text).join("");
  assert.ok(weakText.includes("清蓝") && !weakText.includes("青岚智造"), "弱锚点短配音应保守保留原 ASR");
});
