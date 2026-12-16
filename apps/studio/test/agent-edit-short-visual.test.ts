import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { openAgentDatabase } from "../src/server/agent/db.js";
import { emptyReferences, insertMessage, insertQueuedRequest, nextQueueSeq, nextSeq } from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { hasEffectiveHighlightsDialogueIntent, resolveVisualSoftWindowMs, sceneChoices } from "../src/server/agent/edit-analysis.js";
import { EditService } from "../src/server/agent/edit-service.js";
import { AgentError } from "../src/server/agent/errors.js";
import { EventHub } from "../src/server/agent/event-log.js";
import { mixedRenderCatalogEntry } from "../src/server/agent/media-config.js";
import { probeVideoFile } from "../src/server/agent/media-probe.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { ProductionService } from "../src/server/agent/production-service.js";
import { compileEditPlan } from "../src/shared/agent/edit-assembly.js";
import type { EditCommand, EditSource, RevisionRef } from "../src/shared/agent/generated/contracts.js";

const runFfmpeg = promisify(execFile);

async function makeClip(file: string, videoFilter: string, audioFilter: string): Promise<void> {
  await runFfmpeg("ffmpeg", [
    "-nostdin", "-v", "error", "-y",
    "-f", "lavfi", "-i", videoFilter,
    "-f", "lavfi", "-i", audioFilter,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest", file,
  ]);
}

function asEditSource(name: string, facts: Awaited<ReturnType<typeof probeVideoFile>>): EditSource {
  return {
    ref: { artifactId: `a-${name}`, revisionId: `r-${name}` },
    name, digest: `d-${name}`, blobId: `b-${name}`, previewBlobId: `b-${name}`,
    durationMs: facts.videoDurationMs, hasAudio: facts.hasAudio, width: facts.width, height: facts.height,
  };
}

test("resolveVisualSoftWindowMs 与 hasEffectiveHighlightsDialogueIntent 覆盖短多源、长片与否定旁白边界", () => {
  assert.equal(hasEffectiveHighlightsDialogueIntent("约 12 秒横屏旅行短片，保留各段同步原声，不加配乐、旁白或字幕，不变速"), false);
  assert.equal(hasEffectiveHighlightsDialogueIntent("不要对白和台词，保留自然风景原声"), false);
  assert.equal(hasEffectiveHighlightsDialogueIntent("保留人物对白，不加配乐和字幕"), true);
  assert.equal(hasEffectiveHighlightsDialogueIntent("同一场戏短剧，不加旁白，保留现场对话"), true);

  const cases: Array<[Parameters<typeof resolveVisualSoftWindowMs>[0], number, string]> = [
    [{ mode: "highlights", sources: [{ durationMs: 17551 }, { durationMs: 11445 }], targetMs: 12000, dialogueIntent: false }, 4000, "2 源 12s -> 4s"],
    [{ mode: "highlights", sources: [{ durationMs: 12000 }, { durationMs: 12000 }], targetMs: 10000, dialogueIntent: false }, 3250, "250ms 向下对齐"],
    [{ mode: "highlights", sources: [{ durationMs: 10000 }, { durationMs: 10000 }], targetMs: 6000, dialogueIntent: false }, 3000, "下限 clamp 3000ms"],
    [{ mode: "highlights", sources: [{ durationMs: 18000 }, { durationMs: 18000 }, { durationMs: 18000 }], targetMs: 15000, dialogueIntent: false }, 5000, "3 源 15s -> 5s"],
    [{ mode: "highlights", sources: Array.from({ length: 5 }, () => ({ durationMs: 12000 })), targetMs: 16000, dialogueIntent: false }, 4000, "5 源按 min(4,n)=4 -> 4s"],
    [{ mode: "highlights", sources: [{ durationMs: 48000 }, { durationMs: 48000 }], targetMs: 12000, dialogueIntent: false }, 4000, "恰好 24 候选允许"],
    [{ mode: "highlights", sources: [{ durationMs: 50000 }, { durationMs: 50000 }], targetMs: 12000, dialogueIntent: false }, 6000, "超 24 候选回落 6s"],
    [{ mode: "highlights", sources: [{ durationMs: 4000 }, { durationMs: 300000 }], targetMs: 10000, dialogueIntent: false }, 6000, "长片 300s 回落 6s"],
    [{ mode: "highlights", sources: [{ durationMs: 4000 }, { durationMs: 4000 }], targetMs: 4000, dialogueIntent: false }, 6000, "全短镜头不劈碎"],
    [{ mode: "highlights", sources: [{ durationMs: 17551 }], targetMs: 12000, dialogueIntent: false }, 6000, "单源保持 6s"],
    [{ mode: "speech", sources: [{ durationMs: 17551 }, { durationMs: 11445 }], targetMs: 12000, dialogueIntent: false }, 6000, "speech 保持 6s"],
    [{ mode: "highlights", sources: [{ durationMs: 17551 }, { durationMs: 11445 }], targetMs: 12000, dialogueIntent: true }, 6000, "正向对白保持 6s"],
    [{ mode: "highlights", sources: [{ durationMs: 17551 }, { durationMs: 11445 }], targetMs: 12000, dialogueIntent: false, hasAsrDialogue: true }, 6000, "已检出对白保持 6s"],
    [{ mode: "highlights", sources: [{ durationMs: 17551 }, { durationMs: 11445 }], targetMs: 18000, dialogueIntent: false }, 6000, "长目标 18s 保持 6s"],
  ];
  for (const [input, expected, label] of cases) {
    assert.equal(resolveVisualSoftWindowMs(input), expected, label);
  }
});

