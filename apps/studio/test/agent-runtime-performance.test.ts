import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import http from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall, parseStreamingJson, type FauxResponseStep } from "@earendil-works/pi-ai";
import type Database from "better-sqlite3";
import { ArtifactDraftStream, projectDraftItems } from "../src/server/agent/artifact-drafts.js";
import { DELIVER_TEXT_DRAFT_TOOL_NAME } from "../src/server/agent/text-creation-domain.js";
import { validatorFor } from "../src/server/agent/validate.js";
import { imagesForUploads } from "../src/server/agent/conversation-uploads.js";
import { HistoryImageCache, isVerifiedProjectedImage, readModelImage, resizeImageForModel } from "../src/server/agent/image-projection.js";
import type { ProductionBlobs } from "../src/server/agent/production-blobs.js";
type UploadAttachment = Parameters<typeof imagesForUploads>[2][number];
import { assembleOfflineAgent, OFFLINE_QUOTE_CATALOG } from "../src/server/agent/offline.js";
import { applyPrepareProposal, listProposalRows, rowToProposal } from "../src/server/agent/artifact-store.js";
import { emptyReferences, insertMessage, insertQueuedRequest, nextQueueSeq, nextSeq } from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { toRun, type RunRow } from "../src/server/agent/production-store.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { productionHarness } from "./helpers/production-harness.js";
import type { ArtifactDraft } from "../src/shared/agent/generated/contracts.js";

async function directory(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "frame-runtime-cost-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function countReads(t: TestContext, db: Database.Database, onRead: (sql: string) => void) {
  const proto = Object.getPrototypeOf(db.prepare("SELECT 1")) as Database.Statement;
  for (const method of ["get", "all", "iterate"] as const) {
    const call = proto[method];
    t.mock.method(proto, method, function(this: Database.Statement, ...args: unknown[]) {
      onRead(this.source); return Reflect.apply(call, this, args);
    });
  }
}

test("ISS-14 八千字流式脚本在 200ms 窗口内合并解析，完稿和清空仍即时", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const times: number[] = [];
  const frames: ArtifactDraft[] = [];
  let now = 0;
  const stream = new ArtifactDraftStream("req-throttle", draft => frames.push(draft), raw => { times.push(now); return parseStreamingJson(raw); });
  const tool = fauxToolCall("deliver_artifacts", {}, { id: "tool-draft" });
  const partial = fauxAssistantMessage(tool);
  const args = { items: [{ title: "长脚本", kind: "script", content: { format: "markdown", text: "画".repeat(8000) } }] };
  const raw = JSON.stringify(args);
  for (let i = 0; i < raw.length; i += 4) {
    stream.accept({ type: "message_update", message: partial, assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, partial, delta: raw.slice(i, i + 4) } });
    now++; t.mock.timers.tick(1);
  }
  stream.accept({ type: "message_update", message: partial, assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, partial, toolCall: { ...tool, arguments: args } } });
  assert.equal(frames.at(-1)?.items[0]?.text.length, 8000);
  assert.ok(frames.some(frame => frame.items[0]?.text.length && frame.items[0].text.length < 8000));
  assert.ok(times.length > 0 && times.length < raw.length / 40);
  assert.ok(times.every((at, i) => i === 0 || at - times[i - 1]! >= 200));
  stream.close(); t.mock.timers.tick(200);
  assert.equal(frames.at(-1)?.state, "cleared");
  t.diagnostic(JSON.stringify({ deltaCount: Math.ceil(raw.length / 4), parseCount: times.length, times }));
});

