import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentTools,
  getSystemMessageText,
  type JsonObject,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CreativeRunner, CREATIVE_TOOL_NAMES } from "../src/server/agent/creative-runner.js";
import {
  CONTINUATION_ACTIVE_TOOLS,
  QC_CONTINUATION_ACTIVE_TOOLS,
} from "../src/server/agent/director/continuation.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import {
  PiRuntimeHost,
  resolvePiExecutionDomain,
  type PiExecutionDomain,
  type PiTurnDiagnosticHooks,
} from "../src/server/agent/pi-runtime.js";

const ALL_KNOWN_TOOL_NAMES = [
  "read_artifact", "deliver_artifacts", "prepare_production", "publish_project", "render_project", "edit_video",
  "read_proposal", "read_run", "list_production", "list_library_assets", "import_library_asset",
  "search_materials", "read_material_batch", "read_trends", "import_material", "dub_free", "create_subtitles",
  "start_work", "read_work", "confirm_review", "record_work_feedback", "update_work_memory",
  "capture_video_frame", "review_media", "inspect_shot_candidates", "read_skill_file", "plan_mixed_cut", "web_search",
  ...CREATIVE_TOOL_NAMES,
] as const;

const FAUX_BINDING = {
  providerId: FAUX_PROVIDER,
  modelId: FAUX_TEXT_MODEL,
  connectionId: "domain-prompt-fixture",
  configurationRevisionId: "rev-1",
};

