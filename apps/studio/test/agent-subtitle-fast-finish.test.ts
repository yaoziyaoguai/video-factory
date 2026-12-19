import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import {
  emptyReferences,
  insertMessage,
  insertQueuedRequest,
  nextQueueSeq,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import { parseCreationState, recordWorkReviewConfirmation, requireWork, writeWorkState } from "../src/server/agent/creative-work.js";
import {
  readWorkDirectorMemoryRow,
  syncSubtitleDeliveryMemory,
  upsertWorkDirectorMemory,
} from "../src/server/agent/director/work-memory.js";
import { buildInstructionFacts } from "../src/server/agent/instruction-facts.js";
import { assembleOfflineAgent, OFFLINE_QUOTE_CATALOG } from "../src/server/agent/offline.js";
import { SPEECH_CALIBRATION_NOTICE_PREFIX } from "../src/server/agent/speech-subtitle-calibration.js";
import {
  classifySubtitleGoal,
  isSingleTargetSubtitleOnlyDelegation,
  isSubtitleGoalSequenceEligible,
  type SubtitleGoal,
} from "../src/server/agent/subtitle-delivery-finish.js";
import { createSubtitle, editSubtitles, hydrateSubtitleReceiptCueCount } from "../src/server/agent/subtitle-service.js";
import type { MessageInput, SpeechBoundary, SubtitleCues, SubtitleReceipt } from "../src/shared/agent/generated/contracts.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";

const OWNER_ID = "local-owner";
const SENTINEL_PREFIX = "SENTINEL_CUE_TEXT_9941";
const NOW = "2026-12-19T10:00:00.000Z";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function latch(): { ready: Promise<void>; release: () => void } {
  let release!: () => void;
  const ready = new Promise<void>(resolve => {
    release = resolve;
  });
  return { ready, release };
}

async function waitIdle(db: ReturnType<typeof Object>, conversationId: string): Promise<void> {
  const database = db as { prepare: (sql: string) => { pluck: () => { get: (id: string) => number } } };
  for (let i = 0; i < 800; i++) {
    const pending = database.prepare(
      "SELECT COUNT(*) FROM requests WHERE conversation_id = ? AND state IN ('queued','running')",
    ).pluck().get(conversationId);
    if (pending === 0) return;
    await sleep(15);
  }
  throw new Error(`conversation ${conversationId} did not become idle`);
}

function build23CueTiming(compact = false): { words: SpeechBoundary[]; starts: number[]; ends: number[]; durationMs: number } {
  const words: SpeechBoundary[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let cursor = compact ? 40 : 200;
  for (let i = 1; i <= 23; i++) {
    const start = cursor;
    starts.push(start);
    const tokens = compact
      ? [`第${i}句`, `${SENTINEL_PREFIX}_${i}`]
      : [`第${i}句`, `${SENTINEL_PREFIX}_${i}`, "测试字幕内容。"];
    const step = compact ? 50 : 320;
    const dur = compact ? 40 : 300;
    for (const token of tokens) {
      words.push({ text: token, offsetMs: cursor, durationMs: dur });
      cursor += step;
    }
    ends.push(cursor - (compact ? 5 : 20));
    cursor += compact ? 20 : 400;
  }
  return { words, starts, ends, durationMs: cursor + (compact ? 100 : 500) };
}

async function setupStubAsr23(
  t: TestContext,
  root: string,
  options?: { sleepSec?: number; markerFile?: string; compact?: boolean },
): Promise<{ durationMs: number }> {
  const asrHome = path.join(root, "asr-home");
  const timing = build23CueTiming(options?.compact ?? false);
  await mkdir(path.join(asrHome, "bin"), { recursive: true });
  await mkdir(path.join(asrHome, "model"), { recursive: true });
  await writeFile(path.join(asrHome, "transcribe.py"), "# stub\n");
  await writeFile(path.join(asrHome, "timing.json"), JSON.stringify({
    words: timing.words,
    starts: timing.starts,
    ends: timing.ends,
  }));
  const markerCmd = options?.markerFile ? `echo started > "${options.markerFile}"\n` : "";
  const sleepCmd = options?.sleepSec ? `sleep ${options.sleepSec}\n` : "";
  const script = `#!/bin/sh\n${markerCmd}${sleepCmd}cat "${path.join(asrHome, "timing.json")}"\n`;
  await writeFile(path.join(asrHome, "bin", "python"), script, { mode: 0o755 });
  const saved = process.env.FRAME_ASR_HOME;
  process.env.FRAME_ASR_HOME = asrHome;
  t.after(() => {
    if (saved === undefined) delete process.env.FRAME_ASR_HOME;
    else process.env.FRAME_ASR_HOME = saved;
  });
  return { durationMs: timing.durationMs };
}

async function seedAudioArtifact(
  assembly: Awaited<ReturnType<typeof assembleOfflineAgent>>,
  root: string,
  conversationId: string,
  workId: string,
  durationMs: number,
): Promise<{ artifactId: string; revisionId: string }> {
  const audioFile = path.join(root, `voice-${randomUUID().slice(0, 6)}.wav`);
  await writeFile(audioFile, "RIFF....WAVEfmt ");
  const blob = await assembly.production!.blobs.persistFromFileAsync(OWNER_ID, conversationId, audioFile, "audio/wav", durationMs);
  const artifactId = `art-aud-${randomUUID().slice(0, 6)}`;
  assembly.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
  ).run(artifactId, conversationId, OWNER_ID, "旁白配音", "audio", workId, nextSeq(assembly.database, "artifacts", conversationId), NOW, NOW);
  const rev = insertRevision(
    assembly.database,
    NOW,
    getArtifactRow(assembly.database, OWNER_ID, artifactId)!,
    null,
    {
      title: "旁白配音",
      kind: "audio",
      content: { format: "media", blobId: blob.id, mimeType: "audio/wav", durationMs },
    },
    null,
    "user_upload",
  );
  return { artifactId, revisionId: rev.id };
}

describe("isSingleTargetSubtitleOnlyDelegation：正向证明单目标字幕交付", () => {
  test("放行各类明确单目标字幕草稿请求（含单源复用、纯否定、口语和单句原文参考）", () => {
    const allowed = [
      "请用这段配音只生成字幕草稿给我校对，不要剪辑也不要重新生成配音。",
      "请从作品库复用《星夜解说》里的晓伊原声，只生成字幕草稿给我校对。",
      "给刚上传的配音生成一版中文字幕草稿，做完给我校对。",
      "帮我给刚上传的音频加上字幕",
      "请根据这段录音制作中文字幕，保留原话，不用再配音，不要剪辑。",
      "这个视频帮忙做个字幕呗",
      "做一下字幕",
      "给我来个字幕",
      "Create subtitles for this voiceover.",
      "请给这段话生成字幕，原话是“你好吗？”",
      "把这段音频转成字幕",
      "请把这段录音转成中文字幕",
      "帮我打个字幕",
      "我想要一份字幕",
      "你给我做下字幕",
      "请为本条上传的音频只生成一版带时间码的中文字幕草稿给我校对，保留原话，不用配音，不要剪辑。",
    ];
    for (const sample of allowed) {
      assert.equal(isSingleTargetSubtitleOnlyDelegation([sample]), true, `单目标应放行：${sample}`);
    }
  });

  test("严格拒绝复合附加动作、导出、双语、逐句改稿、回读授权、多目标与否定字幕", () => {
    const rejected = [
      "先加字幕，然后做一张封面",
      "生成字幕并导出 SRT",
      "给这个视频上字幕，然后做个片头",
      "请给这个视频做字幕，然后把开头删掉",
      "给这个视频加字幕，再发我成片",
      "生成字幕，再起三个标题",
      "加字幕，再把横版转成竖版",
      "生成字幕并加上logo",
      "先生成字幕，再把它放到右上角",
      "生成字幕，把四条视频拼到一起",
      "给我做个字幕再压个水印",
      "生成字幕。再给我找两个合适的 BGM",
      "生成字幕然后把它读给我听",
      "加字幕，然后把生成的字幕去掉时间码发我一份",
      "Make subtitles and upload the finished video",
      "生成字幕后继续做",
      "请帮我生成字幕，同时把人物的脸打码",
      "给这段配音生成中英双语字幕",
      "生成字幕并帮我逐句修改错别字",
      "生成字幕后帮我查看核对字幕内容有没有错",
      "给这两段配音分别生成字幕",
      "先生成字幕，等我确认后再剪成 60 秒成片",
      "不要生成字幕",
      "能给这段配音生成字幕吗？",
      "把这段音频转成字幕并导出 SRT",
      "把这两段音频转成字幕",
      "我想要一份字幕和一张封面",
      "帮我打个字幕，顺便起三个标题",
      "你给我做下字幕然后剪成成片",
      "不要把这段音频转成字幕",
      "请不要把这段音频转成字幕",
    ];
    for (const sample of rejected) {
      assert.equal(isSingleTargetSubtitleOnlyDelegation([sample]), false, `复合/非单目标不得提前收尾：${sample}`);
    }
  });
});

describe("C 项端到端：字幕真实条数、实时审阅状态与零二次模型快收尾", () => {
  test("普通单目标 23 条字幕：零二次模型请求、记录阶段时间、派生记忆按修订去重且第二轮对话正常续接", async t => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-sub-fast-direct-"));
    const { durationMs } = await setupStubAsr23(t, root);
    const assembly = await assembleOfflineAgent({ dataDir: root, uiOrigin: "http://localhost:5173", media: {} });
    t.after(async () => {
      await assembly.close();
      await rm(root, { recursive: true, force: true });
    });

    const convId = assembly.service.createConversation(OWNER_ID, { commandId: "cmd-conv-1", title: "单目标字幕" }).conversation.id;
    const workId = seedConfirmedWork(assembly.database, NOW, { ownerId: OWNER_ID, conversationId: convId }).workId;
    const audio = await seedAudioArtifact(assembly, root, convId, workId, durationMs);
    upsertWorkDirectorMemory(assembly.database, NOW, { ownerId: OWNER_ID, conversationId: convId }, {
      workId,
      constraints: ["保持口播原词"],
    });
    const memBefore = readWorkDirectorMemoryRow(assembly.database, OWNER_ID, convId, workId)!;
    assert.equal(memBefore.revision, 1);

    let modelRequests = 0;
    const t0 = performance.now();
    let modelFirstResponseMs: number | null = null;
    let draftPersistedMs: number | null = null;
    let uiActionableMs: number | null = null;

    // 监听草稿落库与界面可读时刻（订阅现有 EventHub 提交通知）
    const hub = assembly.service.hub();
    const origNotify = hub.notifyCommitted.bind(hub);
    hub.notifyCommitted = (cid: string) => {
      origNotify(cid);
      if (cid === convId && draftPersistedMs === null) {
        const subRev = assembly.database.prepare(`
          SELECT r.id, r.artifact_id FROM artifact_revisions r
          JOIN artifacts a ON a.id = r.artifact_id
          WHERE a.conversation_id = ? AND json_extract(r.content_json, '$.format') = 'subtitles'
          LIMIT 1
        `).get(convId) as { id: string; artifact_id: string } | undefined;
        if (subRev) {
          draftPersistedMs = Math.round(performance.now() - t0);
          const readable = assembly.service.readRevision(OWNER_ID, subRev.artifact_id, subRev.id);
          if (readable.content.format === "subtitles" && readable.content.cues.length === 23) {
            uiActionableMs = Math.round(performance.now() - t0);
          }
        }
      }
    };

    assembly.faux!.setResponses([
      () => {
        modelRequests += 1;
        if (modelFirstResponseMs === null) modelFirstResponseMs = Math.round(performance.now() - t0);
        return fauxAssistantMessage([
          fauxToolCall("create_subtitles", {
            workId,
            source: audio,
            stylePreset: "clean_bottom",
          }),
        ]);
      },
      () => {
        modelRequests += 1;
        return fauxAssistantMessage("第二轮用户消息正常得到模型回复。");
      },
    ]);

    const userSentMs = Math.round(performance.now() - t0);
    await assembly.service.sendMessage(OWNER_ID, convId, {
      commandId: "cmd-sub-direct-1",
      text: "请用这段配音只生成字幕草稿给我校对，不要剪辑也不要重新生成配音。",
      mode: "new",
      target: { artifactId: audio.artifactId, revisionId: audio.revisionId, workId },
      skillId: null,
      proposalRef: null,
      steerRequestId: null,
    });
    await waitIdle(assembly.database, convId);
    const turnCompletedMs = Math.round(performance.now() - t0);

    t.diagnostic(JSON.stringify({
      stageTimingsMs: { userSentMs, modelFirstResponseMs, draftPersistedMs, uiActionableMs, turnCompletedMs },
    }));

    assert.equal(modelRequests, 1, "单目标字幕交付后不得再发起模型请求");
    assert.ok(modelFirstResponseMs !== null && draftPersistedMs !== null && uiActionableMs !== null);
    assert.ok(userSentMs <= modelFirstResponseMs && modelFirstResponseMs <= draftPersistedMs && draftPersistedMs <= turnCompletedMs);

    const assistant = assembly.database.prepare(
      "SELECT text FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY created_seq DESC LIMIT 1",
    ).get(convId) as { text: string };
    assert.match(assistant.text, /字幕 v1 已生成，共 23 条/);
    assert.match(assistant.text, /校对字幕/);
    assert.doesNotMatch(assistant.text, /31\s*条/);
    assert.doesNotMatch(assistant.text, new RegExp(SENTINEL_PREFIX), "不得泄漏字幕正文");

    // 校验派生记忆已同步真实修订且重复按修订去重（不递增 revision）
    const memAfter = readWorkDirectorMemoryRow(assembly.database, OWNER_ID, convId, workId)!;
    assert.equal(memAfter.revision, 2);
    assert.equal(memAfter.memory.latestSubtitle?.cueCount, 23);
    assert.equal(memAfter.memory.latestSubtitle?.revisionNumber, 1);
    const dedup = syncSubtitleDeliveryMemory(assembly.database, NOW, { ownerId: OWNER_ID, conversationId: convId, workId }, memAfter.memory.latestSubtitle!);
    assert.equal(dedup.deduplicated, true);
    assert.equal(dedup.updated, false);
    assert.equal(readWorkDirectorMemoryRow(assembly.database, OWNER_ID, convId, workId)!.revision, 2);

    // 验证同一 Pi 会话上的下一轮对话可以无缝继续（说明 Pi 会话树角色交替完整有效）
    await assembly.service.sendMessage(OWNER_ID, convId, {
      commandId: "cmd-turn-2",
      text: "好的，我去校对一下。",
      mode: "new",
      target: null,
      skillId: null,
      proposalRef: null,
      steerRequestId: null,
    });
    await waitIdle(assembly.database, convId);
    assert.equal(modelRequests, 2);
    const turn2Reply = assembly.database.prepare(
      "SELECT text FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY created_seq DESC LIMIT 1",
    ).get(convId) as { text: string };
    assert.match(turn2Reply.text, /第二轮用户消息正常得到模型回复/);
  });

  test("已有配音转字幕接续：23 条字幕零额外模型请求，准确汇报 v1 与 23 条并保留原接续指引", async t => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-sub-fast-cont-"));
    const { durationMs } = await setupStubAsr23(t, root, { compact: true });
    const assembly = await assembleOfflineAgent({ dataDir: root, uiOrigin: "http://localhost:5173", media: { autoStart: true } });
    t.after(async () => {
      await assembly.close();
      await rm(root, { recursive: true, force: true });
    });

    const convId = assembly.service.createConversation(OWNER_ID, { commandId: "cmd-cont-c", title: "接续字幕" }).conversation.id;
    const workId = seedConfirmedWork(assembly.database, NOW, { ownerId: OWNER_ID, conversationId: convId }).workId;
    const clipFile = path.join(root, "clip-cont.mp4");
    await writeFile(clipFile, "dummy-clip-video");
    const clipBlob = await assembly.production!.blobs.persistFromFileAsync(OWNER_ID, convId, clipFile, "video/mp4", durationMs);
    const clipArtId = `art-clip-${randomUUID().slice(0, 6)}`;
    assembly.database.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
    ).run(clipArtId, convId, OWNER_ID, "原始画面", "video", workId, nextSeq(assembly.database, "artifacts", convId), NOW, NOW);
    const clipRev = insertRevision(
      assembly.database,
      NOW,
      getArtifactRow(assembly.database, OWNER_ID, clipArtId)!,
      null,
      { title: "原始画面", kind: "video", content: { format: "media", blobId: clipBlob.id, mimeType: "video/mp4", durationMs } },
      null,
      "user_upload",
    );

    const speechModel = OFFLINE_QUOTE_CATALOG["speech:faux-speech"]!.binding!;
    const matchingScript = Array.from({ length: 23 }, (_, i) => `第${i + 1}句${SENTINEL_PREFIX}_${i + 1}。`).join("");
    let modelRequests = 0;
    assembly.faux!.setResponses([
      () => {
        modelRequests += 1;
        return fauxAssistantMessage([
          fauxToolCall("prepare_production", {
            spec: {
              workId,
              title: "导览配音",
              purpose: "draft",
              scope: "按完整委托生成普通话女声配音",
              inputSources: [],
              reviewInputs: [],
              outputTarget: null,
              maxSpend: { currency: "CNY", amountMinor: 500 },
              operations: [{
                operationId: "voice-1",
                outputSlot: "audio",
                kind: "speech",
                model: speechModel,
                modelSource: "default",
                inputs: [{ kind: "text", text: matchingScript }],
                parameters: { voiceId: "female_mandarin", format: "mp3" },
              }],
              finalOutput: { operationId: "voice-1", outputSlot: "audio" },
            },
          }),
        ]);
      },
      () => {
        modelRequests += 1;
        return fauxAssistantMessage("配音提案已准备好，请确认。");
      },
      () => {
        modelRequests += 1;
        return fauxAssistantMessage("接续阶段绝不应调用文本模型");
      },
    ]);

    await assembly.service.sendMessage(OWNER_ID, convId, {
      commandId: "cmd-cont-del-1",
      text: "把这批已备好的素材剪成约60秒完整成片，先做普通话女声配音、同步字幕，然后接着剪完。",
      mode: "new",
      target: { artifactId: clipArtId, revisionId: clipRev.id, workId },
      skillId: null,
      proposalRef: null,
      steerRequestId: null,
    });
    await waitIdle(assembly.database, convId);
    assert.equal(modelRequests, 2);

    const prop = assembly.database.prepare("SELECT id, digest FROM proposals WHERE conversation_id = ? ORDER BY created_seq DESC LIMIT 1")
      .get(convId) as { id: string; digest: string };
    const accepted = assembly.service.acceptProposal(OWNER_ID, prop.id, {
      commandId: "cmd-accept-cont-23",
      proposalDigest: prop.digest,
    });
    for (let i = 0; i < 600; i++) {
      const state = assembly.database.prepare("SELECT state FROM production_runs WHERE id = ?").pluck().get(accepted.run.id) as string;
      if (state === "succeeded" || state === "failed") break;
      await sleep(15);
    }
    assert.equal(assembly.database.prepare("SELECT state FROM production_runs WHERE id = ?").pluck().get(accepted.run.id), "succeeded");
    await waitIdle(assembly.database, convId);

    assert.equal(modelRequests, 2, "已有配音转字幕接续不得消耗额外文本模型调用");
    const lastAssistant = assembly.database.prepare(
      "SELECT text FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY created_seq DESC LIMIT 1",
    ).get(convId) as { text: string };
    assert.match(lastAssistant.text, /v1，共 23 条/);
    assert.match(lastAssistant.text, /校对字幕/);
    assert.match(lastAssistant.text, /认可 v1/);
    assert.match(lastAssistant.text, /待审项/);
    assert.doesNotMatch(lastAssistant.text, new RegExp(SENTINEL_PREFIX));
  });

  test("重放与旧回执缺 cueCount：严格从指定修订 v1 读取 23 条，绝不读新版 v2 或猜数", async t => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-sub-replay-"));
    const { durationMs } = await setupStubAsr23(t, root);
    const assembly = await assembleOfflineAgent({ dataDir: root, uiOrigin: "http://localhost:5173", media: {} });
    t.after(async () => {
      await assembly.close();
      await rm(root, { recursive: true, force: true });
    });

    const convId = assembly.service.createConversation(OWNER_ID, { commandId: "cmd-r-1", title: "重放" }).conversation.id;
    const workId = seedConfirmedWork(assembly.database, NOW, { ownerId: OWNER_ID, conversationId: convId }).workId;
    const audio = await seedAudioArtifact(assembly, root, convId, workId, durationMs);
    const workBefore = requireWork(assembly.database, OWNER_ID, convId, workId);

    const first = await createSubtitle(
      assembly.database,
      assembly.production!.blobs,
      () => NOW,
      OWNER_ID,
      workId,
      { commandId: "cmd-sub-legacy", expectedRevision: workBefore.revision, source: audio, stylePreset: "clean_bottom" },
    );
    assert.equal(first.cueCount, 23);

    // 模拟用户手动保存 v2（改为 24 条），同时把 command_receipts 中的旧回执去掉 cueCount
    const v1Rev = assembly.service.readRevision(OWNER_ID, first.artifact.artifactId, first.artifact.revisionId);
    assert.equal(v1Rev.content.format, "subtitles");
    const cuesV2 = [
      ...v1Rev.content.cues,
      { id: "cue-24", startMs: durationMs - 400, endMs: durationMs - 50, text: "人工新增第24条" },
    ] as SubtitleCues;
    const v2 = editSubtitles(
      assembly.database,
      () => "2026-12-19T10:01:00.000Z",
      getArtifactRow(assembly.database, OWNER_ID, first.artifact.artifactId)!,
      {
        commandId: "cmd-save-v2",
        expectedRevision: 1,
        baseRevisionId: first.artifact.revisionId,
        stylePreset: "clean_bottom",
        cues: cuesV2,
      },
    );
    assert.equal(v2.revisionNumber, 2);
    assert.equal(v2.cueCount, 24);

    const legacyPayload: SubtitleReceipt = {
      artifact: first.artifact,
      revisionNumber: 1,
      workId,
    };
    assembly.database.prepare(
      "UPDATE command_receipts SET receipt_json = ? WHERE owner_id = ? AND operation = 'createSubtitleTrack' AND target_id = ? AND command_id = ?",
    ).run(JSON.stringify(legacyPayload), OWNER_ID, workId, "cmd-sub-legacy");

    // 重放旧命令：必须从 v1 修订本身补齐 23 条，绝不取头修订 v2 的 24 条
    const replayed = await createSubtitle(
      assembly.database,
      assembly.production!.blobs,
      () => NOW,
      OWNER_ID,
      workId,
      { commandId: "cmd-sub-legacy", expectedRevision: workBefore.revision, source: audio, stylePreset: "clean_bottom" },
    );
    assert.equal(replayed.artifact.revisionId, first.artifact.revisionId);
    assert.equal(replayed.cueCount, 23, "旧回执重放必须严格按该修订 v1 读取 23 条，不得误取 v2 的 24 条");

    // 不存在的修订或跨账号：绝不猜数
    const missing = hydrateSubtitleReceiptCueCount(
      assembly.database,
      { ownerId: "other-owner", conversationId: convId },
      legacyPayload,
    );
    assert.equal(missing.cueCount, undefined);
  });

  test("并发场景：用户在收尾前保存 v2（24 条）或已认可 v1 时，快收尾回复反映实时状态而不误报旧版", async t => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-sub-concurrent-"));
    const { durationMs } = await setupStubAsr23(t, root);
    const assembly = await assembleOfflineAgent({ dataDir: root, uiOrigin: "http://localhost:5173", media: {} });
    t.after(async () => {
      await assembly.close();
      await rm(root, { recursive: true, force: true });
    });

    // 场景 A：create_subtitles 落库 v1 后、收尾前，用户在工作台保存 v2（24 条）
    const convA = assembly.service.createConversation(OWNER_ID, { commandId: "cmd-ca", title: "并发v2" }).conversation.id;
    const workA = seedConfirmedWork(assembly.database, NOW, { ownerId: OWNER_ID, conversationId: convA }).workId;
    const audioA = await seedAudioArtifact(assembly, root, convA, workA, durationMs);
    let injectedV2 = false;
    const hub = assembly.service.hub();
    const origNotify = hub.notifyCommitted.bind(hub);
    hub.notifyCommitted = (cid: string) => {
      origNotify(cid);
      if (cid === convA && !injectedV2) {
        const subRev = assembly.database.prepare(`
          SELECT r.id, r.artifact_id FROM artifact_revisions r
          JOIN artifacts a ON a.id = r.artifact_id
          WHERE a.conversation_id = ? AND json_extract(r.content_json, '$.format') = 'subtitles'
          LIMIT 1
        `).get(convA) as { id: string; artifact_id: string } | undefined;
        if (subRev) {
          injectedV2 = true;
          const v1 = assembly.service.readRevision(OWNER_ID, subRev.artifact_id, subRev.id);
          assert.equal(v1.content.format, "subtitles");
          editSubtitles(
            assembly.database,
            () => "2026-12-19T10:00:30.000Z",
            getArtifactRow(assembly.database, OWNER_ID, subRev.artifact_id)!,
            {
              commandId: "cmd-concurrent-v2",
              expectedRevision: 1,
              baseRevisionId: subRev.id,
              stylePreset: "clean_bottom",
              cues: [
                ...v1.content.cues,
                { id: "cue-24", startMs: durationMs - 400, endMs: durationMs - 50, text: "并发保存第24条" },
              ] as SubtitleCues,
            },
          );
        }
      }
    };
    let reqCountA = 0;
    assembly.faux!.setResponses([
      () => {
        reqCountA += 1;
        return fauxAssistantMessage([fauxToolCall("create_subtitles", { workId: workA, source: audioA, stylePreset: "clean_bottom" })]);
      },
    ]);
    await assembly.service.sendMessage(OWNER_ID, convA, {
      commandId: "cmd-a-1",
      text: "用这段配音只生成字幕草稿给我校对。",
      mode: "new",
      target: { artifactId: audioA.artifactId, revisionId: audioA.revisionId, workId: workA },
      skillId: null,
      proposalRef: null,
      steerRequestId: null,
    });
    await waitIdle(assembly.database, convA);
    assert.equal(reqCountA, 1);
    const replyA = assembly.database.prepare(
      "SELECT text FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY created_seq DESC LIMIT 1",
    ).get(convA) as { text: string };
    assert.match(replyA.text, /v2，共 24 条/);
    assert.match(replyA.text, /认可 v2/);
    assert.doesNotMatch(replyA.text, /认可 v1/);

    // 场景 B：create_subtitles 落库 v1 后、收尾前，用户已在工作台认可 v1
    const convB = assembly.service.createConversation(OWNER_ID, { commandId: "cmd-cb", title: "并发已认可" }).conversation.id;
    const workB = seedConfirmedWork(assembly.database, NOW, { ownerId: OWNER_ID, conversationId: convB }).workId;
    const audioB = await seedAudioArtifact(assembly, root, convB, workB, durationMs);
    let injectedApprove = false;
    hub.notifyCommitted = (cid: string) => {
      origNotify(cid);
      if (cid === convB && !injectedApprove) {
        const subRow = assembly.database.prepare(`
          SELECT r.id, r.artifact_id, r.digest, r.creation_binding_json FROM artifact_revisions r
          JOIN artifacts a ON a.id = r.artifact_id
          WHERE a.conversation_id = ? AND json_extract(r.content_json, '$.format') = 'subtitles'
          LIMIT 1
        `).get(convB) as { id: string; artifact_id: string; digest: string; creation_binding_json: string } | undefined;
        if (subRow) {
          injectedApprove = true;
          const binding = JSON.parse(subRow.creation_binding_json) as { groupId: string; itemId: string };
          recordWorkReviewConfirmation(
            assembly.database,
            "2026-12-19T10:00:40.000Z",
            { ownerId: OWNER_ID, conversationId: convB },
            {
              workId: workB,
              groupId: binding.groupId,
              action: "approve",
              items: [{ itemId: binding.itemId, source: { kind: "artifact_revision", artifactId: subRow.artifact_id, revisionId: subRow.id, digest: subRow.digest } }],
            },
            { kind: "user_message", messageId: "msg-approve-concurrent" },
          );
        }
      }
    };
    let reqCountB = 0;
    assembly.faux!.setResponses([
      () => {
        reqCountB += 1;
        return fauxAssistantMessage([fauxToolCall("create_subtitles", { workId: workB, source: audioB, stylePreset: "clean_bottom" })]);
      },
    ]);
    await assembly.service.sendMessage(OWNER_ID, convB, {
      commandId: "cmd-b-1",
      text: "用这段配音只生成字幕草稿给我校对。",
      mode: "new",
      target: { artifactId: audioB.artifactId, revisionId: audioB.revisionId, workId: workB },
      skillId: null,
      proposalRef: null,
      steerRequestId: null,
    });
    await waitIdle(assembly.database, convB);
    assert.equal(reqCountB, 1);
    const replyB = assembly.database.prepare(
      "SELECT text FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY created_seq DESC LIMIT 1",
    ).get(convB) as { text: string };
    assert.match(replyB.text, /字幕 v1，共 23 条 已在工作台认可，无需重复认可/);
  });

  test("取消与中途插话（steer）：取消落 stopped 不误完成；插话不被吞掉而是交由模型继续处理", async t => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-sub-cancel-steer-"));
    const markerA = path.join(root, "started-a.flag");
    const { durationMs } = await setupStubAsr23(t, root, { sleepSec: 1, markerFile: markerA });
    const assembly = await assembleOfflineAgent({ dataDir: root, uiOrigin: "http://localhost:5173", media: {} });
    t.after(async () => {
      await assembly.close();
      await rm(root, { recursive: true, force: true });
    });

    // 1) 取消场景
    const convCancel = assembly.service.createConversation(OWNER_ID, { commandId: "cmd-cc", title: "取消" }).conversation.id;
    const workCancel = seedConfirmedWork(assembly.database, NOW, { ownerId: OWNER_ID, conversationId: convCancel }).workId;
    const audioCancel = await seedAudioArtifact(assembly, root, convCancel, workCancel, durationMs);
    assembly.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall("create_subtitles", { workId: workCancel, source: audioCancel, stylePreset: "clean_bottom" })]),
    ]);
    const sentCancel = await assembly.service.sendMessage(OWNER_ID, convCancel, {
      commandId: "cmd-cancel-1",
      text: "用这段配音只生成字幕草稿给我校对。",
      mode: "new",
      target: { artifactId: audioCancel.artifactId, revisionId: audioCancel.revisionId, workId: workCancel },
      skillId: null,
      proposalRef: null,
      steerRequestId: null,
    });
    for (let i = 0; i < 200; i++) {
      try {
        const fs = await import("node:fs/promises");
        await fs.access(markerA);
        break;
      } catch {
        await sleep(15);
      }
    }
    assembly.service.stopRequest(OWNER_ID, sentCancel.receipt.requestId, { commandId: "cmd-stop-1" });
    await waitIdle(assembly.database, convCancel);
    const reqCancel = assembly.database.prepare("SELECT state FROM requests WHERE id = ?").get(sentCancel.receipt.requestId) as { state: string };
    assert.equal(reqCancel.state, "stopped", "取消中的字幕生成必须落 stopped，不得误判 completed");

    // 2) 中途 steer 场景
    const markerB = path.join(root, "started-b.flag");
    await setupStubAsr23(t, root, { sleepSec: 0.4, markerFile: markerB });
    const convSteer = assembly.service.createConversation(OWNER_ID, { commandId: "cmd-cs", title: "插话" }).conversation.id;
    const workSteer = seedConfirmedWork(assembly.database, NOW, { ownerId: OWNER_ID, conversationId: convSteer }).workId;
    const audioSteer = await seedAudioArtifact(assembly, root, convSteer, workSteer, durationMs);
    let steerModelRequests = 0;
    assembly.faux!.setResponses([
      () => {
        steerModelRequests += 1;
        return fauxAssistantMessage([fauxToolCall("create_subtitles", { workId: workSteer, source: audioSteer, stylePreset: "clean_bottom" })]);
      },
      () => {
        steerModelRequests += 1;
        return fauxAssistantMessage("已收到你的补充要求，附三个候选标题。");
      },
    ]);
    const sentSteer = await assembly.service.sendMessage(OWNER_ID, convSteer, {
      commandId: "cmd-steer-base",
      text: "用这段配音只生成字幕草稿给我校对。",
      mode: "new",
      target: { artifactId: audioSteer.artifactId, revisionId: audioSteer.revisionId, workId: workSteer },
      skillId: null,
      proposalRef: null,
      steerRequestId: null,
    });
    for (let i = 0; i < 200; i++) {
      try {
        const fs = await import("node:fs/promises");
        await fs.access(markerB);
        break;
      } catch {
        await sleep(15);
      }
    }
    const steered = await assembly.service.sendMessage(OWNER_ID, convSteer, {
      commandId: "cmd-steer-followup",
      text: "顺便帮我起三个短视频标题。",
      mode: "steer",
      target: null,
      skillId: null,
      proposalRef: null,
      steerRequestId: sentSteer.receipt.requestId,
    });
    assert.equal(steered.receipt.requestId, sentSteer.receipt.requestId);
    await waitIdle(assembly.database, convSteer);
    assert.equal(steerModelRequests, 2, "中途 steer 必须交由模型继续响应，不得被快收尾吞掉");
    const steerReply = assembly.database.prepare(
      "SELECT text FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY created_seq DESC LIMIT 1",
    ).get(convSteer) as { text: string };
    assert.match(steerReply.text, /三个候选标题/);
  });

  test("复合委托、多工具批、校对告警隐私隔离与派生记忆失败可见性", async t => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-sub-composite-"));
    const { durationMs } = await setupStubAsr23(t, root);
    const assembly = await assembleOfflineAgent({ dataDir: root, uiOrigin: "http://localhost:5173", media: {} });
    t.after(async () => {
      await assembly.close();
      await rm(root, { recursive: true, force: true });
    });

    // 1) 复合委托（如“生成字幕，再起三个标题”）：不得提前收尾，模型收到真实 cueCount 与布尔告警而非原声摘录
    const convComp = assembly.service.createConversation(OWNER_ID, { commandId: "cmd-comp-c", title: "复合" }).conversation.id;
    const workComp = seedConfirmedWork(assembly.database, NOW, { ownerId: OWNER_ID, conversationId: convComp }).workId;
    const audioComp = await seedAudioArtifact(assembly, root, convComp, workComp, durationMs);
    const calibrationText = `${SPEECH_CALIBRATION_NOTICE_PREFIX}第 2 句 00:04–00:07 转写「2021」↔ 原稿「2011」。`;
    const workRowComp = requireWork(assembly.database, OWNER_ID, convComp, workComp);
    const stateComp = parseCreationState(workRowComp);
    stateComp.groups.push({
      id: "grp-sub-cal",
      title: "字幕",
      revision: 1,
      nextIntent: calibrationText,
      items: [],
    });
    writeWorkState(assembly.database, NOW, workRowComp, stateComp);

    let compModelRequests = 0;
    let capturedToolResultText = "";
    assembly.faux!.setResponses([
      () => {
        compModelRequests += 1;
        return fauxAssistantMessage([fauxToolCall("create_subtitles", { workId: workComp, source: audioComp, stylePreset: "clean_bottom" })]);
      },
      (ctx) => {
        compModelRequests += 1;
        const toolMsg = [...ctx.messages].reverse().find(m => m.role === "toolResult" && m.toolName === "create_subtitles");
        capturedToolResultText = toolMsg && Array.isArray(toolMsg.content)
          ? toolMsg.content.filter(b => b.type === "text").map(b => b.text).join("")
          : "";
        return fauxAssistantMessage("字幕已生成，另外为你拟定了三个标题。");
      },
    ]);
    await assembly.service.sendMessage(OWNER_ID, convComp, {
      commandId: "cmd-comp-1",
      text: "给这段配音生成字幕，再起三个标题。",
      mode: "new",
      target: { artifactId: audioComp.artifactId, revisionId: audioComp.revisionId, workId: workComp },
      skillId: null,
      proposalRef: null,
      steerRequestId: null,
    });
    await waitIdle(assembly.database, convComp);
    assert.equal(compModelRequests, 2, "复合委托必须交回模型继续处理后续要求");
    const parsedToolResult = JSON.parse(capturedToolResultText) as {
      cueCount?: number;
      reviewStatus?: { currentCueCount?: number; hasCalibrationWarning?: boolean; reviewNotice?: unknown };
    };
    assert.equal(parsedToolResult.cueCount, 23);
    assert.equal(parsedToolResult.reviewStatus?.currentCueCount, 23);
    assert.equal(parsedToolResult.reviewStatus?.reviewNotice, undefined, "不得向模型暴露可能含原声数字摘录的 reviewNotice 原文");
    assert.doesNotMatch(capturedToolResultText, new RegExp(SENTINEL_PREFIX), "不得向模型泄漏字幕正文");
    assert.doesNotMatch(capturedToolResultText, /2021|2011/, "不得向模型泄漏校对摘录数字");

    // 2) 同批多工具调用（create_subtitles + read_work）：不得截断，继续交由模型收尾
    const convBatch = assembly.service.createConversation(OWNER_ID, { commandId: "cmd-batch-c", title: "多工具批" }).conversation.id;
    const workBatch = seedConfirmedWork(assembly.database, NOW, { ownerId: OWNER_ID, conversationId: convBatch }).workId;
    const audioBatch = await seedAudioArtifact(assembly, root, convBatch, workBatch, durationMs);
    let batchRequests = 0;
    assembly.faux!.setResponses([
      () => {
        batchRequests += 1;
        return fauxAssistantMessage([
          fauxToolCall("create_subtitles", { workId: workBatch, source: audioBatch, stylePreset: "clean_bottom" }),
          fauxToolCall("read_work", { workId: workBatch }),
        ]);
      },
      () => {
        batchRequests += 1;
        return fauxAssistantMessage("多工具批由模型正常收尾。");
      },
    ]);
    await assembly.service.sendMessage(OWNER_ID, convBatch, {
      commandId: "cmd-batch-1",
      text: "用这段配音只生成字幕草稿给我校对。",
      mode: "new",
      target: { artifactId: audioBatch.artifactId, revisionId: audioBatch.revisionId, workId: workBatch },
      skillId: null,
      proposalRef: null,
      steerRequestId: null,
    });
    await waitIdle(assembly.database, convBatch);
    assert.equal(batchRequests, 2, "同批存在其他工具调用时不得提前终止");

    // 3) 派生记忆同步失败：保留字幕草稿并向用户发出可见 system_notice，绝不静默吞错
    const convMemFail = assembly.service.createConversation(OWNER_ID, { commandId: "cmd-mf-c", title: "记忆失败可见" }).conversation.id;
    const workMemFail = seedConfirmedWork(assembly.database, NOW, { ownerId: OWNER_ID, conversationId: convMemFail }).workId;
    const audioMemFail = await seedAudioArtifact(assembly, root, convMemFail, workMemFail, durationMs);
    assembly.database.prepare(
      "INSERT INTO director_work_memory(work_id, owner_id, conversation_id, revision, memory_json, updated_at) VALUES(?, ?, ?, 1, '{corrupt-json', ?)",
    ).run(workMemFail, OWNER_ID, convMemFail, NOW);
    let memFailRequests = 0;
    assembly.faux!.setResponses([
      () => {
        memFailRequests += 1;
        return fauxAssistantMessage([fauxToolCall("create_subtitles", { workId: workMemFail, source: audioMemFail, stylePreset: "clean_bottom" })]);
      },
    ]);
    await assembly.service.sendMessage(OWNER_ID, convMemFail, {
      commandId: "cmd-mf-1",
      text: "用这段配音只生成字幕草稿给我校对。",
      mode: "new",
      target: { artifactId: audioMemFail.artifactId, revisionId: audioMemFail.revisionId, workId: workMemFail },
      skillId: null,
      proposalRef: null,
      steerRequestId: null,
    });
    await waitIdle(assembly.database, convMemFail);
    assert.equal(memFailRequests, 1);
    const notices = assembly.database.prepare(
      "SELECT text FROM messages WHERE conversation_id = ? AND role = 'system_notice'",
    ).all(convMemFail) as Array<{ text: string }>;
    assert.ok(notices.some(n => /派生记忆未完成/.test(n.text)), "派生记忆失败必须通过可见系统提示披露，不得静默吞错");
  });
});