test("S23 ArtifactDraftStream 兼容 deliver_text_draft 扁平与 deliver_artifacts 嵌套结构，并覆盖节流、结束、中止、失败恢复与失效清除", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const validateDraft = validatorFor("ArtifactDraft");

  // 1) 静态投影等价性：deliver_text_draft（items[].text/sections/narrationText）与 deliver_artifacts（items[].content.*）输出一致，半成品段落安全跳过
  const flatProjected = projectDraftItems({
    newWorkTitle: "咖啡手冲",
    items: [
      {
        title: "分镜脚本",
        kind: "script",
        text: "总述说明",
        sections: [
          { id: "s1", title: "镜 1", text: "热水沿中心慢注。" },
          { id: "s2", title: "镜 2" }, // 流式半成品缺 text，安全跳过不抛错
        ],
        narrationText: "九十度热水沿中心画圈。",
      },
      { title: "未知类型", kind: "video", text: "不应冒充合法类型" },
    ],
  });
  const nestedProjected = projectDraftItems({
    items: [
      {
        mode: "create",
        title: "分镜脚本",
        kind: "script",
        content: {
          format: "markdown",
          text: "总述说明",
          sections: [
            { id: "s1", title: "镜 1", text: "热水沿中心慢注。" },
            { id: "s2", title: "镜 2" },
          ],
          narrationText: "九十度热水沿中心画圈。",
        },
      },
      { mode: "create", title: "未知类型", kind: "video", content: { format: "markdown", text: "不应冒充合法类型" } },
    ],
  });
  assert.deepEqual(flatProjected, nestedProjected);
  assert.equal(flatProjected[0]!.text, "总述说明\n\n## 镜 1\n\n热水沿中心慢注。\n\n## 旁白原文\n\n九十度热水沿中心画圈。");
  assert.equal(flatProjected[1]!.kind, null);

  // 2) deliver_text_draft 200ms 节流预览 + tool_execution_end 即时清除（不提前当作正式交付）
  const times: number[] = [];
  const frames: ArtifactDraft[] = [];
  let now = 0;
  const stream = new ArtifactDraftStream("req-text-draft", draft => frames.push(draft), raw => { times.push(now); return parseStreamingJson(raw); });
  const tool = fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, {}, { id: "tc-text-1" });
  const partial = fauxAssistantMessage(tool);
  const fullArgs = {
    newWorkTitle: "雨天短片",
    items: [{
      title: "口播脚本",
      kind: "script",
      text: "雨".repeat(2000),
      sections: [{ id: "sec1", title: "开场", text: "雨滴砸在车把上。" }],
      narrationText: "雨滴砸在车把上，整条街只剩轮胎切开积水的声音。",
    }],
  };
  const raw = JSON.stringify(fullArgs);
  for (let i = 0; i < raw.length; i += 8) {
    stream.accept({ type: "message_update", message: partial, assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, partial, delta: raw.slice(i, i + 8) } });
    now += 2;
    t.mock.timers.tick(2);
  }
  assert.ok(frames.some(frame => frame.state === "streaming"), "节流窗口内应已发出流式草稿预览");
  assert.ok(times.length > 0 && times.every((at, idx) => idx === 0 || at - times[idx - 1]! >= 200), "节流间隔必须保持 >=200ms");
  stream.accept({ type: "message_update", message: partial, assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, partial, toolCall: { ...tool, arguments: fullArgs } } });
  const lastStreaming = frames.at(-1)!;
  assert.equal(lastStreaming.state, "streaming");
  assert.match(lastStreaming.items[0]!.text, /## 开场\n\n雨滴砸在车把上。/);
  assert.match(lastStreaming.items[0]!.text, /## 旁白原文\n\n雨滴砸在车把上/);
  // 工具执行结束（含成功或失败）必须清除对应草稿且不再触发迟到帧
  stream.accept({ type: "tool_execution_end", toolCallId: "tc-text-1", toolName: DELIVER_TEXT_DRAFT_TOOL_NAME, result: { content: [], details: undefined }, isError: false });
  assert.equal(frames.at(-1)?.state, "cleared");
  assert.deepEqual(frames.at(-1)?.items, []);
  const countAfterEnd = frames.length;
  t.mock.timers.tick(400);
  assert.equal(frames.length, countAfterEnd, "tool_execution_end 清除后不得有迟到预览帧");
  for (const frame of frames) assert.equal(validateDraft(frame).ok, true);

  // 3) 中止 / 报错 / 截断（未触发 tool_execution_end）必须在 message_end/error 立即清理并取消定时器
  const abortFrames: ArtifactDraft[] = [];
  const abortStream = new ArtifactDraftStream("req-text-abort", draft => abortFrames.push(draft));
  const abortTool = fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, {}, { id: "tc-abort" });
  const abortPartial = fauxAssistantMessage(abortTool);
  abortStream.accept({
    type: "message_update",
    message: abortPartial,
    assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, partial: abortPartial, delta: '{"items":[{"title":"半截草稿","kind":"script","text":"刚写了一半' },
  });
  t.mock.timers.tick(200);
  assert.equal(abortFrames.at(-1)?.state, "streaming");
  // 再塞一段 delta（挂起新 200ms 定时器），随后流因 aborted 结束
  abortStream.accept({
    type: "message_update",
    message: abortPartial,
    assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, partial: abortPartial, delta: '还没写完' },
  });
  abortStream.accept({ type: "message_end", message: { ...abortPartial, stopReason: "aborted" } });
  assert.equal(abortFrames.at(-1)?.state, "cleared", "aborted 结束必须立刻清除草稿");
  const afterAbortCount = abortFrames.length;
  t.mock.timers.tick(500);
  assert.equal(abortFrames.length, afterAbortCount, "aborted 后挂起定时器不得泄漏迟到帧");

  // 4) 失败后同回合恢复（新 message_start）切换新 draftId，message_update(error) 清理未完草稿，close() 后彻底失效
  const recFrames: ArtifactDraft[] = [];
  const recStream = new ArtifactDraftStream("req-text-recover", draft => recFrames.push(draft));
  const badTool = fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, { items: [{ title: "错误草稿", kind: "script", text: "初次尝试" }] }, { id: "tc-bad" });
  const badPartial = fauxAssistantMessage(badTool);
  recStream.accept({ type: "message_start", message: badPartial });
  recStream.accept({ type: "message_update", message: badPartial, assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, partial: badPartial, toolCall: badTool } });
  const firstDraftId = recFrames.at(-1)!.draftId;
  recStream.accept({ type: "tool_execution_end", toolCallId: "tc-bad", toolName: DELIVER_TEXT_DRAFT_TOOL_NAME, result: { content: [], details: undefined }, isError: true });
  assert.equal(recFrames.at(-1)?.state, "cleared");
  assert.equal(recFrames.at(-1)?.draftId, firstDraftId);

  // 同线路重试中若先发半截草稿后收到流式 error，必须立刻清除且无重复 cleared
  const errTool = fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, {}, { id: "tc-err" });
  const errPartial = fauxAssistantMessage(errTool);
  recStream.accept({ type: "message_start", message: errPartial });
  recStream.accept({
    type: "message_update",
    message: errPartial,
    assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, partial: errPartial, delta: '{"items":[{"title":"断流稿","kind":"script","text":"半截' },
  });
  t.mock.timers.tick(200);
  const errDraftId = recFrames.at(-1)!.draftId;
  assert.notEqual(errDraftId, firstDraftId);
  assert.equal(recFrames.at(-1)?.state, "streaming");
  recStream.accept({ type: "message_update", message: errPartial, assistantMessageEvent: { type: "error", reason: "error", error: { ...errPartial, stopReason: "error" } } });
  assert.equal(recFrames.at(-1)?.state, "cleared");
  assert.equal(recFrames.at(-1)?.draftId, errDraftId);
  const countAfterErr = recFrames.length;
  recStream.accept({ type: "message_end", message: { ...errPartial, stopReason: "error" } });
  assert.equal(recFrames.length, countAfterErr, "error 已清除后 message_end 不得重复发送 cleared");

  const okTool = fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, { items: [{ title: "修正草稿", kind: "script", text: "二次重试" }] }, { id: "tc-ok" });
  const okPartial = fauxAssistantMessage(okTool);
  recStream.accept({ type: "message_start", message: okPartial });
  recStream.accept({ type: "message_update", message: okPartial, assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial: okPartial } });
  recStream.close();
  assert.equal(recFrames.at(-1)?.state, "cleared");
  assert.notEqual(recFrames.at(-1)?.draftId, firstDraftId);
  assert.notEqual(recFrames.at(-1)?.draftId, errDraftId);
  const afterClose = recFrames.length;
  recStream.accept({ type: "message_update", message: okPartial, assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, partial: okPartial, toolCall: okTool } });
  t.mock.timers.tick(500);
  assert.equal(recFrames.length, afterClose, "close() 后忽略一切迟到事件与定时器");
  for (const frame of [...abortFrames, ...recFrames]) assert.equal(validateDraft(frame).ok, true);
});