test("sceneChoices 自适应 4s 软窗保护真实硬切点、放行空词 timing，有词或存疑语音回落 6s", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-short-softwin-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const hardCutFile = path.join(dir, "hardcut.mp4");
  await runFfmpeg("ffmpeg", [
    "-nostdin", "-v", "error", "-y",
    "-f", "lavfi", "-i", "color=c=#101010:s=320x180:r=8:d=2.5",
    "-f", "lavfi", "-i", "testsrc2=s=320x180:r=8:d=8.5",
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=11",
    "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
    "-map", "[v]", "-map", "2:a",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", hardCutFile,
  ]);
  const hcSource = asEditSource("hardcut.mp4", await probeVideoFile(hardCutFile));
  const hcItems = await sceneChoices(
    hardCutFile, 0, hcSource, new Map(), new AbortController().signal, () => {},
    { words: [], starts: [], ends: [] },
    { softWindowMs: 4000 },
  );
  assert.equal(hcItems[0]!.endMs, 2500, "真实硬切点应优先保留");
  assert.equal(hcItems[1]!.endMs - hcItems[1]!.startMs, 4000, "空词 timing 下硬切后采用 4s 软窗");

  const speechFile = path.join(dir, "dialogue.mp4");
  await makeClip(speechFile, "testsrc2=s=320x180:r=8:d=10", "aevalsrc='0.2*sin(2*PI*420*t)*between(t,0.4,5.4)':s=48000:d=10");
  const spSource = asEditSource("dialogue.mp4", await probeVideoFile(speechFile));
  const spokenTiming = { words: [{ text: "这是一句完整对白。", offsetMs: 400, durationMs: 5000 }], starts: [400], ends: [5400] };
  const baseline = await sceneChoices(speechFile, 0, spSource, new Map(), new AbortController().signal, () => {}, spokenTiming);
  const withOption = await sceneChoices(speechFile, 0, spSource, new Map(), new AbortController().signal, () => {}, spokenTiming, { softWindowMs: 4000 });
  assert.deepEqual(withOption.map(c => [c.startMs, c.endMs]), baseline.map(c => [c.startMs, c.endMs]), "有词对白不受软窗影响");

  const uncertainOnly = await sceneChoices(
    speechFile, 0, spSource, new Map(), new AbortController().signal, () => {},
    { words: [], starts: [], ends: [], uncertainMs: [2000] },
    { softWindowMs: 4000 },
  );
  assert.equal(uncertainOnly[0]!.endMs, 6000, "存疑语音必须回落 6s");
});

