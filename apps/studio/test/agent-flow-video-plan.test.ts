import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type { ToolEditVideo, ToolProductionIntent, ToolRenderProject, VideoParameters } from "../src/shared/agent/generated/contracts.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { RealMediaGateway } from "../src/server/agent/ark-media.js";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import {
  claimNextRequest, emptyReferences, finalizeRequestMessages, insertConversation, insertMessage, insertQueuedRequest,
  markRequestTerminal, nextQueueSeq, nextSeq, runningRequest,
} from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { EditService } from "../src/server/agent/edit-service.js";
import { EventHub } from "../src/server/agent/event-log.js";
import {
  FlowMediaPort, flowQuoteInputDigest, type FlowBrowserClient, type FlowCreateTaskRequest, type FlowQuoteRequest,
} from "../src/server/agent/flow-browser-media.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import {
  detectMultiCandidateIntent,
  flowOriginalPlan,
  isSingleShotCandidatePlan,
} from "../src/server/agent/flow-video-plan.js";
import { FLOW_VIDEO_BASE_URL, flowVideoBinding, flowVideoCatalogEntry, flowVideoProfile, mixedRenderCatalogEntry } from "../src/server/agent/media-config.js";
import { probeVideoFile } from "../src/server/agent/media-probe.js";
import { BusinessTools, expandToolIntent } from "../src/server/agent/pi-tools.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { ProductionService } from "../src/server/agent/production-service.js";
import { attemptsFor, batchToRuns, completedUsage, operationOutputRevision, runRow, snapshotFor, toRun } from "../src/server/agent/production-store.js";
import { ProductionWorker } from "../src/server/agent/production-worker.js";
import { validatorFor } from "../src/server/agent/validate.js";
import { finalVideoTarget } from "./helpers/creative-work-fixture.js";

const profile = flowVideoProfile("omni-flash-1.2", FLOW_VIDEO_BASE_URL)!;
const model = flowVideoBinding(profile, "test-flow");
const subject = "晨光里一艘白船身、红色三角帆的帆船沿海湾向右驶去，岸上有一座白色灯塔。";

function intent(durationSeconds: number, overrides: Partial<VideoParameters> = {}, text = subject): ToolProductionIntent {
  const finalOutput = { operationId: "video", outputSlot: "final" };
  return {
    workId: "work", title: "红帆", purpose: "draft", scope: "单条成片",
    inputSources: [], reviewInputs: [], outputTarget: finalVideoTarget(), maxSpend: { currency: "CNY", amountMinor: 0 },
    operations: [{ ...finalOutput, kind: "video", model, modelSource: "user_named", inputs: [{ kind: "text", text }],
      parameters: { durationSeconds, aspectRatio: "16:9", resolution: "720p", audioMode: "native", ...overrides } }],
    finalOutput,
  };
}

test("Flow 目标 1–120 秒只展开为独立的 15 秒原片，主输出指向末镜", () => {
  const validate = validatorFor("ProductionIntent");
  for (let seconds = 1; seconds <= 120; seconds++) {
    const spec = intent(seconds, { aspectRatio: "9:16", audioMode: "none" });
    const before = structuredClone(spec);
    const result = expandToolIntent(spec, {});
    assert.deepEqual(spec, before);
    assert.deepEqual(expandToolIntent(spec, {}), result);
    assert.deepEqual(validate(result), { ok: true });
    assert.deepEqual(result.finalOutput, spec.finalOutput);
    assert.deepEqual(expandToolIntent(result, {}), result);
    assert.ok(result.scope.startsWith(spec.scope));
    assert.ok(result.scope.includes(`目标 ${seconds} 秒`));
    assert.match(result.scope, /先看原片.*另行要求再剪辑或合并/);
    const shots = result.operations.filter(op => op.kind === "video");
    assert.deepEqual(result.operations, shots);
    assert.equal(shots.length, Math.ceil(seconds / 15));
    assert.ok(result.operations.every(op => op.maxCreateAttempts === 1));
    assert.equal(new Set(result.operations.map(op => op.operationId)).size, result.operations.length);
    assert.equal(new Set(result.operations.map(op => op.outputSlot)).size, result.operations.length);
    const snippets = shots.map((shot, index) => {
      assert.equal(shot.modelSource, "user_named");
      assert.deepEqual(shot.model, model);
      assert.equal(shot.parameters.durationSeconds, 15);
      assert.equal(shot.parameters.resolution, "720p");
      assert.equal(shot.parameters.aspectRatio, "9:16");
      assert.equal(shot.parameters.audioMode, "none");
      assert.equal(shot.parameters.outputCount, 1);
      assert.equal(shot.parameters.hdMaxCredits, 5);
      const input = shot.inputs[0];
      assert.equal(input.kind, "text");
      assert.ok(input.text.includes(subject));
      if (shots.length > 1) assert.ok(input.text.startsWith(`第${index + 1}镜，`));
      return input.text.slice(0, 48);
    });
    assert.equal(new Set(snippets).size, shots.length);
    if (shots.length === 1) assert.deepEqual(shots[0]!.inputs, spec.operations[0].inputs);
    const last = result.operations.at(-1)!;
    assert.equal(last.kind, "video");
    assert.equal(last.operationId, spec.finalOutput.operationId);
    assert.equal(last.outputSlot, spec.finalOutput.outputSlot);
  }
});

test("Flow 保留目标秒数、交付约定和完整原文，标题与范围都放不下时明确拒绝", () => {
  const spec = intent(20);
  spec.scope = "🌊".repeat(2_000);
  const planned = expandToolIntent(spec, {});
  assert.deepEqual(validatorFor("ProductionIntent")(planned), { ok: true });
  assert.equal(planned.scope, spec.scope);
  assert.match(planned.title, /^红帆.*目标 20 秒.*先看原片.*再剪辑或合并/);
  assert.deepEqual(expandToolIntent(planned, {}), planned);
  spec.title = "船".repeat(120);
  assert.deepEqual(validatorFor("ToolPrepareProposal")({ spec }), { ok: true });
  assert.throws(() => expandToolIntent(spec, {}), /精简/);
});

test("优先采用逐镜文案和共用设定，再传已经展开的操作图不重拆", () => {
  const spec = intent(20, {}, subject + "\n镜头1：从码头滑出，风帆鼓起。\n镜头2：掠过灯塔，留下白色尾流。");
  const expanded = expandToolIntent(spec, {});
  const prompts = expanded.operations.filter(op => op.kind === "video").map(op => {
    const ref = op.inputs[0];
    assert.equal(ref.kind, "text");
    assert.ok(ref.text.includes(subject));
    return ref.text;
  });
  assert.equal(prompts.length, 2);
  assert.match(prompts[0]!, /风帆鼓起/);
  assert.doesNotMatch(prompts[0]!, /白色尾流/);
  assert.match(prompts[1]!, /白色尾流/);
  assert.match(prompts[1]!, /前5秒内完成/);
  assert.doesNotMatch(prompts[1]!, /风帆鼓起/);
  assert.deepEqual(expandToolIntent(expanded, {}), expanded);
  assert.throws(() => expandToolIntent(intent(20, {}, subject + "\n镜头1：平移\n镜头2：平移"), {}), /不同/);
});