test("ArtifactDraftStream 纯旁白未分段同文仅投影一份，不同/复合稿与部分 JSON 不猜测折叠", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const validateDraft = validatorFor("ArtifactDraft");
  const line = "打烊前的半小时，书页翻动比霓虹更安静。";

  // 1) 同文纯旁白（含首尾空白差异）在扁平与嵌套结构均只投影一份，与仅写 narrationText 形态一致
  const flatSame = projectDraftItems({
    items: [{ title: "开场旁白", kind: "script", text: `  ${line}\n`, narrationText: line }],
  });
  const nestedSame = projectDraftItems({
    items: [{ mode: "create", title: "开场旁白", kind: "script", content: { format: "markdown", text: line, narrationText: line } }],
  });
  const narrationOnly = projectDraftItems({
    items: [{ title: "开场旁白", kind: "script", narrationText: line }],
  });
  assert.equal(flatSame[0]!.text, `## 旁白原文\n\n${line}`);
  assert.deepEqual(nestedSame, flatSame);
  assert.deepEqual(narrationOnly, flatSame);

  // 2) 不同文字、有说明/标题、中间空白差异、有分段及半成品分段一律原样保留
  const keptCases = projectDraftItems({
    items: [
      { title: "带标题", kind: "script", text: `# 旁白\n\n${line}`, narrationText: line },
      { title: "不同说明", kind: "script", text: "轻柔语气", narrationText: line },
      { title: "中间空白不同", kind: "script", text: "第一句  第二句", narrationText: "第一句 第二句" },
      { title: "分段同文", kind: "script", text: line, sections: [{ id: "s1", title: "镜 1", text: "书店空镜" }], narrationText: line },
      { title: "半成品分段", kind: "script", text: line, sections: [{ id: "s1", title: "镜 1" }], narrationText: line },
    ],
  });
  assert.equal(keptCases[0]!.text, `# 旁白\n\n${line}\n\n## 旁白原文\n\n${line}`);
  assert.equal(keptCases[1]!.text, `轻柔语气\n\n## 旁白原文\n\n${line}`);
  assert.equal(keptCases[2]!.text, "第一句  第二句\n\n## 旁白原文\n\n第一句 第二句");
  assert.equal(keptCases[3]!.text, `${line}\n\n## 镜 1\n\n书店空镜\n\n## 旁白原文\n\n${line}`);
  assert.equal(keptCases[4]!.text, `${line}\n\n## 旁白原文\n\n${line}`);

  // 3) 流式部分 JSON：仅流出 text -> 半截 narrationText（不按截断猜测） -> 流完同文才折叠为一份
  const frames: ArtifactDraft[] = [];
  const stream = new ArtifactDraftStream("req-plain-narration", draft => frames.push(draft));
  const tool = fauxToolCall(DELIVER_TEXT_DRAFT_TOOL_NAME, {}, { id: "tc-plain-1" });
  const partial = fauxAssistantMessage(tool);
  const chunk1 = `{"items":[{"title":"开场旁白","kind":"script","text":"${line}"`;
  const chunk2 = `,"narrationText":"打烊前的半小时`;
  const chunk3 = `，书页翻动比霓虹更安静。"}]}`;

  stream.accept({ type: "message_update", message: partial, assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, partial, delta: chunk1 } });
  t.mock.timers.tick(200);
  assert.equal(frames.at(-1)!.items[0]!.text, line);

  stream.accept({ type: "message_update", message: partial, assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, partial, delta: chunk2 } });
  t.mock.timers.tick(200);
  assert.equal(frames.at(-1)!.items[0]!.text, `${line}\n\n## 旁白原文\n\n打烊前的半小时`);

  stream.accept({ type: "message_update", message: partial, assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, partial, delta: chunk3 } });
  t.mock.timers.tick(200);
  assert.equal(frames.at(-1)!.items[0]!.text, `## 旁白原文\n\n${line}`);

  stream.accept({
    type: "message_update",
    message: partial,
    assistantMessageEvent: {
      type: "toolcall_end",
      contentIndex: 0,
      partial,
      toolCall: { ...tool, arguments: { items: [{ title: "开场旁白", kind: "script", text: line, narrationText: line }] } },
    },
  });
  assert.equal(frames.at(-1)!.items[0]!.text, `## 旁白原文\n\n${line}`);
  for (const frame of frames) assert.equal(validateDraft(frame).ok, true);
  stream.close();
});