describe("classifySubtitleGoal 与 isSubtitleGoalSequenceEligible：三态与组合判定", () => {
  test("三态判定与序列组合规则（至少一个 positive 且全体非 blocked/空/未知）", () => {
    const goalCases: Array<[string, SubtitleGoal]> = [
      ["请用这段配音只生成字幕草稿给我校对，不要剪辑也不要重新生成配音。", "positive"],
      ["把这段音频转成字幕", "positive"],
      ["Create subtitles for this voiceover.", "positive"],
      ["请给这段话生成字幕，原话是“你好吗？”", "positive"],
      ["保留原话，不要剪辑", "compatible"],
      ["不要剪辑也不要重新生成配音", "compatible"],
      ["请从作品库复用《星夜解说》里的晓伊原声，我已听过", "compatible"],
      ["做完给我校对", "compatible"],
      ["原话是“你好吗？”", "compatible"],
      ["for my review only", "compatible"],
      ["", "blocked"],
      ["   ", "blocked"],
      ["不要生成字幕", "blocked"],
      ["生成字幕并导出 SRT", "blocked"],
      ["顺便帮我起三个短视频标题。", "blocked"],
      ["生成字幕后帮我查看核对字幕内容有没有错", "blocked"],
      ["能给这段配音生成字幕吗？", "blocked"],
      ["给这段配音生成中英双语字幕", "blocked"],
      ["给这两段配音分别生成字幕", "blocked"],
      ["先生成字幕，等我确认后再剪成 60 秒成片", "blocked"],
    ];
    for (const [text, expected] of goalCases) {
      assert.equal(classifySubtitleGoal(text), expected, `classifySubtitleGoal(${JSON.stringify(text)})`);
    }

    const seqCases: Array<[readonly (SubtitleGoal | null | undefined)[], boolean]> = [
      [["positive"], true],
      [["positive", "compatible"], true],
      [["compatible", "positive"], true],
      [["compatible", "positive", "compatible"], true],
      [[], false],
      [["compatible"], false],
      [["positive", "blocked"], false],
      [["blocked", "positive"], false],
      [["positive", null], false],
      [["positive", undefined], false],
      [["positive", "unknown" as unknown as SubtitleGoal], false],
    ];
    for (const [goals, expected] of seqCases) {
      assert.equal(isSubtitleGoalSequenceEligible(goals), expected, `sequence(${JSON.stringify(goals)})`);
    }

    assert.equal(isSingleTargetSubtitleOnlyDelegation(["用这段配音生成字幕草稿", "保留原话，不要剪辑"]), true);
    assert.equal(isSingleTargetSubtitleOnlyDelegation(["保留原话，不要剪辑", "用这段配音生成字幕草稿"]), true);
    assert.equal(isSingleTargetSubtitleOnlyDelegation(["保留原话，不要剪辑"]), false);
    assert.equal(isSingleTargetSubtitleOnlyDelegation(["用这段配音生成字幕草稿", "顺便帮我起三个标题"]), false);
  });
});