test("拒绝超限、隐式扩增多份输出与非法媒体组合，保留其他通道", () => {
  const imgRef = (n: number) => ({ kind: "blob" as const, blobId: `blob-img-${n}`, digest: String(n).repeat(64).slice(0, 64) });
  const vidRef = { kind: "blob" as const, blobId: "blob-vid-0", digest: "a".repeat(64) };
  for (const duration of [0, 1.5, 121, 600]) assert.throws(() => expandToolIntent(intent(duration), {}), /120/);
  assert.throws(() => expandToolIntent(intent(20, { outputCount: 2 }), {}), /单镜多候选|长片|多份|单份|outputCount/);
  // 首尾帧不支持自动拆多镜；仅尾帧拒绝；超 3 张参考图拒绝；槽位缺输入拒绝
  const multiFrame = intent(30, { firstFrameSlot: 1 });
  multiFrame.operations[0].inputs.push(imgRef(1));
  assert.throws(() => expandToolIntent(multiFrame, {}), /首尾帧.*单镜/);
  const lastOnly = intent(15, { lastFrameSlot: 1 });
  lastOnly.operations[0].inputs.push(imgRef(1));
  assert.throws(() => expandToolIntent(lastOnly, {}), /尾帧须和首帧一起使用/);
  const fourRefs = intent(15, { referenceImageSlots: [1, 2, 3, 4] });
  fourRefs.operations[0].inputs.push(imgRef(1), imgRef(2), imgRef(3), imgRef(4));
  assert.throws(() => expandToolIntent(fourRefs, {}), /最多使用 3 张参考图/);
  const mixed = intent(25);
  mixed.operations[0].inputs.push({ kind: "text", text: "另一条" });
  assert.throws(() => expandToolIntent(mixed, {}), /文本|提示词/);
  const complex = intent(20);
  complex.operations.push({ kind: "music", model: { ...model, modelId: "flow-lyria" }, operationId: "music",
    outputSlot: "audio", inputs: [{ kind: "text", text: "风声" }], parameters: { format: "wav" } });
  assert.throws(() => expandToolIntent(complex, {}), /15/);
  const tooLong = expandToolIntent(intent(120), {});
  tooLong.operations.push({ ...tooLong.operations[0], operationId: "extra", outputSlot: "extra-out" });
  assert.throws(() => expandToolIntent(tooLong, {}), /120/);
  const badSlot = intent(15);
  badSlot.finalOutput.outputSlot = "wrong";
  assert.throws(() => expandToolIntent(badSlot, {}), /输出槽/);
  for (const duration of [20, 120]) {
    assert.throws(() => expandToolIntent(intent(duration, { outputCount: 2 }), {}), /单镜多候选|长片/);
  }
  for (const duration of [5, 15, 20, 120]) {
    assert.throws(() => expandToolIntent(intent(duration, { outputCount: 5 }), {}), /多候选|2–4|1–4/);
    // 只有 1 个 text 输入却把 0 号槽标为图片，缺少独立提示词槽位，必须拒绝
    for (const image of [{ firstFrameSlot: 0 }, { lastFrameSlot: 0 }, { referenceImageSlots: [0] as [number] }]) {
      assert.throws(() => expandToolIntent(intent(duration, image), {}), /独立输入槽|尾帧须和首帧/);
    }
  }
  // 源视频编辑/延伸：多镜自动拆分、多操作组合、非 0 槽、混用图片均拒绝
  const srcTooLong = intent(20, { sourceVideoSlot: 0, videoMode: "edit" });
  srcTooLong.operations[0].inputs = [vidRef, { kind: "text", text: "把蓝色外套换成红色夹克" }];
  assert.throws(() => expandToolIntent(srcTooLong, {}), /单镜操作/);
  const srcWithImg = intent(15, { sourceVideoSlot: 0, videoMode: "edit", referenceImageSlots: [1] });
  srcWithImg.operations[0].inputs = [vidRef, imgRef(1), { kind: "text", text: "改装" }];
  assert.throws(() => expandToolIntent(srcWithImg, {}), /不能与首尾帧或参考图混用/);
  const srcNonZero = intent(15, { sourceVideoSlot: 1 as 0, videoMode: "extend" });
  srcNonZero.operations[0].inputs = [{ kind: "text", text: "延续镜头" }, vidRef];
  assert.throws(() => expandToolIntent(srcNonZero, {}), /sourceVideoSlot: 0/);
  const srcMultiOp = intent(15, { sourceVideoSlot: 0, videoMode: "extend" });
  srcMultiOp.operations[0].inputs = [vidRef, { kind: "text", text: "向后延伸镜头" }];
  srcMultiOp.operations.push({ kind: "music", model: { ...model, modelId: "flow-lyria" }, operationId: "music",
    outputSlot: "audio", inputs: [{ kind: "text", text: "风声" }], parameters: { format: "wav" } });
  assert.throws(() => expandToolIntent(srcMultiOp, {}), /单镜操作/);
  const explicit = expandToolIntent(intent(20), {});
  const second = explicit.operations[1]!;
  assert.equal(second.kind, "video");
  second.parameters.outputCount = 2;
  assert.throws(() => expandToolIntent(explicit, {}), /单镜多候选|多操作|outputCount/);
  assert.throws(() => expandToolIntent(intent(20), {
    "video:omni-flash-1.2": { ...flowVideoCatalogEntry(profile, model), maxCreateAttempts: 2 },
  }), /一次/);
  const other = intent(20);
  const op = other.operations[0];
  assert.equal(op.kind, "video");
  op.model = { ...model, providerId: "ark", modelId: "other" };
  assert.deepEqual(expandToolIntent(other, {}).operations, [{ ...op, maxCreateAttempts: 1 }]);
});

