import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import {
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentTools,
  validateToolArguments,
  type JsonObject,
  type Tool,
} from "@earendil-works/pi-ai";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import { PiRuntimeHost } from "../src/server/agent/pi-runtime.js";
import {
  buildAgentTools,
  BusinessTools,
} from "../src/server/agent/pi-tools.js";
import type { ToolPrepareProposal, ToolRenderProject } from "../src/shared/agent/generated/contracts.js";

const DIGEST = "a".repeat(64);

const makeRenderArgs = (outputSlot: string | number): JsonObject => ({
  workId: "work_1",
  title: "测试成片",
  scope: "本地合并",
  purpose: "draft",
  inputSources: [],
  reviewInputs: [],
  operations: [{
    operationId: "render_1",
    outputSlot,
    inputs: [{ kind: "blob", blobId: "blob_1", digest: DIGEST }],
    parameters: { assembly: "ordered_concat", fps: 24, width: 1280, height: 720, format: "mp4" },
    target: {
      group: { mode: "create", key: "g1", title: "成片", nextIntent: null },
      item: { mode: "create", key: "i1", label: "成片", role: "video", required: true },
    },
  }],
});

const makeProposalArgs = (outputSlot: string | number): JsonObject => ({
  spec: {
    workId: "work_1",
    title: "生成单镜",
    scope: "生成一条视频",
    purpose: "draft",
    inputSources: [],
    reviewInputs: [],
    maxSpend: { currency: "CNY", amountMinor: 100 },
    operations: [{
      operationId: "op_video_1",
      outputSlot,
      inputs: [{ kind: "text", text: "雨天骑车镜头" }],
      kind: "video",
      model: { providerId: "p1", modelId: "m1", connectionId: "conn_1", configurationRevisionId: "cfg_1" },
      parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none", outputCount: 1 },
    }],
    finalOutput: { operationId: "op_video_1", outputSlot },
  },
});

describe("Pi 工具最小字段提示与严格参数拒绝", () => {
  test("prepare_production / render_project：模型可见提示与错误参数仍拒", () => {
    const fakeTools = Object.create(BusinessTools.prototype) as BusinessTools;
    const defs = buildAgentTools({ current: null }, fakeTools, { blobs: {} as never });
    const prepTool = defs.find(d => d.name === "prepare_production")!;
    const renderTool = defs.find(d => d.name === "render_project")!;

    // prepare_production & render_project：最短描述明示字符串 outputSlot 示例，不破坏严格数字拒绝
    assert.match(prepTool.description, /outputSlot 为字符串槽 ID（如 "video"\/"audio"，非数字）/);
    assert.match(renderTool.description, /outputSlot 为字符串槽 ID（如 "video"，非数字）/);
    assert.throws(
      () => validateToolArguments(prepTool as never, {
        type: "toolCall", id: "tc-p0", name: "prepare_production",
        arguments: makeProposalArgs(0),
      }),
      /outputSlot.*must be string/s,
    );
    assert.throws(
      () => validateToolArguments(renderTool as never, {
        type: "toolCall", id: "tc-r0", name: "render_project",
        arguments: makeRenderArgs(0),
      }),
      /outputSlot.*must be string/s,
    );
    assert.equal(
      (validateToolArguments(prepTool as never, {
        type: "toolCall", id: "tc-p1", name: "prepare_production",
        arguments: makeProposalArgs("video"),
      }) as ToolPrepareProposal).spec.operations[0]!.outputSlot,
      "video",
    );
    assert.equal(
      (validateToolArguments(renderTool as never, {
        type: "toolCall", id: "tc-r1", name: "render_project",
        arguments: makeRenderArgs("video"),
      }) as ToolRenderProject).operations[0]!.outputSlot,
      "video",
    );
  });

  test("PiRuntimeHost 会话实证：模型实际收到的工具声明含约束且非法调用被拦截", { timeout: 30_000 }, async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-pi-tool-hints-"));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const fakeTools = Object.create(BusinessTools.prototype) as BusinessTools;
    const allTools = buildAgentTools({ current: null }, fakeTools, { blobs: {} as never });
    const host = new PiRuntimeHost({
      dataDir: dir,
      skillsRoot: defaultSkillsRoot,
      faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] },
    });
    await host.init();
    t.after(() => host.dispose());

    const sel = await host.modelForBinding({
      providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "c1", configurationRevisionId: "r1",
    });
    const { session } = await host.openConversationSession(
      "conv-pi-hints", "s1", allTools, allTools.map(tool => tool.name), sel, undefined,
      () => null, () => null,
    );
    t.after(() => session.dispose());

    session.setActiveToolsByName(allTools.map(tool => tool.name));
    let normalTools: Tool[] = [];
    let renderBlocked = false;
    host.faux!.setResponses([
      ctx => {
        normalTools = getCurrentTools(ctx.messages);
        return fauxAssistantMessage([fauxToolCall("render_project", makeRenderArgs(0))]);
      },
      ctx => {
        renderBlocked = Boolean(ctx.messages.filter(m => m.role === "toolResult").at(-1)?.isError);
        return fauxAssistantMessage("ok");
      },
    ]);
    await session.prompt("检查普通域工具");
    assert.match(normalTools.find(t => t.name === "prepare_production")!.description, /outputSlot 为字符串槽 ID.*"video"/);
    assert.match(normalTools.find(t => t.name === "render_project")!.description, /outputSlot 为字符串槽 ID.*"video"/);
    assert.equal(renderBlocked, true);
  });
});