test("OPT-02 十张不同参考图十次真实 Pi 缩放与逐步历史投影的 CPU 对照", async t => {
  const root = await directory(t);
  execFileSync("ffmpeg", ["-hide_banner","-loglevel","error","-f","lavfi","-i","testsrc2=size=1920x1080:rate=10","-frames:v","10","-threads","1","-q:v","3",path.join(root,"image-%02d.jpg")]);
  const blocks = await Promise.all(Array.from({ length: 10 }, async (_, i) => ({ mimeType: "image/jpeg", data:
    (await readFile(path.join(root, `image-${String(i + 1).padStart(2,"0")}.jpg`))).toString("base64") })));
  await resizeImageForModel(Buffer.from(blocks[0]!.data, "base64"), "image/jpeg");
  async function time(run: (block: typeof blocks[number]) => ReturnType<typeof resizeImageForModel>) {
    const start = process.cpuUsage();
    for (let step = 0; step < 10; step++) for (const block of blocks) {
      const output = await run({ ...block });
      assert.ok(output.data.length <= 256 * 1024 && output.width <= 1280);
    }
    const used = process.cpuUsage(start); return used.user + used.system;
  }
  const before = await time(block => resizeImageForModel(Buffer.from(block.data,"base64"), block.mimeType));
  let resizes = 0;
  const cache = new HistoryImageCache((data, mime) => { resizes++; return resizeImageForModel(data, mime); });
  const after = await time(block => cache.read(block));
  assert.equal(resizes, 10);
  t.diagnostic(JSON.stringify({ beforeCpuMs: before / 1000, afterCpuMs: after / 1000, reduction: 1 - after / before }));
  assert.ok(after < before * 0.15);
});

test("OPT-02 历史图片按内容合并并发读取，命中更新 LRU 顺序，缩放失败可重读", async () => {
  let attempts = 0;
  let failedImage = false;
  const cache = new HistoryImageCache(async (bytes, mimeType) => {
    attempts++;
    if (bytes[0] === 128 && !failedImage) { failedImage = true; throw new Error("invalid test image"); }
    return { data: Buffer.from(bytes).toString("base64"), mimeType,
      originalWidth: 1, originalHeight: 1, width: 1, height: 1, wasResized: false };
  });
  const image = (value: number) => ({ data: Buffer.from([value]).toString("base64"), mimeType: "image/png" });
  const results = await Promise.all([cache.read(image(0)), cache.read(image(0))]);
  assert.deepEqual(results[0], results[1]);
  assert.equal(attempts, 1);
  for (let value = 1; value < 64; value++) await cache.read(image(value));
  await cache.read(image(0));
  await cache.read(image(64));
  await cache.read(image(0));
  assert.equal(attempts, 65);
  await cache.read(image(1));
  assert.equal(attempts, 66, "最近访问的 0 保留，较早的 1 被移除");
  await cache.read({ ...image(0), mimeType: "image/jpeg" });
  assert.equal(attempts, 67);
  await assert.rejects(cache.read(image(128)), /invalid test image/);
  await cache.read(image(128));
  assert.equal(attempts, 69);
});

test("OPT-02 二十件作品十次工具调用在真实 Pi context 钩子内逐步计数", async t => {
  const root = await directory(t);
  const app = await assembleOfflineAgent({ dataDir: root, uiOrigin: "http://127.0.0.1:4318", fauxTokensPerSecond: 0 });
  t.after(() => app.close());
  const owner = "local-owner";
  const id = app.service.createConversation(owner, { commandId: "measure-context", title: "二十条短片" }).conversation.id;
  const db = app.database;
  const works = Array.from({ length: 20 }, (_, i) => createWork(db, new Date().toISOString(), { ownerId: owner, conversationId: id }, `短片 ${i}`));
  const selection = await app.host.modelForBinding(app.service.bootstrap(owner).models[0]!.binding);
  const seed = await app.host.openConversationSession(id, "s1", undefined, [], selection);
  execFileSync("ffmpeg", ["-hide_banner","-loglevel","error","-f","lavfi","-i","testsrc2=size=480x270:rate=10","-frames:v","10","-threads","1",path.join(root,"story-%02d.jpg")]);
  const images = await Promise.all(Array.from({ length: 10 }, async (_, i) => ({ type: "image" as const, mimeType: "image/jpeg",
    data:(await readFile(path.join(root,`story-${String(i+1).padStart(2,"0")}.jpg`))).toString("base64") })));
  seed.session.sessionManager.appendMessage({ role:"user", content:images, timestamp:Date.now() });
  const prior=fauxAssistantMessage("已收到十张不同的参考图。");
  prior.provider=selection.model.provider; prior.model=selection.model.id;
  seed.session.sessionManager.appendMessage(prior); seed.session.dispose();
  const now=new Date().toISOString(), put=db.prepare("INSERT INTO artifacts(id,owner_id,conversation_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,'分镜稿','script',?,?,1,?,?,?)");
  db.transaction(()=>{
    const revision=db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,digest,content_json,created_at) VALUES(?,?,1,?,'{\"format\":\"markdown\",\"text\":\"分镜\"}',?)");
    for (let i=0;i<50;i++) {put.run("art-"+i,owner,id,works[i%20]!.id,"rev-"+i,i+1,now,now);revision.run("rev-"+i,"art-"+i,"digest-"+i,now);}
  })();
  const counts: number[] = [];
  let active = false, count = 0;
  countReads(t, db, () => { if (active) count++; });
  const open = app.host.openConversationSession.bind(app.host);
  t.mock.method(app.host, "openConversationSession", (...args: Parameters<typeof open>) => {
    const context = args[6]!;
    args[6] = () => {
      count = 0; active = true;
      try { const result = context(); assert.ok(result?.includes(works[0]!.id)); return result; }
      finally { active = false; counts.push(count); }
    };
    return open(...args);
  });
  const readWorkIds: string[] = [];
  let coldUsage: number | undefined;
  const responses: FauxResponseStep[] = works.slice(0,10).map((w,i) =>
    context => {
      const projected = context.messages.flatMap(message => Array.isArray(message.content) ? message.content.filter(block => block.type === "image") : []);
      assert.equal(projected.length,10);
      if (i === 1) {
        const previous = context.messages.find(message => message.role === "assistant" && message.usage.totalTokens > 0);
        assert.ok(previous?.role === "assistant");
        coldUsage = previous.usage.totalTokens;
      }
      return fauxAssistantMessage(fauxToolCall("read_work", { workId: w.id }, { id: `work-read-${i}` }));
    });
  responses.push(context => {
    for (const result of context.messages) {
      if (result.role !== "toolResult" || result.toolName !== "read_work") continue;
      assert.equal(result.isError, false, result.toolCallId);
      const block = result.content[0];
      assert.ok(block?.type === "text");
      readWorkIds.push(JSON.parse(block.text).id);
    }
    return fauxAssistantMessage("已核对十件作品。");
  });
  app.faux!.setResponses(responses);
  const reply = await app.service.sendMessage(owner, id, { commandId:"long-context-read", text:"逐件读取十件作品", target:null, skillId:null,
    proposalRef:null, mode:"new", steerRequestId:null });
  const state = db.prepare("SELECT state FROM requests WHERE id=?").pluck();
  const started = performance.now();
  while (["queued","running"].includes(state.get(reply.receipt.requestId) as string)) {
    assert.ok(performance.now()-started < 30_000, "长会话没有到达终态"); await delay(10);
  }
  assert.equal(state.get(reply.receipt.requestId), "completed");
  assert.deepEqual(readWorkIds, works.slice(0, 10).map(work => work.id));
  assert.equal(counts.length, 11);
  assert.ok(counts.every(n => n > 0 && n <= 6));
  t.diagnostic(JSON.stringify({ works: works.length, completedReads: readWorkIds.length, perModelStep: counts, coldUsage }));
});