test("Flow 1–3 张参考图保留多镜展开能力，首尾帧与源视频 edit/extend 支持单镜规范化且保持原片意图", () => {
  const validate = validatorFor("ProductionIntent");
  const imgRef = (n: number) => ({ kind: "blob" as const, blobId: `blob-img-${n}`, digest: String(n).repeat(64).slice(0, 64) });
  const vidRef = { kind: "blob" as const, blobId: "blob-vid-0", digest: "b".repeat(64) };

  // 1) 3 张参考图 + 20 秒目标 -> 展开为 2 条 15 秒原片，每镜完整保留相同 3 张参考图和槽位
  const ref20 = intent(20, { referenceImageSlots: [1, 2, 3] }, subject + "\n镜头1：人物从木屋走出。\n镜头2：在港边回头微笑。");
  ref20.operations[0].inputs.push(imgRef(1), imgRef(2), imgRef(3));
  const expandedRefs = expandToolIntent(ref20, {});
  assert.deepEqual(validate(expandedRefs), { ok: true });
  assert.deepEqual(expandToolIntent(expandedRefs, {}), expandedRefs);
  assert.equal(expandedRefs.operations.length, 2);
  assert.ok(expandedRefs.scope.includes("目标 20 秒"));
  for (const shot of expandedRefs.operations) {
    assert.equal(shot.kind, "video");
    assert.deepEqual(shot.parameters.referenceImageSlots, [1, 2, 3]);
    assert.equal(shot.parameters.durationSeconds, 15);
    assert.equal(shot.parameters.hdMaxCredits, 5);
    assert.equal(shot.inputs.length, 4);
    assert.equal(shot.inputs[0]!.kind, "text");
    assert.deepEqual(shot.inputs.slice(1), [imgRef(1), imgRef(2), imgRef(3)]);
  }

  // 2) 首尾帧单镜（<=15 秒）-> 规范化为 1 条 15 秒原片，保留槽位
  const firstLast = intent(10, { firstFrameSlot: 1, lastFrameSlot: 2 });
  firstLast.operations[0].inputs.push(imgRef(1), imgRef(2));
  const expandedFrames = expandToolIntent(firstLast, {});
  assert.deepEqual(validate(expandedFrames), { ok: true });
  assert.deepEqual(expandToolIntent(expandedFrames, {}), expandedFrames);
  assert.equal(expandedFrames.operations.length, 1);
  assert.equal(expandedFrames.operations[0].kind, "video");
  assert.equal(expandedFrames.operations[0].parameters.firstFrameSlot, 1);
  assert.equal(expandedFrames.operations[0].parameters.lastFrameSlot, 2);
  assert.equal(expandedFrames.operations[0].parameters.durationSeconds, 15);

  // 3) 源视频 edit / extend 单镜 -> 0 号槽源视频 + 1 号槽提示词，不拆镜，按实际源片时长（1..15）与 hdMaxCredits=max(0, 秒-10)
  for (const mode of ["edit", "extend"] as const) {
    const srcIntent = intent(12, { sourceVideoSlot: 0, videoMode: mode });
    srcIntent.operations[0].inputs = [vidRef, { kind: "text", text: mode === "edit" ? "去掉耳机并换浅灰风衣" : "镜头平稳推远延伸海面日落" }];
    const planned = expandToolIntent(srcIntent, {});
    assert.deepEqual(validate(planned), { ok: true });
    assert.deepEqual(expandToolIntent(planned, {}), planned);
    assert.equal(planned.operations.length, 1);
    assert.equal(planned.operations[0].kind, "video");
    assert.equal(planned.operations[0].parameters.sourceVideoSlot, 0);
    assert.equal(planned.operations[0].parameters.videoMode, mode);
    assert.equal(planned.operations[0].parameters.durationSeconds, 12);
    assert.equal(planned.operations[0].parameters.hdMaxCredits, 2);
    assert.deepEqual(planned.operations[0].inputs, srcIntent.operations[0].inputs);
    if (mode === "edit") {
      assert.match(planned.scope, /先看原片（1 条，每条 12 秒）/);
    } else {
      assert.match(planned.scope, /先看延伸原片（1 条，基于约 12 秒源片向后延伸，成品时长以实测为准）/);
      assert.doesNotMatch(planned.scope, /每条 15 秒/);
    }
  }

  // 4) 10 秒源片 edit（模型误填 15s）由实测映射纠正为 10s / hdMaxCredits=0；显式合法 0 在 15s extend 保留；多候选 edit/extend 幂等展开
  const edit10 = intent(15, { sourceVideoSlot: 0, videoMode: "edit" });
  edit10.operations[0].inputs = [vidRef, { kind: "text", text: "人物换成米色风衣" }];
  const plannedEdit10 = expandToolIntent(edit10, {}, { sourceVideoSecondsByOpId: new Map([["video", 10]]) });
  assert.deepEqual(validate(plannedEdit10), { ok: true });
  assert.deepEqual(expandToolIntent(plannedEdit10, {}, { sourceVideoSecondsByOpId: new Map([["video", 10]]) }), plannedEdit10);
  assert.equal(plannedEdit10.operations[0].kind, "video");
  assert.equal(plannedEdit10.operations[0].parameters.durationSeconds, 10);
  assert.equal(plannedEdit10.operations[0].parameters.hdMaxCredits, 0);
  assert.match(plannedEdit10.scope, /先看原片（1 条，每条 10 秒）/);

  const extend15ZeroHd = intent(23, { sourceVideoSlot: 0, videoMode: "extend", hdMaxCredits: 0 });
  extend15ZeroHd.operations[0].inputs = [vidRef, { kind: "text", text: "镜头顺着街道继续往前推" }];
  const plannedExtend15Zero = expandToolIntent(extend15ZeroHd, {}, { sourceVideoSecondsByOpId: new Map([["video", 15]]) });
  assert.deepEqual(validate(plannedExtend15Zero), { ok: true });
  assert.equal(plannedExtend15Zero.operations[0].kind, "video");
  assert.equal(plannedExtend15Zero.operations[0].parameters.durationSeconds, 15);
  assert.equal(plannedExtend15Zero.operations[0].parameters.hdMaxCredits, 0);
  assert.match(plannedExtend15Zero.scope, /基于约 15 秒源片向后延伸，成品时长以实测为准/);

  const multiEdit10 = intent(15, { sourceVideoSlot: 0, videoMode: "edit", outputCount: 2 });
  multiEdit10.operations[0].inputs = [vidRef, { kind: "text", text: "去掉耳机并换浅灰风衣" }];
  const plannedMultiEdit10 = expandToolIntent(multiEdit10, {}, { sourceVideoSecondsByOpId: new Map([["video", 10]]) });
  assert.deepEqual(validate(plannedMultiEdit10), { ok: true });
  assert.deepEqual(expandToolIntent(plannedMultiEdit10, {}), plannedMultiEdit10);
  assert.equal(plannedMultiEdit10.operations.length, 2);
  for (const op of plannedMultiEdit10.operations) {
    assert.equal(op.kind, "video");
    assert.equal(op.parameters.durationSeconds, 10);
    assert.equal(op.parameters.hdMaxCredits, 0);
    assert.equal(op.parameters.outputCount, 1);
  }
  assert.match(plannedMultiEdit10.scope, /单镜 2 个候选版本（每版 10 秒/);

  const multiExtend15 = intent(23, { sourceVideoSlot: 0, videoMode: "extend", outputCount: 2 });
  multiExtend15.operations[0].inputs = [vidRef, { kind: "text", text: "红缆车继续驶过松林山谷" }];
  const plannedMultiExtend15 = expandToolIntent(multiExtend15, {}, { sourceVideoSecondsByOpId: new Map([["video", 15]]) });
  assert.deepEqual(validate(plannedMultiExtend15), { ok: true });
  assert.deepEqual(expandToolIntent(plannedMultiExtend15, {}), plannedMultiExtend15);
  assert.equal(plannedMultiExtend15.operations.length, 2);
  for (const op of plannedMultiExtend15.operations) {
    assert.equal(op.kind, "video");
    assert.equal(op.parameters.durationSeconds, 15);
    assert.equal(op.parameters.hdMaxCredits, 5);
    assert.equal(op.parameters.outputCount, 1);
  }
  assert.match(plannedMultiExtend15.scope, /单镜 2 个延伸候选版本（基于约 15 秒源片向后延伸，成品时长以实测为准/);
  assert.doesNotMatch(plannedMultiExtend15.scope, /每版 15 秒/);
});

