import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { convertMessages } from "@earendil-works/pi-ai/api/openai-completions";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { PiRuntimeHost, onVisualDelivery, receivedVisualRevisionIds, visualImageBlockDigest } from "../src/server/agent/pi-runtime.js";
import { findNativeTextModel } from "../src/server/agent/text-model.js";
import { validatorFor } from "../src/server/agent/validate.js";

const image = { type: "image", mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" } as const;

test("Pi 1.4 并行读父子版，按最终序列化的图像与响应核对，压缩或断线后不能复用私有画面", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-visual-"));
  const host = new PiRuntimeHost({ dataDir, skillsRoot: dataDir });
  await host.init();
  const model = findNativeTextModel("openai-completions", "deepseek-flash", "https://api.deepseek.com")!;
  assert.ok(model.input.includes("image"));
  let localOnly = false;
  const { session } = await host.openConversationSession("compare", "s1", [], [], { model, thinkingLevel: "off" },
    undefined, undefined, undefined, { mediaOutboundPolicy: () => localOnly ? "local_only" : "allow_bound_model" });
  t.after(async () => { session.dispose(); host.dispose(); await rm(dataDir, { recursive: true, force: true }); });
  const sm = session.sessionManager;
  const ids = ["previous", "current", "current"];
  sm.appendMessage({ role: "user", content: "比较画面", timestamp: 1 });
  sm.appendMessage({ ...fauxAssistantMessage(ids.map((revisionId, i) =>
    fauxToolCall("read_artifact", { revisionId }, { id: String(i) }))), model: model.id, api: model.api, provider: model.provider });
  for (const [i, revisionId] of ids.entries()) {
    sm.appendMessage({
      role: "toolResult", toolName: "read_artifact", toolCallId: String(i), isError: false, timestamp: 3 + i,
      details: { privateEditMedia: true, revisionId, visualRequestId: "request",
        visualEvidence: [10, 20].map(ms => ({ k: revisionId + ms, d: visualImageBlockDigest(image) })) },
      content: [{ type: "text", text: "t=10ms" }, image, { type: "text", text: "t=20ms" }, image],
    });
  }
  const received = () => receivedVisualRevisionIds(sm, "request").sort();
  const project = async (textOnly = false) => {
    const messages = await session.agent.transformContext!(sm.buildSessionProjection().messages);
    return { messages: convertMessages({ ...model, api: "openai-completions", input: textOnly ? ["text"] : model.input },
      normalizeContext({ messages: convertToLlm(messages) }), model.compat as Parameters<typeof convertMessages>[2]) };
  };
  const response = (status: number) => session.extensionRunner.emit({ type: "after_provider_response", headers: {}, status });
  const wire = await project();
  assert.deepEqual(received(), []);
  const parts = wire.messages.at(-1)!.content;
  assert.ok(Array.isArray(parts));
  assert.equal(parts.filter(part => part.type === "image_url").length, 4);
  await session.extensionRunner.emitBeforeProviderRequest(wire);
  assert.deepEqual(received(), []);
  assert.deepEqual(parts.flatMap(part => part.type === "text" ? [part.text] : []).slice(1), [
    "revisionId=previous #1 t=10ms", "revisionId=previous #2 t=20ms",
    "revisionId=current #1 t=10ms", "revisionId=current #2 t=20ms",
  ]);
  await response(200);
  assert.deepEqual(received(), ["current", "previous"]);
  assert.deepEqual(receivedVisualRevisionIds(sm, "different"), []);
  const jsonl = await readFile(sm.getSessionFile()!, "utf8");
  assert.ok(!jsonl.includes(image.data));
  assert.ok(jsonl.includes("图像未保存"));
  const reopened = await host.openConversationSession("compare", "s1", [], [], { model, thinkingLevel: "off" });
  assert.deepEqual(receivedVisualRevisionIds(reopened.session.sessionManager, "request"), []);
  reopened.session.dispose();
  await session.extensionRunner.emitBeforeProviderRequest(await project());
  await response(500);
  assert.deepEqual(received(), []);
  for (const textOnly of [false, true]) {
    const payload = await project(textOnly);
    if (!textOnly) {
      const gallery = payload.messages.at(-1)!.content;
      assert.ok(Array.isArray(gallery));
      gallery.pop();
    }
    await session.extensionRunner.emitBeforeProviderRequest(payload);
    await response(200);
    assert.deepEqual(received(), []);
  }
  localOnly = true;
  const restricted = await project();
  assert.ok(!JSON.stringify(restricted).includes("data:image"));
  await session.extensionRunner.emitBeforeProviderRequest(restricted);
  await response(200);
  assert.deepEqual(received(), []);
  localOnly = false;
  sm.appendCompaction("比较过图片，摘要没有图片", null, 4000);
  const compacted = await project();
  assert.ok(!JSON.stringify(compacted).includes("data:image"));
  await session.extensionRunner.emitBeforeProviderRequest(compacted);
  await response(200);
  assert.deepEqual(received(), []);
});