test("OPT-03 空队列一天只执行 2880 次巡检查询", async t => {
  const h = productionHarness(await directory(t), new Date().toISOString());
  t.after(() => h.close());
  t.mock.timers.enable({ apis:["setTimeout"] });
  let queries = 0;
  countReads(t, h.db, () => queries++);
  h.worker.start();
  for (let i=0; i<2880; i++) t.mock.timers.tick(i === 0 ? 1 : 30_000);
  assert.equal(queries,2880);
});

test("OPT-03 提案合法受理提交后立即唤醒生产端口", async t => {
  const h = productionHarness(await directory(t), new Date().toISOString());
  t.after(() => h.close());
  h.service.on("work", () => h.worker.poke());
  h.worker.start();
  await delay(15);
  let acceptAt = 0, submitAt = 0;
  const submit = h.port.submit.bind(h.port);
  t.mock.method(h.port, "submit", (...args: Parameters<typeof submit>) => { submitAt = performance.now(); return submit(...args); });
  h.accept(); acceptAt = performance.now();
  while (!submitAt) { assert.ok(performance.now()-acceptAt < 500); await delay(1); }
  t.diagnostic(JSON.stringify({ confirmToSubmitMs: submitAt - acceptAt })); assert.ok(submitAt - acceptAt < 20);
});

