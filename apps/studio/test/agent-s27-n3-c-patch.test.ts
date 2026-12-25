import assert from "node:assert/strict";
import { test } from "node:test";
import { validateToolArguments, type JsonObject, type Tool } from "@earendil-works/pi-ai";
import { AgentError } from "../src/server/agent/errors.js";
import { sanitizeGeminiToolSchema } from "../src/server/agent/pi-runtime.js";
import { buildAgentTools, BusinessTools } from "../src/server/agent/pi-tools.js";
import { patchEdit, patchSourceRevisionIds } from "../src/server/agent/source-edit.js";
import { validatorFor } from "../src/server/agent/validate.js";
import type { ToolEditVideo } from "../src/shared/agent/generated/contracts.js";

test("局改来源、换画定位的原合同与 Pi 1.4 工具声明及 Gemini 净化一致", () => {
  const schema = validatorFor("ToolEditVideo");
  const tools = buildAgentTools({ current: null }, Object.create(BusinessTools.prototype));
  const edit = tools.find(tool => tool.name === "edit_video")! as Tool;
  const run = { runId: "run-A", baseRevisionId: "rev-A" };
  const upload = { workId: "work-A", sourceVideo: { artifactId: "video-A", revisionId: "rev-A" } };
  const check = (target: JsonObject, location: JsonObject, ok: boolean) => {
    const args = { action: "patch", ...target, pictureReplacements: [{
      source: { artifactId: "video-B", revisionId: "rev-B" }, sourceStartMs: 0, ...location,
    }] };
    assert.equal(schema(args).ok, ok, JSON.stringify(args));
    const validate = () => validateToolArguments(edit, { type: "toolCall", id: "tool-1", name: edit.name, arguments: args });
    if (ok) assert.deepEqual(validate(), args);
    else assert.throws(validate);
  };
  const range = { startMs: 0, endMs: 2400 };
  check(upload, range, true);
  check(upload, { shotIndex: 1 }, false);
  for (const target of [{}, { ...run, ...upload }, { ...run, workId: "other" }, { runId: run.runId },
    { ...upload, runId: run.runId }, { ...run, sourceVideo: upload.sourceVideo }]) check(target, range, false);
  for (const location of [range, { shotIndex: 9 }, { segmentId: "cut-9" }]) check(run, location, true);
  for (const location of [{}, { shotIndex: 9, segmentId: "cut-9" }, { startMs: 0 }, { endMs: 2400 },
    { shotIndex: 9, startMs: 0 }, { segmentId: "cut-9", ...range }]) check(run, location, false);

  // 独立视频严格拒绝工程专属字段
  for (const extra of [
    { segmentGains: [{ shotIndex: 1, gain: 0.5 }] },
    { narrationGain: 0.8 },
    { restoreRunId: "run-0", restoreRevisionId: "rev-0" },
  ]) {
    const args = { action: "patch", ...upload, ...extra };
    assert.equal(schema(args).ok, false, JSON.stringify(args));
    assert.throws(() => validateToolArguments(edit, { type: "toolCall", id: "tool-2", name: edit.name, arguments: args }));
  }

  // Gemini 净化后保留双来源 anyOf 与换画定位三选一 anyOf，且零 allOf/if/then/布尔 false
  const sanitized = sanitizeGeminiToolSchema(edit.parameters);
  const raw = JSON.stringify(sanitized);
  assert.equal(raw.includes("\"allOf\""), false);
  assert.equal(raw.includes("\"if\""), false);
  assert.equal(raw.includes("\"then\""), false);
  assert.equal(raw.includes("\"workId\":false"), false);
  assert.equal(raw.includes("\"runId\":false"), false);
  const patchBranches = ((sanitized as { anyOf?: Array<{ properties?: Record<string, unknown> }> }).anyOf ?? [])
    .filter(b => (b.properties?.action as { enum?: unknown[] } | undefined)?.enum?.[0] === "patch");
  assert.equal(patchBranches.length, 2);
});

test("patchSourceRevisionIds 与 patchEdit 强类型分支及运行时双层防御边界", () => {
  type PatchInput = Extract<ToolEditVideo, { action: "patch" }>;
  const runPatch: PatchInput = {
    action: "patch",
    runId: "run-1",
    baseRevisionId: "rev-base",
    pictureReplacements: [
      { shotIndex: 1, source: { artifactId: "art-rep", revisionId: "rev-rep" } },
      { segmentId: "seg-2", source: { artifactId: "art-rep2", revisionId: "rev-rep2" } },
      { startMs: 1000, endMs: 2000, source: { artifactId: "art-rep3", revisionId: "rev-rep3" } },
    ],
    music: { source: { artifactId: "art-bgm", revisionId: "rev-bgm" } },
    visualPatches: [{
      kind: "image_patch",
      startMs: 0,
      endMs: 500,
      keyframes: [{ timeMs: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.2 }],
      source: { artifactId: "art-img", revisionId: "rev-img" },
    }],
  };
  assert.deepEqual(
    patchSourceRevisionIds(runPatch),
    ["rev-rep", "rev-rep2", "rev-rep3", "rev-bgm", "rev-img"],
    "运行底稿 patch 应提取全部替换素材、音乐与图片贴片修订",
  );

  const standalonePatch: PatchInput = {
    action: "patch",
    workId: "work-1",
    sourceVideo: { artifactId: "art-src", revisionId: "rev-src" },
    pictureReplacements: [
      { startMs: 0, endMs: 1200, source: { artifactId: "art-rep", revisionId: "rev-rep" } },
    ],
  };
  assert.deepEqual(
    patchSourceRevisionIds(standalonePatch),
    ["rev-src", "rev-rep"],
    "独立视频 patch 应包含源视频与替换素材修订",
  );

  // 运行时纵深防御：即使绕过 JSON Schema 直接传入非法组合对象，patchEdit 仍须以 INVALID_INPUT 拒绝
  const invokePatchEditRaw = (rawInput: Record<string, unknown>) =>
    Reflect.apply(patchEdit, undefined, [undefined, undefined, { ownerId: "o", conversationId: "c" }, rawInput]);
  const assertInvalid = (rawInput: Record<string, unknown>, pattern: RegExp, label: string) => {
    assert.throws(
      () => invokePatchEditRaw(rawInput),
      (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT" && pattern.test(err.message),
      label,
    );
  };

  assertInvalid(
    { action: "patch", runId: "r1", baseRevisionId: "rev1", workId: "w1", sourceVideo: { artifactId: "a", revisionId: "v" }, originalGain: 0.5 },
    /二选一/,
    "双来源共存须拒绝",
  );
  assertInvalid(
    { action: "patch", workId: "w1", originalGain: 0.5 },
    /workId 和 sourceVideo/,
    "独立视频仅传 workId 缺 sourceVideo 须拒绝",
  );
  assertInvalid(
    { action: "patch", workId: "w1", sourceVideo: { artifactId: "a", revisionId: "v" }, restoreRunId: "r0", restoreRevisionId: "v0", originalGain: 0.5 },
    /restoreRunId/,
    "独立视频携带 restoreRunId 须拒绝",
  );
  assertInvalid(
    { action: "patch", workId: "w1", sourceVideo: { artifactId: "a", revisionId: "v" }, segmentGains: [{ shotIndex: 1, gain: 0.5 }] },
    /逐镜调音量/,
    "独立视频携带 segmentGains 须拒绝",
  );
  assertInvalid(
    { action: "patch", workId: "w1", sourceVideo: { artifactId: "a", revisionId: "v" }, narrationGain: 0.7 },
    /narrationGain/,
    "独立视频携带 narrationGain 须拒绝",
  );
});
