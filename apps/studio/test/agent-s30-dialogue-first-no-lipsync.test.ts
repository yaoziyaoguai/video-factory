import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { mixedRenderCatalogEntry } from "../src/server/agent/media-config.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import { AGENT_SYSTEM_PROMPT, buildAgentSystemPrompt } from "../src/server/agent/pi-runtime.js";
import { BusinessTools, buildAgentTools } from "../src/server/agent/pi-tools.js";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

const FAUX_TEXT_ENTRY = {
  binding: {
    providerId: FAUX_PROVIDER,
    modelId: FAUX_TEXT_MODEL,
    connectionId: "s30-wp-b-fixture",
    configurationRevisionId: "s30-wp-b-rev-1",
  },
  name: "Faux 文本模型",
  kind: "text" as const,
  features: ["chat", "tools"],
  availability: "configured" as const,
  verificationNote: "S30 口播台词先行与禁本地改口型校验",
  isDefault: true,
};

test("1. pi-runtime 系统提示词：彻底移除本地 lipSync 指令，确立人物口播先定台词再云端生成及纯混剪原画保护规则", () => {
  const prompts = [
    AGENT_SYSTEM_PROMPT,
    buildAgentSystemPrompt(false, "normal"),
    buildAgentSystemPrompt(true, "normal"),
    buildAgentSystemPrompt(false, "continuation"),
    buildAgentSystemPrompt(false, "delivery_qc"),
  ];

  for (const prompt of prompts) {
    assert.doesNotMatch(prompt, /lipSync/i, "系统提示词不得再引导传入 lipSync");
    assert.doesNotMatch(prompt, /segmentIndices/, "系统提示词不得残留 lipSync.segmentIndices 指令");
    assert.doesNotMatch(prompt, /明确修指定角色口型/, "系统提示词不得引导开启本地后期修口型");
  }

  for (const hasCreativeRunner of [false, true]) {
    const normalPrompt = buildAgentSystemPrompt(hasCreativeRunner, "normal");
    assert.match(
      normalPrompt,
      /不做本地后期(?:贴嘴\/)?改口型/,
      "normal 系统提示词须明确不做本地后期贴嘴/改口型",
    );
    assert.match(
      normalPrompt,
      /人物出镜口播须先.*(?:对好|定稿)台词.*云端视频（如 Flow）生成或据参考素材重生成/,
      "normal 系统提示词须明确先对好/定稿台词再用原生带口型的云端视频（如 Flow）生成或重生成",
    );
    assert.match(
      normalPrompt,
      /已有素材换新配音.*originalGain:0.*保留原片(?:干净人脸与)?自然嘴部并用(?:语义)?空镜衔接.*保留了原片口型/,
      "normal 系统提示词须明确已有素材换配音设 originalGain:0、保留原片人脸嘴部并用空镜衔接及如实说明",
    );
  }
});

test("2. pi-tools 工具标签、描述与故事板提示：清理全部本地 lipSync 与口型逐帧引导", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-s30-dialogue-first-"));
  let runtime: AgentRuntime | null = null;
  t.after(async () => {
    if (runtime) await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const now = "2026-12-26T08:30:00.000Z";
  const catalog = () => ({ "render:mixed_concat": mixedRenderCatalogEntry() });
  runtime = await createAgentRuntime({
    dataDir: dir,
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY],
    defaultModelId: FAUX_TEXT_MODEL,
    clock: () => now,
    catalog,
  });

  const businessTools = new BusinessTools(
    runtime.database,
    () => now,
    catalog,
    undefined,
    runtime.production?.blobs,
    undefined,
    runtime.production,
  );
  const defs = buildAgentTools({ current: null }, businessTools);

  for (const def of defs) {
    assert.doesNotMatch(def.label, /lipSync|口型/i, `工具 ${def.name} label 不得引导本地口型: ${def.label}`);
    assert.doesNotMatch(def.description, /lipSync/i, `工具 ${def.name} description 不得引导传入 lipSync`);
    assert.doesNotMatch(def.description, /segmentIndices/, `工具 ${def.name} description 不得引导传入 segmentIndices`);
  }

  const renderDef = defs.find(def => def.name === "render_project");
  assert.ok(renderDef, "应注册 render_project");
  assert.match(
    renderDef.description,
    /换配音设 originalGain:0（不做本地改口型；口播换词需先定台词再云端重生成）/,
  );

  const planDef = defs.find(def => def.name === "plan_mixed_cut");
  assert.ok(planDef, "完整装配应注册 plan_mixed_cut");
  assert.equal(planDef.label, "规划混剪节奏与防跳剪");

  const piToolsSource = await readFile(
    path.join(repoRoot, "apps/studio/src/server/agent/pi-tools.ts"),
    "utf8",
  );
  assert.match(piToolsSource, /不替代 1280px 微距细部核查/);
  assert.doesNotMatch(piToolsSource, /微距\/口型逐帧核查/);
});