test("v38 快照批量投影：20 作品 + 20 运行与 toRun 逐字节一致且 SQLite 读取为常数阶", async t => {
  const root = await directory(t);
  const time = new Date().toISOString();
  const app = await assembleOfflineAgent({
    dataDir: root,
    uiOrigin: "http://127.0.0.1:4399",
    media: { autoStart: false, delayMs: 0 },
    clock: () => time,
  });
  t.after(() => app.close());

  const db = app.database;
  const owner = "local-owner";
  const convId = app.service.createConversation(owner, { commandId: "batch-snap-conv", title: "二十运行快照" }).conversation.id;
  const scope = { ownerId: owner, conversationId: convId };
  const content = { format: "markdown", text: "批量快照验证文稿" };
  const artId = "art-batch-seed";
  const revId = "rev-batch-seed";
  db.transaction(() => {
    db.prepare(`INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
      VALUES(?,?,?,?,?,?,1,1,?,?)`).run(artId, convId, owner, "输入", "prompt", revId, time, time);
    db.prepare("INSERT INTO artifact_revisions(id,artifact_id,revision_number,digest,content_json,created_at) VALUES(?,?,1,?,?,?)")
      .run(revId, artId, digestOf(content), canonicalJson(content), time);
  })();

  const addRunForWork = (index: number) => {
    const work = seedConfirmedWork(db, time, scope, `作品 ${index}`);
    const reqId = newAgentId("req");
    const msgId = newAgentId("msg");
    const { proposal } = db.transaction(() => {
      insertMessage(db, time, {
        id: msgId, conversationId: convId, ownerId: owner, requestId: reqId,
        role: "system_notice", kind: "notice", state: "completed", text: "准备提案",
        target: null, createdSeq: nextSeq(db, "messages", convId), references: emptyReferences(),
      });
      insertQueuedRequest(db, time, {
        id: reqId, conversationId: convId, ownerId: owner, commandId: reqId,
        text: "", target: null, skillId: null, modelId: null, queueSeq: nextQueueSeq(db, convId), messageId: msgId,
      });
      db.prepare("UPDATE requests SET state='completed', delivery_closed=1 WHERE id=?").run(reqId);
      return applyPrepareProposal(db, time, scope, {
        workId: work.workId, title: `制作 ${index}`,
        inputSources: [{ kind: "artifact_revision", artifactId: artId, revisionId: revId, digest: digestOf(content) }],
        reviewInputs: [work.reviewInput], purpose: "production", scope: `作品 ${index}`,
        operations: [{
          operationId: "video", outputSlot: "clip", kind: "video",
          model: OFFLINE_QUOTE_CATALOG["video:faux-video"].binding,
          inputs: [{ kind: "artifact_revision", artifactId: artId, revisionId: revId, digest: digestOf(content) }],
          maxCreateAttempts: 1,
          parameters: { durationSeconds: 3, aspectRatio: "16:9", resolution: "640x360", audioMode: "none" },
        }],
        finalOutput: { operationId: "video", outputSlot: "clip" },
        outputTarget: finalVideoTarget(),
        maxSpend: { currency: "CNY", amountMinor: 1200 },
      }, OFFLINE_QUOTE_CATALOG, { requestId: reqId, messageId: msgId });
    })();
    return app.service.acceptProposal(owner, proposal.id, { commandId: `accept-batch-${index}`, proposalDigest: proposal.digest }).run.id;
  };

  for (let i = 0; i < 5; i++) addRunForWork(i);
  // 跑完前 3 条运行，使批次同时覆盖已产出 blob/revision/attempt 的终态运行与排队运行。
  for (let step = 0; step < 12; step++) await app.worker!.pollOnce();
  const completedBefore = db.prepare("SELECT COUNT(*) FROM production_runs WHERE conversation_id=? AND state='succeeded'").pluck().get(convId) as number;
  assert.ok(completedBefore >= 1, "应至少有 1 条运行完成并写入输出 blob 与修订");

  let counting = false;
  let reads = 0;
  let maxEventSeqReads = 0;
  countReads(t, db, sql => {
    if (!counting) return;
    reads++;
    if (sql.includes("SELECT MAX(seq) AS seq FROM events")) maxEventSeqReads++;
  });

  counting = true;
  const snap5 = app.service.snapshot(owner, convId);
  counting = false;
  const readsAt5 = reads;
  assert.equal(snap5.works.length, 5);
  assert.equal(snap5.runs.items.length, 5);
  assert.equal(maxEventSeqReads, 1, "snapshot 事务内 maxEventSeq 只应查询 1 次");

  for (let i = 5; i < 20; i++) addRunForWork(i);
  reads = 0;
  maxEventSeqReads = 0;
  counting = true;
  const snap20 = app.service.snapshot(owner, convId);
  counting = false;
  const readsAt20 = reads;

  assert.equal(snap20.works.length, 20);
  assert.equal(snap20.runs.items.length, 20);
  assert.equal(maxEventSeqReads, 1, "20 作品 + 20 运行的 snapshot 中 maxEventSeq 仍只查 1 次");
  // 5 运行与 20 运行读取次数应完全相同（O(1) 常数阶，且远低于 N+1 的 150+ 次）。
  assert.equal(readsAt20, readsAt5, `SQLite 读取次数应与运行数量无关：5 runs=${readsAt5}, 20 runs=${readsAt20}`);
  assert.ok(readsAt20 <= 18, `20 作品 + 20 运行 snapshot 应保持常数阶读取，实际 ${readsAt20} 次`);

  // 逐字节等价校验：batchToRuns 与单条 toRun 完全一致；proposalPage 与 rowToProposal 完全一致。
  const runRows = db.prepare("SELECT * FROM production_runs WHERE conversation_id=? ORDER BY created_seq DESC LIMIT 50").all(convId) as RunRow[];
  const expectedRuns = runRows.map(row => toRun(db, row));
  assert.deepEqual(snap20.runs.items, expectedRuns);
  assert.equal(JSON.stringify(snap20.runs.items), JSON.stringify(expectedRuns));

  const proposalRows = listProposalRows(db, convId, 50);
  const expectedProposals = proposalRows.map(row => rowToProposal(row, db, OFFLINE_QUOTE_CATALOG, time));
  assert.deepEqual(snap20.proposals.items, expectedProposals);
  assert.equal(JSON.stringify(snap20.proposals.items), JSON.stringify(expectedProposals));

  t.diagnostic(JSON.stringify({ completedRuns: completedBefore, readsAt5, readsAt20 }));
});

test("v38 SSE 事件流在真实 TCP 套接字上关闭 Nagle 延迟", async t => {
  const root = await directory(t);
  const assembly = await assembleOfflineAgent({ dataDir: root, uiOrigin: "http://127.0.0.1:4399" });
  t.after(() => assembly.close());

  const noDelayCalls: (boolean | undefined)[] = [];
  assembly.app.addHook("onRequest", async (request, reply) => {
    if (!request.url.includes("/events?")) return;
    const socket = reply.raw.socket;
    assert.ok(socket, "真实 TCP 请求应携带 socket");
    const original = socket.setNoDelay.bind(socket);
    socket.setNoDelay = (enable?: boolean) => {
      noDelayCalls.push(enable);
      return original(enable);
    };
  });

  const address = await assembly.app.listen({ port: 0, host: "127.0.0.1" });
  const convId = assembly.service.createConversation("local-owner", { commandId: "sse-nodelay", title: "SSE" }).conversation.id;
  const snap = assembly.service.snapshot("local-owner", convId);

  const firstChunk = await new Promise<string>((resolve, reject) => {
    const req = http.get(`${address}/api/agent/v1/conversations/${convId}/events?cursor=${encodeURIComponent(snap.eventCursor)}`, res => {
      assert.equal(res.statusCode, 200);
      res.setEncoding("utf8");
      res.once("data", chunk => {
        req.destroy();
        resolve(String(chunk));
      });
    });
    req.on("error", err => {
      if ((err as NodeJS.ErrnoException).code !== "ECONNRESET") reject(err);
    });
  });

  assert.ok(firstChunk.includes("retry: 3000"), `首帧应包含 retry 指令，实际：${firstChunk}`);
  assert.ok(noDelayCalls.includes(true), `SSE 握手应调用 socket.setNoDelay(true)，实际调用：${JSON.stringify(noDelayCalls)}`);
});

