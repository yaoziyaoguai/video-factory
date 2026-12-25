import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { emptyReferences, insertMessage, insertQueuedRequest } from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import {
  CHEST_BADGE_ZONE_MIN_VISIBLE_RATIO,
  CHEST_SUBTITLE_OVERLAP_BOTTOM_RATIO,
  classifyPortraitReferenceMatch,
  inspectShotCandidates,
  probeSingleFrontalFaceGeometry,
} from "../src/server/agent/director/shot-selection.js";
import { upsertWorkDirectorMemory } from "../src/server/agent/director/work-memory.js";
import { defaultSkillsRoot } from "../src/server/agent/offline.js";
import { buildAgentTools, BusinessTools } from "../src/server/agent/pi-tools.js";
import { newAgentId } from "../src/server/agent/util.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const exec = promisify(execFile);

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);

async function runFfmpeg(args: string[]): Promise<void> {
  await exec("ffmpeg", ["-nostdin", "-y", "-v", "error", ...args]);
}

test("S29 WP-B [P1-3 1/3]: probeSingleFrontalFaceGeometry 支持 --reference-image 扩展字段解析、旧脚本参数优雅降级与 AbortError 透传", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s29-wpb-probe-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  // 1) 新版探针脚本：接收 --reference-image 并返回完整扩展字段
  const refImgPath = path.join(dir, "ref-portrait.png");
  await writeFile(refImgPath, TINY_PNG);
  const stubNew = path.join(dir, "stub-new.py");
  await writeFile(stubNew, [
    "import json, sys",
    "args = sys.argv[1:]",
    "assert '--probe-framing-ms' in args and '--target-video' in args and '--threads' in args",
    "assert '--reference-image' in args",
    "ref_idx = args.index('--reference-image')",
    `assert args[ref_idx + 1] == ${JSON.stringify(refImgPath)}`,
    "print(json.dumps({",
    "  'probe_framing': True,",
    "  'has_single_frontal_face': True,",
    "  'iod': 82.0,",
    "  'mouth_y': 470.0,",
    "  'frame_height': 1080.0,",
    "  'frame_width': 1920.0,",
    "  'eye_mid_x': 960.0,",
    "  'eye_mid_y': 360.0,",
    "  'chest_badge_bottom_ratio': 0.84,",
    "  'ref_match_checked': True,",
    "  'ref_upper_face_ncc': 0.862,",
    "  'ref_upper_face_chroma_dist': 4.2,",
    "  'ref_chest_ncc': 0.791,",
    "  'ref_chest_chroma_l1': 11.4,",
    "  'ref_badge_zone_ncc': 0.742,",
    "  'ref_badge_zone_chroma_l1': 13.8,",
    "  'ref_badge_zone_visible_ratio': 0.89,",
    "  'reason_code': 'OK'",
    "}))",
  ].join("\n"));

  const newRes = await probeSingleFrontalFaceGeometry({
    filePath: path.join(dir, "cand.mp4"),
    timeMs: 2400,
    width: 1920,
    height: 1080,
    referenceImagePath: refImgPath,
    pythonPath: "python3",
    scriptPath: stubNew,
  });
  assert.deepEqual(newRes, {
    iod: 82,
    mouthY: 470,
    frameHeight: 1080,
    frameWidth: 1920,
    eyeMidX: 960,
    eyeMidY: 360,
    chestBadgeBottomRatio: 0.84,
    refMatchChecked: true,
    refUpperFaceNcc: 0.862,
    refUpperFaceChromaDist: 4.2,
    refChestNcc: 0.791,
    refChestChromaL1: 11.4,
    refBadgeZoneNcc: 0.742,
    refBadgeZoneChromaL1: 13.8,
    refBadgeZoneVisibleRatio: 0.89,
  });

  // 2) 旧版探针脚本：不认识 --reference-image 时报 argparse unrecognized arguments，必须自动无参回退且返回兼容旧字段
  const callLog = path.join(dir, "legacy-calls.txt");
  const stubLegacy = path.join(dir, "stub-legacy.py");
  await writeFile(stubLegacy, [
    "import argparse, json, sys",
    `with open(${JSON.stringify(callLog)}, 'a', encoding='utf-8') as f: f.write(' '.join(sys.argv[1:]) + '\\n')`,
    "ap = argparse.ArgumentParser()",
    "ap.add_argument('--probe-framing-ms', type=float, required=True)",
    "ap.add_argument('--target-video', required=True)",
    "ap.add_argument('--threads', type=int, default=2)",
    "args = ap.parse_args()",
    "print(json.dumps({'probe_framing': True, 'has_single_frontal_face': True, 'iod': 74.0, 'mouth_y': 450.0, 'frame_height': 1080.0}))",
  ].join("\n"));

  const legacyRes = await probeSingleFrontalFaceGeometry({
    filePath: path.join(dir, "cand.mp4"),
    timeMs: 1500,
    width: 1920,
    height: 1080,
    referenceImagePath: refImgPath,
    pythonPath: "python3",
    scriptPath: stubLegacy,
  });
  assert.deepEqual(legacyRes, { iod: 74, mouthY: 450, frameHeight: 1080 });
  const recordedCalls = (await readFile(callLog, "utf8")).trim().split(/\r?\n/);
  assert.equal(recordedCalls.length, 2, "遇到旧脚本 unrecognized arguments 时必须先带参尝试再无参回退");
  assert.match(recordedCalls[0]!, /--reference-image/);
  assert.equal(recordedCalls[1]!.includes("--reference-image"), false);

  // 3) AbortSignal 取消时严禁吞掉 AbortError
  const ac = new AbortController();
  ac.abort(new Error("cancelled"));
  await assert.rejects(
    () => probeSingleFrontalFaceGeometry({
      filePath: path.join(dir, "cand.mp4"),
      timeMs: 1000,
      width: 1920,
      height: 1080,
      referenceImagePath: refImgPath,
      signal: ac.signal,
      pythonPath: "python3",
      scriptPath: stubNew,
    }),
    (err: unknown) => err instanceof Error && err.name === "AbortError",
  );
});