test("EditService 复现“不加配乐、旁白或字幕”空词 ASR 路径，覆盖降级/有词回退与模型超限清晰提示", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-short-edit-service-"));
  const db = openAgentDatabase(dir);
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });

  const now = "2026-12-16T05:00:00.000Z";
  const scope = { ownerId: "owner-1", conversationId: "conv-1" };
  db.prepare(`INSERT INTO conversations(id, owner_id, title, created_seq, pi_session_id, created_at, updated_at)
    VALUES (?, ?, '横屏旅行短片', 1, 'pi-1', ?, ?)`).run(scope.conversationId, scope.ownerId, now, now);

  const hub = new EventHub();
  const blobs = new ProductionBlobs(db, dir, () => now);
  const production = new ProductionService(db, () => now, hub, () => ({ "render:mixed_concat": mixedRenderCatalogEntry() }), blobs);
  const binding = { providerId: "vision-fixture", modelId: "local-vision", configurationRevisionId: "cfg-1", connectionId: "conn-1" };

  const seedVideo = async (name: string, videoFilter: string, audioFilter: string, seq: number): Promise<RevisionRef> => {
    const file = path.join(dir, name);
    await makeClip(file, videoFilter, audioFilter);
    const facts = await probeVideoFile(file);
    const prepared = await blobs.prepareFile(file);
    const blob = blobs.withRegistration(scope.ownerId, scope.conversationId, register => register(prepared, "video/mp4", facts.videoDurationMs));
    const artId = `art-${seq}`;
    db.prepare(`INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_number, created_seq, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'video', NULL, 0, ?, ?, ?)`).run(artId, scope.conversationId, scope.ownerId, name, seq, now, now);
    const rev = insertRevision(db, now, getArtifactRow(db, scope.ownerId, artId)!, null, {
      title: name,
      kind: "video",
      content: {
        format: "media",
        blobId: blob.id,
        mimeType: "video/mp4",
        durationMs: facts.videoDurationMs,
        upload: {
          fileName: name,
          sizeBytes: blob.size_bytes,
          rights: "owned_or_licensed",
          previewBlobId: blob.id,
          hasAudio: facts.hasAudio,
          width: facts.width,
          height: facts.height,
        },
      },
    }, null, "user_upload");
    return { artifactId: artId, revisionId: rev.id };
  };

  const bison = await seedVideo("bison.mp4", "testsrc2=s=640x360:r=10:d=17.5,hue=b='0.5*sin(2*PI*t/17.5)'", "sine=f=240:r=48000:d=17.5", 1);
  const creek = await seedVideo("creek.mp4", "testsrc2=s=640x360:r=10:d=11.5,negate,hue=b='0.5*cos(2*PI*t/11.5)'", "sine=f=520:r=48000:d=11.5", 2);

  let seqNo = 0;
  const createTurn = (text: string) => {
    seqNo += 1;
    const work = createWork(db, now, scope, `作品-${seqNo}`);
    const reqId = `req-${seqNo}`, msgId = `msg-${seqNo}`;
    insertMessage(db, now, {
      id: msgId, ...scope, requestId: reqId, role: "user", kind: "chat", state: "completed",
      text, target: null, createdSeq: nextSeq(db, "messages", scope.conversationId), references: emptyReferences(),
    });
    insertQueuedRequest(db, now, {
      id: reqId, ...scope, commandId: `cmd-${seqNo}`, text, target: null,
      skillId: null, modelId: binding.modelId, queueSeq: nextQueueSeq(db, scope.conversationId), messageId: msgId,
    });
    db.prepare("UPDATE requests SET state='completed', model_binding_json=? WHERE id=?").run(JSON.stringify(binding), reqId);
    return { work, reqId };
  };

  const waitReady = async (service: EditService, id: string, minRev = 0) => {
    for (let i = 0; i < 300; i++) {
      const current = service.read(scope, id);
      if (current.state !== "queued" && current.state !== "running" && current.revision > minRev) return current;
      await delay(25);
    }
    return service.read(scope, id);
  };

  // 1) 复现生产真实“不加配乐、旁白或字幕”空词 ASR 路径 -> 4s 自适应软窗可排 12s A-B-A
  const prodUserText = "从这几段素材里帮我剪一条约 12 秒的横屏旅行短片，先给野牛，再给流动的溪水，结尾回到野牛，保留原声。先给我选段建议，我确认后再渲染。";
  const prodGoal = "约 12 秒横屏旅行短片：先给野牛，再给流动的溪水，结尾回到野牛；保留各段同步原声，不加配乐、旁白或字幕，不变速。";
  const turn1 = createTurn(prodUserText);
  let emptyAsrCalls = 0;
  const editsEmptyAsr = new EditService(
    db, () => now, hub, production,
    async () => { emptyAsrCalls += 1; return { words: [], starts: [], ends: [] }; },
    async (_model, brief, _images, _signal, beforeTransfer) => {
      beforeTransfer?.();
      const payload = JSON.parse(brief.split("\n").at(-1)!) as {
        candidates?: Array<{ id: string; label: string }>;
        times?: Array<{ id: string; durationMs: number }>;
      };
      if (payload.candidates) {
        return JSON.stringify(payload.candidates.map((c, idx) => ({
          id: c.id, label: c.label, reason: "测试超限建议", keep: true, required: false, position: idx + 1,
        })));
      }
      const fourSecIds = (payload.times ?? []).filter(item => item.durationMs === 4000).slice(0, 4).map(item => item.id);
      return JSON.stringify({ order: fourSecIds, required: [], summary: "测试超限建议" });
    },
  );
  t.after(() => editsEmptyAsr.close());

  const job1 = editsEmptyAsr.suggest(scope, turn1.reqId, {
    action: "suggest", mode: "highlights", workId: turn1.work.id, goal: prodGoal, targetMs: 12000, sources: [bison, creek],
  });
  const v1 = await waitReady(editsEmptyAsr, job1.id);
  assert.equal(v1.state, "ready", v1.stage);
  assert.equal(emptyAsrCalls, 2);
  assert.equal(v1.decision?.asrStatus, "skipped_silent");
  const slot0 = v1.decision!.items.filter(c => c.slot === 0 && !c.duplicateOf);
  const slot1 = v1.decision!.items.filter(c => c.slot === 1 && !c.duplicateOf);
  assert.ok(slot0.length >= 2 && slot1.length >= 1);
  assert.ok(v1.decision!.items.every(c => c.endMs - c.startMs <= 4000));

  const abaOrder = [slot0[0]!.id, slot1[0]!.id, slot0[1]!.id];
  const compiledAba = compileEditPlan(v1.sources, v1.decision!.items, abaOrder, undefined, { width: 1280, height: 720 });
  assert.equal(compiledAba.totalDurationMs, 12000);
  assert.deepEqual(compiledAba.segments.map(s => s.audioSlot), [0, 1, 0]);

  // 模型精选超限 -> 清晰区分模型建议未采用与已保留第 1 版，避免误导原版超时或直接可确认
  const consentCmd: EditCommand = {
    action: "analyze_content", commandId: "cmd-judge-over", expectedRevision: v1.revision,
    plan: v1.decision!.plan, captions: v1.decision!.captions, model: binding, allowTransfer: true, contentScope: "visual_only",
  };
  const queuedJudge = await editsEmptyAsr.command(scope, job1.id, consentCmd);
  const afterReject = await waitReady(editsEmptyAsr, job1.id, queuedJudge.revision);
  assert.equal(afterReject.state, "ready");
  assert.equal(afterReject.contentConsent, undefined);
  assert.equal(afterReject.decision?.revision, 1);
  assert.equal(afterReject.decision?.durationMs, v1.decision!.durationMs);
  assert.match(afterReject.stage, /模型建议 16 秒超出上限（12 秒）未采用/);
  assert.match(afterReject.stage, /已保留第 1 版/);
  assert.match(afterReject.stage, /可按当前版本继续核对或改选/);
  assert.doesNotMatch(afterReject.stage, /超出本版上限|请改选后再确认|可直接确认/);

  const revised = await editsEmptyAsr.command(scope, job1.id, {
    action: "revise", commandId: "cmd-aba", expectedRevision: afterReject.revision, order: abaOrder, locked: [],
  });
  assert.equal(revised.decision?.durationMs, 12000);
  const confirmed = await editsEmptyAsr.command(scope, job1.id, {
    action: "confirm", commandId: "cmd-confirm-aba", expectedRevision: revised.revision,
    plan: revised.decision!.plan, captions: revised.decision!.captions, subtitleMode: "soft",
  });
  assert.equal(confirmed.state, "submitted");
  assert.ok(confirmed.runId);

  // 2) ASR 降级（未知段）与检出真实对白词 -> 均保守保持 6s 原策略
  db.prepare("DELETE FROM edit_speech").run();
  const turn2 = createTurn(prodUserText);
  const editsDegraded = new EditService(db, () => now, hub, production, async () => {
    throw new AgentError("TEMPORARILY_UNAVAILABLE", "模拟识音超时降级");
  });
  t.after(() => editsDegraded.close());
  const job2 = editsDegraded.suggest(scope, turn2.reqId, {
    action: "suggest", mode: "highlights", workId: turn2.work.id, goal: prodGoal, targetMs: 12000, sources: [bison, creek],
  });
  const degradedV1 = await waitReady(editsDegraded, job2.id);
  assert.equal(degradedV1.decision?.asrStatus, "degraded");
  assert.equal(degradedV1.decision!.items[0]!.endMs - degradedV1.decision!.items[0]!.startMs, 6000);

  db.prepare("DELETE FROM edit_speech").run();
  const turn3 = createTurn("保留人物对白，剪成 12 秒");
  const editsSpoken = new EditService(db, () => now, hub, production, async () => ({
    words: [{ text: "大家好欢迎来到草原。", offsetMs: 500, durationMs: 4200 }], starts: [500], ends: [4700],
  }));
  t.after(() => editsSpoken.close());
  const job3 = editsSpoken.suggest(scope, turn3.reqId, {
    action: "suggest", mode: "highlights", workId: turn3.work.id, goal: "保留人物对白，剪成 12 秒", targetMs: 12000, sources: [bison, creek],
  });
  const spokenV1 = await waitReady(editsSpoken, job3.id);
  assert.equal(spokenV1.decision?.asrStatus, "ready");
  // 首段按 6s 对白软窗对齐句尾留白（4700+180 -> 5000ms）保全完整句，不被 4s 软窗拦腰切断；后续无词段保持 6000ms 默认软窗。
  assert.equal(spokenV1.decision!.items[0]!.endMs - spokenV1.decision!.items[0]!.startMs, 5000);
  assert.match(spokenV1.decision!.items[0]!.dialogue ?? "", /大家好欢迎来到草原/);
  assert.equal(spokenV1.decision!.items[1]!.endMs - spokenV1.decision!.items[1]!.startMs, 6000);
});