test("连续帧像素裁区与选版契约保留零值，拒绝伪造接收记录", () => {
  const scope = { artifactId: "art-1", revisionId: "rev-1" };
  const read = validatorFor("ToolReadArtifact");
  const input = { ...scope, viewMode: "storyboard", sequence: { startMs: 0, endMs: 400, crop: { x: 0, y: 0, width: 80, height: 64 } } };
  assert.ok(read(input).ok);
  input.sequence.crop.width = 1;
  assert.equal(read(input).ok, false);
  const select = validatorFor("ToolEditVideo");
  const decision = { ...scope, action: "select_revision", comparedRevisionId: "rev-2", verdict: "reject", reason: "两版收尾均中断", unresolved: ["缺少完整动作"] };
  assert.ok(select(decision).ok);
  assert.equal(select({ ...decision, receivedRevisionIds: ["rev-1", "rev-2"] }).ok, false);
});

test("Pi 原生自动压缩和普通请求均隔离历史转写，仍保留公开上下文与选版调用", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-history-"));
  const host = new PiRuntimeHost({
    dataDir, skillsRoot: dataDir, faux: { provider: "fixture", modelIds: ["model"] },
    fauxContextWindow: 8192, compaction: { keepRecentTokens: 1200 },
  });
  await host.init();
  const selection = await host.modelForBinding({
    providerId: "fixture", modelId: "model", connectionId: "local", configurationRevisionId: "test",
  });
  let local = false;
  const { session } = await host.openConversationSession("privacy", "s1", [], [], selection, undefined, undefined,
    undefined, { mediaOutboundPolicy: () => local ? "local_only" : "allow_bound_model" });
  t.after(async () => { session.dispose(); host.dispose(); await rm(dataDir, { recursive: true, force: true }); });
  const sm = session.sessionManager;
  const tag = "private-transcript-18273";
  sm.appendMessage({ role: "user", content: "核对白。", timestamp: 1 });
  sm.appendMessage(fauxAssistantMessage([
    fauxToolCall("review_media", { includeAsr: true }, { id: "review" }),
    fauxToolCall("read_work", { workId: "work" }, { id: "parallel" }),
  ]));
  sm.appendMessage({
    role: "toolResult", toolCallId: "review", toolName: "review_media", isError: false, timestamp: 3,
    details: { privateEditMedia: true, revisionId: "v1" },
    content: [{ type: "text", text: JSON.stringify({ speech: { text: tag } }) }],
  });
  const project = async () => JSON.stringify(await session.agent.transformContext!(sm.buildSessionProjection().messages));
  sm.appendMessage({ role: "toolResult", toolName: "read_work", toolCallId: "parallel", timestamp: 3,
    content: [{ type: "text", text: "同批公开信息" }], details: {}, isError: false });
  assert.ok((await project()).includes(tag));
  const decision = { action: "select_revision", verdict: "reject", reason: tag };
  const call = sm.appendMessage(fauxAssistantMessage(fauxToolCall("edit_video", decision, { id: "private-choice" })));
  sm.appendMessage({ role: "toolResult", toolName: "edit_video", toolCallId: "private-choice", timestamp: 4,
    content: [{ type: "text", text: JSON.stringify(decision) }], details: decision, isError: false });
  sm.appendMessage(fauxAssistantMessage(tag));
  sm.appendMessage({ role: "user", content: "公开问题。".repeat(5800), timestamp: 5 });
  sm.appendMessage(fauxAssistantMessage([
    { type: "text", text: "contradictory-preface" },
    fauxToolCall("edit_video", { action: "select_revision" }, { id: "choose" }),
  ]));
  sm.appendMessage({ role: "toolResult", toolName: "edit_video", toolCallId: "choose", timestamp: 6,
    content: [{ type: "text", text: "保留原版。" }], details: {}, isError: false });
  sm.appendMessage({ role: "user", content: "还有一个问题。".repeat(2000), timestamp: 7 });
  sm.appendMessage(fauxAssistantMessage("完成"));
  const history = await project();
  assert.ok(!history.includes(tag) && !history.includes("contradictory-preface"));
  assert.ok(history.includes("同批公开信息"));
  assert.ok(history.includes("select_revision") && history.includes("保留原版。"));
  local = true;
  const sent: string[] = [];
  const probe: FauxResponseFactory = context => {
    sent.push(JSON.stringify(context.messages));
    return fauxAssistantMessage("已处理。");
  };
  host.faux!.setResponses([probe, probe, probe, probe]);
  session.agent.state.messages = sm.buildSessionProjection().messages;
  await session.prompt("新的请求");
  assert.ok(sent.some(message => message.includes("conversation>") && message.includes("公开问题")));
  assert.ok(sent.some(message => message.includes("新的请求") && !message.includes("conversation>")));
  assert.ok(sent.every(message => !message.includes(tag) && !message.includes("contradictory-preface")));
  assert.ok((await readFile(sm.getSessionFile()!, "utf8")).includes(tag), "不破坏本地历史");
  sm.appendCompaction(tag, call, 4000, { frameMediaProjected: true });
  const old = await project();
  assert.ok(!old.includes(tag) && old.includes("private-choice") && old.includes("保留原版。"), "旧版摘要及派生工具回显不可重发，保留调用配对与后续公开轮");
  sm.appendCompaction(tag, null, 4000);
  assert.ok(!(await project()).includes(tag), "未经保护的旧摘要不能直接重发");
});