test("B1 imagesForUploads 同轮去重并发缩放 + Pi 首次 context 免二次解码，且严守归属授权与零跨用户共享", async t => {
  const root = await directory(t);
  execFileSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=4",
    "-frames:v", "2", "-threads", "1", "-q:v", "3",
    path.join(root, "upload-%02d.jpg"),
  ]);
  const f1 = path.join(root, "upload-01.jpg");
  const f2 = path.join(root, "upload-02.jpg");
  const [raw1, raw2] = await Promise.all([readFile(f1), readFile(f2)]);
  await resizeImageForModel(raw1, "image/jpeg");

  const authChecks: Array<{ ownerId: string; blobId: string }> = [];
  const fakeBlobs = {
    get(ownerId: string, blobId: string) {
      authChecks.push({ ownerId, blobId });
      if (ownerId !== "owner-a") throw new Error("FORBIDDEN_OWNER");
      if (blobId === "blob-1") return { id: "blob-1", digest: "digest-1", size_bytes: raw1.byteLength };
      if (blobId === "blob-2") return { id: "blob-2", digest: "digest-2", size_bytes: raw2.byteLength };
      throw new Error("BLOB_NOT_FOUND");
    },
    filePath(digest: string) {
      return digest === "digest-1" ? f1 : f2;
    },
  } as unknown as ProductionBlobs;

  const mkUpload = (blobId: string, sizeBytes: number, idx: number): UploadAttachment => ({
    source: { artifactId: `art-${idx}`, revisionId: `rev-${idx}` },
    blobId,
    mimeType: "image/jpeg",
    durationMs: null,
    facts: { fileName: `shot-${idx}.jpg`, sizeBytes, width: 1920, height: 1080, hasAudio: false, rights: "owned_or_licensed" },
  });
  // 同轮 5 个附件仅含 2 个不同原图（[1, 1, 2, 1, 2]），并夹杂 1 个非图片附件验证过滤
  const uploads: UploadAttachment[] = [
    mkUpload("blob-1", raw1.byteLength, 1),
    mkUpload("blob-1", raw1.byteLength, 2),
    { ...mkUpload("blob-video", 128, 3), mimeType: "video/mp4" },
    mkUpload("blob-2", raw2.byteLength, 4),
    mkUpload("blob-1", raw1.byteLength, 5),
    mkUpload("blob-2", raw2.byteLength, 6),
  ];

  // 1) 跨用户越权请求必须在任何文件读取/解码前被 blobs.get 拦截
  let crossUserReads = 0;
  await assert.rejects(
    imagesForUploads(fakeBlobs, "owner-b", uploads, {
      readImage: async (...args) => { crossUserReads++; return readModelImage(...args); },
    }),
    /FORBIDDEN_OWNER/,
  );
  assert.equal(crossUserReads, 0, "未通过归属校验前严禁读取或解码任何文件");

  // 2) 基线对比：逐条顺序解码 + 独立二次缩放
  const baselineStart = process.cpuUsage();
  const baselineWallStart = performance.now();
  const baselineOut: Array<{ data: string; mimeType: string }> = [];
  for (const up of uploads) {
    if (!up.mimeType.startsWith("image/")) continue;
    const b = fakeBlobs.get("owner-a", up.blobId);
    const { bytes, mimeType } = await readModelImage(fakeBlobs.filePath(b.digest), up.mimeType, b.size_bytes);
    const resized = await resizeImageForModel(bytes, mimeType);
    // 模拟优化前 Pi 首次 context 对已缩放载荷再次调用 resizeImageForModel
    const reprojected = await resizeImageForModel(Buffer.from(resized.data, "base64"), resized.mimeType);
    baselineOut.push({ data: reprojected.data, mimeType: reprojected.mimeType });
  }
  const baselineWallMs = performance.now() - baselineWallStart;
  const baselineCpu = process.cpuUsage(baselineStart);
  const baselineCpuMs = (baselineCpu.user + baselineCpu.system) / 1000;

  // 3) 优化路径：同轮按 (digest, mimeType) 去重且有界并发，仅解码/缩放 2 次，且 Pi 默认 HistoryImageCache 首次直出零二次缩放
  authChecks.length = 0;
  let readCount = 0;
  let projectCount = 0;
  const optStart = process.cpuUsage();
  const optWallStart = performance.now();
  const prepared = await imagesForUploads(fakeBlobs, "owner-a", uploads, {
    readImage: async (...args) => { readCount++; return readModelImage(...args); },
    projectImage: async (...args) => { projectCount++; return resizeImageForModel(...args); },
  });
  const piCache = new HistoryImageCache();
  const piStart = performance.now();
  const piProjected = await Promise.all(prepared.map(img => piCache.read({ data: img.data, mimeType: img.mimeType })));
  const piFirstPassMs = performance.now() - piStart;
  const optWallMs = performance.now() - optWallStart;
  const optCpu = process.cpuUsage(optStart);
  const optCpuMs = (optCpu.user + optCpu.system) / 1000;

  assert.equal(authChecks.length, 5, "每个图片附件仍必须逐项经过 blobs.get(ownerId, blobId) 归属校验");
  assert.equal(readCount, 2, "同轮重复原图仅读取一次");
  assert.equal(projectCount, 2, "同轮重复原图仅缩放一次");
  assert.equal(prepared.length, 5);
  assert.notEqual(prepared[0], prepared[1], "去重复用结果应返回独立对象避免调用方串改");
  assert.deepEqual(
    prepared.map(img => [img.mimeType, img.data]),
    baselineOut.map(img => [img.mimeType, img.data]),
    "输出顺序与字节必须与串行基线逐字节一致",
  );
  assert.ok(prepared.every(img => isVerifiedProjectedImage({ data: img.data, mimeType: img.mimeType })),
    "已缩放输出应登记只含尺寸的摘要索引，供 Pi 默认 HistoryImageCache 免二次解码直出");
  assert.equal(isVerifiedProjectedImage({ data: raw1.toString("base64"), mimeType: "image/jpeg" }), false,
    "未缩放原图摘要绝不得误命中已缩放索引");
  assert.ok(piProjected.every((p, i) =>
    p.wasResized === false
    && p.data === prepared[i]!.data
    && p.mimeType === prepared[i]!.mimeType
    && p.width <= 1280
    && p.height <= 1280
    && Buffer.byteLength(p.data, "utf8") <= 256 * 1024,
  ));

  // 4) 新一轮调用仍重新校验归属与读取，不跨轮/跨用户保留原图字节
  let secondTurnReads = 0;
  await imagesForUploads(fakeBlobs, "owner-a", [uploads[0]!], {
    readImage: async (...args) => { secondTurnReads++; return readModelImage(...args); },
  });
  assert.equal(secondTurnReads, 1, "不跨轮残留原图缓存");

  t.diagnostic(JSON.stringify({
    baselineWallMs: Math.round(baselineWallMs),
    optWallMs: Math.round(optWallMs),
    piFirstPassMs: Number(piFirstPassMs.toFixed(2)),
    baselineCpuMs: Math.round(baselineCpuMs),
    optCpuMs: Math.round(optCpuMs),
    readCount,
    projectCount,
  }));
});