test("3. multi-source-director SKILL.md 与用户文档：对齐台词先行云端原生口型生成与纯混剪原画保护规范", async () => {
  const skillPath = path.join(defaultSkillsRoot, "multi-source-director/SKILL.md");
  const readmePath = path.join(repoRoot, "README.md");
  const workbenchPath = path.join(repoRoot, "docs/guides/workbench.md");

  const [skillMd, readmeMd, workbenchMd] = await Promise.all([
    readFile(skillPath, "utf8"),
    readFile(readmePath, "utf8"),
    readFile(workbenchPath, "utf8"),
  ]);

  // SKILL.md 不得再包含本地 lipSync 参数或开启本地修口型的指令，且必须保留 dataCards 指引
  assert.doesNotMatch(skillMd, /lipSync/i, "SKILL.md 不得残留 parameters.lipSync 或 finishing_qc.lipSync");
  assert.doesNotMatch(skillMd, /获授权本地口型同步/, "SKILL.md 不得保留获授权本地口型同步章节");
  assert.doesNotMatch(skillMd, /微距\/口型逐帧/, "SKILL.md 不得残留微距/口型逐帧核查表述");
  assert.match(skillMd, /parameters\.dataCards/, "SKILL.md 须继续保留 parameters.dataCards 说明");

  // SKILL.md 必须明确台词先行 + 云端原生带口型视频生成/重生成，以及已有素材换配音保留原片干净人脸与空镜衔接
  assert.match(
    skillMd,
    /先定台词、再做视频/,
    "SKILL.md 须明确人物口播先定台词、再做视频原则",
  );
  assert.match(
    skillMd,
    /先与用户对齐、核准并定稿台词文本.*Google Flow.*原生自带声音与同步口型的云端视频服务生成或重生成/s,
    "SKILL.md 须明确先核准定稿台词再交由 Google Flow 等云端原生口型视频生成或重生成",
  );
  assert.match(
    skillMd,
    /仅用现有素材不重生成.*originalGain:\s*0.*保留原片干净人脸与自然嘴部.*授权空镜（B-roll）.*如实说明原片口型未重绘/s,
    "SKILL.md 须明确纯混剪换配音设 originalGain: 0、保留原片干净人脸嘴部、用授权空镜衔接并如实说明",
  );
  assert.match(
    skillMd,
    /plan_mixed_cut.*声画停顿节奏对齐、防同机位硬跳剪与吸收短尾镜，绝不改动原片嘴部/s,
    "SKILL.md plan_mixed_cut 章节须明确不改动原片嘴部",
  );
  assert.match(
    skillMd,
    /timeAnchors.*不改动原片嘴部/s,
    "SKILL.md timeAnchors 章节须明确不改动原片嘴部",
  );

  // README.md 与 docs/guides/workbench.md 清理旧本地口形合成承诺，对齐新规范
  for (const [docName, content] of [["README.md", readmeMd], ["docs/guides/workbench.md", workbenchMd]] as const) {
    assert.doesNotMatch(content, /lipSync/i, `${docName} 不得提及 lipSync`);
    assert.doesNotMatch(content, /实际口形合成嘴部/, `${docName} 不得承诺本地合成嘴部`);
    assert.doesNotMatch(content, /修正我本人的口型/, `${docName} 不得引导本地修正口型示例`);
    assert.match(content, /先定台词、再做视频/, `${docName} 须对齐口播先定台词、再做视频说明`);
    assert.match(content, /Google Flow.*同步口型|原生.*同步口型/, `${docName} 须说明云端原生带同步口型视频生成`);
  }
});
