import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { validateToolArguments, type Tool } from "@earendil-works/pi-ai";
import { getArtifactRow, insertRevision, type RenderFileProbe } from "../src/server/agent/artifact-store.js";
import {
  emptyReferences,
  insertConversation,
  insertMessage,
  insertQueuedRequest,
  nextQueueSeq,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import { createWork, parseCreationState, writeWorkState, type WorkRow } from "../src/server/agent/creative-work.js";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { AgentToolError } from "../src/server/agent/errors.js";
import {
  buildAgentTools,
  BusinessTools,
  formatUnchangedIncompleteReadRun,
} from "../src/server/agent/pi-tools.js";
import {
  assertDelegatedSubtitleNotOmittedForDataCards,
  verifyRenderScopeAndMediaRefs,
} from "../src/server/agent/render-precheck.js";
import {
  prepareEditVideoArguments,
  prepareRenderProjectArguments,
} from "../src/server/agent/render-project-args.js";
import { registerSubtitle } from "../src/server/agent/subtitle-service.js";
import { canonicalJson, digestOf } from "../src/server/agent/util.js";
import { buildLocalRuntime, LOCAL_CATALOG } from "./helpers/native-render.js";
import type { PiBusinessTools, RequestContext } from "../src/shared/agent/ports.js";
import type {
  MediaContent,
  Run,
  SubtitleReceipt,
  ToolCreateSubtitles,
  ToolRenderProject,
} from "../src/shared/agent/generated/contracts.js";

const runExec = promisify(execFile);

const NOW = "2026-12-23T08:00:00.000Z";
const OWNER_ID = "owner-s25-p4-a1";
const CONV_ID = "conv-s25-p4-a1";
const asJsonArgs = (value: unknown) => value as Record<string, never>;

function makeDigest(seed: string): string {
  return digestOf({ seed });
}

function makeInputRef(index: number, withDigest = true): Record<string, unknown> {
  return {
    kind: "artifact_revision",
    artifactId: `art_${index}`,
    revisionId: `rev_${index}`,
    ...(withDigest ? { digest: makeDigest(`art_${index}:rev_${index}`) } : {}),
  };
}

function makeCreateTarget() {
  return {
    group: { mode: "create" as const, key: "grp_draft", title: "精剪初稿", nextIntent: null },
    item: { mode: "create" as const, key: "item_v1", label: "横屏带字幕草稿", role: "video" as const, required: true },
  };
}

function getToolPair() {
  const defs = buildAgentTools({ current: null }, Object.create(BusinessTools.prototype) as BusinessTools);
  const renderTool = defs.find(d => d.name === "render_project")!;
  const editTool = defs.find(d => d.name === "edit_video")!;
  const createSubtitlesTool = defs.find(d => d.name === "create_subtitles")!;
  return { renderTool, editTool, createSubtitlesTool };
}

function validateWithTool(tool: ReturnType<typeof getToolPair>["renderTool"], rawArgs: unknown): unknown {
  const prepared = tool.prepareArguments ? tool.prepareArguments(rawArgs) : rawArgs;
  return validateToolArguments(
    { name: tool.name, description: tool.description, parameters: tool.parameters } as Tool,
    { type: "toolCall", id: "tc-p4", name: tool.name, arguments: asJsonArgs(prepared) },
  );
}

describe("S25-P4-A1: prepareRenderProjectArguments 样板派生与 RevisionRef 规范化", () => {
  test("正例：缺省 inputSources/reviewInputs/scope/operationId/outputSlot/format/segmentIds 与 RevisionRef 位置传 InputRef 均正确规范化并通过 Schema", () => {
    const { renderTool } = getToolPair();
    assert.equal(renderTool.prepareArguments, prepareRenderProjectArguments);

    const vidRef = makeInputRef(1);
    const narRef = makeInputRef(2);
    const subMainRef = makeInputRef(3);
    const subAltRef = makeInputRef(4, false); // digest 可选
    const lipIdRef = makeInputRef(5);
    const patchImgRef = makeInputRef(6);

    // 1) 真实 ToolRenderProject 完整 Schema 校验：缺省 7 项纯结构样板 + 根 target 移回 + subtitles/lipSync 传 artifact_revision InputRef
    const minimalArgs = {
      workId: "work_p4_1",
      title: "  星辰智造 1 分钟品牌成片  ",
      purpose: "draft",
      target: makeCreateTarget(),
      operations: [
        {
          inputs: [vidRef, narRef],
          parameters: {
            assembly: "mixed_concat",
            width: 1920,
            height: 1080,
            fps: 24,
            segments: [
              { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0 },
              { kind: "video", inputSlot: 0, startMs: 4000, durationMs: 4000, originalGain: 0 },
            ],
            narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
            subtitles: {
              track: subMainRef,
              mode: "burn_in",
              otherTracks: [subAltRef],
            },
            lipSync: {
              enabled: true,
              speakerName: "品牌讲解员",
              identityReference: lipIdRef,
            },
          },
        },
      ],
    };

    const validated = validateWithTool(renderTool, minimalArgs) as ToolRenderProject;
    assert.deepEqual(validated.inputSources, [vidRef, narRef]);
    assert.deepEqual(validated.reviewInputs, []);
    assert.equal(validated.scope, "星辰智造 1 分钟品牌成片");
    assert.equal(validated.operations[0]!.operationId, "op_render_1");
    assert.equal(validated.operations[0]!.outputSlot, "video");
    assert.deepEqual(validated.operations[0]!.target, makeCreateTarget());

    const params = validated.operations[0]!.parameters;
    assert.equal(params.assembly, "mixed_concat");
    assert.equal(params.format, "mp4");
    assert.deepEqual(params.segmentIds, ["seg_1", "seg_2"]);
    assert.deepEqual(params.subtitles?.track, { artifactId: "art_3", revisionId: "rev_3" });
    assert.deepEqual(params.subtitles?.otherTracks, [{ artifactId: "art_4", revisionId: "rev_4" }]);
    assert.deepEqual(params.lipSync, {
      enabled: true,
      speakerName: "品牌讲解员",
      identityReference: { artifactId: "art_5", revisionId: "rev_5" },
    });

    // 2) visualPatches[].image 传入精确 InputRef 时规范化为 { artifactId, revisionId }（不删除字段、不重命名）
    const withPatchImage = {
      workId: "work_p4_1",
      title: "贴片引用规范化",
      scope: "贴片引用规范化",
      purpose: "draft",
      inputSources: [vidRef],
      reviewInputs: [],
      operations: [
        {
          operationId: "op_1",
          outputSlot: "video",
          inputs: [vidRef],
          target: makeCreateTarget(),
          parameters: {
            assembly: "mixed_concat",
            format: "mp4",
            width: 1280,
            height: 720,
            fps: 24,
            segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000 }],
            segmentIds: ["seg_1"],
            visualPatches: [
              {
                kind: "image_patch",
                startMs: 0,
                endMs: 2000,
                keyframes: [{ timeMs: 0, x: 0.4, y: 0.4, width: 0.1, height: 0.1 }],
                image: patchImgRef,
              },
            ],
          },
        },
      ],
    };
    const preparedPatch = prepareRenderProjectArguments(withPatchImage) as {
      operations: Array<{ parameters: { visualPatches: Array<{ image: unknown }> } }>;
    };
    assert.deepEqual(preparedPatch.operations[0]!.parameters.visualPatches[0]!.image, {
      artifactId: "art_6",
      revisionId: "rev_6",
    });
  });

  test("反例 fail-closed：未知键、kind=blob、非 draft、多操作、缺 target、非数组 inputSources/reviewInputs 均原样退回并被 Schema 拒绝", () => {
    const { renderTool } = getToolPair();
    const vidRef = makeInputRef(1);
    const validBase = () => ({
      workId: "work_p4_neg",
      title: "反例测试",
      scope: "反例测试",
      purpose: "draft",
      inputSources: [vidRef],
      reviewInputs: [],
      operations: [
        {
          operationId: "op_render_1",
          outputSlot: "video",
          inputs: [vidRef],
          target: makeCreateTarget(),
          parameters: {
            assembly: "mixed_concat",
            format: "mp4",
            width: 1280,
            height: 720,
            fps: 24,
            segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000 }],
            segmentIds: ["seg_1"],
          },
        },
      ],
    });

    // 1) InputRef 含未知键 -> 绝不改写，Schema 拒绝
    const subExtraKey = validBase();
    (subExtraKey.operations[0]!.parameters as Record<string, unknown>).subtitles = {
      track: { ...makeInputRef(3), extra: "bad" },
      mode: "burn_in",
    };
    assert.equal(prepareRenderProjectArguments(subExtraKey), subExtraKey);
    assert.throws(() => validateWithTool(renderTool, subExtraKey));

    const lipExtraKey = validBase();
    (lipExtraKey.operations[0]!.parameters as Record<string, unknown>).lipSync = {
      enabled: true,
      identityReference: { ...makeInputRef(5), unexpected: true },
    };
    assert.equal(prepareRenderProjectArguments(lipExtraKey), lipExtraKey);
    assert.throws(() => validateWithTool(renderTool, lipExtraKey));

    // 2) kind: "blob" -> 绝不转换，Schema 拒绝
    const subBlob = validBase();
    (subBlob.operations[0]!.parameters as Record<string, unknown>).subtitles = {
      track: { kind: "blob", blobId: "blob_1", digest: makeDigest("blob_1") },
      mode: "burn_in",
    };
    assert.equal(prepareRenderProjectArguments(subBlob), subBlob);
    assert.throws(() => validateWithTool(renderTool, subBlob));

    // 3) 顶层未知键 -> 不删除，Schema 拒绝
    const topUnknown = {
      workId: "work_p4_neg",
      title: "未知键",
      purpose: "draft",
      unknownTopKey: 123,
      operations: [
        {
          inputs: [vidRef],
          target: makeCreateTarget(),
          parameters: {
            assembly: "mixed_concat",
            width: 1280,
            height: 720,
            fps: 24,
            segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000 }],
          },
        },
      ],
    };
    assert.throws(() => validateWithTool(renderTool, topUnknown));

    // 4) 非 draft（purpose: "production"）-> 不补样板字段，Schema 拒绝
    const prodArgs = {
      workId: "work_p4_neg",
      title: "正式出片",
      purpose: "production",
      operations: [
        {
          inputs: [vidRef],
          target: makeCreateTarget(),
          parameters: {
            assembly: "mixed_concat",
            width: 1280,
            height: 720,
            fps: 24,
            segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000 }],
          },
        },
      ],
    };
    assert.equal(prepareRenderProjectArguments(prodArgs), prodArgs);
    assert.throws(() => validateWithTool(renderTool, prodArgs));

    // 5) 多操作 -> 不补样板字段，Schema 拒绝
    const multiOp = {
      workId: "work_p4_neg",
      title: "多操作",
      purpose: "draft",
      operations: [validBase().operations[0]!, { ...validBase().operations[0]!, operationId: "op_2" }],
    };
    assert.equal(prepareRenderProjectArguments(multiOp), multiOp);
    assert.throws(() => validateWithTool(renderTool, multiOp));

    // 6) 显式非数组 inputSources / reviewInputs -> 原样保留，Schema 拒绝
    const badInputSources = { ...validBase(), inputSources: "not-an-array" };
    assert.equal(prepareRenderProjectArguments(badInputSources), badInputSources);
    assert.throws(() => validateWithTool(renderTool, badInputSources));

    const badReviewInputs = { ...validBase(), reviewInputs: { broken: true } };
    assert.equal(prepareRenderProjectArguments(badReviewInputs), badReviewInputs);
    assert.throws(() => validateWithTool(renderTool, badReviewInputs));

    // 7) 缺 target -> 绝不猜测，Schema 拒绝
    const missingTarget = {
      workId: "work_p4_neg",
      title: "缺目标",
      purpose: "draft",
      operations: [
        {
          inputs: [vidRef],
          parameters: {
            assembly: "mixed_concat",
            width: 1280,
            height: 720,
            fps: 24,
            segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000 }],
          },
        },
      ],
    };
    assert.equal(prepareRenderProjectArguments(missingTarget), missingTarget);
    assert.throws(() => validateWithTool(renderTool, missingTarget));
  });
});

