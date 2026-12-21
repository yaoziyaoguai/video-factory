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
import { PiRuntimeHost, sanitizeGeminiToolSchema } from "../src/server/agent/pi-runtime.js";
import {
  buildAgentTools,
  buildTextDraftDeliveryTool,
  BusinessTools,
} from "../src/server/agent/pi-tools.js";
import {
  DELIVER_TEXT_DRAFT_TOOL_NAME,
  normalizeTextDraftDeliveryPlan,
  TEXT_CREATION_TOOLS,
  type TextCreationDomain,
} from "../src/server/agent/text-creation-domain.js";
import type { ToolPrepareProposal, ToolRenderProject } from "../src/shared/agent/generated/contracts.js";

const NOW = "2026-12-21T12:00:00.000Z";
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
  test("prepare_production / render_project / deliver_text_draft：模型可见提示与错误参数仍拒", () => {
    const fakeTools = Object.create(BusinessTools.prototype) as BusinessTools;
    const defs = buildAgentTools({ current: null }, fakeTools, { blobs: {} as never });
    const prepTool = defs.find(d => d.name === "prepare_production")!;
    const renderTool = defs.find(d => d.name === "render_project")!;
    const textTool = buildTextDraftDeliveryTool({ current: null }, {} as never, () => NOW);

    // 1) prepare_production & render_project：最短描述明示字符串 outputSlot 示例，不破坏严格数字拒绝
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

    // 2) deliver_text_draft：字段说明在原始与 Gemini 展开视图均可见，且 sourceSectionIds:[] 与缺 workId 仍被拒
    assert.match(textTool.description, /reviewGroups\[\]\.workId/);
    assert.match(textTool.description, /新建组\/项省 groupId\/itemId（禁自编）/);
    assert.match(textTool.description, /纯口播只交 narrationText 省 text/);
    const gemText = sanitizeGeminiToolSchema(textTool.parameters) as {
      properties: {
        items: {
          items: {
            required?: string[];
            properties: {
              text: { description?: string };
              narrationText: { description?: string };
              sections: { description?: string; items: { properties: { sourceSectionIds: { description?: string; minItems?: number } } } };
            };
          };
        };
        reviewGroups: {
          items: {
            properties: {
              workId: { type?: string; description?: string };
              group: { properties: { groupId: { type?: string; description?: string }; key: { type?: string } } };
              items: {
                items: {
                  properties: {
                    itemId: { type?: string; description?: string };
                    key: { type?: string };
                    reviewInputs: { description?: string };
                  };
                };
              };
            };
          };
        };
      };
    };
    const itemSchema = gemText.properties.items.items;
    const srcSec = itemSchema.properties.sections.items.properties.sourceSectionIds;
    const rgProps = gemText.properties.reviewGroups.items.properties;
    const workId = rgProps.workId;
    assert.deepEqual(itemSchema.required, ["title", "kind"]);
    assert.match(String(itemSchema.properties.text.description), /可省略.*勿重复/);
    assert.match(String(itemSchema.properties.narrationText.description), /纯口播.*省略 text/);
    assert.match(String(itemSchema.properties.sections.description), /仅结构化\/原分段修订/);
    assert.equal(srcSec.minItems, 1);
    assert.match(String(srcSec.description), /非空数组.*省略.*勿传 \[\]/);
    assert.equal(workId.type, "string");
    assert.match(String(workId.description), /reviewGroups\[\].*未传 newWorkTitle 时必填.*传 newWorkTitle 时省略/);
    assert.equal(rgProps.group.properties.groupId.type, "string");
    assert.match(String(rgProps.group.properties.groupId.description), /新建须省略.*禁自编.*reviewInputs/);
    assert.equal(rgProps.group.properties.key.type, "string");
    assert.equal(rgProps.items.items.properties.itemId.type, "string");
    assert.match(String(rgProps.items.items.properties.itemId.description), /新建须省略.*禁自编.*reviewInputs/);
    assert.equal(rgProps.items.items.properties.key.type, "string");
    assert.match(String(rgProps.items.items.properties.reviewInputs.description), /已认可来源/);

    assert.throws(
      () => validateToolArguments(textTool as never, {
        type: "toolCall", id: "tc-t0", name: DELIVER_TEXT_DRAFT_TOOL_NAME,
        arguments: {
          items: [{ title: "分镜", kind: "script", text: "", sections: [{ id: "s1", title: "镜1", text: "内容", sourceSectionIds: [] }] }],
          reviewGroups: [{ workId: "work_1", group: { title: "分镜" }, items: [{ itemIndex: 0, label: "分镜", role: "storyboard" }] }],
        },
      }),
      /sourceSectionIds.*fewer than 1/s,
    );
    assert.throws(
      () => validateToolArguments(textTool as never, {
        type: "toolCall", id: "tc-t0b", name: DELIVER_TEXT_DRAFT_TOOL_NAME,
        arguments: {
          items: [{ title: "分镜", kind: "script", sections: [] }],
          reviewGroups: [{ workId: "work_1", group: { title: "分镜" }, items: [{ itemIndex: 0, label: "分镜", role: "storyboard" }] }],
        },
      }),
      /sections.*fewer than 1/s,
    );
    assert.throws(
      () => validateToolArguments(textTool as never, {
        type: "toolCall", id: "tc-t0c", name: DELIVER_TEXT_DRAFT_TOOL_NAME,
        arguments: {
          items: [{ title: "口播", kind: "script", text: 123, narrationText: "两句口播。" }],
        },
      }),
      /text.*must be string/s,
    );
    assert.throws(
      () => validateToolArguments(textTool as never, {
        type: "toolCall", id: "tc-t0d", name: DELIVER_TEXT_DRAFT_TOOL_NAME,
        arguments: {
          items: [{ title: "口播", kind: "script", narrationText: 123 }],
        },
      }),
      /narrationText.*must be string/s,
    );
    assert.throws(
      () => validateToolArguments(textTool as never, {
        type: "toolCall", id: "tc-t0e", name: DELIVER_TEXT_DRAFT_TOOL_NAME,
        arguments: {
          items: [{ title: "分镜", kind: "script", text: "内容" }],
          reviewGroups: [{ workId: "work_1", group: { groupId: 0 }, items: [{ itemIndex: 0, itemId: 0 }] }],
        },
      }),
      /groupId.*must be string/s,
    );
    assert.throws(
      () => validateToolArguments(textTool as never, {
        type: "toolCall", id: "tc-t1", name: DELIVER_TEXT_DRAFT_TOOL_NAME,
        arguments: {
          items: [{ title: "分镜", kind: "script", text: "内容" }],
          reviewGroups: [{ workId: 0, group: { title: "分镜" }, items: [{ itemIndex: 0, label: "分镜", role: "storyboard" }] }],
        },
      }),
      /workId.*must be string/s,
    );
    assert.throws(
      () => normalizeTextDraftDeliveryPlan({
        items: [{ title: "分镜", kind: "script", text: "内容" }],
        reviewGroups: [{ group: { title: "分镜" }, items: [{ itemIndex: 0, label: "分镜", role: "storyboard" }] }],
      }),
      /未提供 newWorkTitle 时，reviewGroups 必须提供既有 workId/,
    );
    const okPlan = normalizeTextDraftDeliveryPlan(validateToolArguments(textTool as never, {
      type: "toolCall", id: "tc-t2", name: DELIVER_TEXT_DRAFT_TOOL_NAME,
      arguments: {
        items: [{ title: "分镜", kind: "script", text: "", sections: [{ id: "s1", title: "镜1", text: "无引用省略" }] }],
        reviewGroups: [{ workId: "work_1", group: { title: "分镜" }, items: [{ itemIndex: 0, label: "分镜", role: "storyboard" }] }],
      },
    }) as Parameters<typeof normalizeTextDraftDeliveryPlan>[0]);
    assert.equal(okPlan.reviewGroups?.[0]?.workId, "work_1");

    const okNarrationOnly = normalizeTextDraftDeliveryPlan(validateToolArguments(textTool as never, {
      type: "toolCall", id: "tc-t3", name: DELIVER_TEXT_DRAFT_TOOL_NAME,
      arguments: {
        newWorkTitle: "雨天骑车",
        items: [{ title: "口播脚本", kind: "script", narrationText: "第一句雨天口播。第二句骑车口播。" }],
        reviewGroups: [{ group: { title: "口播" }, items: [{ itemIndex: 0, label: "口播脚本", role: "content" }] }],
      },
    }) as Parameters<typeof normalizeTextDraftDeliveryPlan>[0]);
    assert.deepEqual(okNarrationOnly.items[0]!.content, {
      format: "markdown",
      text: "第一句雨天口播。第二句骑车口播。",
      narrationText: "第一句雨天口播。第二句骑车口播。",
    });
    const okSectionsOnly = normalizeTextDraftDeliveryPlan(validateToolArguments(textTool as never, {
      type: "toolCall", id: "tc-t4", name: DELIVER_TEXT_DRAFT_TOOL_NAME,
      arguments: {
        items: [{ title: "分段方案", kind: "script", sections: [{ id: "sec_1", title: "镜1", text: "雨滴打在车把。" }] }],
        reviewGroups: [{ workId: "work_1", group: { title: "方案" }, items: [{ itemIndex: 0, label: "分段方案", role: "plan" }] }],
      },
    }) as Parameters<typeof normalizeTextDraftDeliveryPlan>[0]);
    assert.deepEqual(okSectionsOnly.items[0]!.content, {
      format: "markdown",
      text: "",
      sections: [{ id: "sec_1", title: "镜1", text: "雨滴打在车把。" }],
    });
  });

  test("PiRuntimeHost 会话实证：模型实际收到的三工具声明含约束且非法调用被拦截", { timeout: 30_000 }, async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-pi-tool-hints-"));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const fakeTools = Object.create(BusinessTools.prototype) as BusinessTools;
    const allTools = [
      ...buildAgentTools({ current: null }, fakeTools, { blobs: {} as never }),
      buildTextDraftDeliveryTool({ current: null }, {} as never, () => NOW),
    ];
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
    let textDomain: TextCreationDomain | null = null;
    const { session } = await host.openConversationSession(
      "conv-pi-hints", "s1", allTools, allTools.map(tool => tool.name), sel, undefined,
      () => null, () => null, { activeTextCreationDomain: () => textDomain },
    );
    t.after(() => session.dispose());

    session.setActiveToolsByName(allTools.filter(tool => tool.name !== DELIVER_TEXT_DRAFT_TOOL_NAME).map(tool => tool.name));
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

    textDomain = "text_continue";
    session.setActiveToolsByName([...TEXT_CREATION_TOOLS.text_continue]);
    let textTools: Tool[] = [];
    let emptySrcBlocked = false;
    host.faux!.setResponses([
      ctx => {
        textTools = getCurrentTools(ctx.messages);
        return fauxAssistantMessage([fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, {
          items: [{ title: "分镜", kind: "script", text: "", sections: [{ id: "s1", title: "镜1", text: "正文", sourceSectionIds: [] }] }],
          reviewGroups: [{ workId: "work_1", group: { title: "分镜" }, items: [{ itemIndex: 0, label: "分镜", role: "storyboard" }] }],
        })]);
      },
      ctx => {
        emptySrcBlocked = Boolean(ctx.messages.filter(m => m.role === "toolResult").at(-1)?.isError);
        return fauxAssistantMessage("ok");
      },
    ]);
    await session.prompt("检查文字续写工具");
    const visibleTextTool = textTools.find(t => t.name === DELIVER_TEXT_DRAFT_TOOL_NAME)!;
    const visibleParamsJson = JSON.stringify(visibleTextTool.parameters);
    assert.match(visibleTextTool.description, /reviewGroups\[\]\.workId/);
    assert.match(visibleParamsJson, /sourceSectionIds.*勿传 \[\]/);
    assert.match(visibleParamsJson, /WorkId.*未传 newWorkTitle 时必填/);
    assert.match(visibleParamsJson, /新建须省略.*禁自编.*reviewInputs/);
    assert.match(visibleParamsJson, /纯口播.*省略 text/);
    assert.equal(emptySrcBlocked, true);
  });
});