test("S29 WP-B [P1-3 2/3]: classifyPortraitReferenceMatch 准确分级且不编造未实测评分", () => {
  assert.equal(classifyPortraitReferenceMatch(null), null);
  assert.equal(
    classifyPortraitReferenceMatch({ iod: 70, mouthY: 460, frameHeight: 1080 }),
    null,
    "未返回 refMatchChecked=true 时严禁编造参考评分",
  );
  assert.equal(
    classifyPortraitReferenceMatch({ iod: 70, mouthY: 460, frameHeight: 1080, refMatchChecked: false, refUpperFaceNcc: 0.9 }),
    null,
  );

  // 低风险双匹配
  assert.deepEqual(
    classifyPortraitReferenceMatch({
      iod: 72,
      mouthY: 460,
      frameHeight: 1080,
      refMatchChecked: true,
      refUpperFaceNcc: 0.8544,
      refChestNcc: 0.7812,
      refChestChromaL1: 12.345,
    }),
    {
      faceStructNcc: 0.854,
      chestNcc: 0.781,
      chestChromaL1: 12.35,
      identityDriftRisk: "low",
      chestBadgeMismatchRisk: "low",
    },
  );

  // 高跨人漂移（faceStructNcc < 0.55）+ 高胸区工牌差异
  assert.deepEqual(
    classifyPortraitReferenceMatch({
      iod: 75,
      mouthY: 470,
      frameHeight: 1080,
      refMatchChecked: true,
      refUpperFaceNcc: 0.343,
      refChestNcc: 0.31,
      refChestChromaL1: 43.2,
    }),
    {
      faceStructNcc: 0.343,
      chestNcc: 0.31,
      chestChromaL1: 43.2,
      identityDriftRisk: "high",
      chestBadgeMismatchRisk: "high",
    },
  );

  // 中等风险边界
  assert.deepEqual(
    classifyPortraitReferenceMatch({
      iod: 72,
      mouthY: 460,
      frameHeight: 1080,
      refMatchChecked: true,
      refUpperFaceNcc: 0.64,
      refChestNcc: 0.58,
      refChestChromaL1: 25.0,
    }),
    {
      faceStructNcc: 0.64,
      chestNcc: 0.58,
      chestChromaL1: 25,
      identityDriftRisk: "medium",
      chestBadgeMismatchRisk: "medium",
    },
  );

  // [P1-1] 上胸领口高相似，但工牌子区明显不匹配 -> 必须判 high，严禁因衣领一致误评 low
  assert.deepEqual(
    classifyPortraitReferenceMatch({
      iod: 76,
      mouthY: 460,
      frameHeight: 1080,
      refMatchChecked: true,
      refUpperFaceNcc: 0.88,
      refChestNcc: 0.905,
      refChestChromaL1: 13.3,
      refBadgeZoneNcc: 0.41,
      refBadgeZoneChromaL1: 41.2,
      refBadgeZoneVisibleRatio: 0.88,
    }),
    {
      faceStructNcc: 0.88,
      chestNcc: 0.905,
      chestChromaL1: 13.3,
      badgeZoneNcc: 0.41,
      badgeZoneChromaL1: 41.2,
      badgeZoneVisibleRatio: 0.88,
      identityDriftRisk: "low",
      chestBadgeMismatchRisk: "high",
    },
  );

  // [P1-1] 工牌区仅中等相似（< 0.65）-> 绝不评为 low
  assert.equal(
    classifyPortraitReferenceMatch({
      iod: 76,
      mouthY: 460,
      frameHeight: 1080,
      refMatchChecked: true,
      refUpperFaceNcc: 0.86,
      refChestNcc: 0.89,
      refChestChromaL1: 11.0,
      refBadgeZoneNcc: 0.59,
      refBadgeZoneChromaL1: 18.0,
      refBadgeZoneVisibleRatio: 0.85,
    })?.chestBadgeMismatchRisk,
    "medium",
  );

  // [P1-1] 工牌区近底边裁切（refBadgeZoneVisibleRatio < 0.55）-> 标出 badgeZoneClipped 且绝不评为 low
  assert.deepEqual(
    classifyPortraitReferenceMatch({
      iod: 108,
      mouthY: 560,
      frameHeight: 1080,
      refMatchChecked: true,
      refUpperFaceNcc: 0.84,
      refChestNcc: 0.82,
      refChestChromaL1: 14.0,
      refBadgeZoneNcc: 0.78,
      refBadgeZoneChromaL1: 15.0,
      refBadgeZoneVisibleRatio: 0.42,
    }),
    {
      faceStructNcc: 0.84,
      chestNcc: 0.82,
      chestChromaL1: 14,
      badgeZoneNcc: 0.78,
      badgeZoneChromaL1: 15,
      badgeZoneVisibleRatio: 0.42,
      badgeZoneClipped: true,
      identityDriftRisk: "low",
      chestBadgeMismatchRisk: "medium",
    },
  );

  // [P1-1] 脸型、上胸与工牌区三项均高相似且工牌完整可见 -> low
  assert.deepEqual(
    classifyPortraitReferenceMatch({
      iod: 74,
      mouthY: 450,
      frameHeight: 1080,
      refMatchChecked: true,
      refUpperFaceNcc: 0.87,
      refChestNcc: 0.84,
      refChestChromaL1: 11.2,
      refBadgeZoneNcc: 0.81,
      refBadgeZoneChromaL1: 12.6,
      refBadgeZoneVisibleRatio: 0.92,
    }),
    {
      faceStructNcc: 0.87,
      chestNcc: 0.84,
      chestChromaL1: 11.2,
      badgeZoneNcc: 0.81,
      badgeZoneChromaL1: 12.6,
      badgeZoneVisibleRatio: 0.92,
      identityDriftRisk: "low",
      chestBadgeMismatchRisk: "low",
    },
  );
});