test("交付决定在 read_run、实时状态、历史回放和手动压缩保留公开版本关系，隔离正文", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-decision-"));
  const host = new PiRuntimeHost({
    dataDir, skillsRoot: dataDir, faux: { provider: "fixture", modelIds: ["model"] }, compaction: { keepRecentTokens: 160 },
  });
  await host.init();
  const selection = await host.modelForBinding({
    providerId: "fixture", modelId: "model", connectionId: "local", configurationRevisionId: "test",
  });
  const tag = "private-3589";
  const decision = { verdict: "recommend", revisionId: "v2", comparedRevisionId: "v1", reason: tag, unresolved: [tag] };
  const review = { phase: "done", state: "completed", revisionId: "v2", decision };
  const frame = { currentRequestLocalRuns: [{ deliveryReview: review }], activeContinuation: { deliveryQc: { decision } } };
  let local = false;
  const { session } = await host.openConversationSession("decision", "s1", [], [], selection, undefined,
    () => "[frame-current-state]" + JSON.stringify(frame) + "\n", undefined,
    { mediaOutboundPolicy: () => local ? "local_only" : "allow_bound_model" });
  t.after(async () => { session.dispose(); host.dispose(); await rm(dataDir, { recursive: true, force: true }); });
  const sm = session.sessionManager;
  const project = () => session.agent.transformContext!(sm.buildSessionProjection().messages);
  sm.appendMessage({ role: "user", content: "查进度", timestamp: 1 });
  sm.appendMessage(fauxAssistantMessage(fauxToolCall("read_run", { runId: "run" }, { id: "read" })));
  const snapshot = { state: "succeeded", continuity: { deliveryReview: review, editableTimeline: { reason: "公开状态" } } };
  sm.appendMessage({ role: "toolResult", toolCallId: "read", toolName: "read_run", isError: false, timestamp: 2,
    details: { runId: "run" }, content: [{ type: "text", text: JSON.stringify(snapshot) }] });
  assert.ok((await project()).some(m => m.role === "toolResult" && JSON.stringify(m).includes(tag)));
  local = true;
  const restricted = await project();
  assert.ok(!JSON.stringify(restricted).includes(tag));
  const body = restricted.find(m => m.role === "toolResult")?.content[0];
  assert.ok(body?.type === "text");
  const visible = { verdict: "recommend", revisionId: "v2", comparedRevisionId: "v1", unresolvedCount: 1 };
  assert.deepEqual(JSON.parse(body.text).continuity.deliveryReview, { ...review, decision: visible });
  const reply = sm.appendMessage(fauxAssistantMessage(tag));
  sm.appendMessage({ role: "user", content: "保留原版", timestamp: 3 });
  sm.appendMessage(fauxAssistantMessage(fauxToolCall("edit_video", {
    action: "select_revision", artifactId: "clip", ...decision,
  }, { id: "failed" })));
  sm.appendMessage({ role: "toolResult", toolName: "edit_video", toolCallId: "failed", timestamp: 4,
    isError: true, content: [{ type: "text", text: "参数错误 " + tag }] });
  sm.appendMessage(fauxAssistantMessage("未切换"));
  assert.ok(!JSON.stringify(await project()).includes(tag), "失败工具也可能在错误中复述选版理由");
  sm.appendMessage({ role: "user", content: "公开问题".repeat(1200), timestamp: 3 });
  sm.appendMessage(fauxAssistantMessage("已收到"));
  assert.ok(!JSON.stringify(await project()).includes(tag));
  const sent: string[] = [];
  host.faux!.setResponses(Array(4).fill(((ctx) => {
    sent.push(JSON.stringify(ctx.messages));
    return fauxAssistantMessage("摘要");
  }) satisfies FauxResponseFactory));
  session.agent.state.messages = sm.buildSessionProjection().messages;
  await session.compact();
  assert.ok(sent.some(text => text.includes("公开状态") && text.includes("comparedRevisionId")));
  assert.ok(sent.every(text => !text.includes(tag)));
  sm.appendCompaction(tag, reply, 4000, { frameMediaProjected: 2 });
  assert.ok(!JSON.stringify(await project()).includes(tag), "旧版摘要和被单独保留的复述不可重发");
  assert.ok((await readFile(sm.getSessionFile()!, "utf8")).includes(tag));
});

