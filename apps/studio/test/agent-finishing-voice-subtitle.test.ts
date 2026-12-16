import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { findCoSourcedTtsPair } from "../src/client/agent/work-workbench-model.js";
import { RealMediaGateway } from "../src/server/agent/ark-media.js";
import { createAgentRuntime } from "../src/server/agent/assembly.js";
import { emptyReferences, insertMessage, nextSeq } from "../src/server/agent/conversation-store.js";
import { createWork, parseCreationState, recordReviewConfirmation, requireWork } from "../src/server/agent/creative-work.js";
import { EDGE_SPEECH_BINDING, EdgeSpeechPort, isEdgeSpeechBinding } from "../src/server/agent/edge-speech.js";
import { saveEdgeTtsServiceSettings } from "../src/server/agent/free-service-settings.js";
import { LocalRenderPort, localRenderAvailability } from "../src/server/agent/local-render.js";
import { FAUX_PROVIDER, FAUX_TEXT_MODEL, defaultSkillsRoot } from "../src/server/agent/offline.js";
import { connectedMediaPool } from "../src/server/agent/provider-connections.js";
import { editSubtitles, registerSubtitle } from "../src/server/agent/subtitle-service.js";
import { getArtifactRow, getRevisionRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { newAgentId } from "../src/server/agent/util.js";
import type { ArtifactRevision, SpeechBoundary, Work } from "../src/shared/agent/generated/contracts.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";

function makeMp3Buffer(durationSec = 1.6, freq = 320): Buffer {
  return execFileSync("ffmpeg", [
    "-v", "error",
    "-f", "lavfi", "-i", `sine=frequency=${freq}:duration=${durationSec}`,
    "-c:a", "libmp3lame", "-b:a", "48k", "-f", "mp3", "pipe:1",
  ]);
}

function loadWorkRevisions(
  service: Awaited<ReturnType<typeof createAgentRuntime>>["service"],
  ownerId: string,
  work: Work,
): Record<string, ArtifactRevision> {
  const map: Record<string, ArtifactRevision> = {};
  for (const group of work.reviewGroups) {
    for (const item of group.items) {
      for (const src of [item.draft, item.approved]) {
        if (src?.kind === "artifact_revision") {
          const key = `${src.artifactId}:${src.revisionId}`;
          if (!map[key]) map[key] = service.readRevision(ownerId, src.artifactId, src.revisionId);
        }
      }
    }
  }
  return map;
}

test("真实后端 Edge TTS 提案执行：配音最终产物与原词自动字幕绑定同组可联合确认，复用升版并保护已认可/手改/旧记录", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-tts-joint-review-"));
  const workRoot = path.join(dir, "media-work");
  let tick = 0;
  const clock = () => `2026-12-15T15:${String(Math.floor(tick / 60)).padStart(2, "0")}:${String((tick++) % 60).padStart(2, "0")}.000Z`;
  const render = await localRenderAvailability();

  const text = "清晨第一杯手冲咖啡。";
  const boundaries: SpeechBoundary[] = [
    { text: "清晨", offsetMs: 60, durationMs: 280 },
    { text: "第一杯", offsetMs: 360, durationMs: 360 },
    { text: "手冲", offsetMs: 740, durationMs: 280 },
    { text: "咖啡", offsetMs: 1040, durationMs: 320 },
  ];
  let synthCount = 0;
  const runtime = await createAgentRuntime({
    dataDir: dir,
    providerConnections: true,
    skillsRoot: defaultSkillsRoot,
    clock,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [],
    defaultModelId: FAUX_TEXT_MODEL,
    media: {
      autoStart: false,
      factory: (db, blobs) => {
        const edgePort = new EdgeSpeechPort(db, blobs, clock, {
          workRoot,
          runner: async (outputFile, payload) => {
            synthCount += 1;
            // 每次合成使用略微不同频率，确保产生不同音频字节与独立 blob
            writeFileSync(outputFile, makeMp3Buffer(1.6, 300 + synthCount * 35));
            assert.equal(payload.text, text);
            return { boundaries };
          },
        });
        const gateway = new RealMediaGateway(new LocalRenderPort(db, blobs, clock, { workRoot }), {
          resolveProviderPort: binding => (isEdgeSpeechBinding(binding) ? edgePort : null),
          clock,
        });
        return {
          requireSpeechConfirmation: true,
          port: gateway,
          catalog: () => connectedMediaPool(db, render).catalog,
          models: () => connectedMediaPool(db, render).models,
        };
      },
    },
  });
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const { service, database: db, worker } = runtime;
  const ownerId = "local-owner";
  saveEdgeTtsServiceSettings(db, clock, ownerId, {
    commandId: "cmd-enable-edge",
    expectedRevision: 0,
    enabled: true,
    voice: "zh-CN-XiaoxiaoNeural",
  });
  const conversation = service.createConversation(ownerId, { commandId: "conv-tts-joint", title: "配音联合确认" }).conversation;
  const scope = { ownerId, conversationId: conversation.id };
  const seeded = seedConfirmedWork(db, clock(), scope);

  async function runEdgeProposal(tag: string, workId: string, voiceId: string, reviewInputs: typeof seeded.reviewInput[]) {
    const { proposal } = await service.prepareProposal(ownerId, conversation.id, {
      commandId: `prep-${tag}`,
      spec: {
        workId,
        title: `旁白配音 ${tag}`,
        scope: "单条 Edge TTS 旁白配音",
        purpose: "production",
        inputSources: [],
        reviewInputs,
        maxSpend: { currency: "CNY", amountMinor: 0 },
        operations: [
          {
            operationId: `speech-${tag}`,
            kind: "speech",
            outputSlot: "audio",
            model: EDGE_SPEECH_BINDING,
            inputs: [{ kind: "text", text }],
            parameters: { voiceId, format: "mp3", rate: "+0%" },
            maxCreateAttempts: 1,
          },
        ],
        finalOutput: { operationId: `speech-${tag}`, outputSlot: "audio" },
      },
    });
    const accepted = service.acceptProposal(ownerId, proposal.id, {
      commandId: `accept-${tag}`,
      proposalDigest: proposal.digest,
    });
    for (let i = 0; i < 12 && service.getRun(ownerId, accepted.run.id).state !== "succeeded"; i++) {
      await worker!.pollOnce();
    }
    const done = service.getRun(ownerId, accepted.run.id);
    assert.equal(done.state, "succeeded", JSON.stringify(done.issue));
    return done;
  }

  // —— 1) 首次通过制作提案确认 Edge TTS：配音与自动字幕进入同一可审阅组（voice/subtitle，不设 required，不假认可）——
  const run1 = await runEdgeProposal("v1", seeded.workId, "zh-CN-XiaoxiaoNeural", [seeded.reviewInput]);
  const snap1 = service.snapshot(ownerId, conversation.id);
  const work1 = snap1.works.find(w => w.id === seeded.workId)!;
  const jointGroup1 = work1.reviewGroups.find(g => g.items.some(i => i.role === "voice") && g.items.some(i => i.role === "subtitle"));
  assert.ok(jointGroup1, "单独 Edge TTS 最终产物应与自动字幕落在同一可审阅组");
  assert.equal(jointGroup1.title, "配音与字幕");
  const voiceItem1 = jointGroup1.items.find(i => i.role === "voice")!;
  const subItem1 = jointGroup1.items.find(i => i.role === "subtitle")!;
  assert.equal(voiceItem1.required, false, "配音不设为必须定稿");
  assert.equal(subItem1.required, false, "自动字幕不设为必须定稿");
  assert.equal(voiceItem1.approved, null, "配音不得假认可");
  assert.equal(subItem1.approved, null, "自动字幕不得假认可");
  assert.equal(voiceItem1.draft?.kind, "artifact_revision");
  assert.equal(subItem1.draft?.kind, "artifact_revision");
  if (voiceItem1.draft?.kind !== "artifact_revision" || subItem1.draft?.kind !== "artifact_revision") return;

  // 配音修订具有准确 creationBinding（不再落入「对话中的其他产物」），且不改变音视频来源与 dub
  const revs1 = loadWorkRevisions(service, ownerId, work1);
  const voiceRev1 = revs1[`${voiceItem1.draft.artifactId}:${voiceItem1.draft.revisionId}`]!;
  const subRev1 = revs1[`${subItem1.draft.artifactId}:${subItem1.draft.revisionId}`]!;
  assert.equal(voiceRev1.creationBinding?.workId, seeded.workId);
  assert.equal(voiceRev1.creationBinding?.groupId, jointGroup1.id);
  assert.equal(voiceRev1.creationBinding?.itemId, voiceItem1.id);
  assert.equal(voiceRev1.creationBinding?.runId, run1.id);
  assert.equal(voiceRev1.content.format, "media");
  assert.ok(voiceRev1.content.format === "media" && voiceRev1.content.dub?.text === text);
  assert.equal(subRev1.creationBinding?.groupId, jointGroup1.id);
  assert.equal(subRev1.creationBinding?.itemId, subItem1.id);
  assert.equal(subRev1.runId, run1.id);
  assert.ok(subRev1.requestId !== null, "机器自动字幕应带非空追溯 ID");
  assert.ok(subRev1.content.format === "subtitles" && subRev1.content.alignment === "tts_word");
  assert.deepEqual(subRev1.content.source, { artifactId: voiceRev1.artifactId, revisionId: voiceRev1.revisionId });

  // 前端真实配对模型 findCoSourcedTtsPair 双向均判定为同组可联合确认
  const pairFromVoice1 = findCoSourcedTtsPair({
    work: work1,
    currentGroup: jointGroup1,
    currentItem: voiceItem1,
    revisions: revs1,
    viewingOld: false,
    hearingPrevious: false,
  });
  assert.equal(pairFromVoice1.kind, "paired", JSON.stringify(pairFromVoice1));
  if (pairFromVoice1.kind !== "paired") return;
  assert.equal(pairFromVoice1.sameGroup, true);
  assert.equal(pairFromVoice1.bothApproved, false);

  const pairFromSub1 = findCoSourcedTtsPair({
    work: work1,
    currentGroup: jointGroup1,
    currentItem: subItem1,
    revisions: revs1,
    viewingOld: false,
    hearingPrevious: false,
  });
  assert.equal(pairFromSub1.kind, "paired");
  if (pairFromSub1.kind !== "paired") return;
  assert.equal(pairFromSub1.sameGroup, true);

  // WorkCenter 归属校验：配音与字幕均已被作品审阅组引用，不落入「对话中的其他产物」
  const boundArtifactIds = new Set(
    work1.reviewGroups.flatMap(g => g.items.flatMap(i => [i.draft, i.approved].flatMap(s => (s?.kind === "artifact_revision" ? [s.artifactId] : [])))),
  );
  assert.equal(boundArtifactIds.has(voiceRev1.artifactId), true);
  assert.equal(boundArtifactIds.has(subRev1.artifactId), true);

  // —— 2) 同文案再次配音（例如换男声）且原配对未认可、未手改：复用原字幕项升版 v2，不误判手改 ——
  const run2 = await runEdgeProposal("v2", seeded.workId, "zh-CN-YunxiNeural", [seeded.reviewInput]);
  const work2 = service.snapshot(ownerId, conversation.id).works.find(w => w.id === seeded.workId)!;
  const jointGroup2 = work2.reviewGroups.find(g => g.id === jointGroup1.id)!;
  assert.equal(jointGroup2.items.filter(i => i.role === "voice").length, 1, "应复用未认可的配音项，不堆重复待确认项");
  assert.equal(jointGroup2.items.filter(i => i.role === "subtitle").length, 1, "应复用未认可的字幕项升版");
  const voiceItem2 = jointGroup2.items.find(i => i.role === "voice")!;
  const subItem2 = jointGroup2.items.find(i => i.role === "subtitle")!;
  assert.equal(voiceItem2.id, voiceItem1.id);
  assert.equal(subItem2.id, subItem1.id);
  assert.equal(voiceItem2.approved, null);
  assert.equal(subItem2.approved, null);
  assert.ok(voiceItem2.draft?.kind === "artifact_revision" && voiceItem2.draft.artifactId !== voiceRev1.artifactId);
  assert.ok(subItem2.draft?.kind === "artifact_revision" && subItem2.draft.artifactId === subRev1.artifactId);

  const revs2 = loadWorkRevisions(service, ownerId, work2);
  const subRev2 = revs2[`${subItem2.draft.artifactId}:${subItem2.draft.revisionId}`]!;
  assert.equal(subRev2.revisionNumber, 2);
  assert.equal(subRev2.baseRevisionId, subRev1.revisionId);
  assert.equal(subRev2.runId, run2.id);
  assert.ok(subRev2.requestId !== null, "机器升版字幕不得落入 requestId=null 以免触发手改误阻断");

  const pairAfterUpgrade = findCoSourcedTtsPair({
    work: work2,
    currentGroup: jointGroup2,
    currentItem: voiceItem2,
    revisions: revs2,
    viewingOld: false,
    hearingPrevious: false,
  });
  assert.equal(pairAfterUpgrade.kind, "paired", JSON.stringify(pairAfterUpgrade));
  if (pairAfterUpgrade.kind !== "paired") return;
  assert.equal(pairAfterUpgrade.sameGroup, true);

  // 旧记录仍在库中保持不可变原样
  assert.equal(service.readRevision(ownerId, voiceRev1.artifactId, voiceRev1.revisionId).digest, voiceRev1.digest);
  assert.equal(service.readRevision(ownerId, subRev1.artifactId, subRev1.revisionId).digest, subRev1.digest);

  // —— 3) 手工校对字幕后再次运行同文案配音：绝不覆盖手改字幕，新配音+新字幕另成一对 ——
  const manualReceipt = editSubtitles(db, clock, getArtifactRow(db, ownerId, subRev2.artifactId)!, {
    commandId: "cmd-manual-edit",
    expectedRevision: 2,
    baseRevisionId: subRev2.revisionId,
    stylePreset: "clean_bottom",
    cues: [{ id: "cue-1", startMs: 60, endMs: 1400, text: "清晨第一杯手冲咖啡（人工校对）。" }],
  });
  const workAfterManual = service.snapshot(ownerId, conversation.id).works.find(w => w.id === seeded.workId)!;
  const revsManual = loadWorkRevisions(service, ownerId, workAfterManual);
  const manualBlocked = findCoSourcedTtsPair({
    work: workAfterManual,
    currentGroup: workAfterManual.reviewGroups.find(g => g.id === jointGroup1.id)!,
    currentItem: workAfterManual.reviewGroups.find(g => g.id === jointGroup1.id)!.items.find(i => i.id === voiceItem2.id)!,
    revisions: revsManual,
    viewingOld: false,
    hearingPrevious: false,
  });
  assert.equal(manualBlocked.kind, "blocked", "手改字幕必须阻断同认");

  await runEdgeProposal("v3", seeded.workId, "zh-CN-XiaoxiaoNeural", [seeded.reviewInput]);
  const work3 = service.snapshot(ownerId, conversation.id).works.find(w => w.id === seeded.workId)!;
  const jointGroup3 = work3.reviewGroups.find(g => g.id === jointGroup1.id)!;
  const preservedManualSub = jointGroup3.items.find(i => i.id === subItem2.id)!;
  assert.ok(preservedManualSub.draft?.kind === "artifact_revision" && preservedManualSub.draft.revisionId === manualReceipt.artifact.revisionId, "手改字幕项绝不能被新配音覆盖");
  const newVoice3 = jointGroup3.items.filter(i => i.role === "voice").at(-1)!;
  const newSub3 = jointGroup3.items.filter(i => i.role === "subtitle").at(-1)!;
  assert.notEqual(newVoice3.id, voiceItem2.id);
  assert.notEqual(newSub3.id, subItem2.id);
  const revs3 = loadWorkRevisions(service, ownerId, work3);
  const pair3 = findCoSourcedTtsPair({
    work: work3,
    currentGroup: jointGroup3,
    currentItem: newVoice3,
    revisions: revs3,
    viewingOld: false,
    hearingPrevious: false,
  });
  assert.equal(pair3.kind, "paired", JSON.stringify(pair3));

  // —— 4) 同组一次联合认可后再次运行配音：已认可项保持原样，新配对未认可 ——
  const approveMsgId = newAgentId("msg");
  insertMessage(db, clock(), {
    id: approveMsgId,
    ...scope,
    requestId: null,
    role: "user",
    kind: "chat",
    state: "completed",
    text: "同时认可配音与同源字幕。",
    target: null,
    createdSeq: nextSeq(db, "messages", conversation.id),
    references: emptyReferences(),
  });
  recordReviewConfirmation(
    db,
    clock(),
    scope,
    {
      workId: seeded.workId,
      groupId: jointGroup3.id,
      action: "approve",
      items: [
        { itemId: newVoice3.id, source: newVoice3.draft! },
        { itemId: newSub3.id, source: newSub3.draft! },
      ],
    },
    { kind: "user_message", messageId: approveMsgId },
  );
  await runEdgeProposal("v4", seeded.workId, "zh-CN-YunxiNeural", [seeded.reviewInput]);
  const work4 = service.snapshot(ownerId, conversation.id).works.find(w => w.id === seeded.workId)!;
  const jointGroup4 = work4.reviewGroups.find(g => g.id === jointGroup1.id)!;
  const keptApprovedVoice = jointGroup4.items.find(i => i.id === newVoice3.id)!;
  const keptApprovedSub = jointGroup4.items.find(i => i.id === newSub3.id)!;
  assert.deepEqual(keptApprovedVoice.approved, newVoice3.draft, "已认可配音不得被修改");
  assert.deepEqual(keptApprovedSub.approved, newSub3.draft, "已认可字幕不得被修改");
  const newVoice4 = jointGroup4.items.filter(i => i.role === "voice").at(-1)!;
  const newSub4 = jointGroup4.items.filter(i => i.role === "subtitle").at(-1)!;
  assert.equal(newVoice4.approved, null);
  assert.equal(newSub4.approved, null);
  const revs4 = loadWorkRevisions(service, ownerId, work4);
  const pair4 = findCoSourcedTtsPair({
    work: work4,
    currentGroup: jointGroup4,
    currentItem: newVoice4,
    revisions: revs4,
    viewingOld: false,
    hearingPrevious: false,
  });
  assert.equal(pair4.kind, "paired");
  if (pair4.kind !== "paired") return;
  assert.equal(pair4.sameGroup, true);
  assert.equal(pair4.bothApproved, false);

  // —— 5) 兼容旧数据：老作品仅存在「字幕」审阅组（含一条未认可原词自动字幕 + 一条已认可旧字幕）——
  const legacyWork = createWork(db, clock(), scope, "旧数据兼容作品");
  const legacyAudioPath = path.join(dir, "legacy-audio-1.mp3");
  writeFileSync(legacyAudioPath, makeMp3Buffer(1.6, 260));
  const legacyBlob = await runtime.production!.blobs.persistFromFileAsync(ownerId, conversation.id, legacyAudioPath, "audio/mpeg", 1600);
  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'audio',?,0,?,?,?)",
  ).run("legacy-audio-1", conversation.id, ownerId, "旧单独配音", legacyWork.id, nextSeq(db, "artifacts", conversation.id), clock(), clock());
  const legacyAudioRev = insertRevision(
    db,
    clock(),
    getArtifactRow(db, ownerId, "legacy-audio-1")!,
    null,
    {
      title: "旧单独配音",
      kind: "audio",
      content: { format: "media", blobId: legacyBlob.id, mimeType: "audio/mpeg", durationMs: 1600 },
    },
    null,
    "production_output",
  );
  // 老逻辑写入的仅含 subtitle 的「字幕」组：先造一条已认可旧字幕，再造一条未认可同文案字幕
  const oldApprovedSub = registerSubtitle(
    db,
    clock(),
    scope,
    requireWork(db, ownerId, conversation.id, legacyWork.id),
    { artifactId: "legacy-audio-1", revisionId: legacyAudioRev.id },
    {
      format: "subtitles",
      source: { artifactId: "legacy-audio-1", revisionId: legacyAudioRev.id },
      alignment: "local_asr",
      stylePreset: "clean_bottom",
      cues: [{ id: "old-1", startMs: 0, endMs: 1200, text: "历史已认可旧字幕。" }],
    },
    null,
  );
  const legacyStateBeforeApprove = parseCreationState(requireWork(db, ownerId, conversation.id, legacyWork.id));
  const legacySubGroup = legacyStateBeforeApprove.groups.find(g => g.title === "字幕")!;
  const legacyApprovedItem = legacySubGroup.items[0]!;
  recordReviewConfirmation(
    db,
    clock(),
    scope,
    {
      workId: legacyWork.id,
      groupId: legacySubGroup.id,
      action: "approve",
      items: [{ itemId: legacyApprovedItem.id, source: legacyApprovedItem.draft! }],
    },
    { kind: "pi_tool", sourceId: "approve-legacy-sub" },
  );
  const oldUnapprovedSub = registerSubtitle(
    db,
    clock(),
    scope,
    requireWork(db, ownerId, conversation.id, legacyWork.id),
    { artifactId: "legacy-audio-1", revisionId: legacyAudioRev.id },
    {
      format: "subtitles",
      source: { artifactId: "legacy-audio-1", revisionId: legacyAudioRev.id },
      alignment: "tts_word",
      stylePreset: "clean_bottom",
      cues: [{ id: "legacy-tts-1", startMs: 60, endMs: 1360, text }],
    },
    null,
  );

  // 在该老作品上运行新的 Edge TTS 提案：复用未认可旧字幕项升版 v2 并将新配音挂入同一组，已认可旧字幕纹丝不动
  await runEdgeProposal("legacy", legacyWork.id, "zh-CN-XiaoxiaoNeural", []);
  const legacyAfter = service.snapshot(ownerId, conversation.id).works.find(w => w.id === legacyWork.id)!;
  const legacyGroupAfter = legacyAfter.reviewGroups.find(g => g.id === legacySubGroup.id)!;
  const stillApprovedLegacy = legacyGroupAfter.items.find(i => i.id === legacyApprovedItem.id)!;
  assert.ok(stillApprovedLegacy.approved?.kind === "artifact_revision" && stillApprovedLegacy.approved.revisionId === oldApprovedSub.artifact.revisionId);
  const upgradedLegacySub = legacyGroupAfter.items.find(
    i => i.role === "subtitle" && i.draft?.kind === "artifact_revision" && i.draft.artifactId === oldUnapprovedSub.artifact.artifactId,
  )!;
  assert.ok(upgradedLegacySub && upgradedLegacySub.approved === null);
  const boundLegacyVoice = legacyGroupAfter.items.find(i => i.role === "voice")!;
  assert.ok(boundLegacyVoice && boundLegacyVoice.required === false && boundLegacyVoice.approved === null);
  const legacyRevs = loadWorkRevisions(service, ownerId, legacyAfter);
  const upgradedSubRev = legacyRevs[`${upgradedLegacySub.draft!.kind === "artifact_revision" ? upgradedLegacySub.draft!.artifactId : ""}:${upgradedLegacySub.draft!.kind === "artifact_revision" ? upgradedLegacySub.draft!.revisionId : ""}`]!;
  assert.equal(upgradedSubRev.revisionNumber, 2);
  assert.equal(upgradedSubRev.baseRevisionId, oldUnapprovedSub.artifact.revisionId);
  assert.ok(upgradedSubRev.requestId !== null);
  const legacyPair = findCoSourcedTtsPair({
    work: legacyAfter,
    currentGroup: legacyGroupAfter,
    currentItem: boundLegacyVoice,
    revisions: legacyRevs,
    viewingOld: false,
    hearingPrevious: false,
  });
  assert.equal(legacyPair.kind, "paired", JSON.stringify(legacyPair));
  if (legacyPair.kind !== "paired") return;
  assert.equal(legacyPair.sameGroup, true);
  assert.equal(legacyPair.bothApproved, false);
  // 老音频修订记录未受改写
  assert.equal(getRevisionRow(db, "legacy-audio-1", legacyAudioRev.id)?.creation_binding_json, null);
});