test("阶段2 单镜多候选（2–4 版本）：拆分为独立 x1 操作、显式标示候选数、不误算总时长，长片与多操作拒绝", () => {
  const validate = validatorFor("ProductionIntent");
  // 意图识别：仅“明确生成意图 + 明确唯一数量（2/3/4）”放行；序数/已有版本选择与询问/否定/单条限定/模糊范围/数量修改冲突一律拒绝
  assert.deepEqual(detectMultiCandidateIntent("这个镜头给我 2 个版本"), { requested: true, explicitCount: 2, rejected: false });
  assert.deepEqual(detectMultiCandidateIntent("我要两个版本"), { requested: true, explicitCount: 2, rejected: false });
  assert.deepEqual(detectMultiCandidateIntent("帮我出三版候选对比下"), { requested: true, explicitCount: 3, rejected: false });
  assert.deepEqual(detectMultiCandidateIntent("give me 4 variants for this shot"), { requested: true, explicitCount: 4, rejected: false });
  for (const neg of [
    "做 2 条 15 秒镜头拼成 30 秒",
    "用第二版做剪辑",
    "只做一版，别生成两版",
    "换装先一条，不用生成三个版本",
    "昨天的3个版本都不要，拍一条新的",
    "先用两版里第一版，不要重新生成",
    "‘第一版’和‘第2版’哪个好",
    "两三个备选",
    "多出几个候选版本看看",
    "做2版，改成3版",
  ]) {
    assert.equal(detectMultiCandidateIntent(neg).requested, false, `不应误放行：${neg}`);
  }

  // Flow 单镜 2 / 3 / 4 个候选：各拆为独立 op id、outputCount=1、不同首 48 字符前缀，幂等重入
  for (const count of [2, 3, 4] as const) {
    const spec = intent(15, { outputCount: count });
    const expanded = expandToolIntent(spec, {});
    assert.deepEqual(validate(expanded), { ok: true });
    assert.deepEqual(expandToolIntent(expanded, {}), expanded);
    assert.equal(expanded.operations.length, count);
    assert.equal(new Set(expanded.operations.map(op => op.operationId)).size, count);
    assert.equal(new Set(expanded.operations.map(op => op.outputSlot)).size, count);
    assert.deepEqual(isSingleShotCandidatePlan(expanded), { count, shotSeconds: 15 });
    assert.match(expanded.scope, new RegExp(`单镜 ${count} 个候选版本（每版 15 秒，互为独立候选、不累加为总时长）`));
    assert.doesNotMatch(expanded.scope, new RegExp(`目标 ${count * 15} 秒`));
    for (const [idx, op] of expanded.operations.entries()) {
      assert.equal(op.kind, "video");
      assert.equal(op.parameters.outputCount, 1);
      assert.equal(op.parameters.durationSeconds, 15);
      assert.equal(op.parameters.hdMaxCredits, 5);
      assert.equal(op.inputs[0]?.kind, "text");
      assert.ok((op.inputs[0] as { text: string }).text.startsWith(`候选${idx + 1}：`));
    }
    // 候选原片仍受 Flow 剪辑保护，但 targetMs 必须为 null（不把候选数拼成长片目标）
    const fakeSpec = { ...expanded, requestSource: { requestId: "req-cand", messageId: "msg-cand" } } as unknown as import("../src/shared/agent/generated/contracts.js").ProductionSpec;
    assert.deepEqual(flowOriginalPlan(fakeSpec), { requestId: "req-cand", shotMs: 15_000, targetMs: null });
  }

  // Flow 单镜多候选遇到冻结文稿修订（artifact_revision）提示词时预先拒绝并指引改用直接文字描述，避免 Frame 无法区分同名结果；单候选保持兼容
  const scriptRef = { kind: "artifact_revision" as const, artifactId: "art-script", revisionId: "rev-script", digest: "sha256:script1" };
  const flowRevMulti = intent(15, { outputCount: 2 });
  flowRevMulti.operations[0].inputs = [scriptRef];
  assert.throws(() => expandToolIntent(flowRevMulti, {}), /Frame 在 Flow 里无法准确区分同名结果.*直接文字描述/);
  const flowRevSingle = intent(15, { outputCount: 1 });
  flowRevSingle.operations[0].inputs = [scriptRef];
  const expandedRevSingle = expandToolIntent(flowRevSingle, {});
  assert.equal(expandedRevSingle.operations.length, 1);
  assert.deepEqual(expandedRevSingle.operations[0].inputs, [scriptRef]);

  // 非 Flow（如 Seedance）单镜 3 候选同样拆为 3 个独立操作并剥离 outputCount 兼容传统校验器
  const arkCand = intent(5, { outputCount: 3 });
  arkCand.operations[0].model = { ...model, providerId: "ark", modelId: "doubao-seedance-2-5-260628" };
  const expandedArk = expandToolIntent(arkCand, {});
  assert.equal(expandedArk.operations.length, 3);
  assert.deepEqual(isSingleShotCandidatePlan(expandedArk), { count: 3, shotSeconds: 5 });
  assert.ok(expandedArk.operations.every(op => op.kind === "video" && op.parameters.outputCount === undefined && op.parameters.durationSeconds === 5));
  assert.equal(new Set(expandedArk.operations.map(op => op.operationId)).size, 3);

  // 多操作歧义 & 超 4 候选拒绝
  const arkMulti = intent(5, { outputCount: 2 });
  arkMulti.operations[0].model = { ...model, providerId: "ark", modelId: "doubao-seedance-2-5-260628" };
  arkMulti.operations.push({
    operationId: "speech-1", outputSlot: "voice", kind: "speech",
    model: { ...model, providerId: "edge-tts", modelId: "edge-tts" },
    inputs: [{ kind: "text", text: "旁白" }],
    parameters: { voiceId: "zh-CN-XiaoxiaoNeural", format: "mp3" },
  });
  assert.throws(() => expandToolIntent(arkMulti, {}), /多操作|单条视频操作/);
});

function withRender(spec: ToolProductionIntent, final = true): ToolProductionIntent {
  const render = { operationId: "mix", outputSlot: "movie" };
  return {
    ...spec, finalOutput: final ? render : spec.finalOutput,
    operations: [...spec.operations, {
      ...render, kind: "render", model: null,
      inputs: [{ kind: "operation_output", producerOperationId: spec.finalOutput.operationId, outputSlot: spec.finalOutput.outputSlot }],
      parameters: { assembly: "ordered_concat", format: "mp4", audioMode: "preserve" },
    }],
  };
}

test("新 Flow 视频不能带任何 render，其他提供商、纯音乐和已有媒体不改写", () => {
  const graph = withRender(intent(15));
  assert.throws(() => expandToolIntent(graph, {}), /原片.*render/);
  const render = graph.operations[1]!;
  assert.equal(render.kind, "render");
  render.parameters = { assembly: "mixed_concat", format: "mp4", segmentIds: ["s1"],
    segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 5000, originalGain: 1 }] };
  assert.throws(() => expandToolIntent(graph, {}), /原片.*render/);
  const op = graph.operations[0];
  assert.equal(op.kind, "video");
  op.model = { ...op.model, providerId: "ark", modelId: "other" };
  const music = { ...intent(15), operations: [{
    operationId: "music", outputSlot: "audio", kind: "music", model: { ...model, modelId: "flow-lyria" },
    inputs: [{ kind: "text", text: "风声" }], parameters: { format: "wav", durationSeconds: 30 },
  }], finalOutput: { operationId: "music", outputSlot: "audio" } } satisfies ToolProductionIntent;
  const existing = { ...graph, operations: [{ ...render, inputs: [{ kind: "blob", blobId: "existing", digest: "a".repeat(64) }] }] } satisfies ToolProductionIntent;
  for (const other of [graph, music, existing]) {
    assert.deepEqual(expandToolIntent(other, {}), {
      ...other, operations: other.operations.map(op => ({ ...op, maxCreateAttempts: 1 })),
    });
  }
});