test("S29 WP-B [P1-3 3/3]: inspect_shot_candidates 自动/显式传入参考图、输出参考一致性排序提示与近景压牌预警，并兼容工具 Schema 与技能指引", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s29-wpb-shot-ref-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const now = "2026-12-26T00:10:00.000Z";
  const ownerId = "owner";
  const convId = runtime.service.createConversation(ownerId, { commandId: "cmd-s29-ref", title: "参考形象一致度测试" }).conversation.id;
  const scope = { ownerId, conversationId: convId };
  const work = createWork(db, now, scope, "人像选镜作品");
  const reqId = newAgentId("req");
  const msgId = newAgentId("msg");
  const text = "帮我核对这些人物镜头与参考图一致性后选镜剪辑。";
  insertMessage(db, now, {
    ...scope, id: msgId, requestId: reqId, text, role: "user", kind: "chat", state: "completed",
    target: null, references: emptyReferences(), createdSeq: 1, mediaOutboundPolicy: "allow_bound_model",
  });
  insertQueuedRequest(db, now, {
    ...scope, id: reqId, messageId: msgId, text, commandId: "cmd-s29-req", target: null, skillId: null,
    queueSeq: 1, modelId: "offline", mediaOutboundPolicy: "allow_bound_model",
  });
  db.prepare("UPDATE requests SET state='running' WHERE id=?").run(reqId);

  // 种下会话级唯一上传参考人像图（work_id IS NULL，验证自动拾取）
  const refBlob = blobs.persist(ownerId, convId, TINY_PNG, "image/png", null);
  const refArtId = newAgentId("art");
  db.prepare(`INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_number, created_seq, created_at, updated_at)
    VALUES (?, ?, ?, 'portrait-ref.png', 'image', NULL, 0, 1, ?, ?)`).run(refArtId, convId, ownerId, now, now);
  const refArt = getArtifactRow(db, ownerId, refArtId)!;
  insertRevision(db, now, refArt, null, {
    title: "portrait-ref.png", kind: "image", content: { format: "media", mimeType: "image/png", blobId: refBlob.id, durationMs: null },
  }, null, "user_upload");
  const expectedRefPath = blobs.filePath(refBlob.digest);

  // 生成 3 条不同颜色特征的合成视频候选
  const seedVideo = async (label: string, colorHex: string, seqNo: number) => {
    const mp4 = path.join(dir, `${label}.mp4`);
    await runFfmpeg([
      "-f", "lavfi",
      "-i", `color=c=${colorHex}:s=320x180:r=24:d=2.0,drawbox=x=110:y=30:w=100:h=110:color=0xf1c27d:t=fill`,
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
      mp4,
    ]);
    const bytes = await readFile(mp4);
    const blob = blobs.persist(ownerId, convId, bytes, "video/mp4", 2000);
    const artId = newAgentId("art");
    db.prepare(`INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_number, created_seq, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'video', ?, 0, ?, ?, ?)`).run(artId, convId, ownerId, `${label}.mp4`, work.id, seqNo, now, now);
    const art = getArtifactRow(db, ownerId, artId)!;
    const rev = insertRevision(db, now, art, null, {
      title: `${label}.mp4`, kind: "video", content: { format: "media", mimeType: "video/mp4", blobId: blob.id, durationMs: 2000 },
    }, null, "user_upload");
    return {
      ref: { kind: "artifact_revision" as const, artifactId: artId, revisionId: rev.id, digest: rev.digest },
      blobPath: blobs.filePath(blob.digest),
    };
  };

  const candBest = await seedVideo("cand-match", "0x1e293b", 2);
  const candDrift = await seedVideo("cand-drift", "0x334155", 3);
  const candCloseOverlap = await seedVideo("cand-close", "0x0f172a", 4);

  const observedRefPaths: Array<string | undefined> = [];
  const mockProbe = async (args: { filePath: string; referenceImagePath?: string }) => {
    observedRefPaths.push(args.referenceImagePath);
    if (args.filePath === candBest.blobPath) {
      return {
        iod: 68,
        mouthY: 450,
        frameHeight: 1080,
        chestBadgeBottomRatio: 0.68,
        refMatchChecked: true,
        refUpperFaceNcc: 0.87,
        refChestNcc: 0.81,
        refChestChromaL1: 9.8,
      };
    }
    if (args.filePath === candDrift.blobPath) {
      return {
        iod: 72,
        mouthY: 465,
        frameHeight: 1080,
        chestBadgeBottomRatio: 0.70,
        refMatchChecked: true,
        refUpperFaceNcc: 0.343,
        refChestNcc: 0.32,
        refChestChromaL1: 44.5,
      };
    }
    if (args.filePath === candCloseOverlap.blobPath) {
      return {
        iod: 132,
        mouthY: 660,
        frameHeight: 1080,
        chestBadgeBottomRatio: 0.86,
        refMatchChecked: true,
        refUpperFaceNcc: 0.76,
        refChestNcc: 0.39,
        refChestChromaL1: 41.2,
      };
    }
    return null;
  };

  const ctx = {
    actorId: ownerId,
    conversationId: convId,
    requestId: reqId,
    actionSourceMessageId: msgId,
    executionEpoch: 1,
    toolCallId: "tc-s29-auto-ref",
    target: null,
    pendingShotReceipts: [],
  } as unknown as RequestContext & { pendingShotReceipts: [] };

  // (A) 不显式传 referenceArtifactId/referenceInputs：应自动拾取当前会话唯一上传参考图
  const autoRes = await inspectShotCandidates(
    db,
    blobs,
    now,
    ctx,
    {
      workId: work.id,
      candidates: [candBest.ref, candDrift.ref, candCloseOverlap.ref],
      includeVisualFrames: false,
      includeDialogue: false,
    },
    { userText: text, probePortraitGeometry: mockProbe },
  );
  assert.deepEqual(
    observedRefPaths,
    [expectedRefPath, expectedRefPath, expectedRefPath],
    "会话存在唯一上传参考人像图时必须自动传入 --reference-image",
  );

  const [c1, c2, c3] = autoRes.result.candidates;
  assert.ok(c1 && c2 && c3);
  assert.deepEqual(c1.referenceMatch, {
    faceStructNcc: 0.87,
    chestNcc: 0.81,
    chestChromaL1: 9.8,
    identityDriftRisk: "low",
    chestBadgeMismatchRisk: "low",
  });
  assert.equal(c1.chestSubtitleOverlapRisk, false);
  assert.equal(c1.warnings, undefined);

  assert.equal(c2.referenceMatch?.identityDriftRisk, "high");
  assert.equal(c2.referenceMatch?.chestBadgeMismatchRisk, "high");
  assert.equal(c2.chestSubtitleOverlapRisk, false);
  assert.ok(c2.preliminaryFlags.includes("identity_drift_high"));
  assert.ok(c2.preliminaryFlags.includes("chest_badge_mismatch_high"));
  assert.ok(c2.warnings?.some(w => /跨人漂移/.test(w)));

  assert.equal(c3.referenceMatch?.identityDriftRisk, "low");
  assert.equal(c3.referenceMatch?.chestBadgeMismatchRisk, "high");
  assert.equal(c3.chestSubtitleOverlapRisk, true);
  assert.ok(c3.preliminaryFlags.includes("chest_subtitle_overlap_risk"));
  assert.ok(c3.warnings?.some(w => /底部字幕/.test(w) && w.includes(CHEST_SUBTITLE_OVERLAP_BOTTOM_RATIO.toFixed(2))));

  assert.equal(autoRes.result.referenceRankingHints?.bestMatchedCandidateKey, "C1");
  assert.deepEqual(autoRes.result.referenceRankingHints?.rankedCandidateKeys, ["C1", "C3", "C2"]);
  assert.match(autoRes.result.referenceRankingHints?.summary ?? "", /C1.*脸型与胸前标识\/服饰较贴合/);
  assert.ok((autoRes.result.warnings?.length ?? 0) >= 3, "批次 warnings 应汇总跨人漂移、胸区差异与压字幕风险");

  // (B) 显式传 referenceArtifactId：必须写入 baseline.references 并传入同一参考图路径
  observedRefPaths.length = 0;
  const explicitRes = await inspectShotCandidates(
    db,
    blobs,
    now,
    ctx,
    {
      workId: work.id,
      candidates: [candBest.ref],
      referenceArtifactId: refArtId,
      includeVisualFrames: false,
      includeDialogue: false,
    },
    { userText: text, probePortraitGeometry: mockProbe },
  );
  assert.equal(explicitRes.result.references.length, 1);
  assert.equal(explicitRes.result.references[0]!.artifactId, refArtId);
  assert.deepEqual(observedRefPaths, [expectedRefPath]);

  // (C) pi-tools Schema 与 SKILL.md 契约兼容校验
  const tools = new BusinessTools(db, () => now, () => ({ providers: [], models: [] }) as never, undefined, blobs, undefined, runtime.production);
  const defs = buildAgentTools({ current: null }, tools, { blobs });
  const inspectTool = defs.find(d => d.name === "inspect_shot_candidates");
  assert.ok(inspectTool, "必须暴露 inspect_shot_candidates 工具");
  const validated = validateToolArguments(inspectTool as never, {
    type: "toolCall",
    id: "tc-schema-ref",
    name: "inspect_shot_candidates",
    arguments: { workId: work.id, referenceArtifactId: refArtId },
  }) as { workId: string; referenceArtifactId?: string };
  assert.equal(validated.referenceArtifactId, refArtId);

  const skillMd = await readFile(path.join(defaultSkillsRoot, "multi-source-director/SKILL.md"), "utf8");
  assert.match(skillMd, /referenceMatch/);
  assert.match(skillMd, /chestSubtitleOverlapRisk/);
  assert.match(skillMd, /identityDriftRisk="high"/);
});