function leadingSystemText(ctx: TranscriptContext): string {
  const first = ctx.messages[0];
  assert.ok(first && first.role === "system", "首条消息必须保持为 system");
  return getSystemMessageText(first);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function assertNoDisabledToolMentions(promptText: string, allowedTools: readonly string[], label: string): void {
  const allowed = new Set<string>(allowedTools);
  for (const name of ALL_KNOWN_TOOL_NAMES) {
    if (allowed.has(name)) continue;
    const tokenRe = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(name)}(?![A-Za-z0-9_])`);
    assert.equal(tokenRe.test(promptText), false, `${label} 不得引导或提及停用工具 ${name}`);
  }
  assert.equal(promptText.includes("<available_skills>"), false, `${label} 不得注入 <available_skills>`);
  assert.equal(promptText.includes("/workspace"), false, `${label} 不得注入 /workspace`);
  assert.equal(promptText.includes("/skills/"), false, `${label} 不得注入 /skills/`);
  assert.equal(promptText.includes("创作工程位于"), false, `${label} 不得残留 creativeRunner 附加指引`);
}

function makeStubTool(name: string): ToolDefinition {
  return {
    name,
    label: name,
    description: `stub ${name}`,
    parameters: Type.Object({ value: Type.Optional(Type.String()) }, { additionalProperties: false }),
    execute: async () => ({ content: [{ type: "text", text: JSON.stringify({ ok: true, tool: name }) }], details: undefined }),
  };
}

test("PiRuntimeHost 三域 faux 上下文投影、同会话普通恢复、runner 中途 steer 技能恢复及服务端门禁", { timeout: 60_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-s21-3-host-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const businessNames = ALL_KNOWN_TOOL_NAMES.filter(
    name => !(CREATIVE_TOOL_NAMES as readonly string[]).includes(name) && name !== "web_search",
  );
  const normalBusinessNames = [...businessNames];

  for (const withRunner of [false, true]) {
    const host = new PiRuntimeHost({
      dataDir: path.join(dir, withRunner ? "with-runner" : "no-runner"),
      skillsRoot: defaultSkillsRoot,
      ...(withRunner ? { creativeRunner: new CreativeRunner({ socketPath: path.join(dir, "unused.sock") }) } : {}),
      faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] },
    });
    await host.init();
    t.after(() => host.dispose());

    const selection = await host.modelForBinding(FAUX_BINDING);
    let inContinuation = false;
    let inDeliveryQc = false;
    let currentStateText: string | null = null;
    const hooks: PiTurnDiagnosticHooks = {
      isContinuationTurn: () => inContinuation,
      isDeliveryQcTurn: () => inDeliveryQc,
    };

    const customTools = businessNames.map(makeStubTool);
    const { session, sessionDir } = await host.openConversationSession(
      "conv-domain-matrix",
      "s1",
      customTools,
      [...businessNames],
      selection,
      undefined,
      () => currentStateText,
      () => null,
      hooks,
    );
    t.after(() => session.dispose());

    const normalToolNames = withRunner
      ? [...normalBusinessNames, ...CREATIVE_TOOL_NAMES]
      : [...normalBusinessNames];

    const runDomainCheck = async (
      domain: PiExecutionDomain,
      tools: readonly string[],
      userPrompt: string,
      statePayload: string | null,
      toolCallToTest?: { name: string; args: JsonObject; expectBlocked: boolean },
    ) => {
      session.setActiveToolsByName([...tools]);
      currentStateText = statePayload;
      assert.equal(resolvePiExecutionDomain(hooks), domain);
      const captured: TranscriptContext[] = [];
      let toolResultError = false;
      let toolResultText = "";
      host.faux!.setResponses(
        toolCallToTest
          ? [
              ctx => {
                captured.push(structuredClone(ctx));
                return fauxAssistantMessage([fauxToolCall(toolCallToTest.name, toolCallToTest.args)]);
              },
              ctx => {
                captured.push(structuredClone(ctx));
                const tr = ctx.messages.filter(m => m.role === "toolResult").at(-1);
                if (tr) {
                  toolResultError = Boolean(tr.isError);
                  toolResultText = tr.content.map(b => (b.type === "text" ? b.text : "")).join("");
                }
                return fauxAssistantMessage(`done ${domain}`);
              },
            ]
          : [
              ctx => {
                captured.push(structuredClone(ctx));
                return fauxAssistantMessage(`done ${domain}`);
              },
            ],
      );
      await session.prompt(userPrompt);
      const firstCtx = captured[0]!;
      const leadPrompt = leadingSystemText(firstCtx);
      const activeToolNames = getCurrentTools(firstCtx.messages).map(tool => tool.name);
      if (statePayload !== null) {
        const lastMsg = firstCtx.messages.at(-1)!;
        assert.equal(lastMsg.role, "system", `${domain} 尾部 [frame-current-state] 必须保留`);
        assert.equal(lastMsg.content, statePayload, `${domain} 实时状态不得被改写`);
      }
      if (toolCallToTest) {
        assert.equal(toolResultError, toolCallToTest.expectBlocked, `${domain} 门禁结果不符: ${toolResultText}`);
      }
      return { leadPrompt, activeToolNames };
    };

    // 1) continuation (9 工具) + review_media 禁用门禁
    inContinuation = true;
    inDeliveryQc = false;
    const contRes = await runDomainCheck(
      "continuation",
      CONTINUATION_ACTIVE_TOOLS,
      "自动续剪测试",
      `[frame-current-state]{"activeContinuation":{"workId":"w1"}}`,
      { name: "review_media", args: { value: "blocked" }, expectBlocked: true },
    );
    assert.deepEqual([...contRes.activeToolNames].sort(), [...CONTINUATION_ACTIVE_TOOLS].sort());
    assertNoDisabledToolMentions(contRes.leadPrompt, CONTINUATION_ACTIVE_TOOLS, `continuation(runner=${withRunner})`);
    assert.match(contRes.leadPrompt, /先用 read_run/);
    assert.match(contRes.leadPrompt, /inspect_shot_candidates.*update_work_memory.*create_subtitles/);
    assert.match(contRes.leadPrompt, /绑定待审头版字幕草稿直出初剪/);
    assert.ok(contRes.leadPrompt.length < 1000);

    // 2) delivery_qc (6 工具，不含 render_project) + 同版补帧不强迫重走 read_run + deliver_artifacts 禁用门禁
    inDeliveryQc = true;
    const qcRes = await runDomainCheck(
      "delivery_qc",
      QC_CONTINUATION_ACTIVE_TOOLS,
      "交付前同版补采核验：请直接调用 read_artifact 补采缺失真帧",
      `[frame-current-state]{"activeContinuation":{"deliveryQc":{"active":true,"phase":"reviewing","supplementRoundsOnRun":1}}}`,
      { name: "deliver_artifacts", args: { value: "blocked" }, expectBlocked: true },
    );
    assert.deepEqual([...qcRes.activeToolNames].sort(), [...QC_CONTINUATION_ACTIVE_TOOLS].sort());
    assertNoDisabledToolMentions(qcRes.leadPrompt, QC_CONTINUATION_ACTIVE_TOOLS, `delivery_qc(runner=${withRunner})`);
    assert.equal(qcRes.leadPrompt.includes("render_project"), false, "delivery_qc 不得提及已停用工具 render_project");
    assert.equal(/先(?:调|用|走)?\s*read_run/.test(qcRes.leadPrompt), false, "delivery_qc 不得强迫先 read_run");
    assert.match(qcRes.leadPrompt, /同版补帧.*read_artifact.*不强迫重走 read_run/);
    assert.ok(qcRes.leadPrompt.length < 1100);

    // 3) 同会话受限后普通恢复：完整创作规则（含条件式 plan_mixed_cut / Flow / 角色 / 技能）全部恢复
    inContinuation = false;
    inDeliveryQc = false;
    const normalRes = await runDomainCheck(
      "normal",
      normalToolNames,
      "恢复普通对话，聊聊脚本和代码渲染",
      `[frame-current-state]{"domain":"normal"}`,
    );
    assert.ok(normalRes.activeToolNames.includes("start_work") && normalRes.activeToolNames.includes("deliver_artifacts"));
    assert.ok(normalRes.leadPrompt.length > 5000);
    assert.match(normalRes.leadPrompt, /在工具列表含 plan_mixed_cut 时先调 plan_mixed_cut/);
    assert.match(normalRes.leadPrompt, /Flow 视频.*≤15\.1s.*purpose="draft".*禁附 render.*停等剪辑指令/);
    assert.match(normalRes.leadPrompt, /<available_skills>/);
    if (withRunner) {
      assert.match(normalRes.leadPrompt, /阅读技能参考文件用原生 read（\/skills 下只读资源）；代码工程在 \/workspace 用 write\/edit\/bash 准备和执行/);
      assert.match(normalRes.leadPrompt, /创作工程位于 \/workspace，Skill 资源位于 \/skills 且只读/);
      assert.match(normalRes.leadPrompt, /<cwd>\n\/workspace\n<\/cwd>/);
      assert.match(normalRes.leadPrompt, /\/skills\/multi-source-director\/SKILL\.md/);
      assert.equal(normalRes.leadPrompt.includes("read_skill_file"), false);
    } else {
      assert.match(normalRes.leadPrompt, /阅读技能参考文件用 read_skill_file/);
    }

    // 4) 首轮以 continuation 启动并在同回合中途恢复普通工具（模拟 creativeRunner 中途 steer）：立即补回 /skills 投影
    if (withRunner) {
      let steerCont = true;
      const { session: steerSession } = await host.openConversationSession(
        "conv-runner-steer",
        "s1",
        customTools,
        [...businessNames],
        selection,
        undefined,
        () => null,
        () => null,
        { isContinuationTurn: () => steerCont },
      );
      t.after(() => steerSession.dispose());
      steerSession.setActiveToolsByName([...CONTINUATION_ACTIVE_TOOLS]);
      let step1Lead = "";
      let step2Lead = "";
      host.faux!.setResponses([
        ctx => {
          step1Lead = leadingSystemText(ctx);
          // 模拟工具执行期间收到中途 steer 恢复普通工具集
          steerCont = false;
          steerSession.setActiveToolsByName([...normalToolNames]);
          return fauxAssistantMessage([fauxToolCall("read_run", { value: "run-1" })]);
        },
        ctx => {
          step2Lead = leadingSystemText(ctx);
          return fauxAssistantMessage("已中途切回普通模式。");
        },
      ]);
      await steerSession.prompt("自动续剪中途切回普通模式");
      assertNoDisabledToolMentions(step1Lead, CONTINUATION_ACTIVE_TOOLS, "steer-step1");
      assert.match(step2Lead, /创作工程位于 \/workspace，Skill 资源位于 \/skills 且只读/);
      assert.match(step2Lead, /\/skills\/multi-source-director\/SKILL\.md/);
    }

    // 5) 持久 JSONL 未被受限投影污染、用户原文未被改写
    const jsonlName = (await readdir(sessionDir)).find(f => f.endsWith(".jsonl"))!;
    const rawJsonl = await readFile(path.join(sessionDir, jsonlName), "utf8");
    assert.equal(rawJsonl.includes("当前为宿主激活的受控自动续剪阶段"), false, "受限投影不得写入持久 JSONL");
    assert.equal(rawJsonl.includes("当前为宿主激活的交付前 QC 受控复查阶段"), false, "受限投影不得写入持久 JSONL");
    assert.ok(rawJsonl.includes("自动续剪测试"), "用户原话完整保留");
    assert.ok(rawJsonl.includes("恢复普通对话，聊聊脚本和代码渲染"), "恢复轮用户原话完整保留");
  }

  // 6) OpenAI Responses 托管 web_search 在受限域跳过，普通域恢复
  const responsesHost = new PiRuntimeHost({
    dataDir: path.join(dir, "openai-responses"),
    skillsRoot: defaultSkillsRoot,
    textVersions: () => ({
      providerId: "openai-test",
      modelId: "gpt-5.4",
      protocol: "openai-responses",
      baseUrl: "https://api.example.invalid/v1",
      apiKey: "test-key",
      contextWindowTokens: 128_000,
      maxOutputTokens: 16_384,
      thinkingLevel: "medium",
    }),
  });
  await responsesHost.init();
  t.after(() => responsesHost.dispose());
  const respSel = await responsesHost.modelForBinding({
    providerId: "openai-test",
    modelId: "gpt-5.4",
    connectionId: "conn-1",
    configurationRevisionId: "rev-1",
  });
  let rCont = false;
  let rQc = false;
  const { session: respSession } = await responsesHost.openConversationSession(
    "conv-resp",
    "s1",
    [],
    [],
    respSel,
    undefined,
    () => null,
    () => null,
    {
      isContinuationTurn: () => rCont,
      isDeliveryQcTurn: () => rQc,
    },
  );
  t.after(() => respSession.dispose());
  const hasWebSearch = async () => {
    const out = await respSession.extensionRunner!.emitBeforeProviderRequest({
      tools: [{ type: "function", name: "read_run" }],
    }) as { tools?: { type?: string }[] };
    return (out.tools ?? []).some(tool => tool.type === "web_search");
  };
  rCont = true; rQc = false; assert.equal(await hasWebSearch(), false);
  rQc = true; assert.equal(await hasWebSearch(), false);
  rCont = false; rQc = false; assert.equal(await hasWebSearch(), true);
});