const exec = promisify(execFile);
const clock = () => "2026-12-15T08:00:00.000Z";

const scope = { ownerId: "owner", conversationId: "conversation" };

function startRequest(db: AgentDatabase, id: string, text: string, runId?: string): RequestContext {
  const messageId = `msg-${id}`;
  insertMessage(db, clock(), { ...scope, id: messageId, requestId: id, role: "user", kind: "chat", state: "queued",
    text, target: null, references: { ...emptyReferences(), runIds: runId ? [runId] : [] },
    createdSeq: nextSeq(db, "messages", scope.conversationId) });
  insertQueuedRequest(db, clock(), { ...scope, id, messageId, commandId: `cmd-${id}`, text, target: null,
    skillId: runId ? null : "flow-video", modelId: null, queueSeq: nextQueueSeq(db, scope.conversationId) });
  const claimed = claimNextRequest(db, clock(), scope.conversationId)!;
  assert.equal(claimed.row.id, id);
  return { actorId: scope.ownerId, conversationId: scope.conversationId, requestId: id, toolCallId: id,
    target: null, actionSourceMessageId: messageId, executionEpoch: claimed.epoch } as RequestContext;
}

function finishRequest(db: AgentDatabase) {
  const request = runningRequest(db, scope.conversationId)!;
  markRequestTerminal(db, clock(), request, "completed");
  finalizeRequestMessages(db, clock(), request, "completed");
}

function openSession(dir: string, client: FlowBrowserClient, render: "disabled" | "enabled" | "broken") {
  const db = openAgentDatabase(dir);
  const hub = new EventHub();
  const blobs = new ProductionBlobs(db, dir, clock);
  const workRoot = join(dir, "worker");
  const flow = new FlowMediaPort(db, blobs, clock, { client, workRoot, resolveVideo: () => ({ profile }), resolveMusic: () => null });
  const renderOptions = { workRoot, ...(render === "broken" ? { ffmpegPath: join(dir, "missing-ffmpeg") } : {}) };
  const port = new RealMediaGateway(new LocalRenderPort(db, blobs, clock, renderOptions), { resolveProviderPort: () => flow, clock });
  const catalog = () => ({ "video:omni-flash-1.2": flowVideoCatalogEntry(profile, model),
    ...(render === "disabled" ? {} : { "render:mixed_concat": mixedRenderCatalogEntry() }) });
  const service = new ProductionService(db, clock, hub, catalog, blobs);
  const edits = new EditService(db, clock, hub, service);
  const worker = new ProductionWorker(db, clock, hub, blobs, port);
  const tools = new BusinessTools(db, clock, catalog, undefined, blobs, undefined, service, undefined, true, client, edits);
  return { db, blobs, service, tools, worker, renderOptions, async close() {
    await edits.close();
    await worker.close();
    await port.close();
    hub.close();
    db.close();
  } };
}