describe("S25-P4-A1: prepareEditVideoArguments 精确 InputRef->RevisionRef 规范化与 fail-closed", () => {
  test("正例：direct 与 patch 中所有 RevisionRef 槽位传精确 artifact_revision InputRef 均可规范化并通过 Schema", () => {
    const { editTool } = getToolPair();
    assert.equal(typeof editTool.prepareArguments, "function");

    // 1) action: "direct"
    const directRaw = {
      action: "direct",
      workId: "work_edit_1",
      clips: [
        { source: makeInputRef(1), startMs: 0, endMs: 4000 },
        { source: makeInputRef(2, false), startMs: 1000, endMs: 5000 },
      ],
      music: makeInputRef(3),
      subtitles: {
        track: makeInputRef(4),
        mode: "burn_in",
        otherTracks: [makeInputRef(5, false)],
      },
      visualPatches: [
        {
          kind: "image_patch",
          startMs: 0,
          endMs: 2000,
          keyframes: [{ timeMs: 0, x: 0.3, y: 0.3, width: 0.12, height: 0.12 }],
          source: makeInputRef(6),
        },
      ],
    };
    assert.deepEqual(editTool.prepareArguments!(directRaw), prepareEditVideoArguments(directRaw));
    const directValid = validateWithTool(editTool, directRaw) as {
      clips: Array<{ source: unknown }>;
      music: unknown;
      subtitles: { track: unknown; otherTracks: unknown[] };
      visualPatches: Array<{ source: unknown }>;
    };
    assert.deepEqual(directValid.clips[0]!.source, { artifactId: "art_1", revisionId: "rev_1" });
    assert.deepEqual(directValid.clips[1]!.source, { artifactId: "art_2", revisionId: "rev_2" });
    assert.deepEqual(directValid.music, { artifactId: "art_3", revisionId: "rev_3" });
    assert.deepEqual(directValid.subtitles.track, { artifactId: "art_4", revisionId: "rev_4" });
    assert.deepEqual(directValid.subtitles.otherTracks, [{ artifactId: "art_5", revisionId: "rev_5" }]);
    assert.deepEqual(directValid.visualPatches[0]!.source, { artifactId: "art_6", revisionId: "rev_6" });

    // 2) action: "patch"（覆盖 sourceVideo / pictureReplacements[].source / music.source / subtitles / visualPatches[].source）
    const patchRaw = {
      action: "patch",
      workId: "work_edit_1",
      sourceVideo: makeInputRef(10),
      pictureReplacements: [
        { startMs: 0, endMs: 3000, source: makeInputRef(11), preserveOriginalAudio: true },
      ],
      music: {
        source: makeInputRef(12),
        gain: 0.2,
      },
      subtitles: {
        track: makeInputRef(13),
        mode: "soft",
        otherTracks: [makeInputRef(14)],
      },
      visualPatches: [
        {
          kind: "image_patch",
          startMs: 0,
          endMs: 1500,
          keyframes: [{ timeMs: 0, x: 0.2, y: 0.2, width: 0.1, height: 0.1 }],
          source: makeInputRef(15),
        },
      ],
    };
    const patchValid = validateWithTool(editTool, patchRaw) as {
      sourceVideo: unknown;
      pictureReplacements: Array<{ source: unknown }>;
      music: { source: unknown; gain: number };
      subtitles: { track: unknown; otherTracks: unknown[] };
      visualPatches: Array<{ source: unknown }>;
    };
    assert.deepEqual(patchValid.sourceVideo, { artifactId: "art_10", revisionId: "rev_10" });
    assert.deepEqual(patchValid.pictureReplacements[0]!.source, { artifactId: "art_11", revisionId: "rev_11" });
    assert.deepEqual(patchValid.music.source, { artifactId: "art_12", revisionId: "rev_12" });
    assert.deepEqual(patchValid.subtitles.track, { artifactId: "art_13", revisionId: "rev_13" });
    assert.deepEqual(patchValid.subtitles.otherTracks, [{ artifactId: "art_14", revisionId: "rev_14" }]);
    assert.deepEqual(patchValid.visualPatches[0]!.source, { artifactId: "art_15", revisionId: "rev_15" });

    // 3) 兼顾 visualPatches[].image 字段传入精确 InputRef 规范化（不改键名，仍受 Schema 约束）
    const patchWithImageKey = {
      action: "patch",
      runId: "run_1",
      baseRevisionId: "rev_base",
      visualPatches: [
        {
          kind: "image_patch",
          startMs: 0,
          endMs: 1000,
          keyframes: [{ timeMs: 0, x: 0.1, y: 0.1, width: 0.1, height: 0.1 }],
          image: makeInputRef(16),
        },
      ],
    };
    const preparedImageKey = prepareEditVideoArguments(patchWithImageKey) as {
      visualPatches: Array<{ image: unknown }>;
    };
    assert.deepEqual(preparedImageKey.visualPatches[0]!.image, { artifactId: "art_16", revisionId: "rev_16" });
  });

  test("组合规范化：真实 edit_video.prepareArguments 同时完成 InputRef 归一与同作品冗余 workId 消去，异作品/双来源/未知键仍 fail-closed", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "s25-p4-patch-target-"));
    const db = openAgentDatabase(dir);
    t.after(async () => {
      db.close();
      await rm(dir, { recursive: true, force: true });
    });

    insertConversation(db, NOW, { id: CONV_ID, ownerId: OWNER_ID, title: "patch target 归一", piSessionId: "pi-p4-pt", createdSeq: 1 });
    const workA = createWork(db, NOW, { ownerId: OWNER_ID, conversationId: CONV_ID }, "作品A");
    const workB = createWork(db, NOW, { ownerId: OWNER_ID, conversationId: CONV_ID }, "作品B");
    db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
      .run("snap-a", "{}", digestOf({ snap: "a" }), NOW);
    db.prepare(`INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,title,state,revision,created_seq,created_at,updated_at)
      VALUES(?,?,?,?,?,'底稿','succeeded',1,1,?,?)`)
      .run("run-a", OWNER_ID, CONV_ID, workA.id, "snap-a", NOW, NOW);

    const holder = {
      current: {
        actorId: OWNER_ID,
        conversationId: CONV_ID,
        requestId: "req-pt",
        executionEpoch: 1,
        target: null,
        actionSourceMessageId: "msg-pt",
      },
    };
    const tools = new BusinessTools(db, () => NOW, LOCAL_CATALOG);
    const editTool = buildAgentTools(holder, tools).find(tool => tool.name === "edit_video")!;

    // 1) 正例：已核实同作品 runId+baseRevisionId 附带冗余 workId + InputRef -> 组合归一并通过 Schema
    const sameWorkValid = validateWithTool(editTool, {
      action: "patch",
      runId: "run-a",
      baseRevisionId: "rev-a",
      workId: workA.id,
      pictureReplacements: [{ shotIndex: 1, source: makeInputRef(21) }],
    }) as { runId: string; baseRevisionId: string; workId?: string; pictureReplacements: Array<{ source: unknown }> };
    assert.equal(sameWorkValid.runId, "run-a");
    assert.equal(sameWorkValid.baseRevisionId, "rev-a");
    assert.equal("workId" in sameWorkValid, false);
    assert.deepEqual(sameWorkValid.pictureReplacements[0]!.source, { artifactId: "art_21", revisionId: "rev_21" });

    // 2) 反例：异作品 workId 绝不消去，Schema 严格拒绝
    assert.throws(() => validateWithTool(editTool, {
      action: "patch",
      runId: "run-a",
      baseRevisionId: "rev-a",
      workId: workB.id,
      pictureReplacements: [{ shotIndex: 1, source: makeInputRef(22) }],
    }));

    // 3) 反例：双来源（runId + sourceVideo）绝不消去，Schema 严格拒绝
    assert.throws(() => validateWithTool(editTool, {
      action: "patch",
      runId: "run-a",
      baseRevisionId: "rev-a",
      workId: workA.id,
      sourceVideo: makeInputRef(23),
      pictureReplacements: [{ startMs: 0, endMs: 1000, source: makeInputRef(24) }],
    }));

    // 4) 反例：顶层未知键绝不放行，Schema 严格拒绝
    assert.throws(() => validateWithTool(editTool, {
      action: "patch",
      runId: "run-a",
      baseRevisionId: "rev-a",
      workId: workA.id,
      unexpectedRootFlag: true,
      pictureReplacements: [{ shotIndex: 1, source: makeInputRef(25) }],
    }));
  });

  test("反例 fail-closed：未知键、kind=blob、非法 digest 均不改写并被 Schema 拒绝；干净 RevisionRef 保持原引用", () => {
    const { editTool } = getToolPair();

    const cleanPatch = {
      action: "patch",
      workId: "work_edit_1",
      sourceVideo: { artifactId: "art_1", revisionId: "rev_1" },
    };
    assert.equal(prepareEditVideoArguments(cleanPatch), cleanPatch);

    // 1) InputRef 带多余未知键
    const refExtraKey = {
      action: "patch",
      workId: "work_edit_1",
      sourceVideo: { ...makeInputRef(1), extra: "forbidden" },
    };
    assert.equal(prepareEditVideoArguments(refExtraKey), refExtraKey);
    assert.throws(() => validateWithTool(editTool, refExtraKey));

    // 2) kind: "blob"
    const blobSource = {
      action: "direct",
      workId: "work_edit_1",
      clips: [{ source: { kind: "blob", blobId: "blob_1", digest: makeDigest("blob_1") }, startMs: 0, endMs: 2000 }],
    };
    assert.equal(prepareEditVideoArguments(blobSource), blobSource);
    assert.throws(() => validateWithTool(editTool, blobSource));

    // 3) 顶层未知键绝不被删除
    const topExtra = {
      action: "patch",
      workId: "work_edit_1",
      sourceVideo: makeInputRef(1),
      unexpectedRootFlag: true,
    };
    assert.throws(() => validateWithTool(editTool, topExtra));

    // 4) digest 非字符串
    const badDigestType = {
      action: "patch",
      workId: "work_edit_1",
      music: { source: { kind: "artifact_revision", artifactId: "art_1", revisionId: "rev_1", digest: 42 } },
    };
    assert.equal(prepareEditVideoArguments(badDigestType), badDigestType);
    assert.throws(() => validateWithTool(editTool, badDigestType));
  });
});