describe("冻结授权事实驱动 Pi 快收尾：实际读取、插话组合与重启执行", () => {
  const POS_TEXT = "请用这段配音只生成字幕草稿给我校对。";
  const COMP_TEXT = "保留原话，不要剪辑。";
  const BLOCK_TEXT = "顺便帮我起三个短视频标题。";

  test("按冻结事实判定快收尾、坏事实保守退回、已消费插话组合及跨请求隔离", async t => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-sub-facts-exec-"));
    const { durationMs } = await setupStubAsr23(t, root);
    const assembly = await assembleOfflineAgent({ dataDir: root, uiOrigin: "http://localhost:5173", media: {} });
    t.after(async () => {
      await assembly.close();
      await rm(root, { recursive: true, force: true });
    });

    const latestAssistant = (convId: string) => (assembly.database.prepare(
      "SELECT text FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY created_seq DESC LIMIT 1",
    ).get(convId) as { text: string }).text;
    const latestUserRow = (convId: string) => assembly.database.prepare(
      "SELECT id, text FROM messages WHERE conversation_id = ? AND role = 'user' AND kind = 'chat' ORDER BY created_seq DESC LIMIT 1",
    ).get(convId) as { id: string; text: string };
    const subtitleCount = (convId: string) => assembly.database.prepare(`
      SELECT COUNT(*) FROM artifact_revisions r
      JOIN artifacts a ON a.id = r.artifact_id
      WHERE a.conversation_id = ? AND json_extract(r.content_json, '$.format') = 'subtitles'
    `).pluck().get(convId) as number;

    const runDirectTurn = async (opts: {
      tag: string;
      text: string;
      convId?: string;
      mutate?: (msgId: string, origText: string) => void;
      expectFastFinish: boolean;
    }) => {
      const convId = opts.convId ?? assembly.service.createConversation(OWNER_ID, {
        commandId: `cmd-c-${opts.tag}`, title: opts.tag,
      }).conversation.id;
      const workId = seedConfirmedWork(assembly.database, NOW, { ownerId: OWNER_ID, conversationId: convId }).workId;
      const audio = await seedAudioArtifact(assembly, root, convId, workId, durationMs);
      const beforeSubs = subtitleCount(convId);
      let modelRequests = 0;

      assembly.faux!.setResponses([
        () => {
          modelRequests += 1;
          if (opts.mutate) {
            const row = latestUserRow(convId);
            opts.mutate(row.id, row.text);
          }
          return fauxAssistantMessage([fauxToolCall("create_subtitles", { workId, source: audio, stylePreset: "clean_bottom" })]);
        },
        () => {
          modelRequests += 1;
          return fauxAssistantMessage(`fallback:${opts.tag}`);
        },
      ]);
      await assembly.service.sendMessage(OWNER_ID, convId, {
        commandId: `cmd-s-${opts.tag}`,
        text: opts.text,
        mode: "new",
        target: { artifactId: audio.artifactId, revisionId: audio.revisionId, workId },
        skillId: null,
        proposalRef: null,
        steerRequestId: null,
      });
      await waitIdle(assembly.database, convId);
      assert.equal(subtitleCount(convId) - beforeSubs, 1, `${opts.tag} 应执行 1 次 create_subtitles`);
      assert.equal(modelRequests, opts.expectFastFinish ? 1 : 2, `${opts.tag} 模型调用次数`);
      if (opts.expectFastFinish) assert.match(latestAssistant(convId), /字幕 v1 已生成，共 23 条/);
      else assert.equal(latestAssistant(convId), `fallback:${opts.tag}`);
    };

    // 1) 冻结事实 vs 今日规则 & 坏事实/篡改原文均保守交回 Pi
    assert.equal(classifySubtitleGoal("请按旧版流程只出字幕稿"), "blocked");
    const frozenCases: Array<{
      tag: string;
      text: string;
      mutate: (id: string, orig: string) => void;
      expectFastFinish: boolean;
    }> = [
      {
        tag: "frozen-blocked",
        text: POS_TEXT,
        mutate: (id, orig) => {
          assembly.database.prepare("UPDATE messages SET instruction_facts_json = ? WHERE id = ?")
            .run(JSON.stringify({ ...buildInstructionFacts(orig), subtitleGoal: "blocked" }), id);
        },
        expectFastFinish: false,
      },
      {
        tag: "frozen-historical-positive",
        text: "请按旧版流程只出字幕稿",
        mutate: (id, orig) => {
          assembly.database.prepare("UPDATE messages SET instruction_facts_json = ? WHERE id = ?")
            .run(JSON.stringify({ ...buildInstructionFacts(orig), subtitleGoal: "positive" }), id);
        },
        expectFastFinish: true,
      },
      {
        tag: "tampered-text",
        text: POS_TEXT,
        mutate: id => {
          assembly.database.prepare("UPDATE messages SET text = ? WHERE id = ?")
            .run("请用这段配音生成字幕草稿，顺便导出 SRT。", id);
        },
        expectFastFinish: false,
      },
      {
        tag: "null-facts",
        text: POS_TEXT,
        mutate: id => {
          assembly.database.prepare("UPDATE messages SET instruction_facts_json = NULL WHERE id = ?").run(id);
        },
        expectFastFinish: false,
      },
      {
        tag: "corrupt-or-unknown-facts",
        text: POS_TEXT,
        mutate: (id, orig) => {
          assembly.database.prepare("UPDATE messages SET instruction_facts_json = ? WHERE id = ?")
            .run(JSON.stringify({ ...buildInstructionFacts(orig), parserVersion: 99 }), id);
        },
        expectFastFinish: false,
      },
    ];
    for (const tc of frozenCases) await runDirectTurn(tc);

    // 2) 当前回合已消费插话（steer）三态组合
    const steerCases = [
      { tag: "pos-comp", initialText: POS_TEXT, steerText: COMP_TEXT, corruptSteer: false, fast: true },
      { tag: "comp-pos", initialText: COMP_TEXT, steerText: POS_TEXT, corruptSteer: false, fast: true },
      { tag: "pos-blocked", initialText: POS_TEXT, steerText: BLOCK_TEXT, corruptSteer: false, fast: false },
      { tag: "pos-bad-steer", initialText: POS_TEXT, steerText: COMP_TEXT, corruptSteer: true, fast: false },
    ] as const;
    const convByTag = new Map<string, string>();
    for (const tc of steerCases) {
      const convId = assembly.service.createConversation(OWNER_ID, {
        commandId: `cmd-st-c-${tc.tag}`, title: tc.tag,
      }).conversation.id;
      convByTag.set(tc.tag, convId);
      const workId = seedConfirmedWork(assembly.database, NOW, { ownerId: OWNER_ID, conversationId: convId }).workId;
      const audio = await seedAudioArtifact(assembly, root, convId, workId, durationMs);
      const entered = latch();
      const queued = latch();
      let modelRequests = 0;
      let sawSteer = false;

      assembly.faux!.setResponses([
        async () => {
          modelRequests += 1;
          entered.release();
          await queued.ready;
          return fauxAssistantMessage("先确认来源。");
        },
        ctx => {
          modelRequests += 1;
          sawSteer = ctx.messages.some(m => m.role === "user" && JSON.stringify(m).includes(tc.steerText));
          if (tc.corruptSteer) {
            assembly.database.prepare("UPDATE messages SET instruction_facts_json = '{bad' WHERE id = ?")
              .run(latestUserRow(convId).id);
          }
          return fauxAssistantMessage([fauxToolCall("create_subtitles", { workId, source: audio, stylePreset: "clean_bottom" })]);
        },
        () => {
          modelRequests += 1;
          return fauxAssistantMessage(`steer-fallback:${tc.tag}`);
        },
      ]);
      try {
        const init = await assembly.service.sendMessage(OWNER_ID, convId, {
          commandId: `cmd-st-i-${tc.tag}`,
          text: tc.initialText,
          mode: "new",
          target: { artifactId: audio.artifactId, revisionId: audio.revisionId, workId },
          skillId: null,
          proposalRef: null,
          steerRequestId: null,
        });
        await entered.ready;
        const steered = await assembly.service.sendMessage(OWNER_ID, convId, {
          commandId: `cmd-st-s-${tc.tag}`,
          text: tc.steerText,
          mode: "steer",
          target: null,
          skillId: null,
          proposalRef: null,
          steerRequestId: init.receipt.requestId,
        });
        assert.equal(steered.receipt.requestId, init.receipt.requestId);
        queued.release();
        await waitIdle(assembly.database, convId);
      } finally {
        queued.release();
      }
      assert.equal(sawSteer, true, `${tc.tag} 插话应被同请求消费`);
      assert.equal(subtitleCount(convId), 1, `${tc.tag} 应执行 1 次 create_subtitles`);
      assert.equal(modelRequests, tc.fast ? 2 : 3, `${tc.tag} 模型调用次数`);
      if (tc.fast) assert.match(latestAssistant(convId), /字幕 v1 已生成，共 23 条/);
      else assert.equal(latestAssistant(convId), `steer-fallback:${tc.tag}`);
    }

    // 3) 跨请求隔离：不借用前请求 positive，也不受前请求 blocked 插话污染
    await runDirectTurn({ tag: "iso-comp-only", convId: convByTag.get("pos-comp")!, text: COMP_TEXT, expectFastFinish: false });
    await runDirectTurn({ tag: "iso-pos-clean", convId: convByTag.get("pos-blocked")!, text: POS_TEXT, expectFastFinish: true });
  });

  test("重启恢复：重开后 Pi 按持久化冻结事实执行（冻结 positive 快收尾，冻结 blocked 交回模型）", async t => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-sub-facts-restart-"));
    const { durationMs } = await setupStubAsr23(t, root);
    let assembly1: Awaited<ReturnType<typeof assembleOfflineAgent>> | null = await assembleOfflineAgent({
      dataDir: root, uiOrigin: "http://localhost:5173", media: {},
    });
    let assembly2: Awaited<ReturnType<typeof assembleOfflineAgent>> | null = null;
    t.after(async () => {
      if (assembly2) await assembly2.close();
      if (assembly1) await assembly1.close();
      await rm(root, { recursive: true, force: true });
    });

    const convId = assembly1.service.createConversation(OWNER_ID, { commandId: "cmd-rst-c", title: "重启执行" }).conversation.id;
    assembly1.faux!.setResponses([() => fauxAssistantMessage("就绪。")]);
    const warmup = await assembly1.service.sendMessage(OWNER_ID, convId, {
      commandId: "cmd-rst-w", text: "你好", mode: "new", target: null, skillId: null, proposalRef: null, steerRequestId: null,
    });
    await waitIdle(assembly1.database, convId);
    const binding = assembly1.database.prepare("SELECT model_id, model_binding_json FROM requests WHERE id = ?")
      .get(warmup.receipt.requestId) as { model_id: string | null; model_binding_json: string | null };

    const seedQueued = async (tag: string, frozenBlocked: boolean) => {
      const workId = seedConfirmedWork(assembly1!.database, NOW, { ownerId: OWNER_ID, conversationId: convId }).workId;
      const audio = await seedAudioArtifact(assembly1!, root, convId, workId, durationMs);
      const reqId = `req-rst-${tag}`, msgId = `msg-user-rst-${tag}`;
      const target = { artifactId: audio.artifactId, revisionId: audio.revisionId, workId };
      insertMessage(assembly1!.database, NOW, {
        id: msgId, conversationId: convId, ownerId: OWNER_ID, requestId: reqId, role: "user", kind: "chat",
        state: "queued", text: POS_TEXT, target, createdSeq: nextSeq(assembly1!.database, "messages", convId), references: emptyReferences(),
      });
      insertQueuedRequest(assembly1!.database, NOW, {
        id: reqId, conversationId: convId, ownerId: OWNER_ID, commandId: `cmd-rst-${tag}`, text: POS_TEXT,
        target, skillId: null, modelId: binding.model_id, queueSeq: nextQueueSeq(assembly1!.database, convId), messageId: msgId,
      });
      assembly1!.database.prepare("UPDATE requests SET model_binding_json = ? WHERE id = ?").run(binding.model_binding_json, reqId);
      if (frozenBlocked) {
        assembly1!.database.prepare("UPDATE messages SET instruction_facts_json = ? WHERE id = ?")
          .run(JSON.stringify({ ...buildInstructionFacts(POS_TEXT), subtitleGoal: "blocked" }), msgId);
      }
      return { reqId, workId, audio };
    };

    const qPos = await seedQueued("pos", false);
    const qBlocked = await seedQueued("blocked", true);
    await assembly1.close();
    assembly1 = null;

    let modelRequests = 0;
    assembly2 = await assembleOfflineAgent({
      dataDir: root,
      uiOrigin: "http://localhost:5173",
      media: {},
      fauxResponses: [
        () => {
          modelRequests += 1;
          return fauxAssistantMessage([fauxToolCall("create_subtitles", { workId: qPos.workId, source: qPos.audio, stylePreset: "clean_bottom" })]);
        },
        () => {
          modelRequests += 1;
          return fauxAssistantMessage([fauxToolCall("create_subtitles", { workId: qBlocked.workId, source: qBlocked.audio, stylePreset: "clean_bottom" })]);
        },
        () => {
          modelRequests += 1;
          return fauxAssistantMessage("restart-fallback-blocked");
        },
      ],
    });
    await waitIdle(assembly2.database, convId);

    assert.equal(modelRequests, 3, "重启恢复两单：冻结 positive 1 次 + 冻结 blocked 2 次 = 3 次模型调用");
    const assistantFor = (reqId: string) => (assembly2!.database.prepare(
      "SELECT text FROM messages WHERE conversation_id = ? AND request_id = ? AND role = 'assistant' ORDER BY created_seq DESC LIMIT 1",
    ).get(convId, reqId) as { text: string }).text;
    assert.match(assistantFor(qPos.reqId), /字幕 v1 已生成，共 23 条/);
    assert.equal(assistantFor(qBlocked.reqId), "restart-fallback-blocked");
  });
});