test("D1 HistoryImageCache 拒绝复用被原地修改的 block 键与 base64 变形超限字符串，仅逐字一致的已缩放数据走热路径", async t => {
  const root = await directory(t);
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=1", "-frames:v", "1", path.join(root, "small-64.jpg")]);
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=2560x1440:rate=1", "-frames:v", "1", "-q:v", "3", path.join(root, "big-2560.jpg")]);
  const [smallBytes, bigBytes] = await Promise.all([
    readFile(path.join(root, "small-64.jpg")),
    readFile(path.join(root, "big-2560.jpg")),
  ]);

  // 1) 同一个 block 对象先读已投影 64x64，再原地改写 block.data 为未缩放 2560x1440 原图 -> 必须真实重缩放，绝不可沿用 64x64 或直通未缩原图
  const smallProjected = await resizeImageForModel(smallBytes, "image/jpeg");
  assert.equal(isVerifiedProjectedImage({ data: smallProjected.data, mimeType: smallProjected.mimeType }), true);

  const cache = new HistoryImageCache();
  const block = { data: smallProjected.data, mimeType: smallProjected.mimeType };
  const first = await cache.read(block);
  assert.deepEqual([first.width, first.height, first.wasResized, first.data], [64, 64, false, smallProjected.data]);

  const bigRawBase64 = bigBytes.toString("base64");
  block.data = bigRawBase64;
  assert.equal(isVerifiedProjectedImage(block), false);
  const second = await cache.read(block);
  assert.equal(second.wasResized, true, "原地替换为 2560x1440 原图后必须重新缩放");
  assert.equal(second.originalWidth, 2560);
  assert.equal(second.originalHeight, 1440);
  assert.ok(second.width <= 1280 && second.height <= 1280, `应缩放到 <=1280，实际 ${second.width}x${second.height}`);
  assert.notEqual(second.data, bigRawBase64, "绝不可直接透传未缩放原图 base64");
  assert.ok(Buffer.byteLength(second.data, "utf8") < 256 * 1024);

  // 2) 同一个 block 对象原地修改 mimeType -> 绝不可复用旧键
  const customCalls: Array<{ mimeType: string; byte0: number }> = [];
  const customCache = new HistoryImageCache(async (bytes, mimeType) => {
    customCalls.push({ mimeType, byte0: bytes[0] ?? -1 });
    return { data: Buffer.from(bytes).toString("base64"), mimeType, originalWidth: 1, originalHeight: 1, width: 1, height: 1, wasResized: false };
  });
  const mutable = { data: Buffer.from([1]).toString("base64"), mimeType: "image/png" };
  const m1 = await customCache.read(mutable);
  assert.equal(m1.mimeType, "image/png");
  mutable.mimeType = "image/jpeg";
  const m2 = await customCache.read(mutable);
  assert.equal(m2.mimeType, "image/jpeg");
  mutable.data = Buffer.from([2]).toString("base64");
  const m3 = await customCache.read(mutable);
  assert.equal(m3.data, Buffer.from([2]).toString("base64"));
  assert.deepEqual(customCalls, [
    { mimeType: "image/png", byte0: 1 },
    { mimeType: "image/jpeg", byte0: 1 },
    { mimeType: "image/jpeg", byte0: 2 },
  ]);

  // 3) base64 变形（尾部换行膨胀超 256 KiB / 中间插入空白）解码字节虽与已缩放图一致，但不得命中热路径或把超限/变形原串直通
  const bloatedBase64 = smallProjected.data + "\n".repeat(300_000);
  const bloatedBlock = { data: bloatedBase64, mimeType: smallProjected.mimeType };
  assert.equal(isVerifiedProjectedImage(bloatedBlock), false, "超限 base64 变形串不得命中已缩放索引");
  const fromBloated = await cache.read(bloatedBlock);
  assert.notEqual(fromBloated.data, bloatedBase64, "不得把超限 base64 变形串直接直通");
  assert.equal(fromBloated.data, smallProjected.data, "经投影归一化后应回到规范紧凑 base64");
  assert.ok(Buffer.byteLength(fromBloated.data, "utf8") < 256 * 1024);

  const spacedBase64 = `${smallProjected.data.slice(0, 16)}\n${smallProjected.data.slice(16)}`;
  const spacedBlock = { data: spacedBase64, mimeType: smallProjected.mimeType };
  assert.equal(isVerifiedProjectedImage(spacedBlock), false, "含空白的 base64 变形串不得命中已缩放索引");
  const fromSpaced = await cache.read(spacedBlock);
  assert.notEqual(fromSpaced.data, spacedBase64);
  assert.equal(fromSpaced.data, smallProjected.data);

  // 4) 仅逐字完全一致的已缩放字符串仍命中热路径
  const exactCopy = { data: smallProjected.data, mimeType: smallProjected.mimeType };
  assert.equal(isVerifiedProjectedImage(exactCopy), true);
  const exactHit = await cache.read(exactCopy);
  assert.deepEqual([exactHit.width, exactHit.height, exactHit.wasResized, exactHit.data], [64, 64, false, smallProjected.data]);
});