for (const source of ["review_media", "read_run"]) test(`Pi 压缩从 ${source} 私有回合中段保留助手复述，重开与二次压缩均不外发`, async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-split-"));
  const host = new PiRuntimeHost({
    dataDir, skillsRoot: dataDir, faux: { provider: "fixture", modelIds: ["model"] },
    fauxContextWindow: 8192, compaction: { keepRecentTokens: 1200 },
  });
  await host.init();
  const selection = await host.modelForBinding({
    providerId: "fixture", modelId: "model", connectionId: "local", configurationRevisionId: "test",
  });
  let local = false;
  const open = () => host.openConversationSession("split", "s1", [], [], selection, undefined, undefined,
    undefined, { mediaOutboundPolicy: () => local ? "local_only" : "allow_bound_model" });
  let { session } = await open();
  t.after(async () => { session.dispose(); host.dispose(); await rm(dataDir, { recursive: true, force: true }); });
  const sm = session.sessionManager;
  const tag = "private-caption-7352";
  sm.appendMessage({ role: "user", content: "公开背景".repeat(7500), timestamp: 1 });
  sm.appendMessage(fauxAssistantMessage("已记录"));
  sm.appendMessage({ role: "user", content: "核对白", timestamp: 2 });
  const read = source === "read_run";
  sm.appendMessage(fauxAssistantMessage(fauxToolCall(source, read ? { runId: "run" } : { includeAsr: true }, { id: "review" })));
  const text = read ? JSON.stringify({ continuity: { deliveryReview: {
    decision: { verdict: "reject", revisionId: null, reason: tag, unresolved: [tag] },
  } }, title: "公开信息".repeat(300) }) : tag + "词界".repeat(600);
  sm.appendMessage({ role: "toolResult", toolCallId: "review", toolName: source, timestamp: 3, isError: false,
    details: read ? { runId: "run" } : { privateEditMedia: true }, content: [{ type: "text", text }] });
  const reply = sm.appendMessage(fauxAssistantMessage("复述：" + tag));
  sm.appendMessage({ role: "user", content: "新的问题。".repeat(5), timestamp: 5 });
  sm.appendMessage(fauxAssistantMessage("完成"));
  sm.appendMessage({ role: "user", content: "还有一个问题。".repeat(600), timestamp: 7 });
  sm.appendMessage(fauxAssistantMessage("完成"));
  const sent: string[] = [];
  const probe: FauxResponseFactory = context => {
    sent.push(JSON.stringify(context.messages));
    return fauxAssistantMessage("公开摘要");
  };
  local = true;
  host.faux!.setResponses(Array(8).fill(probe));
  session.agent.state.messages = sm.buildSessionProjection().messages;
  await session.prompt("切换到仅本地");
  assert.equal(sm.getBranch().find(e => e.type === "compaction")?.firstKeptEntryId, reply);
  session.dispose();
  ({ session } = await open());
  const resumed = session.sessionManager;
  resumed.appendMessage({ role: "user", content: "继续公开讨论".repeat(6000), timestamp: 9 });
  resumed.appendMessage(fauxAssistantMessage("回答"));
  session.agent.state.messages = resumed.buildSessionProjection().messages;
  await session.prompt("再次压缩");
  assert.equal(resumed.getBranch().filter(e => e.type === "compaction").length, 2);
  assert.ok(sent.some(message => message.includes("公开背景")) && sent.some(message => message.includes("再次压缩")));
  assert.ok(sent.every(message => !message.includes(tag)));
});