for (const scenario of [
  { seconds: 5, aspectRatio: "9:16", audioMode: "native", sizes: ["1080x1920"] },
  { seconds: 15, aspectRatio: "16:9", audioMode: "none", sizes: ["1280x720"] },
  { seconds: 20, aspectRatio: "16:9", audioMode: "native", sizes: ["1920x1080", "1920x1080"] },
  { seconds: 20, aspectRatio: "16:9", audioMode: "native", sizes: ["1280x720", "1280x720"], shortFirst: true },
  { seconds: 20, aspectRatio: "9:16", audioMode: "none", sizes: ["720x1280", "720x1280"], shortFirst: true },
  { seconds: 30, aspectRatio: "9:16", audioMode: "none", sizes: ["720x1280", "720x1280"], shortFirst: true },
  { seconds: 20, aspectRatio: "9:16", audioMode: "none", sizes: ["1080x1920", "720x1280"] },
  { seconds: 20, aspectRatio: "16:9", audioMode: "native", sizes: ["1280x720", "1280x720"], failRender: true },
  { seconds: 120, aspectRatio: "16:9", audioMode: "native", sizes: Array<string>(8).fill("1280x720") },
] as const) {
  const { seconds, aspectRatio, audioMode, sizes } = scenario;
  const failRender = "failRender" in scenario;
  const shortFirst = "shortFirst" in scenario;
  const shortIndex = shortFirst ? 0 : seconds === 20 && audioMode === "native" ? 1 : -1;
  const useDirect = audioMode === "native" || shortFirst;
  test(failRender ? "Flow 本地合成失败只重剪，原片仍可取回，不重复报价或生成"
    : seconds === 30 ? "Flow 首镜少一帧，末镜没有余量时拒绝按原目标合并成 30 秒"
    : shortFirst ? `Flow 首镜少一帧 ${audioMode} direct，按原目标合并从下一镜补足 20 秒，严格指定超界仍拒绝`
    : `Flow ${seconds}s ${aspectRatio} ${audioMode} 一次确认只交原片，重开后${seconds === 20 ? "另发请求剪 15+5" : "可逐镜读取"}`, async t => {
    const dir = await mkdtemp(join(tmpdir(), "flow-originals-"));
    const quotes: FlowQuoteRequest[] = [], creates: FlowCreateTaskRequest[] = [];
    const queries: string[] = [], downloads: string[] = [];
    const client: FlowBrowserClient = {
      async quote(req) {
        const n = quotes.push(req);
        return { channel: req.channel, quoteId: `quote-${n}`, credits: 60, maxCredits: 60, unit: "flow_video_credits",
          outputCount: 1, inputDigest: flowQuoteInputDigest(req) };
      },
      async createTask(req) {
        creates.push(req);
        return { attemptId: req.attemptId, taskId: req.attemptId, channel: req.channel, unit: req.unit, state: "submitted" };
      },
      async getTask(attemptId) {
        queries.push(attemptId);
        return { attemptId, taskId: attemptId, channel: "flow_video", unit: "flow_video_credits", state: "succeeded" };
      },
      async cancelTask() { throw new Error("unexpected cancel"); },
      async downloadMedia(attemptId) {
        downloads.push(attemptId);
        const index = creates.findIndex(req => req.attemptId === attemptId);
        const finalFile = join(dir, `source-${index}.mp4`);
        // AAC 仍是 15 秒，只有视频轨短一帧。
        const duration = index === shortIndex ? 359 / 24 : 15;
        await exec("ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
          `color=c=${["red", "blue", "green", "yellow", "white", "pink", "orange", "purple"][index]}:s=${sizes[index]}:r=24:d=${duration}`,
          "-f", "lavfi", "-i", `sine=frequency=${index === 0 ? 440 : 880}:duration=15`,
          "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", finalFile]);
        const bytes = await readFile(finalFile);
        return { finalFile, sha256: createHash("sha256").update(bytes).digest("hex"), contentType: "video/mp4", sizeBytes: bytes.length };
      },
    };
    let session = openSession(dir, client, "disabled");
    t.after(async () => {
      await session.close();
      await rm(dir, { recursive: true, force: true });
    });
    const { db, tools, service, worker, blobs } = session;
    insertConversation(db, clock(), { id: scope.conversationId, ownerId: scope.ownerId, title: "海湾", createdSeq: 1, piSessionId: "session" });
    const work = createWork(db, clock(), scope, "海湾");
    const generation = `做${seconds}秒Flow${aspectRatio === "16:9" ? "横屏" : "竖屏"}，${subject}`;
    const ctx = startRequest(db, "prepare", seconds === 5 ? generation + "剪成5秒。" : generation);
    const spec = { ...intent(seconds, { aspectRatio, audioMode }), workId: work.id };
    assert.deepEqual(validatorFor("ToolPrepareProposal")({ spec }), { ok: true });
    await assert.rejects(tools.prepareProduction({ ...ctx, toolCallId: "too-long" }, { spec: { ...intent(121), workId: work.id } }), /120/);
    for (const final of [true, false]) {
      const graph = withRender({ ...intent(15), workId: work.id }, final);
      assert.deepEqual(validatorFor("ToolPrepareProposal")({ spec: graph }), { ok: true });
      await assert.rejects(tools.prepareProduction({ ...ctx, toolCallId: `render-${final}` }, { spec: graph }), /原片.*render/);
    }
    assert.equal(quotes.length, 0);
    assert.equal(db.prepare("SELECT count(*) FROM proposals").pluck().get(), 0);
    const proposal = await tools.prepareProduction(ctx, { spec });
    assert.equal((await tools.prepareProduction(ctx, { spec })).id, proposal.id);
    assert.equal(proposal.acceptanceBlocker, null);
    assert.deepEqual(validatorFor("Proposal")(proposal), { ok: true });
    assert.ok(proposal.priceDisclosure.includes(`${sizes.length * 60} flow_video_credits`));
    assert.deepEqual(proposal.spec.finalOutput, spec.finalOutput);
    assert.deepEqual(proposal.spec.operations.map(op => op.kind), sizes.map(() => "video"));
    assert.equal(proposal.spec.operations.at(-1)!.operationId, spec.finalOutput.operationId);
    assert.equal(quotes.length, sizes.length);
    assert.ok(quotes.every(q => q.parameters.durationSeconds === 15 && q.parameters.resolution === "720p"
      && q.parameters.audioMode === audioMode && q.parameters.aspectRatio === aspectRatio && q.outputCount === 1
      && q.parameters.hdMaxCredits === 5));
    assert.equal(new Set(quotes.map(q => q.prompt)).size, sizes.length);
    await worker.pollOnce();
    assert.equal(creates.length, 0);
    assert.equal(db.prepare("SELECT count(*) FROM production_runs").pluck().get(), 0);
    const accept = () => service.accept(scope.ownerId, proposal.id, { commandId: "accept", proposalDigest: proposal.digest });
    const { run, replayed } = accept();
    assert.equal(replayed, false);
    const replay = accept();
    assert.equal(replay.replayed, true);
    assert.equal(replay.run.id, run.id);
    assert.equal(db.prepare("SELECT count(*) FROM user_actions WHERE proposal_id=?").pluck().get(proposal.id), 1);
    assert.equal(db.prepare("SELECT count(*) FROM authorizations WHERE proposal_id=?").pluck().get(proposal.id), 1);
    for (let i = 0; i < sizes.length; i++) {
      await worker.pollOnce();
      await worker.pollOnce();
      const progress = await tools.readRun(ctx, { runId: run.id });
      assert.equal(progress.state, i === sizes.length - 1 ? "succeeded" : "running", progress.issue?.message);
      assert.equal(progress.operations[i]!.state, "succeeded");
      assert.equal(progress.outputRevisions.length, i + 1);
      assert.ok(progress.operations[i]!.media?.blobId);
    }
    await worker.pollOnce();
    const result = toRun(db, runRow(db, run.id));
    assert.deepEqual(validatorFor("Run")(result), { ok: true });
    assert.deepEqual(result.origin, { kind: "proposal", proposalId: proposal.id });
    assert.deepEqual(creates.map(req => req.prompt), quotes.map(req => req.prompt));
    assert.equal(new Set(creates.map(req => req.attemptId)).size, sizes.length);
    assert.deepEqual(queries, creates.map(req => req.attemptId));
    assert.deepEqual(downloads, queries);
    assert.equal(result.operations.length, sizes.length);
    assert.deepEqual(result.operations.map(op => op.kind), sizes.map(() => "video"));
    assert.equal(new Set(result.outputRevisions.map(ref => ref.artifactId)).size, sizes.length);
    const originals = result.operations.map(op => blobs.get(scope.ownerId, op.media!.blobId));
    assert.equal(new Set(originals.map(o => o.id)).size, sizes.length);
    const attempts = attemptsFor(db, run.id);
    assert.equal(attempts.length, sizes.length);
    for (const [i, op] of result.operations.entries()) {
      const revision = operationOutputRevision(db, run.id, op.operationId)!;
      assert.deepEqual(result.outputRevisions[i], { artifactId: revision.artifact_id, revisionId: revision.id });
      assert.equal(JSON.parse(revision.content_json).blobId, originals[i]!.id);
      assert.equal(revision.creation_binding_json !== null, i === sizes.length - 1);
      const facts = await probeVideoFile(blobs.filePath(originals[i]!.digest));
      assert.equal(`${facts.width}x${facts.height}`, sizes[i]);
      const short = i === shortIndex;
      assert.equal(facts.frameCount, short ? 359 : 360);
      assert.equal(facts.videoDurationMs, short ? 14958 : 15000);
      assert.equal(facts.hasAudio, audioMode === "native");
      if (short && audioMode === "none") {
        assert.ok(facts.durationMs === 14958 || facts.durationMs === 14959);
        assert.equal(JSON.parse(revision.content_json).durationMs, facts.durationMs);
      }
      if (facts.hasAudio) assert.equal(facts.audioDurationMs, 15000);
      const { providerReceiptId, ...usage } = completedUsage(db, attempts[i]!.id).usage!;
      assert.equal(providerReceiptId, creates[i]!.attemptId);
      assert.deepEqual(op.usage, usage);
      assert.deepEqual(usage, { width: facts.width, height: facts.height, mediaDurationMs: 15000,
        resolution: sizes[i]!.includes("1080") ? "1080p" : "720p", externalUnit: "flow_video_credits", estimatedExternalAmount: 60,
        flow: { channel: "flow_video", quoteId: `quote-${i + 1}`, creditsQuoted: 60, outputCount: 1 } });
    }
    assert.deepEqual(batchToRuns(db, [runRow(db, run.id)]), [result]);
    const suggest = { action: "suggest", workId: work.id, mode: "highlights", goal: "自动剪成5秒", targetMs: 5000,
      sources: [result.outputRevisions[0]!] } satisfies ToolEditVideo;
    const rejectSuggestion = async (context: RequestContext) => {
      assert.deepEqual(validatorFor("ToolEditVideo")(suggest), { ok: true });
      await assert.rejects(session.tools.editVideo({ ...context, toolCallId: "suggest" }, suggest), { code: "AUTHORIZATION_REQUIRED" });
      assert.equal(session.db.prepare("SELECT count(*) FROM edit_jobs").pluck().get(), 0);
      assert.deepEqual(await session.tools.editVideo({ ...context, toolCallId: "read" }, { action: "read" }), []);
    };
    if (seconds === 5) await t.test("生成同轮即使提到剪辑也不能启动原片分析", () => rejectSuggestion(ctx));
    if (seconds === 20) {
      await assert.rejects(tools.editVideo({ ...ctx, toolCallId: "auto-cut" }, { action: "direct", workId: work.id,
        clips: [{ source: result.outputRevisions[0]!, startMs: 0, endMs: 5000 }] }), /另发消息/);
      const original = originals[1]!;
      await assert.rejects(tools.renderProject({ ...ctx, toolCallId: "auto-merge" }, {
        workId: work.id, title: "合并", scope: "原片合并", purpose: "draft", inputSources: [], reviewInputs: [],
        operations: [{ operationId: "mix", outputSlot: "out", target: finalVideoTarget(),
          inputs: [{ kind: "blob", blobId: original.id, digest: original.digest }],
          parameters: { assembly: "ordered_concat", format: "mp4" } }],
      }), /另发消息/);
    }
    assert.equal(db.prepare("SELECT count(*) FROM production_runs").pluck().get(), 1);
    finishRequest(db);
    await session.close();
    session = openSession(dir, client, failRender ? "broken" : "enabled");
    const check = startRequest(session.db, "progress", seconds === 20 ? "看看进度，先别剪" : "逐镜列出已经生成的原片，先别剪。", run.id);
    const raw = await session.tools.readRun(check, { runId: run.id });
    assert.deepEqual(raw, result);
    assert.equal(raw.origin.kind, "proposal");
    const frozen = await session.tools.readProposal(check, { proposalId: raw.origin.proposalId });
    assert.deepEqual(frozen.spec, proposal.spec);
    assert.ok("type" in frozen.spec && frozen.spec.scope.includes(`目标 ${seconds} 秒`));
    assert.deepEqual(frozen.spec.operations.map(op => op.operationId), raw.operations.map(op => op.operationId));
    assert.deepEqual(frozen.spec.operations.map(op => op.inputs[0]), quotes.map(q => ({ kind: "text", text: q.prompt })));
    if (seconds === 5 || seconds === 20) {
      await t.test("重开后只看进度、先别剪，误调 suggest 不写编辑记录", () => rejectSuggestion(check));
    }
    if (seconds === 5) await t.test("另发自动剪指令后正常创建建议，后续可只读查询", async () => {
      finishRequest(session.db);
      const auto = startRequest(session.db, "auto", "帮我自动剪成5秒。", run.id);
      const job = await session.tools.editVideo(auto, suggest);
      assert.ok(!Array.isArray(job) && "jobId" in job);
      assert.equal(session.db.prepare("SELECT request_id FROM edit_jobs WHERE id=?").pluck().get(job.jobId), auto.requestId);
      finishRequest(session.db);
      const query = startRequest(session.db, "query", "查看进度，先别剪。", run.id);
      const read = await session.tools.editVideo(query, { action: "read", jobId: job.jobId });
      assert.ok(!Array.isArray(read) && "jobId" in read && read.jobId === job.jobId);
    });
    if (seconds === 15) await t.test("同一作品的普通上传仍可直接申请选段建议", async () => {
      finishRequest(session.db);
      const select = startRequest(session.db, "select", "挑出上传视频里最精彩的5秒。", run.id);
      // 复用本地带声音的测试文件，和本场景交付的静音原片是不同的素材。
      const blob = await session.blobs.persistFromFileAsync(scope.ownerId, scope.conversationId, join(dir, "source-0.mp4"), "video/mp4", 15000);
      assert.notEqual(blob.id, originals[0]!.id);
      const artifactId = "upload";
      session.db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'video',0,?,?,?)")
        .run(artifactId, scope.conversationId, scope.ownerId, artifactId, nextSeq(session.db, "artifacts", scope.conversationId), clock(), clock());
      const revision = insertRevision(session.db, clock(), getArtifactRow(session.db, scope.ownerId, artifactId)!, null, {
        title: artifactId, kind: "video", content: { format: "media", mimeType: "video/mp4", blobId: blob.id, durationMs: 15000 },
      }, null, "user_upload");
      const job = await session.tools.editVideo(select, { ...suggest, sources: [{ artifactId, revisionId: revision.id }] });
      assert.ok(!Array.isArray(job) && "jobId" in job);
    });
    if (seconds === 30) {
      finishRequest(session.db);
      const merge = startRequest(session.db, "merge", "按原目标合并成30秒", run.id);
      await assert.rejects(session.tools.editVideo(merge, { action: "direct", workId: raw.workId, clips: [
        { source: raw.outputRevisions[0]!, startMs: 0, endMs: 15000 },
        { source: raw.outputRevisions[1]!, startMs: 0, endMs: 15000 },
      ] }), { code: "INVALID_INPUT", message: /起取 15\.0s.*可用时长 14\.958s/ });
    }
    if (seconds !== 20) {
      assert.equal(session.db.prepare("SELECT count(*) FROM production_runs").pluck().get(), 1);
      return;
    }
    const direct = async (context: RequestContext, edit: Extract<ToolEditVideo, { action: "direct" }>) => {
      assert.deepEqual(validatorFor("ToolEditVideo")(edit), { ok: true });
      const admitted = await session.tools.editVideo({ ...context, toolCallId: "edit" }, edit);
      assert.ok(!Array.isArray(admitted) && admitted.runId);
      return admitted.runId;
    };
    const clips = [
      { source: raw.outputRevisions[0]!, startMs: 0, endMs: 15000 },
      { source: raw.outputRevisions[1]!, startMs: 0, endMs: 5000 },
    ] as const;
    const edit = { action: "direct", workId: raw.workId, clips: [...clips] } satisfies ToolEditVideo;
    const project: ToolRenderProject = {
      workId: raw.workId, title: "海湾", purpose: "draft", scope: "合并两镜，15+5 秒", inputSources: [], reviewInputs: [],
      operations: [{ operationId: "mix", outputSlot: "out", target: finalVideoTarget(),
        inputs: originals.map(o => ({ kind: "blob", blobId: o.id, digest: o.digest })),
        parameters: { assembly: "mixed_concat", format: "mp4", width: 720, height: 1280, segmentIds: ["first", "last"],
          segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 15000, originalGain: 0 },
            { kind: "video", inputSlot: 1, startMs: 0, durationMs: 5000, originalGain: 0 }] } }],
    };
    assert.deepEqual(validatorFor("ToolRenderProject")(project), { ok: true });
    await assert.rejects(direct(check, edit), { code: "AUTHORIZATION_REQUIRED" });
    await assert.rejects(session.tools.renderProject(check, project), { code: "AUTHORIZATION_REQUIRED" });
    assert.deepEqual(await session.tools.readRun(check, { runId: run.id }), result);
    assert.equal(session.db.prepare("SELECT count(*) FROM production_runs").pluck().get(), 1);
    finishRequest(session.db);
    if (shortFirst && audioMode === "none") {
      const progress = startRequest(session.db, "status", "查看进度，合并好了没", run.id);
      await assert.rejects(direct(progress, edit), { code: "AUTHORIZATION_REQUIRED" });
      await rejectSuggestion(progress);
      assert.equal(session.db.prepare("SELECT count(*) FROM production_runs").pluck().get(), 1);
      finishRequest(session.db);
    }
    const exact = `按原目标合并成20秒，第一镜前15秒，再接第二镜前5秒。${audioMode === "none" ? "竖屏720p，保持静音。" : "保留原声。"}`;
    if (shortFirst) {
      const strict = startRequest(session.db, "strict", exact, run.id);
      await assert.rejects(direct(strict, edit), { code: "INVALID_INPUT",
        message: audioMode === "none" ? /第 1 段超出原片范围/ : /起取 15\.0s.*可用时长 14\.958s/ });
      assert.equal(session.db.prepare("SELECT count(*) FROM production_runs").pluck().get(), 1);
      finishRequest(session.db);
    }
    const editCtx = startRequest(session.db, "follow-up", shortFirst
      ? audioMode === "none" ? "按原目标合并成20秒" : "按原目标合并成20秒，保留原声。" : exact, run.id);
    if (shortFirst && audioMode === "none") {
      await assert.rejects(direct(editCtx, { ...edit, clips: [clips[0]] }), /超出原片范围/);
      await assert.rejects(direct(editCtx, { ...edit, clips: [{ ...clips[0], endMs: 15001 }, clips[1]] }), /超出原片范围/);
      assert.equal(session.db.prepare("SELECT count(*) FROM production_runs").pluck().get(), 1);
    }
    if (!useDirect) {
      await assert.rejects(session.tools.renderProject(editCtx, { ...project, purpose: "production" }), /组审阅认可/);
    }
    const cutId = useDirect ? await direct(editCtx, edit)
      : (await session.tools.renderProject({ ...editCtx, toolCallId: "render" }, project)).run.id;
    if (shortFirst) {
      const { spec } = snapshotFor(session.db, runRow(session.db, cutId));
      const params = spec.operations[0].parameters;
      assert.ok("assembly" in params && params.assembly === "mixed_concat");
      assert.deepEqual(params.segments.map(s => s.durationMs), [14958, 5042]);
    }
    const readCut = async (context: RequestContext, runId: string) => {
      await session.worker.pollOnce();
      const cut = await session.tools.readRun(context, { runId });
      assert.notEqual(cut.id, raw.id);
      assert.deepEqual(cut.origin, { kind: "local_request", requestId: context.requestId });
      assert.equal(cut.finance, null);
      assert.deepEqual(cut.operations.map(op => op.kind), ["render"]);
      assert.deepEqual([quotes.length, creates.length, queries.length, downloads.length], [2, 2, 2, 2]);
      assert.equal(session.db.prepare("SELECT count(*) FROM proposals").pluck().get(), 1);
      assert.equal(session.db.prepare("SELECT count(*) FROM authorizations").pluck().get(), 1);
      assert.deepEqual(await session.tools.readRun(context, { runId: raw.id }), raw);
      for (const original of originals) {
        const file = session.blobs.filePath(original.digest);
        assert.equal(createHash("sha256").update(await readFile(file)).digest("hex"), original.digest);
      }
      return cut;
    };
    let cut = await readCut(editCtx, cutId);
    if (useDirect) assert.deepEqual(cut.inputRevisions, clips.map(clip => clip.source));
    if (failRender) {
      assert.equal(cut.state, "failed");
      assert.equal(cut.operations[0]!.state, "failed");
      assert.match(cut.issue!.message, /ENOENT/);
      assert.deepEqual(cut.outputRevisions, []);
      delete session.renderOptions.ffmpegPath;
      finishRequest(session.db);
      const retry = startRequest(session.db, "retry", "只用已有原片重剪，先取第二镜第 8 到 9 秒，再接第一镜第 2 到 3 秒。", raw.id);
      const recovered = await session.tools.readRun(retry, { runId: raw.id });
      const retryId = await direct(retry, { action: "direct", workId: recovered.workId, clips: [
        { source: recovered.outputRevisions[1]!, startMs: 8000, endMs: 9000 },
        { source: recovered.outputRevisions[0]!, startMs: 2000, endMs: 3000 },
      ] });
      assert.notEqual(retryId, cutId);
      cut = await readCut(retry, retryId);
      assert.deepEqual(cut.inputRevisions, [...raw.outputRevisions].reverse());
    }
    assert.equal(cut.state, "succeeded", cut.issue?.message);
    assert.equal(cut.outputRevisions.length, 1);
    assert.ok(raw.outputRevisions.every(ref => ref.artifactId !== cut.outputRevisions[0]!.artifactId));
    const cutBinding = JSON.parse(operationOutputRevision(session.db, cut.id, cut.operations[0]!.operationId)!.creation_binding_json!);
    const rawBinding = JSON.parse(operationOutputRevision(session.db, raw.id, raw.operations.at(-1)!.operationId)!.creation_binding_json!);
    assert.equal(cutBinding.purpose, "draft");
    assert.notEqual(cutBinding.groupId, rawBinding.groupId);
    const output = session.blobs.get(scope.ownerId, cut.operations[0]!.media!.blobId);
    assert.ok(originals.every(original => original.id !== output.id));
    const file = session.blobs.filePath(output.digest);
    const facts = await probeVideoFile(file);
    assert.equal(`${facts.width}x${facts.height}`, audioMode === "none" ? "720x1280" : sizes[0]);
    const duration = failRender ? 2 : 20;
    assert.equal(facts.frameCount, duration * 24);
    assert.equal(facts.videoDurationMs, duration * 1000);
    assert.equal(facts.audioDurationMs, duration * 1000);
    if (failRender) {
      const { stdout } = await exec("ffmpeg", ["-v", "error", "-i", file, "-vf", "fps=1,scale=1:1",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { encoding: "buffer" });
      assert.ok(stdout[2]! > 180 && stdout[0]! < 60 && stdout[3]! > 180 && stdout[5]! < 60, "应先蓝后红");
      return;
    }
    for (const [time, channel] of [["14.9", 0], ["15.1", 2], ["19.9", 2]] as const) {
      const { stdout } = await exec("ffmpeg", ["-v", "error", "-ss", time, "-i", file, "-frames:v", "1",
        "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { encoding: "buffer" });
      assert.ok(stdout[channel]! > 180, `成片 ${time} 秒画面顺序错误`);
    }
    if (audioMode === "native") {
      for (const [time, hz] of [["14", 440], ["16", 880]] as const) {
        const { stdout } = await exec("ffmpeg", ["-v", "error", "-ss", time, "-i", file, "-t", "0.5", "-ac", "1",
          "-ar", "8000", "-f", "s16le", "pipe:1"], { encoding: "buffer" });
        let crossings = 0;
        for (let i = 2; i < stdout.length; i += 2) {
          if ((stdout.readInt16LE(i) < 0) !== (stdout.readInt16LE(i - 2) < 0)) crossings++;
        }
        assert.ok(Math.abs(crossings - hz) <= 3, `第 ${time} 秒应为 ${hz}Hz 原声，实测半秒过零 ${crossings} 次`);
      }
    } else {
      // 既有 mixed_concat 总会封装音轨，无声剪辑的解码采样应全部为静音。
      const { stdout } = await exec("ffmpeg", ["-v", "error", "-i", file, "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1"],
        { encoding: "buffer" });
      assert.ok(stdout.length >= 20 * 8000 * 2 && stdout.every(byte => byte === 0));
    }
  });
}