test("S29 WP-B Audit [P1-1]: 长镜头尾段多点采样捕获推近压字幕/裁牌帧，并收紧工牌差异时的排名提示措辞", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s29-wpb-tail-zoom-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const now = "2026-12-26T01:20:00.000Z";
  const ownerId = "owner";
  const convId = runtime.service.createConversation(ownerId, { commandId: "cmd-s29-zoom", title: "尾段推近压牌测试" }).conversation.id;
  const scope = { ownerId, conversationId: convId };
  const work = createWork(db, now, scope, "推近压牌核验作品");
  const reqId = newAgentId("req");
  const msgId = newAgentId("msg");
  const text = "核对候选人物与参考图一致性并筛掉尾段压字幕镜头。";
  insertMessage(db, now, {
    ...scope, id: msgId, requestId: reqId, text, role: "user", kind: "chat", state: "completed",
    target: null, references: emptyReferences(), createdSeq: 1, mediaOutboundPolicy: "allow_bound_model",
  });
  insertQueuedRequest(db, now, {
    ...scope, id: reqId, messageId: msgId, text, commandId: "cmd-s29-zoom-req", target: null, skillId: null,
    queueSeq: 1, modelId: "offline", mediaOutboundPolicy: "allow_bound_model",
  });
  db.prepare("UPDATE requests SET state='running' WHERE id=?").run(reqId);

  const refBlob = blobs.persist(ownerId, convId, TINY_PNG, "image/png", null);
  const refArtId = newAgentId("art");
  db.prepare(`INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_number, created_seq, created_at, updated_at)
    VALUES (?, ?, ?, 'ref.png', 'image', NULL, 0, 1, ?, ?)`).run(refArtId, convId, ownerId, now, now);
  const refArt = getArtifactRow(db, ownerId, refArtId)!;
  insertRevision(db, now, refArt, null, {
    title: "ref.png", kind: "image", content: { format: "media", mimeType: "image/png", blobId: refBlob.id, durationMs: null },
  }, null, "user_upload");

  const mp4 = path.join(dir, "zoom-in-4s.mp4");
  await runFfmpeg([
    "-f", "lavfi",
    "-i", "color=c=0x1e293b:s=320x180:r=24:d=4.0,drawbox=x=110:y=30:w=100:h=110:color=0xf1c27d:t=fill",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    mp4,
  ]);
  const bytes = await readFile(mp4);
  const blob = blobs.persist(ownerId, convId, bytes, "video/mp4", 4000);
  const artId = newAgentId("art");
  db.prepare(`INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_number, created_seq, created_at, updated_at)
    VALUES (?, ?, ?, 'zoom-in-4s.mp4', 'video', ?, 0, 2, ?, ?)`).run(artId, convId, ownerId, work.id, now, now);
  const art = getArtifactRow(db, ownerId, artId)!;
  const rev = insertRevision(db, now, art, null, {
    title: "zoom-in-4s.mp4", kind: "video", content: { format: "media", mimeType: "video/mp4", blobId: blob.id, durationMs: 4000 },
  }, null, "user_upload");

  const probedTimesMs: number[] = [];
  const ctx = {
    actorId: ownerId,
    conversationId: convId,
    requestId: reqId,
    actionSourceMessageId: msgId,
    executionEpoch: 1,
    toolCallId: "tc-s29-zoom",
    target: null,
    pendingShotReceipts: [],
  } as unknown as RequestContext & { pendingShotReceipts: [] };

  const res = await inspectShotCandidates(
    db,
    blobs,
    now,
    ctx,
    {
      workId: work.id,
      candidates: [{ kind: "artifact_revision", artifactId: artId, revisionId: rev.id, digest: rev.digest }],
      includeVisualFrames: false,
      includeDialogue: false,
    },
    {
      userText: text,
      probePortraitGeometry: async ({ timeMs }) => {
        probedTimesMs.push(timeMs);
        // 片头代表帧：中景安全、脸型与衣领相近但挂绳工牌存在差异（模拟错版证件照工牌）
        if (timeMs < 2500) {
          return {
            iod: 78,
            mouthY: 460,
            frameHeight: 1080,
            chestBadgeBottomRatio: 0.74,
            refMatchChecked: true,
            refUpperFaceNcc: 0.85,
            refChestNcc: 0.88,
            refChestChromaL1: 12.5,
            refBadgeZoneNcc: 0.56,
            refBadgeZoneChromaL1: 27.4,
            refBadgeZoneVisibleRatio: 0.88,
          };
        }
        // 尾段代表帧（约 85% = 3400ms）：镜头推近至胸牌压字幕且底边裁切
        return {
          iod: 114,
          mouthY: 590,
          frameHeight: 1080,
          chestBadgeBottomRatio: 0.94,
          refMatchChecked: true,
          refUpperFaceNcc: 0.83,
          refChestNcc: 0.80,
          refChestChromaL1: 16.0,
          refBadgeZoneNcc: 0.51,
          refBadgeZoneChromaL1: 31.0,
          refBadgeZoneVisibleRatio: 0.41,
        };
      },
    },
  );

  assert.equal(probedTimesMs.length, 2, `>=2500ms 候选必须探测片头与尾段两次，实际: ${JSON.stringify(probedTimesMs)}`);
  assert.ok(probedTimesMs[1]! >= 3200 && probedTimesMs[1]! < 4000, `尾段采样时刻应落在约 85%（~3400ms）处，实际: ${probedTimesMs[1]}`);

  const c1 = res.result.candidates[0]!;
  assert.equal(c1.chestSubtitleOverlapRisk, true, "尾段推近导致 max(chestBadgeBottomRatio)>=0.80 且 min(refBadgeZoneVisibleRatio)<0.55 时必须触发 chestSubtitleOverlapRisk");
  assert.equal(c1.referenceMatch?.identityDriftRisk, "low");
  assert.equal(c1.referenceMatch?.chestBadgeMismatchRisk, "medium");
  assert.equal(c1.referenceMatch?.badgeZoneClipped, true);
  assert.equal(c1.referenceMatch?.badgeZoneVisibleRatio, 0.41);
  assert.ok(c1.preliminaryFlags.includes("chest_subtitle_overlap_risk"));
  assert.ok(c1.warnings?.some(w => w.includes(CHEST_BADGE_ZONE_MIN_VISIBLE_RATIO.toFixed(2)) && w.includes("0.94")));

  const summary = res.result.referenceRankingHints?.summary ?? "";
  assert.match(summary, /脸型较贴合，但胸前服饰\/工牌存在差异（须用 1280px 高清帧复核）/);
  assert.equal(summary.includes("脸型与胸前标识/服饰较贴合"), false, "胸牌存在差异时严禁输出贴合胸前标识的误导措辞");
});