test("Pi 并行帧仅在完整响应后确认，纯文本、流中断和仅本地模式不补证", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-receive-"));
  const host = new PiRuntimeHost({ dataDir, skillsRoot: dataDir, faux: { provider: "fixture", modelIds: ["model"] } });
  await host.init();
  t.after(async () => { host.dispose(); await rm(dataDir, { recursive: true, force: true }); });
  const selection = await host.modelForBinding({
    providerId: "fixture", modelId: "model", connectionId: "local", configurationRevisionId: "test",
  });
  for (const mode of ["vision", "text", "failed", "local"]) {
    const confirmed: number[] = [];
    const read: ToolDefinition = {
      name: "read_artifact", label: "读帧", description: "读帧", parameters: Type.Object({ time: Type.Integer() }),
      async execute(toolCallId, args, _signal, _update, ctx) {
        onVisualDelivery(ctx.sessionManager, mode, toolCallId, frames => {
          for (const frame of frames) if (frame.timeMs != null) confirmed.push(frame.timeMs);
        });
        return { content: [image], details: {
          visualRequestId: mode, revisionId: "rev", privateEditMedia: true, preparedFrameTimesMs: [(args as { time: number }).time],
        } };
      },
    };
    const tools = [read, { ...read, name: "review_media" }, { ...read, name: "plan_mixed_cut" }];
    const rows = Array.from({ length: 8 }, (_, i) => ({ artifactId: String(i), headRevisionNumber: 1, title: "作品" + i }));
    const { session } = await host.openConversationSession(mode, "s1", tools, ["read_artifact", "review_media"],
      mode === "text" ? { ...selection, model: { ...selection.model, input: ["text"] } } : selection, undefined,
      () => `[frame-current-state]${JSON.stringify({ artifacts: rows })}\n`, undefined,
      { mediaOutboundPolicy: () => mode === "local" ? "local_only" : "allow_bound_model" });
    t.after(() => session.dispose());
    let seen = -1;
    let visible = false;
    let projected: unknown;
    host.faux!.setResponses([
      ctx => {
        visible = getCurrentTools(ctx.messages).some(tool => tool.name === "plan_mixed_cut");
        const last = ctx.messages.at(-1)!;
        const state = JSON.parse(String(last.content).slice("[frame-current-state]".length));
        projected = state.artifacts.map((row: object) => ({ ...state.artifactsSharedFields, ...row }));
        return fauxAssistantMessage([0, 2500].map(time => fauxToolCall("read_artifact", { time })));
      },
      ctx => {
        seen = ctx.messages.flatMap(m => m.role === "toolResult" ? m.content.filter(b => b.type === "image") : []).length;
        assert.deepEqual(confirmed, []);
        if (mode === "failed") throw new Error("synthetic stream failure");
        return fauxAssistantMessage("完成");
      },
    ]);
    await session.prompt("读取两个时刻");
    assert.ok(visible);
    assert.deepEqual(projected, rows);
    assert.equal(seen, mode === "text" || mode === "local" ? 0 : 2, mode);
    assert.deepEqual(confirmed.sort(), mode === "vision" ? [0, 2500] : [], mode);
    assert.deepEqual(receivedVisualRevisionIds(session.sessionManager, mode), mode === "vision" ? ["rev"] : []);
  }
});