function seedMediaArtifact(
  db: AgentDatabase,
  opts: { workId: string | null; artId: string; revId: string; kind: "video" | "audio"; blobId: string; durationMs: number; mimeType: string },
) {
  const content = {
    format: "media",
    blobId: opts.blobId,
    mimeType: opts.mimeType,
    durationMs: opts.durationMs,
  };
  const digest = digestOf(content);
  db.prepare(
    `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(opts.artId, CONV_ID, OWNER_ID, opts.artId, opts.kind, opts.workId, opts.revId, 1, nextSeq(db, "artifacts", CONV_ID), NOW, NOW);
  db.prepare(
    `INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,created_at,origin_kind)
     VALUES(?,?,1,NULL,?,?,?,'user_upload')`,
  ).run(opts.revId, opts.artId, digest, canonicalJson(content), NOW);
  return { kind: "artifact_revision" as const, artifactId: opts.artId, revisionId: opts.revId, digest };
}

function seedSubtitleTrack(
  db: AgentDatabase,
  opts: {
    workId: string;
    narArtId: string;
    narRevId: string;
    narBlobId: string;
    subArtId: string;
    subRevId: string;
    approved: boolean;
    manualEdited: boolean;
    extraDraftSubRevId?: string;
  },
) {
  const groupId = `grp_sub_${opts.workId}`;
  const itemId = `item_sub_${opts.workId}`;
  const subBinding = { workId: opts.workId, groupId, itemId };
  const subContent = {
    format: "subtitles",
    source: { kind: "artifact_revision", artifactId: opts.narArtId, revisionId: opts.narRevId, blobId: opts.narBlobId },
    stylePreset: "clean_white",
    cues: [{ id: "c1", startMs: 0, endMs: 3000, text: "透明工厂一分钟品牌介绍" }],
  };
  const subDigest = digestOf(subContent);
  const headRevNumber = opts.manualEdited ? 2 : 1;
  db.prepare(
    `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,'script',?,?,?,?,?,?)`,
  ).run(opts.subArtId, CONV_ID, OWNER_ID, "同步字幕", opts.workId, opts.subRevId, headRevNumber, nextSeq(db, "artifacts", CONV_ID), NOW, NOW);

  let baseRevId: string | null = null;
  if (opts.manualEdited) {
    baseRevId = `${opts.subRevId}-base`;
    db.prepare(
      `INSERT INTO artifact_revisions(id,artifact_id,revision_number,request_id,digest,content_json,creation_binding_json,origin_kind,created_at)
       VALUES(?,?,1,'req-create-sub',?,?,?,'delivered',?)`,
    ).run(baseRevId, opts.subArtId, digestOf({ ...subContent, v: 1 }), canonicalJson(subContent), canonicalJson(subBinding), NOW);
  }
  db.prepare(
    `INSERT INTO artifact_revisions(id,artifact_id,revision_number,base_revision_id,request_id,digest,content_json,creation_binding_json,origin_kind,created_at)
     VALUES(?,?,?,?,?,?,?,?,'delivered',?)`,
  ).run(
    opts.subRevId,
    opts.subArtId,
    headRevNumber,
    baseRevId,
    opts.manualEdited ? null : "req-create-sub",
    subDigest,
    canonicalJson(subContent),
    canonicalJson(subBinding),
    NOW,
  );

  if (opts.extraDraftSubRevId) {
    db.prepare(
      `INSERT INTO artifact_revisions(id,artifact_id,revision_number,request_id,digest,content_json,creation_binding_json,origin_kind,created_at)
       VALUES(?,?,9,'req-other-sub',?,?,?,'delivered',?)`,
    ).run(opts.extraDraftSubRevId, opts.subArtId, digestOf({ ...subContent, extra: true }), canonicalJson(subContent), canonicalJson(subBinding), NOW);
  }

  const work = db.prepare("SELECT * FROM works WHERE id = ?").get(opts.workId) as WorkRow;
  const state = parseCreationState(work);
  const subSource = { kind: "artifact_revision" as const, artifactId: opts.subArtId, revisionId: opts.subRevId, digest: subDigest };
  state.groups.push({
    id: groupId,
    title: "同步字幕",
    revision: 1,
    nextIntent: null,
    items: [
      {
        id: itemId,
        label: "中文字幕",
        role: "subtitle",
        required: true,
        draft: subSource,
        approved: opts.approved ? subSource : null,
        confirmationId: opts.approved ? `conf-${opts.workId}` : null,
        approvedAt: opts.approved ? NOW : null,
      },
    ],
  });
  writeWorkState(db, NOW, work, state);
  if (opts.approved) {
    db.prepare(
      `INSERT INTO work_review_confirmations(id, owner_id, conversation_id, subject_scope, work_id, group_id, item_id, action, subject_json, source_kind, source_id, created_at)
       VALUES (?, ?, ?, 'work_item', ?, ?, ?, 'approve', ?, 'user_message', 'msg-approve', ?)`,
    ).run(`conf-${opts.workId}`, OWNER_ID, CONV_ID, opts.workId, groupId, itemId, canonicalJson(subSource), NOW);
  }
}

describe("S25-P4-A1: 带字幕初剪草稿闭环、工具提示词与 SKILL.md 规范", () => {
  test("assertDelegatedSubtitleNotOmittedForDataCards：委托带字幕漏绑待审草稿给精确指引，绑定直通不伪造审批，已认可/手改保护不退化", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-s25-p4-sub-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const db = openAgentDatabase(dir);
    t.after(() => db.close());

    insertConversation(db, NOW, { id: CONV_ID, ownerId: OWNER_ID, title: "字幕闭环", createdSeq: 1, piSessionId: "s1" });
    const vidRef = seedMediaArtifact(db, {
      workId: null, artId: "art-vid-p4", revId: "rev-vid-p4", kind: "video", blobId: "blob-vid-p4", durationMs: 6000, mimeType: "video/mp4",
    });

    const workPending = createWork(db, NOW, { ownerId: OWNER_ID, conversationId: CONV_ID }, "待审草稿作品");
    const narPending = seedMediaArtifact(db, {
      workId: workPending.id, artId: "art-nar-pending", revId: "rev-nar-pending", kind: "audio", blobId: "blob-nar-pending", durationMs: 4000, mimeType: "audio/mpeg",
    });
    seedSubtitleTrack(db, {
      workId: workPending.id, narArtId: narPending.artifactId, narRevId: narPending.revisionId, narBlobId: "blob-nar-pending",
      subArtId: "art-sub-pending", subRevId: "rev-sub-pending", approved: false, manualEdited: false,
    });

    const workNone = createWork(db, NOW, { ownerId: OWNER_ID, conversationId: CONV_ID }, "尚未生成字幕作品");
    const narNone = seedMediaArtifact(db, {
      workId: workNone.id, artId: "art-nar-none", revId: "rev-nar-none", kind: "audio", blobId: "blob-nar-none", durationMs: 4000, mimeType: "audio/mpeg",
    });

    const workApproved = createWork(db, NOW, { ownerId: OWNER_ID, conversationId: CONV_ID }, "已认可字幕作品");
    const narApproved = seedMediaArtifact(db, {
      workId: workApproved.id, artId: "art-nar-app", revId: "rev-nar-app", kind: "audio", blobId: "blob-nar-app", durationMs: 4000, mimeType: "audio/mpeg",
    });
    seedSubtitleTrack(db, {
      workId: workApproved.id, narArtId: narApproved.artifactId, narRevId: narApproved.revisionId, narBlobId: "blob-nar-app",
      subArtId: "art-sub-app", subRevId: "rev-sub-app", approved: true, manualEdited: false, extraDraftSubRevId: "rev-sub-app-draft",
    });

    const workManual = createWork(db, NOW, { ownerId: OWNER_ID, conversationId: CONV_ID }, "手改字幕作品");
    const narManual = seedMediaArtifact(db, {
      workId: workManual.id, artId: "art-nar-man", revId: "rev-nar-man", kind: "audio", blobId: "blob-nar-man", durationMs: 4000, mimeType: "audio/mpeg",
    });
    seedSubtitleTrack(db, {
      workId: workManual.id, narArtId: narManual.artifactId, narRevId: narManual.revisionId, narBlobId: "blob-nar-man",
      subArtId: "art-sub-man", subRevId: "rev-sub-man", approved: false, manualEdited: true, extraDraftSubRevId: "rev-sub-man-other",
    });

    const makeProbes = (narBlobId: string) => new Map<string, RenderFileProbe>([
      ["blob-vid-p4", { ok: true, kind: "video", durationMs: 6000, videoDurationMs: 6000, width: 1280, height: 720, hasAudio: true }],
      [narBlobId, { ok: true, kind: "audio", durationMs: 4000 }],
    ]);

    const makeProject = (
      workId: string,
      narRef: ReturnType<typeof seedMediaArtifact>,
      subtitles?: { track: { artifactId: string; revisionId: string }; mode: "burn_in" },
      purpose: "draft" | "production" = "draft",
    ): ToolRenderProject => ({
      workId,
      title: "带字幕初剪",
      scope: "带字幕初剪",
      purpose,
      inputSources: [vidRef, narRef],
      reviewInputs: [],
      operations: [
        {
          operationId: "op_render_1",
          outputSlot: "video",
          inputs: [vidRef, narRef],
          target: makeCreateTarget(),
          parameters: {
            assembly: "mixed_concat",
            format: "mp4",
            width: 1280,
            height: 720,
            fps: 24,
            segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0 }],
            segmentIds: ["seg_1"],
            narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
            ...(subtitles ? { subtitles } : {}),
          },
        },
      ],
    });

    // 1) 委托整片带字幕 + 已有未手改待审草稿但漏绑 -> 抛 INVALID_INPUT 并给精确 { track, mode: "burn_in" } 指引
    const omittedPending = makeProject(workPending.id, narPending);
    const idxPending = verifyRenderScopeAndMediaRefs(db, { ownerId: OWNER_ID, conversationId: CONV_ID }, omittedPending);
    assert.throws(
      () => assertDelegatedSubtitleNotOmittedForDataCards(db, omittedPending, makeProbes("blob-nar-pending"), idxPending, {
        ownerId: OWNER_ID,
        conversationId: CONV_ID,
        delegatedFullFilm: true,
        requiresSubtitles: true,
        userTexts: ["整片交给你直接剪好并渲染，加上同步中文字幕。"],
      }),
      (err: unknown) =>
        err instanceof AgentToolError
        && err.code === "INVALID_INPUT"
        && err.message.includes('artifactId: "art-sub-pending"')
        && err.message.includes('revisionId: "rev-sub-pending"')
        && err.message.includes('mode: "burn_in"')
        && err.message.includes("绝不伪造审批"),
    );

    // 2) 续剪白名单未包含该待审修订时，不误导越权绑定
    assert.doesNotThrow(() =>
      assertDelegatedSubtitleNotOmittedForDataCards(db, omittedPending, makeProbes("blob-nar-pending"), idxPending, {
        ownerId: OWNER_ID,
        conversationId: CONV_ID,
        delegatedFullFilm: true,
        requiresSubtitles: true,
        userTexts: [],
        allowedSubtitleRevisionIds: new Set(["other-rev"]),
      }),
    );

    // 3) 绑定该待审草稿后直接放行，且数据库绝不伪造 approved 确认记录
    const boundPending = makeProject(workPending.id, narPending, {
      track: { artifactId: "art-sub-pending", revisionId: "rev-sub-pending" },
      mode: "burn_in",
    });
    const idxBound = verifyRenderScopeAndMediaRefs(db, { ownerId: OWNER_ID, conversationId: CONV_ID }, boundPending);
    assert.doesNotThrow(() =>
      assertDelegatedSubtitleNotOmittedForDataCards(db, boundPending, makeProbes("blob-nar-pending"), idxBound, {
        ownerId: OWNER_ID,
        conversationId: CONV_ID,
        delegatedFullFilm: true,
        requiresSubtitles: true,
        userTexts: ["整片交给你直接剪好并渲染，加上同步中文字幕。"],
      }),
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) FROM work_review_confirmations WHERE work_id = ?").pluck().get(workPending.id),
      0,
      "绑定待审字幕草稿绝不得伪造认可记录",
    );

    // 4) 尚未生成字幕（status === "none"）的普通委托回合漏调 create_subtitles -> 指引先调 create_subtitles 再绑定
    const omittedNone = makeProject(workNone.id, narNone);
    const idxNone = verifyRenderScopeAndMediaRefs(db, { ownerId: OWNER_ID, conversationId: CONV_ID }, omittedNone);
    assert.throws(
      () => assertDelegatedSubtitleNotOmittedForDataCards(db, omittedNone, makeProbes("blob-nar-none"), idxNone, {
        ownerId: OWNER_ID,
        conversationId: CONV_ID,
        delegatedFullFilm: true,
        requiresSubtitles: true,
        userTexts: ["整片交给你直接剪好并渲染，加上同步中文字幕。"],
      }),
      (err: unknown) =>
        err instanceof AgentToolError
        && err.code === "INVALID_INPUT"
        && err.message.includes("create_subtitles")
        && err.message.includes("parameters.subtitles"),
    );

    // 5) 已认可 / 手改字幕防覆盖与防丢弃硬保护保持不变
    const overwriteApproved = makeProject(workApproved.id, narApproved, {
      track: { artifactId: "art-sub-app", revisionId: "rev-sub-app-draft" },
      mode: "burn_in",
    });
    const idxApp = verifyRenderScopeAndMediaRefs(db, { ownerId: OWNER_ID, conversationId: CONV_ID }, overwriteApproved);
    assert.throws(
      () => assertDelegatedSubtitleNotOmittedForDataCards(db, overwriteApproved, makeProbes("blob-nar-app"), idxApp, {
        ownerId: OWNER_ID, conversationId: CONV_ID, delegatedFullFilm: true, requiresSubtitles: true, userTexts: [],
      }),
      (err: unknown) => err instanceof AgentToolError && err.code === "INVALID_INPUT" && err.message.includes("禁止静默覆盖"),
    );

    const overwriteManual = makeProject(workManual.id, narManual, {
      track: { artifactId: "art-sub-man", revisionId: "rev-sub-man-other" },
      mode: "burn_in",
    });
    const idxMan = verifyRenderScopeAndMediaRefs(db, { ownerId: OWNER_ID, conversationId: CONV_ID }, overwriteManual);
    assert.throws(
      () => assertDelegatedSubtitleNotOmittedForDataCards(db, overwriteManual, makeProbes("blob-nar-man"), idxMan, {
        ownerId: OWNER_ID, conversationId: CONV_ID, delegatedFullFilm: true, requiresSubtitles: true, userTexts: [],
      }),
      (err: unknown) => err instanceof AgentToolError && err.code === "INVALID_INPUT" && err.message.includes("用户手改字幕草稿"),
    );
  });

  test("create_subtitles nextStep 待审草稿直绑指引、render_project 描述与 SKILL.md 关键规则齐全", async () => {
    const holder = {
      current: {
        actorId: OWNER_ID, conversationId: CONV_ID, requestId: "req-1", executionEpoch: 1,
        target: null, actionSourceMessageId: "msg-1",
      },
    };
    const pendingReceipt: SubtitleReceipt = {
      artifact: { artifactId: "art-sub-p4", revisionId: "rev-sub-p4" },
      revisionNumber: 1,
      workId: "work-p4",
      cueCount: 18,
    };
    const tools = buildAgentTools(holder, {
      async createSubtitles() { return pendingReceipt; },
      inspectSubtitleDeliveryStatus() {
        return {
          artifactId: "art-sub-p4",
          revisionId: "rev-sub-p4",
          revisionNumber: 1,
          workId: "work-p4",
          cueCount: 18,
          alignment: "tts_word" as const,
          source: null,
          manualPreserved: false,
          currentRevisionId: "rev-sub-p4",
          currentRevisionNumber: 1,
          currentCueCount: 18,
          supersededByNewerDraft: false,
          reviewState: "pending_review" as const,
          approvedRevisionNumber: null,
          reviewNotice: null,
          otherPendingCount: 0,
        };
      },
    } as unknown as PiBusinessTools);

    const createSubTool = tools.find(t => t.name === "create_subtitles")!;
    const renderTool = tools.find(t => t.name === "render_project")!;

    assert.match(createSubTool.description, /明确委托整片剪辑渲染并要求加同步字幕/);
    assert.match(createSubTool.description, /parameters\.subtitles/);
    assert.match(createSubTool.description, /confirm_review/);

    assert.match(renderTool.description, /同源待审头版字幕草稿/);
    assert.match(renderTool.description, /禁止覆盖已有已认可\/手改字幕/);
    assert.match(renderTool.description, /lipSync/);
    assert.match(renderTool.description, /dataCards/);

    const args: ToolCreateSubtitles = {
      workId: "work-p4",
      source: { artifactId: "art-nar", revisionId: "rev-nar" },
      stylePreset: "clean_bottom",
    };
    const out = await createSubTool.execute("tc-sub", args, new AbortController().signal, undefined as never, undefined as never);
    const parsed = JSON.parse(out.content.flatMap(b => (b.type === "text" ? [b.text] : [])).join("")) as { nextStep?: string };
    assert.match(parsed.nextStep ?? "", /字幕 v1（共 18 条）已生成，当前待审/);
    assert.match(parsed.nextStep ?? "", /art-sub-p4/);
    assert.match(parsed.nextStep ?? "", /rev-sub-p4/);
    assert.match(parsed.nextStep ?? "", /render_project parameters\.subtitles/);
    assert.match(parsed.nextStep ?? "", /保留待审态/);

    const skillText = await readFile(path.resolve("skills/multi-source-director/SKILL.md"), "utf8");
    assert.match(skillText, /parameters\.lipSync.*identityReference/);
    assert.match(skillText, /finishing_qc\.lipSync/);
    assert.match(skillText, /parameters\.dataCards/);
    assert.match(skillText, /512px/);
    assert.match(skillText, /1280px/);
    assert.match(skillText, /sourceCrop.*trackRegion:\s*true|trackRegion:\s*true.*sourceCrop/s);
  });
});

describe("S25-P4-A1: formatUnchangedIncompleteReadRun 四类分支精确提示", () => {
  const sampleRun = {
    id: "run_local_p4",
    title: "星辰智造 1 分钟本地渲染",
    state: "running",
    revision: 2,
    operations: [
      { operationId: "op_render_1", state: "running" },
    ],
  } as unknown as Run;

  test("timeout / steer / lease_lost / 普通重复四分支文案与字段准确", () => {
    // 1) timeout：给出等待秒数，严禁宣称已完成与调用 bash sleep，说明当轮复查可继续 read_run，不给“本轮无需再查 read_run”
    const timeoutPayload = JSON.parse(
      formatUnchangedIncompleteReadRun(sampleRun, 2, { wokeBy: "timeout", waitedMs: 4100 }),
    ) as { unchangedInTurn: boolean; wakeReason?: string; waitedMs?: number; note: string };
    assert.equal(timeoutPayload.unchangedInTurn, true);
    assert.equal(timeoutPayload.wakeReason, "timeout");
    assert.equal(timeoutPayload.waitedMs, 4100);
    assert.match(timeoutPayload.note, /已事件等待 4s/);
    assert.match(timeoutPayload.note, /严禁宣称已完成或已交付/);
    assert.match(timeoutPayload.note, /严禁调用 bash sleep 空等/);
    assert.match(timeoutPayload.note, /可再调 read_run 继续受控事件等待/);
    assert.doesNotMatch(timeoutPayload.note, /本轮无需再查 read_run/);

    // 不足 0.5s 时至少显示 1s
    const shortTimeout = JSON.parse(
      formatUnchangedIncompleteReadRun(sampleRun, 2, { wokeBy: "timeout", waitedMs: 200 }),
    ) as { note: string };
    assert.match(shortTimeout.note, /已事件等待 1s/);

    // 2) steer：保留既有插话中断文案
    const steerPayload = JSON.parse(
      formatUnchangedIncompleteReadRun(sampleRun, 2, { wokeBy: "steer", waitedMs: 120 }),
    ) as { wakeReason?: string; note: string };
    assert.equal(steerPayload.wakeReason, "steer");
    assert.match(steerPayload.note, /同轮收到新的用户插话，已立即结束等待/);
    assert.match(steerPayload.note, /严禁宣称已完成或已交付/);

    // 3) lease_lost：保留既有租约过期文案
    const leasePayload = JSON.parse(
      formatUnchangedIncompleteReadRun(sampleRun, 2, { wokeBy: "lease_lost", waitedMs: 85 }),
    ) as { wakeReason?: string; note: string };
    assert.equal(leasePayload.wakeReason, "lease_lost");
    assert.match(leasePayload.note, /后台执行租约已释放或过期/);
    assert.match(leasePayload.note, /严禁宣称已完成或已交付/);

    // 4) 普通重复（无 waitInfo / ineligible）：保留原有非自建重复轮询提示且不附 wakeReason
    const plainPayload = JSON.parse(
      formatUnchangedIncompleteReadRun(sampleRun, 3),
    ) as { wakeReason?: string; waitedMs?: number; note: string };
    assert.equal(plainPayload.wakeReason, undefined);
    assert.equal(plainPayload.waitedMs, undefined);
    assert.match(plainPayload.note, /本轮无需再查 read_run/);
    assert.match(plainPayload.note, /严禁宣称已完成或已交付/);

    const ineligiblePayload = JSON.parse(
      formatUnchangedIncompleteReadRun(sampleRun, 3, { wokeBy: "ineligible", waitedMs: 0 }),
    ) as { wakeReason?: string; note: string };
    assert.equal(ineligiblePayload.wakeReason, undefined);
    assert.match(ineligiblePayload.note, /本轮无需再查 read_run/);
  });
});

describe("S25-P4-A2/A4: 真实 BusinessTools.createSubtitles + BusinessTools.renderProject 纯结构化因果自动绑定与兜底守卫端到端", () => {
  test("同请求 mixed_concat 漏传字幕无缝自动绑定、timed_narrated_concat 兜底拦回、跨新请求零误绑零误拦、自动续剪关联 run_id 无缝自动绑定", { timeout: 120_000 }, async (t: TestContext) => {
    const root = await mkdtemp(path.join(tmpdir(), "frame-s25-p4-a4-e2e-"));
    const runtime = await buildLocalRuntime(root);
    t.after(async () => {
      await runtime.close();
      await rm(root, { recursive: true, force: true });
    });

    const db = runtime.database;
    const blobs = runtime.production!.blobs;
    const production = runtime.production!;
    const owner = "owner-s25-p4-a4";
    let tick = 0;
    const clock = () => new Date(Date.UTC(2026, 11, 23, 5, 0, ++tick)).toISOString();
    const convId = runtime.service.createConversation(owner, {
      commandId: "cmd-conv-a4",
      title: "P4-A4 真实因果字幕自动绑定",
    }).conversation.id;
    const work = createWork(db, clock(), { ownerId: owner, conversationId: convId }, "星辰智造初剪作品");

    // 生成真实物理 MP4 与 MP3 素材并注册到当前作品（含真实 TTS 词界，离线零外部依赖）
    const vidPath = path.join(root, "clip.mp4");
    const narPath = path.join(root, "nar.mp3");
    await runExec("ffmpeg", [
      "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
      "-f", "lavfi", "-i", "color=c=#1e3a5f:s=640x360:r=24:d=4",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", vidPath,
    ]);
    await runExec("ffmpeg", [
      "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
      "-f", "lavfi", "-i", "sine=frequency=520:sample_rate=48000:duration=4",
      "-c:a", "libmp3lame", "-b:a", "128k", narPath,
    ]);

    const registerMedia = async (
      artId: string,
      kind: "video" | "audio",
      filePath: string,
      mimeType: "video/mp4" | "audio/mpeg",
      durationMs: number,
      dub?: MediaContent["dub"],
    ) => {
      const blob = await blobs.persistFromFileAsync(owner, convId, filePath, mimeType, durationMs);
      const now = clock();
      db.prepare(
        `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_number, created_seq, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      ).run(artId, convId, owner, artId, kind, work.id, nextSeq(db, "artifacts", convId), now, now);
      const content: MediaContent = {
        format: "media",
        blobId: blob.id,
        mimeType,
        durationMs,
        ...(dub ? { dub } : {}),
      };
      const rev = insertRevision(
        db,
        now,
        getArtifactRow(db, owner, artId)!,
        null,
        { title: artId, kind, content },
        null,
        "user_upload",
      );
      return {
        inputRef: { kind: "artifact_revision" as const, artifactId: artId, revisionId: rev.id, digest: rev.digest },
        revRef: { artifactId: artId, revisionId: rev.id },
        blobId: blob.id,
      };
    };

    const vid = await registerMedia("art-vid-a4", "video", vidPath, "video/mp4", 4000);
    const nar = await registerMedia("art-nar-a4", "audio", narPath, "audio/mpeg", 4000, {
      voice: "zh-CN-XiaoxiaoNeural",
      rate: "+0%",
      granularity: "word",
      text: "欢迎来到星辰智造透明工厂，一分钟带你了解核心产线。",
      boundaries: [
        { text: "欢迎来到星辰智造透明工厂", offsetMs: 100, durationMs: 1700 },
        { text: "一分钟带你了解核心产线", offsetMs: 1900, durationMs: 1800 },
      ],
    });

    const openRunningRequest = (reqId: string, msgId: string, text: string): RequestContext => {
      const now = clock();
      insertMessage(db, now, {
        id: msgId,
        conversationId: convId,
        ownerId: owner,
        requestId: reqId,
        role: "user",
        kind: "chat",
        state: "running",
        text,
        target: null,
        references: emptyReferences(),
        createdSeq: nextSeq(db, "messages", convId),
      });
      insertQueuedRequest(db, now, {
        id: reqId,
        conversationId: convId,
        ownerId: owner,
        commandId: `cmd-${reqId}`,
        text,
        target: null,
        skillId: null,
        modelId: null,
        queueSeq: nextQueueSeq(db, convId),
        messageId: msgId,
      });
      db.prepare("UPDATE requests SET state = 'running', execution_epoch = 1 WHERE id = ?").run(reqId);
      return {
        actorId: owner,
        conversationId: convId,
        requestId: reqId,
        executionEpoch: 1,
        target: null,
        toolCallId: `tc-${reqId}-${++tick}`,
        actionSourceMessageId: msgId,
      } as unknown as RequestContext;
    };

    const buildMixedRenderPayload = (
      groupKey: string,
      subtitles?: { track: { artifactId: string; revisionId: string }; mode: "burn_in" },
    ): ToolRenderProject => ({
      workId: work.id,
      title: `初剪草稿-${groupKey}`,
      scope: `本地混剪-${groupKey}`,
      purpose: "draft",
      inputSources: [vid.inputRef, nar.inputRef],
      reviewInputs: [],
      operations: [
        {
          operationId: "op_render_1",
          outputSlot: "video",
          inputs: [vid.inputRef, nar.inputRef],
          target: {
            group: { mode: "create", key: groupKey, title: `初剪-${groupKey}`, nextIntent: null },
            item: { mode: "create", key: `item_${groupKey}`, label: "成片草稿", role: "video", required: true },
          },
          parameters: {
            assembly: "mixed_concat",
            format: "mp4",
            width: 640,
            height: 360,
            fps: 24,
            segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0 }],
            segmentIds: ["seg_1"],
            narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
            ...(subtitles ? { subtitles } : {}),
          },
        },
      ],
    });

    const buildTimedNarratedPayload = (
      groupKey: string,
      subtitles?: { track: { artifactId: string; revisionId: string }; mode: "burn_in" },
    ): ToolRenderProject => ({
      workId: work.id,
      title: `定长旁白-${groupKey}`,
      scope: `定长旁白-${groupKey}`,
      purpose: "draft",
      inputSources: [vid.inputRef, nar.inputRef],
      reviewInputs: [],
      operations: [
        {
          operationId: "op_timed_1",
          outputSlot: "video",
          inputs: [vid.inputRef, nar.inputRef],
          target: {
            group: { mode: "create", key: groupKey, title: `定长-${groupKey}`, nextIntent: null },
            item: { mode: "create", key: `item_${groupKey}`, label: "旁白草稿", role: "video", required: true },
          },
          parameters: {
            assembly: "timed_narrated_concat",
            format: "mp4",
            width: 640,
            height: 360,
            fps: 24,
            segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000 }],
            narrationInputSlot: 1,
            segmentIds: ["seg_1"],
            ...(subtitles ? { subtitles } : {}),
          },
        },
      ],
    });

    const readPersistedOpSubtitles = (runId: string): unknown => {
      const row = db.prepare(
        `SELECT s.spec_json
         FROM production_runs r
         JOIN production_snapshots s ON s.id = r.snapshot_id
         WHERE r.id = ?`,
      ).get(runId) as { spec_json: string } | undefined;
      assert.ok(row, `应存在运行 ${runId} 对应的 production_snapshots 快照`);
      const spec = JSON.parse(row!.spec_json) as {
        operations: Array<{ parameters: { subtitles?: unknown } }>;
      };
      return spec.operations[0]?.parameters?.subtitles;
    };

    const tools = new BusinessTools(db, clock, LOCAL_CATALOG, undefined, blobs, undefined, production);

    // 1) 同 requestId：先调真实 BusinessTools.createSubtitles 生成待审头版字幕，紧接着同 requestId 调真实 BusinessTools.renderProject
    //    （mixed_concat, purpose: "draft", 省略 parameters.subtitles）-> 服务端无缝自动绑定并一次受理成功，且不伪造审批！
    const ctx1 = openRunningRequest("req-a4-1", "msg-a4-1", "请直接剪好这条带同步字幕的初剪成片草稿。");
    const subReceipt = await tools.createSubtitles(
      { ...ctx1, toolCallId: "tc-sub-1" },
      { workId: work.id, source: nar.revRef, stylePreset: "clean_bottom" },
    );
    const subRevRow = db.prepare("SELECT request_id, run_id FROM artifact_revisions WHERE id = ?").get(
      subReceipt.artifact.revisionId,
    ) as { request_id: string | null; run_id: string | null };
    assert.equal(subRevRow.request_id, "req-a4-1", "真实 createSubtitles 应将 request_id 写入 artifact_revisions");

    const autoBoundReceipt = await tools.renderProject(
      { ...ctx1, toolCallId: "tc-render-autobind-1" },
      buildMixedRenderPayload("grp_autobind_same_req"),
    );
    assert.ok(autoBoundReceipt.run.id, "同请求 mixed_concat 漏传字幕时应由服务端自动绑定并一次受理成功");
    assert.deepEqual(
      readPersistedOpSubtitles(autoBoundReceipt.run.id),
      { track: subReceipt.artifact, mode: "burn_in" },
      "落库 production_snapshots.spec_json 应精确自动绑定同轮待审头版字幕草稿",
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) FROM work_review_confirmations WHERE work_id = ?").pluck().get(work.id),
      0,
      "自动绑定待审字幕草稿直出初剪绝不得伪造 work_review_confirmations 审批记录",
    );

    // 2) 非 mixed_concat（timed_narrated_concat）不走 refineMixedConcatForRender：同 requestId 漏绑时，
    //    仍由后置 render-precheck.ts 抛出 INVALID_INPUT 并给出精确 { artifactId, revisionId } 绑定指引；绑定后受理成功且零伪造审批
    db.prepare("UPDATE production_runs SET state = 'succeeded' WHERE id = ?").run(autoBoundReceipt.run.id);
    await assert.rejects(
      () => tools.renderProject({ ...ctx1, toolCallId: "tc-timed-omit-1" }, buildTimedNarratedPayload("grp_timed_omit")),
      (err: unknown) =>
        err instanceof AgentToolError
        && err.code === "INVALID_INPUT"
        && err.message.includes(`artifactId: "${subReceipt.artifact.artifactId}"`)
        && err.message.includes(`revisionId: "${subReceipt.artifact.revisionId}"`)
        && err.message.includes('mode: "burn_in"')
        && err.message.includes("绝不伪造审批"),
      "timed_narrated_concat 同请求漏绑待审字幕时应由 render-precheck.ts 兜底拦回并给精确绑定指引",
    );
    const timedBoundReceipt = await tools.renderProject(
      { ...ctx1, toolCallId: "tc-timed-bound-1" },
      buildTimedNarratedPayload("grp_timed_bound", { track: subReceipt.artifact, mode: "burn_in" }),
    );
    assert.ok(timedBoundReceipt.run.id, "timed_narrated_concat 按指引显式绑定同轮待审字幕后应受理成功");
    assert.equal(
      db.prepare("SELECT COUNT(*) FROM work_review_confirmations WHERE work_id = ?").pluck().get(work.id),
      0,
      "timed_narrated_concat 绑定待审字幕草稿绝不得伪造审批记录",
    );

    // 3) 换到下一轮新请求（不同 requestId）省略 parameters.subtitles 调 BusinessTools.renderProject -> 0 误绑、0 误拦，正常受理无字幕净版草稿
    db.prepare("UPDATE production_runs SET state = 'succeeded' WHERE id = ?").run(timedBoundReceipt.run.id);
    db.prepare("UPDATE requests SET state = 'completed' WHERE id = 'req-a4-1'").run();
    const ctx2 = openRunningRequest("req-a4-2", "msg-a4-2", "下一轮先帮我出一版不带字幕的净版草稿。");
    const cleanNextTurnReceipt = await tools.renderProject(
      { ...ctx2, toolCallId: "tc-render-clean-2" },
      buildMixedRenderPayload("grp_clean_next_req"),
    );
    assert.ok(cleanNextTurnReceipt.run.id, "跨到新请求渲染无字幕净版草稿不得被旧轮待审字幕误拦");
    assert.equal(
      readPersistedOpSubtitles(cleanNextTurnReceipt.run.id),
      undefined,
      "跨到新请求未声明字幕时绝不得误自动绑定旧轮待审字幕",
    );

    // 4) 自动续剪场景：待审头版字幕修订关联触发本次续剪的 run_id（request_id = NULL），
    //    真实 BusinessTools.renderProject（mixed_concat）省略 parameters.subtitles 时服务端同样无缝自动绑定并一次受理成功，零伪造审批！
    const contConvId = runtime.service.createConversation(owner, {
      commandId: "cmd-conv-a4-cont",
      title: "P4-A4 续剪因果自动绑定",
    }).conversation.id;
    const contWork = createWork(db, clock(), { ownerId: owner, conversationId: contConvId }, "续剪带字幕作品");

    const registerContMedia = async (
      artId: string,
      kind: "video" | "audio",
      filePath: string,
      mimeType: "video/mp4" | "audio/mpeg",
      durationMs: number,
      dub?: MediaContent["dub"],
      runId: string | null = null,
    ) => {
      const blob = await blobs.persistFromFileAsync(owner, contConvId, filePath, mimeType, durationMs);
      const now = clock();
      db.prepare(
        `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_number, created_seq, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      ).run(artId, contConvId, owner, artId, kind, contWork.id, nextSeq(db, "artifacts", contConvId), now, now);
      const content: MediaContent = {
        format: "media",
        blobId: blob.id,
        mimeType,
        durationMs,
        ...(dub ? { dub } : {}),
      };
      const rev = insertRevision(
        db,
        now,
        getArtifactRow(db, owner, artId)!,
        null,
        { title: artId, kind, content },
        null,
        runId ? "production_output" : "user_upload",
        null,
        runId,
      );
      return {
        inputRef: { kind: "artifact_revision" as const, artifactId: artId, revisionId: rev.id, digest: rev.digest },
        revRef: { artifactId: artId, revisionId: rev.id },
        blobId: blob.id,
      };
    };

    const contNow = clock();
    const contSrcMsgSeq = nextSeq(db, "messages", contConvId);
    insertMessage(db, contNow, {
      id: "msg-cont-src-a4",
      conversationId: contConvId,
      ownerId: owner,
      requestId: "req-cont-src-a4",
      role: "user",
      kind: "chat",
      state: "completed",
      text: "请先配音并直接自动剪辑交付带字幕初剪成片。",
      target: null,
      references: emptyReferences(),
      createdSeq: contSrcMsgSeq,
    });
    insertQueuedRequest(db, contNow, {
      id: "req-cont-src-a4",
      conversationId: contConvId,
      ownerId: owner,
      commandId: "cmd-req-cont-src-a4",
      text: "请先配音并直接自动剪辑交付带字幕初剪成片。",
      target: null,
      skillId: null,
      modelId: null,
      queueSeq: nextQueueSeq(db, contConvId),
      messageId: "msg-cont-src-a4",
    });
    db.prepare("UPDATE requests SET state = 'completed' WHERE id = 'req-cont-src-a4'").run();

    const triggerPropId = "prop-speech-a4";
    const triggerSnapId = "snp-speech-a4";
    const triggerRunId = "run-speech-trigger-a4";
    db.prepare(
      `INSERT INTO proposals(id, conversation_id, owner_id, digest, spec_json, state, price_disclosure, expires_at, accepted_run_id, revision, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, '{}', 'accepted', '0', ?, ?, 1, ?, ?, ?)`,
    ).run(triggerPropId, contConvId, owner, makeDigest(triggerPropId), contNow, triggerRunId, nextSeq(db, "proposals", contConvId), contNow, contNow);
    db.prepare(
      `INSERT INTO production_snapshots(id, spec_json, digest, created_at)
       VALUES (?, '{}', ?, ?)`,
    ).run(triggerSnapId, makeDigest(triggerSnapId), contNow);
    const nextRunSeq = (db.prepare("SELECT COALESCE(MAX(created_seq), 0) + 1 FROM production_runs WHERE conversation_id = ?").pluck().get(contConvId) as number);
    db.prepare(
      `INSERT INTO production_runs(id, owner_id, conversation_id, work_id, snapshot_id, proposal_id, title, state, revision, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, '配音运行', 'succeeded', 1, ?, ?, ?)`,
    ).run(triggerRunId, owner, contConvId, contWork.id, triggerSnapId, triggerPropId, nextRunSeq, contNow, contNow);

    const contVid = await registerContMedia("art-vid-cont-a4", "video", vidPath, "video/mp4", 4000);
    const contNar = await registerContMedia(
      "art-nar-cont-a4",
      "audio",
      narPath,
      "audio/mpeg",
      4000,
      {
        voice: "zh-CN-XiaoxiaoNeural",
        rate: "+0%",
        granularity: "word",
        text: "自动续剪配音字幕测试。",
        boundaries: [
          { text: "自动续剪配音", offsetMs: 100, durationMs: 1600 },
          { text: "字幕测试", offsetMs: 1800, durationMs: 1600 },
        ],
      },
      triggerRunId,
    );

    const contSubReceipt = registerSubtitle(
      db,
      clock(),
      { ownerId: owner, conversationId: contConvId },
      contWork,
      contNar.revRef,
      {
        format: "subtitles",
        source: contNar.revRef,
        alignment: "tts_word",
        stylePreset: "clean_bottom",
        cues: [
          { id: "c1", startMs: 100, endMs: 1700, text: "自动续剪配音" },
          { id: "c2", startMs: 1800, endMs: 3400, text: "字幕测试" },
        ],
      },
      null,
      triggerRunId,
    );
    const contSubRow = db.prepare("SELECT request_id, run_id FROM artifact_revisions WHERE id = ?").get(
      contSubReceipt.artifact.revisionId,
    ) as { request_id: string | null; run_id: string | null };
    assert.equal(contSubRow.request_id, null);
    assert.equal(contSubRow.run_id, triggerRunId);

    const contReqId = "req-a4-cont";
    insertQueuedRequest(db, clock(), {
      id: contReqId,
      conversationId: contConvId,
      ownerId: owner,
      commandId: "cont:cont-a4-1",
      text: "请先配音并直接自动剪辑交付带字幕初剪成片。",
      target: null,
      skillId: null,
      modelId: null,
      queueSeq: nextQueueSeq(db, contConvId),
      messageId: "msg-cont-src-a4",
    });
    db.prepare("UPDATE requests SET state = 'running', execution_epoch = 1 WHERE id = ?").run(contReqId);
    const contCtx = {
      actorId: owner,
      conversationId: contConvId,
      requestId: contReqId,
      executionEpoch: 1,
      target: null,
      toolCallId: "tc-cont-render",
      actionSourceMessageId: "msg-cont-src-a4",
    } as unknown as RequestContext;

    const delegationPayload = {
      sourceMessageId: "msg-cont-src-a4",
      sourceMessageSeq: contSrcMsgSeq,
      workId: contWork.id,
      allowedRevisionIds: [contVid.revRef.revisionId, contNar.revRef.revisionId, contSubReceipt.artifact.revisionId],
      allowedBlobIds: [contVid.blobId, contNar.blobId],
    };
    db.prepare(
      `INSERT INTO director_continuations(
         id, owner_id, conversation_id, work_id, source_request_id, source_message_id, source_message_seq,
         proposal_id, run_id, authorization_action_id, continuation_request_id, delivery_run_id,
         state, attempt_count, max_attempts, delegation_json, cancel_reason, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, 'running', 1, 2, ?, NULL, ?, ?)`,
    ).run(
      "cont-a4-1",
      owner,
      contConvId,
      contWork.id,
      "req-cont-src-a4",
      "msg-cont-src-a4",
      contSrcMsgSeq,
      triggerPropId,
      triggerRunId,
      contReqId,
      JSON.stringify(delegationPayload),
      contNow,
      contNow,
    );

    const contAutoBoundReceipt = await tools.renderProject(
      { ...contCtx, toolCallId: "tc-cont-autobind" },
      {
        workId: contWork.id,
        title: "续剪初稿-自动绑字幕",
        scope: "续剪混剪-自动绑字幕",
        purpose: "draft",
        inputSources: [contVid.inputRef, contNar.inputRef],
        reviewInputs: [],
        operations: [
          {
            operationId: "op_render_1",
            outputSlot: "video",
            inputs: [contVid.inputRef, contNar.inputRef],
            target: {
              group: { mode: "create", key: "grp_cont_autobind", title: "续剪-自动绑字幕", nextIntent: null },
              item: { mode: "create", key: "item_cont_autobind", label: "续剪成片草稿", role: "video", required: true },
            },
            parameters: {
              assembly: "mixed_concat",
              format: "mp4",
              width: 640,
              height: 360,
              fps: 24,
              segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0 }],
              segmentIds: ["seg_1"],
              narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
            },
          },
        ],
      },
    );
    assert.ok(contAutoBoundReceipt.run.id, "自动续剪 mixed_concat 漏传字幕时应由服务端自动绑定并一次受理成功");
    assert.deepEqual(
      readPersistedOpSubtitles(contAutoBoundReceipt.run.id),
      { track: contSubReceipt.artifact, mode: "burn_in" },
      "自动续剪落库快照应自动绑定触发 run_id 产出的待审头版字幕草稿",
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) FROM work_review_confirmations WHERE work_id = ?").pluck().get(contWork.id),
      0,
      "自动续剪自动绑定待审字幕草稿同样绝不得伪造审批记录",
    );
  });
});