test("S29 WP-B Audit [P2-4]: primaryReferenceImagePath 严守 evaluateAssetOutboundAccess.visualAllowed 门禁，拦截受限参考图特征外泄", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s29-wpb-ref-gate-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const now = "2026-12-26T01:25:00.000Z";
  const ownerId = "owner";
  const convId = runtime.service.createConversation(ownerId, { commandId: "cmd-s29-gate", title: "参考图出站门禁测试" }).conversation.id;
  const scope = { ownerId, conversationId: convId };
  const work = createWork(db, now, scope, "参考图权限门禁作品");
  const reqId = newAgentId("req");
  const msgId = newAgentId("msg");
  const text = "帮我核验候选人像视频。";
  insertMessage(db, now, {
    ...scope, id: msgId, requestId: reqId, text, role: "user", kind: "chat", state: "completed",
    target: null, references: emptyReferences(), createdSeq: 1, mediaOutboundPolicy: "allow_bound_model",
  });
  insertQueuedRequest(db, now, {
    ...scope, id: reqId, messageId: msgId, text, commandId: "cmd-s29-gate-req", target: null, skillId: null,
    queueSeq: 1, modelId: "offline", mediaOutboundPolicy: "allow_bound_model",
  });
  db.prepare("UPDATE requests SET state='running' WHERE id=?").run(reqId);

  // 种下跨会话导入但未经当轮 UI 选择器勾选的受限参考图（origin_kind = 'library_import'）
  const libRefBlob = blobs.persist(ownerId, convId, TINY_PNG, "image/png", null);
  const libRefArtId = newAgentId("art");
  db.prepare(`INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_number, created_seq, created_at, updated_at)
    VALUES (?, ?, ?, 'imported-ref.png', 'image', ?, 0, 1, ?, ?)`).run(libRefArtId, convId, ownerId, work.id, now, now);
  const libRefArt = getArtifactRow(db, ownerId, libRefArtId)!;
  const libRefRev = insertRevision(db, now, libRefArt, null, {
    title: "imported-ref.png", kind: "image", content: { format: "media", mimeType: "image/png", blobId: libRefBlob.id, durationMs: null },
  }, null, "library_import");

  // 正常用户上传的视频候选（allowCandVisual = true）
  const mp4 = path.join(dir, "cand-upload.mp4");
  await runFfmpeg([
    "-f", "lavfi",
    "-i", "color=c=0x1e293b:s=320x180:r=24:d=2.0,drawbox=x=110:y=30:w=100:h=110:color=0xf1c27d:t=fill",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    mp4,
  ]);
  const bytes = await readFile(mp4);
  const candBlob = blobs.persist(ownerId, convId, bytes, "video/mp4", 2000);
  const candArtId = newAgentId("art");
  db.prepare(`INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_number, created_seq, created_at, updated_at)
    VALUES (?, ?, ?, 'cand-upload.mp4', 'video', ?, 0, 2, ?, ?)`).run(candArtId, convId, ownerId, work.id, now, now);
  const candArt = getArtifactRow(db, ownerId, candArtId)!;
  const candRev = insertRevision(db, now, candArt, null, {
    title: "cand-upload.mp4", kind: "video", content: { format: "media", mimeType: "video/mp4", blobId: candBlob.id, durationMs: 2000 },
  }, null, "user_upload");
  const candRef = { kind: "artifact_revision" as const, artifactId: candArtId, revisionId: candRev.id, digest: candRev.digest };

  const observedRefPaths: Array<string | undefined> = [];
  const probeSpy = async (args: { referenceImagePath?: string }) => {
    observedRefPaths.push(args.referenceImagePath);
    if (args.referenceImagePath) {
      return {
        iod: 74,
        mouthY: 450,
        frameHeight: 1080,
        chestBadgeBottomRatio: 0.72,
        refMatchChecked: true,
        refUpperFaceNcc: 0.88,
        refChestNcc: 0.85,
        refChestChromaL1: 10.0,
      };
    }
    return { iod: 74, mouthY: 450, frameHeight: 1080, chestBadgeBottomRatio: 0.72 };
  };

  const ctx = {
    actorId: ownerId,
    conversationId: convId,
    requestId: reqId,
    actionSourceMessageId: msgId,
    executionEpoch: 1,
    toolCallId: "tc-s29-ref-gate",
    target: null,
    pendingShotReceipts: [],
  } as unknown as RequestContext & { pendingShotReceipts: [] };

  // (A) 显式 referenceArtifactId 指向未勾选的跨会话 library_import 参考图 -> 拦截，不绑定 referenceImagePath、不输出 referenceMatch
  const explicitBlocked = await inspectShotCandidates(
    db, blobs, now, ctx,
    { workId: work.id, candidates: [candRef], referenceArtifactId: libRefArtId, includeVisualFrames: false, includeDialogue: false },
    { userText: text, probePortraitGeometry: probeSpy },
  );
  assert.deepEqual(observedRefPaths, [undefined], "受限 library_import 参考图不得传入 --reference-image");
  assert.equal(explicitBlocked.result.candidates[0]!.referenceMatch, undefined, "受限参考图被拦截时不得产出或外泄 referenceMatch 特征");
  assert.equal(explicitBlocked.result.referenceRankingHints, undefined);
  assert.ok(explicitBlocked.result.unverifiableGaps.some(g => g.includes("cross_session_library_import_unconfirmed")));

  // (B) 角色记忆 preferredBaselineRef 指向同一未勾选 library_import 参考图 -> 同样拦截
  upsertWorkDirectorMemory(db, now, scope, {
    workId: work.id,
    characters: [{
      name: "主讲人",
      wardrobe: "浅蓝衬衫",
      referenceArtifactId: libRefArtId,
      referenceRevisionId: libRefRev.id,
    }],
  });
  observedRefPaths.length = 0;
  const baselineBlocked = await inspectShotCandidates(
    db, blobs, now, ctx,
    { workId: work.id, candidates: [candRef], includeVisualFrames: false, includeDialogue: false },
    { userText: text, probePortraitGeometry: probeSpy },
  );
  assert.deepEqual(observedRefPaths, [undefined], "preferredBaselineRef 指向受限 library_import 时同样不得传入 --reference-image");
  assert.equal(baselineBlocked.result.candidates[0]!.referenceMatch, undefined);
  assert.equal(baselineBlocked.result.referenceRankingHints, undefined);

  // (C) 当轮 UI 选择器勾选确认该 library_import 后 -> visualAllowed 放行，正常绑定并完成参考比对
  db.prepare(`UPDATE messages SET library_selections_json = ?, references_json = ? WHERE id = ?`).run(
    JSON.stringify([{ artifactId: libRefArtId, revisionId: libRefRev.id }]),
    JSON.stringify({ artifacts: [{ artifactId: libRefArtId, revisionId: libRefRev.id }] }),
    msgId,
  );
  observedRefPaths.length = 0;
  const confirmedRes = await inspectShotCandidates(
    db, blobs, now, ctx,
    { workId: work.id, candidates: [candRef], includeVisualFrames: false, includeDialogue: false },
    { userText: text, probePortraitGeometry: probeSpy },
  );
  assert.deepEqual(observedRefPaths, [blobs.filePath(libRefBlob.digest)], "经当轮 UI 勾选确认的 library_import 参考图应放行比对");
  assert.equal(confirmedRes.result.candidates[0]!.referenceMatch?.identityDriftRisk, "low");

  // (D) local_only 策略下即使存在唯一用户上传参考图（uploadedImages[0]），也不得触发探测或外泄参考特征
  const localConvId = runtime.service.createConversation(ownerId, { commandId: "cmd-s29-local-gate", title: "local_only 参考门禁" }).conversation.id;
  const localScope = { ownerId, conversationId: localConvId };
  const localWork = createWork(db, now, localScope, "local_only 作品");
  const localReqId = newAgentId("req");
  const localMsgId = newAgentId("msg");
  insertMessage(db, now, {
    ...localScope, id: localMsgId, requestId: localReqId, text, role: "user", kind: "chat", state: "completed",
    target: null, references: emptyReferences(), createdSeq: 1, mediaOutboundPolicy: "local_only",
  });
  insertQueuedRequest(db, now, {
    ...localScope, id: localReqId, messageId: localMsgId, text, commandId: "cmd-s29-local-req", target: null, skillId: null,
    queueSeq: 1, modelId: "offline", mediaOutboundPolicy: "local_only",
  });
  db.prepare("UPDATE requests SET state='running' WHERE id=?").run(localReqId);

  const upRefBlob = blobs.persist(ownerId, localConvId, TINY_PNG, "image/png", null);
  const upRefArtId = newAgentId("art");
  db.prepare(`INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_number, created_seq, created_at, updated_at)
    VALUES (?, ?, ?, 'up-ref.png', 'image', NULL, 0, 1, ?, ?)`).run(upRefArtId, localConvId, ownerId, now, now);
  insertRevision(db, now, getArtifactRow(db, ownerId, upRefArtId)!, null, {
    title: "up-ref.png", kind: "image", content: { format: "media", mimeType: "image/png", blobId: upRefBlob.id, durationMs: null },
  }, null, "user_upload");

  const localCandBlob = blobs.persist(ownerId, localConvId, bytes, "video/mp4", 2000);
  const localCandArtId = newAgentId("art");
  db.prepare(`INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_number, created_seq, created_at, updated_at)
    VALUES (?, ?, ?, 'local-cand.mp4', 'video', ?, 0, 2, ?, ?)`).run(localCandArtId, localConvId, ownerId, localWork.id, now, now);
  const localCandRev = insertRevision(db, now, getArtifactRow(db, ownerId, localCandArtId)!, null, {
    title: "local-cand.mp4", kind: "video", content: { format: "media", mimeType: "video/mp4", blobId: localCandBlob.id, durationMs: 2000 },
  }, null, "user_upload");

  observedRefPaths.length = 0;
  const localRes = await inspectShotCandidates(
    db, blobs, now,
    {
      actorId: ownerId,
      conversationId: localConvId,
      requestId: localReqId,
      actionSourceMessageId: localMsgId,
      executionEpoch: 1,
      toolCallId: "tc-s29-local-only",
      target: null,
      pendingShotReceipts: [],
    } as unknown as RequestContext & { pendingShotReceipts: [] },
    {
      workId: localWork.id,
      candidates: [{ kind: "artifact_revision", artifactId: localCandArtId, revisionId: localCandRev.id, digest: localCandRev.digest }],
      includeVisualFrames: false,
      includeDialogue: false,
    },
    { userText: text, probePortraitGeometry: probeSpy },
  );
  assert.equal(observedRefPaths.length, 0, "local_only 策略下不得执行参考图特征探测");
  assert.equal(localRes.result.candidates[0]!.referenceMatch, undefined);
  assert.equal(localRes.result.referenceRankingHints, undefined);
});