test("长会话历史用户原图窗口折叠：保留当前轮与最近 2 条含图历史用户消息，更早用户原图仅在投影中折叠且不改写 JSONL", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-user-img-fold-"));
  const host = new PiRuntimeHost({ dataDir, skillsRoot: dataDir, faux: { provider: "fixture", modelIds: ["model"] } });
  await host.init();
  t.after(async () => { host.dispose(); await rm(dataDir, { recursive: true, force: true }); });
  const selection = await host.modelForBinding({
    providerId: "fixture", modelId: "model", connectionId: "local", configurationRevisionId: "test",
  });
  const { session, sessionDir } = await host.openConversationSession(
    "conv-user-img-fold",
    "s1",
    [],
    [],
    { ...selection, model: { ...selection.model, input: ["text", "image"] } },
  );
  t.after(() => session.dispose());

  const sm = session.sessionManager;
  for (let turn = 1; turn <= 4; turn++) {
    sm.appendMessage({
      role: "user",
      content: [{ type: "text", text: `第 ${turn} 轮参考图` }, image],
      timestamp: turn * 10,
    });
    sm.appendMessage(fauxAssistantMessage(`收到第 ${turn} 轮`));
  }
  session.agent.state.messages = sm.buildSessionProjection().messages;

  let projectedUsers: Array<{ text: string; imageCount: number }> = [];
  host.faux!.setResponses([
    ctx => {
      projectedUsers = ctx.messages
        .filter(msg => msg.role === "user")
        .map(msg => {
          const blocks = Array.isArray(msg.content) ? msg.content : [{ type: "text", text: String(msg.content) }];
          return {
            text: blocks.filter(b => b.type === "text").map(b => (b as { text: string }).text).join(" "),
            imageCount: blocks.filter(b => b.type === "image").length,
          };
        });
      return fauxAssistantMessage("已按近期参考图继续。");
    },
  ]);

  await session.prompt("第 5 轮最新问题", { images: [image] });

  assert.equal(projectedUsers.length, 5);
  // 第 1、2 轮用户原图已折叠（文字完整保留），第 3、4 轮与当前第 5 轮原图完整保留。
  assert.equal(projectedUsers[0]!.imageCount, 0);
  assert.match(projectedUsers[0]!.text, /第 1 轮参考图/);
  assert.match(projectedUsers[0]!.text, /已在请求上下文中折叠/);
  assert.equal(projectedUsers[1]!.imageCount, 0);
  assert.match(projectedUsers[1]!.text, /第 2 轮参考图/);
  assert.equal(projectedUsers[2]!.imageCount, 1);
  assert.equal(projectedUsers[3]!.imageCount, 1);
  assert.equal(projectedUsers[4]!.imageCount, 1);

  // 持久会话 JSONL 中第 1、2 轮原始图像记录未被改写。
  const entries = sm.getBranch().filter(e => e.type === "message" && e.message.role === "user");
  assert.equal(entries.length, 5);
  const firstStored = entries[0]!;
  assert.ok(firstStored.type === "message" && firstStored.message.role === "user" && Array.isArray(firstStored.message.content));
  assert.equal(firstStored.message.content.filter(b => b.type === "image").length, 1);
  assert.ok(sessionDir.length > 0);
});
