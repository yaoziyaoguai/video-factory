import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  getArtifactRow,
  insertRevision,
  resolveSpec,
  rowToArtifactRevision,
  type QuoteCatalog,
} from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { parseCreationState, requireWork } from "../src/server/agent/creative-work.js";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { assembleOfflineAgent } from "../src/server/agent/offline.js";
import { classifyProviderFailure, noticeFor, safeErrorText } from "../src/server/agent/executor.js";
import { createSubtitle } from "../src/server/agent/subtitle-service.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

test("P0-1 回归：上游 429/401/404/5xx 分类提示与脱敏日志标签不回显敏感原文", () => {
  const freeTier429 =
    '429 [{"error":{"code":429,"message":"You exceeded your current quota, limit: 0, quotaId: GenerateRequestsPerDayPerProjectPerModel-FreeTier secret=sk-leak-123"}}]';
  assert.equal(classifyProviderFailure(freeTier429)?.category, "quota_exceeded");
  const quotaNotice = noticeFor("failed", null, freeTier429)!;
  assert.match(quotaNotice, /^本回合执行失败/);
  assert.match(quotaNotice, /配额耗尽|免费层/);
  assert.doesNotMatch(quotaNotice, /sk-leak-123/);
  assert.equal(safeErrorText(freeTier429), "本回合执行失败 [category=quota_exceeded]");

  const rateLimit429 = "429 Too Many Requests: rate_limit_exceeded";
  assert.equal(classifyProviderFailure(rateLimit429)?.category, "rate_limited");
  assert.equal(safeErrorText(rateLimit429), "本回合执行失败 [category=rate_limited]");

  const auth401 = "401 UNAUTHENTICATED: API key not valid (AIzaSySecret)";
  assert.equal(classifyProviderFailure(auth401)?.category, "auth_failed");
  assert.doesNotMatch(noticeFor("failed", null, auth401)!, /AIzaSySecret/);
  assert.equal(safeErrorText(auth401), "本回合执行失败 [category=auth_failed]");

  const missing404 = "404 NOT_FOUND: models/missing-model is not found for API version";
  assert.equal(classifyProviderFailure(missing404)?.category, "model_not_found");
  assert.equal(safeErrorText(missing404), "本回合执行失败 [category=model_not_found]");

  const upstream503 = "503 UNAVAILABLE: The model is overloaded";
  assert.equal(classifyProviderFailure(upstream503)?.category, "upstream_unavailable");
  assert.equal(safeErrorText(upstream503), "本回合执行失败 [category=upstream_unavailable]");

  // 新增分类：HTTP 400 thought_signature / 通用 400 / 上下文超长 / 安全策略拦截 / 流中断 / 输出长度上限
  const thoughtSig400 =
    '400 [{"error":{"code":400,"message":"Function call is missing a thought_signature in functionCall parts. secret=sk-400-leak","status":"INVALID_ARGUMENT"}}]';
  assert.equal(classifyProviderFailure(thoughtSig400)?.category, "bad_request");
  const sigNotice = noticeFor("failed", null, thoughtSig400)!;
  assert.match(sigNotice, /推理签名|HTTP 400/);
  assert.doesNotMatch(sigNotice, /sk-400-leak/);
  assert.equal(safeErrorText(thoughtSig400), "本回合执行失败 [category=bad_request]");

  const generic400 = "400 INVALID_ARGUMENT: Invalid JSON payload received (token=secret-payload)";
  assert.equal(classifyProviderFailure(generic400)?.category, "bad_request");
  assert.match(noticeFor("failed", null, generic400)!, /拒绝了当前请求参数 HTTP 400/);
  assert.doesNotMatch(noticeFor("failed", null, generic400)!, /secret-payload/);

  const context413 = "413 context_length_exceeded: maximum context length is 128000 tokens";
  assert.equal(classifyProviderFailure(context413)?.category, "context_too_long");
  assert.match(noticeFor("failed", null, context413)!, /上下文超出文本模型上限/);
  assert.equal(safeErrorText(context413), "本回合执行失败 [category=context_too_long]");

  const safetyStop = "Provider stopped with: PROHIBITED_CONTENT";
  assert.equal(classifyProviderFailure(safetyStop)?.category, "content_filtered");
  assert.match(noticeFor("failed", null, safetyStop)!, /安全策略拦截/);
  assert.equal(safeErrorText(safetyStop), "本回合执行失败 [category=content_filtered]");

  const streamDrop = "Google stream ended without a finish reason";
  assert.equal(classifyProviderFailure(streamDrop)?.category, "network_interrupted");
  assert.match(noticeFor("failed", null, streamDrop)!, /流式连接中途断开/);
  assert.equal(safeErrorText(streamDrop), "本回合执行失败 [category=network_interrupted]");

  const malformedCall = "Provider stopped with: MALFORMED_FUNCTION_CALL";
  assert.equal(classifyProviderFailure(malformedCall)?.category, "malformed_tool_call");
  assert.match(noticeFor("failed", null, malformedCall)!, /工具调用格式异常/);
  assert.equal(safeErrorText(malformedCall), "本回合执行失败 [category=malformed_tool_call]");

  // 随机十六进制串/ID 内嵌 429/500 不得误判为 HTTP 状态码
  assert.equal(classifyProviderFailure("500 invalid api key sk-marker-a429f rejected")?.category, "auth_failed");
  assert.equal(classifyProviderFailure("unexpected blob id=req429abc503xyz"), null);

  const lengthNotice = noticeFor("failed", null, undefined, "length")!;
  assert.match(lengthNotice, /输出长度达到上限/);

  // 未知文本保持原通用兜底与零泄漏行为
  assert.equal(classifyProviderFailure("unexpected internal blob"), null);
  assert.equal(noticeFor("failed", null, "unexpected internal blob"), "本回合执行失败，已提交的内容保持不变；请稍后重试。");
  assert.equal(safeErrorText("unexpected internal blob"), "本回合执行失败");
  assert.equal(safeErrorText("Request timed out."), "Request timed out.");
});

test("P1-1 回归：prepare_production 遇到未注册 render(code_project) 时明确点名 operationId 并指引 render_project", () => {
  const emptyCatalog: QuoteCatalog = {};
  assert.throws(
    () =>
      resolveSpec(
        {
          workId: "wrk-1",
          title: "测试合包提案",
          operations: [
            {
              operationId: "op-code-render",
              kind: "render",
              model: null,
              inputs: [],
              parameters: {
                assembly: "code_project",
                projectRevision: { artifactId: "art-proj", revisionId: "rev-proj" },
                entrypoint: { argv: ["node", "render.mjs"] },
                outputPath: "out.mp4",
                expectedMediaKind: "video",
                format: "mp4",
                width: 1280,
                height: 720,
                fps: 30,
              },
              outputSlot: "final",
              maxCreateAttempts: 1,
            },
          ],
          finalOutput: { operationId: "op-code-render", outputSlot: "final" },
          maxSpend: { currency: "CNY", amountMinor: 0 },
          inputSources: [],
          reviewInputs: [],
          purpose: "draft",
          scope: "测试单条代码渲染",
        },
        emptyCatalog,
        { requestId: "req-1", messageId: "msg-1" },
        [],
        [],
        { trusted: new Map() },
        new Map(),
      ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /op-code-render/);
      assert.match(err.message, /code_project/);
      assert.match(err.message, /没有本地可信目录条目，不能准备制作提案/);
      assert.match(err.message, /render_project/);
      return true;
    },
  );
});

test("P2-8 回归：成片绑定单条 TTS 词边界配音时直接复用词级字幕不跑 ASR 且不产生重复未确认字幕项", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "frame-p2-8-"));
  const savedAsr = process.env.FRAME_ASR_HOME;
  // 指向不存在目录：若误调 ASR 会立刻抛 CAPABILITY_UNAVAILABLE，可硬证零 ASR 调用。
  process.env.FRAME_ASR_HOME = path.join(root, "missing-asr");
  t.after(() => {
    if (savedAsr === undefined) delete process.env.FRAME_ASR_HOME;
    else process.env.FRAME_ASR_HOME = savedAsr;
    return rm(root, { recursive: true, force: true });
  });

  const runtime = await buildLocalRuntime(root);
  t.after(async () => { await runtime.close(); });
  const db = runtime.database;
  const owner = "editor";
  const clock = () => "2026-12-06T05:00:00.000Z";
  const now = clock();
  const conversationId = runtime.service.createConversation(owner, { commandId: "conv-sub", title: "字幕复用" }).conversation.id;
  const { workId, groupId, itemId } = seedConfirmedWork(db, now, { ownerId: owner, conversationId });

  const audioFile = path.join(root, "dub.mp3");
  const videoFile = path.join(root, "cut.mp4");
  await writeFile(audioFile, "ID3-fake-mp3");
  await writeFile(videoFile, "ftypisom-fake-mp4");
  const audioBlob = await runtime.production!.blobs.persistFromFileAsync(owner, conversationId, audioFile, "audio/mpeg", 2000);
  const videoBlob = await runtime.production!.blobs.persistFromFileAsync(owner, conversationId, videoFile, "video/mp4", 6000);

  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
  ).run("art-dub", conversationId, owner, "旁白配音", "audio", workId, nextSeq(db, "artifacts", conversationId), now, now);
  const dubRev = insertRevision(
    db,
    now,
    getArtifactRow(db, owner, "art-dub")!,
    null,
    {
      title: "旁白配音",
      kind: "audio",
      content: {
        format: "media",
        blobId: audioBlob.id,
        mimeType: "audio/mpeg",
        durationMs: 2000,
        dub: {
          voice: "zh-CN-XiaoxiaoNeural",
          rate: "+0%",
          granularity: "word",
          text: "日落，慢饮。",
          boundaries: [
            { text: "日落，", offsetMs: 100, durationMs: 800 },
            { text: "慢饮。", offsetMs: 950, durationMs: 850 },
          ],
        },
      },
    },
    null,
    "delivered",
  );

  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
  ).run("art-video", conversationId, owner, "6秒成片", "video", workId, nextSeq(db, "artifacts", conversationId), now, now);
  const videoRev = insertRevision(
    db,
    now,
    getArtifactRow(db, owner, "art-video")!,
    null,
    {
      title: "6秒成片",
      kind: "video",
      content: { format: "media", blobId: videoBlob.id, mimeType: "video/mp4", durationMs: 6000 },
    },
    null,
    "delivered",
    {
      workId,
      groupId,
      itemId,
      inputSources: [{ kind: "artifact_revision", artifactId: "art-dub", revisionId: dubRev.id, digest: dubRev.digest }],
      reviewInputs: [],
      purpose: "draft",
    },
  );

  // 第一次为成片生成字幕：应直接继承绑定 TTS 词边界，不跑 ASR。
  const first = await createSubtitle(db, runtime.production!.blobs, clock, owner, workId, {
    commandId: "cmd-sub-1",
    expectedRevision: requireWork(db, owner, conversationId, workId).revision,
    source: { artifactId: "art-video", revisionId: videoRev.id },
    stylePreset: "clean_bottom",
  });
  const firstRevRow = db.prepare("SELECT * FROM artifact_revisions WHERE id = ?").get(first.artifact.revisionId) as Parameters<typeof rowToArtifactRevision>[0];
  const firstContent = rowToArtifactRevision(firstRevRow).content;
  assert.equal(firstContent.format, "subtitles");
  if (firstContent.format === "subtitles") {
    assert.equal(firstContent.alignment, "tts_word");
    assert.equal(firstContent.cues.map(c => c.text).join(""), "日落，慢饮。");
  }

  // 第二次为同一作品再次生成（未认可前）：复用已有字幕产物升版为 v2，不新建第二个重复字幕项。
  const second = await createSubtitle(db, runtime.production!.blobs, clock, owner, workId, {
    commandId: "cmd-sub-2",
    expectedRevision: requireWork(db, owner, conversationId, workId).revision,
    source: { artifactId: "art-video", revisionId: videoRev.id },
    stylePreset: "cinema_bilingual",
  });
  assert.equal(second.artifact.artifactId, first.artifact.artifactId);
  assert.equal(second.revisionNumber, 2);
  const subtitleGroup = parseCreationState(requireWork(db, owner, conversationId, workId)).groups.find(g => g.title === "字幕");
  assert.equal(subtitleGroup?.items.length, 1);

  // 回归：当成片仅通过 run_id 关联 production_snapshots（无 creation_binding_json）时，
  // linkedTtsNarration 必须从 production_snapshots.spec_json 找回配音，不再查询不存在的 input_revisions_json 列。
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)").run(
    "snp-sub-run",
    JSON.stringify({
      type: "local_creation",
      inputSources: [{ kind: "artifact_revision", artifactId: "art-dub", revisionId: dubRev.id, digest: dubRev.digest }],
      operations: [],
    }),
    "digest-snp-sub-run",
    now,
  );
  db.prepare(
    "INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,source_request_id,title,frozen_target_json,state,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,NULL,?,NULL,'succeeded',1,?,?)",
  ).run("run-sub-snap", owner, conversationId, workId, "snp-sub-run", "6秒成片渲染", now, now);
  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
  ).run("art-video-run", conversationId, owner, "6秒成片（run关联）", "video", workId, nextSeq(db, "artifacts", conversationId), now, now);
  const runVideoRev = insertRevision(
    db,
    now,
    getArtifactRow(db, owner, "art-video-run")!,
    null,
    {
      title: "6秒成片（run关联）",
      kind: "video",
      content: { format: "media", blobId: videoBlob.id, mimeType: "video/mp4", durationMs: 6000 },
    },
    null,
    "delivered",
    null,
    "run-sub-snap",
  );
  const third = await createSubtitle(db, runtime.production!.blobs, clock, owner, workId, {
    commandId: "cmd-sub-3",
    expectedRevision: requireWork(db, owner, conversationId, workId).revision,
    source: { artifactId: "art-video-run", revisionId: runVideoRev.id },
    stylePreset: "clean_bottom",
  });
  const thirdRevRow = db.prepare("SELECT * FROM artifact_revisions WHERE id = ?").get(third.artifact.revisionId) as Parameters<typeof rowToArtifactRevision>[0];
  const thirdContent = rowToArtifactRevision(thirdRevRow).content;
  assert.equal(thirdContent.format, "subtitles");
  if (thirdContent.format === "subtitles") {
    assert.equal(thirdContent.alignment, "tts_word");
    assert.equal(thirdContent.cues.map(c => c.text).join(""), "日落，慢饮。");
  }
});

async function waitUntil(check: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error("waitUntil timed out");
}

test("上游 503 高负载零输出瞬时故障：自动退避重试成功、零重复用户消息且支持中途停止与副作用后不重发", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-503-retry-"));
  const assembly = await assembleOfflineAgent({
    dataDir,
    uiOrigin: "http://localhost:5173",
    transientRetry: { maxRetries: 2, delaysMs: [15, 25] },
  });
  t.after(async () => {
    await assembly.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const headers = {
    origin: "http://localhost:5173",
    "x-video-factory-request": "studio",
    "content-type": "application/json",
  };
  const createConv = async (cmd: string, title: string) => {
    const res = await assembly.app.inject({ method: "POST", url: "/api/agent/v1/conversations", headers, payload: { commandId: cmd, title } });
    assert.equal(res.statusCode, 201);
    return (res.json() as { id: string }).id;
  };
  const sendTurn = async (convId: string, cmd: string, text: string) => {
    const res = await assembly.app.inject({
      method: "POST",
      url: `/api/agent/v1/conversations/${convId}/messages`,
      headers,
      payload: { commandId: cmd, text, mode: "new", target: null, skillId: null, proposalRef: null, steerRequestId: null },
    });
    assert.equal(res.statusCode, 202, res.body);
    return (res.json() as { requestId: string }).requestId;
  };
  const snapshotOf = async (convId: string) => {
    const res = await assembly.app.inject({ method: "GET", url: `/api/agent/v1/conversations/${convId}/snapshot`, headers });
    assert.equal(res.statusCode, 200);
    return res.json() as {
      activeRequestId: string | null;
      messages: { items: { role: string; state: string; text: string }[] };
      artifacts: { items: { id: string; title: string }[] };
    };
  };

  const google503 = '503 [{"error":{"code":503,"message":"This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.","status":"UNAVAILABLE"}}]';
  assert.equal(classifyProviderFailure("This model is currently experiencing high demand")?.category, "upstream_unavailable");

  // 场景 1：前两次命中 Google 503 UNAVAILABLE，第 3 次成功；用户只看到 1 条用户消息 + 1 条正常答复，无报错卡片。
  const convOk = await createConv("cmd-503-c1", "瞬时 503 自动恢复");
  assembly.faux!.setResponses([
    fauxAssistantMessage("", { stopReason: "error", errorMessage: google503 }),
    fauxAssistantMessage("", { stopReason: "error", errorMessage: google503 }),
    fauxAssistantMessage("民国战乱题材可以从一封未寄出的家书切入。"),
  ]);
  const reqOk = await sendTurn(convOk, "cmd-503-m1", "想做民国情侣主题短片");
  await waitUntil(async () => (await snapshotOf(convOk)).activeRequestId === null);

  const snapOk = await snapshotOf(convOk);
  const reqOkRow = assembly.database.prepare("SELECT state FROM requests WHERE id = ?").get(reqOk) as { state: string };
  assert.equal(reqOkRow.state, "completed");
  assert.equal(snapOk.messages.items.filter(m => m.role === "user").length, 1);
  assert.equal(snapOk.messages.items.filter(m => m.role === "system_notice").length, 0);
  assert.ok(snapOk.messages.items.some(m => m.role === "assistant" && m.text.includes("未寄出的家书")));

  // 场景 2：超过最大重试次数（3 次连续 503）后如实失败；随后恢复正常，续聊不受脏分支影响。
  const convExhausted = await createConv("cmd-503-c2", "503 耗尽后恢复");
  assembly.faux!.setResponses([
    fauxAssistantMessage("", { stopReason: "error", errorMessage: google503 }),
    fauxAssistantMessage("", { stopReason: "error", errorMessage: google503 }),
    fauxAssistantMessage("", { stopReason: "error", errorMessage: google503 }),
  ]);
  const reqFail = await sendTurn(convExhausted, "cmd-503-m2", "连续 503 测试");
  await waitUntil(async () => (await snapshotOf(convExhausted)).activeRequestId === null);

  const snapFail = await snapshotOf(convExhausted);
  assert.equal((assembly.database.prepare("SELECT state FROM requests WHERE id = ?").get(reqFail) as { state: string }).state, "failed");
  assert.ok(snapFail.messages.items.some(m => m.role === "system_notice" && m.text.includes("HTTP 5xx")));
  assert.equal(snapFail.messages.items.filter(m => m.role === "assistant").length, 0);

  assembly.faux!.setResponses([fauxAssistantMessage("已恢复正常。"),]);
  await sendTurn(convExhausted, "cmd-503-m2b", "恢复后再试");
  await waitUntil(async () => (await snapshotOf(convExhausted)).activeRequestId === null);
  assert.ok((await snapshotOf(convExhausted)).messages.items.some(m => m.role === "assistant" && m.text.includes("已恢复正常")));

  // 场景 3：已经执行过业务工具后的后续 503 不得自动重发整轮，避免重复副作用。
  const convTool = await createConv("cmd-503-c3", "工具副作用后不重发");
  let callCount = 0;
  assembly.faux!.setResponses([
    () => {
      callCount += 1;
      return fauxAssistantMessage([
        fauxToolCall("deliver_artifacts", {
          items: [{ mode: "create", kind: "script", title: "初版脚本", content: { format: "markdown", text: "# 脚本内容" } }],
        }),
      ], { stopReason: "toolUse" });
    },
    () => {
      callCount += 1;
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: google503 });
    },
    () => {
      callCount += 1;
      return fauxAssistantMessage("不该被重试调用到");
    },
  ]);
  const reqTool = await sendTurn(convTool, "cmd-503-m3", "先写一版脚本");
  await waitUntil(async () => (await snapshotOf(convTool)).activeRequestId === null);
  assert.equal(callCount, 2, "已有工具调用副作用后，后续 503 不得自动重试整轮");
  assert.equal((assembly.database.prepare("SELECT state FROM requests WHERE id = ?").get(reqTool) as { state: string }).state, "failed");
  assert.equal((await snapshotOf(convTool)).artifacts.items.length, 1);

  // 场景 4：429 免费层配额耗尽（quota_exceeded）属于不可恢复配置问题，不得自动重试。
  const convQuota = await createConv("cmd-503-c4", "配额耗尽不重试");
  let quotaCalls = 0;
  assembly.faux!.setResponses([
    () => {
      quotaCalls += 1;
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 You exceeded your current quota, limit: 0" });
    },
    () => {
      quotaCalls += 1;
      return fauxAssistantMessage("不该被调用");
    },
  ]);
  await sendTurn(convQuota, "cmd-503-m4", "配额检查");
  await waitUntil(async () => (await snapshotOf(convQuota)).activeRequestId === null);
  assert.equal(quotaCalls, 1);
});

test("中段步骤自动恢复：start_work 成功后遇到 MALFORMED_FUNCTION_CALL 或 503 仅续接失败步骤，绝不重复建作品", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-midturn-recover-"));
  const assembly = await assembleOfflineAgent({
    dataDir,
    uiOrigin: "http://localhost:5173",
    transientRetry: { maxRetries: 2, delaysMs: [15, 25] },
  });
  t.after(async () => {
    await assembly.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const headers = {
    origin: "http://localhost:5173",
    "x-video-factory-request": "studio",
    "content-type": "application/json",
  };
  const createConv = async (cmd: string, title: string) => {
    const res = await assembly.app.inject({ method: "POST", url: "/api/agent/v1/conversations", headers, payload: { commandId: cmd, title } });
    assert.equal(res.statusCode, 201);
    return (res.json() as { id: string }).id;
  };
  const sendTurn = async (convId: string, cmd: string, text: string) => {
    const res = await assembly.app.inject({
      method: "POST",
      url: `/api/agent/v1/conversations/${convId}/messages`,
      headers,
      payload: { commandId: cmd, text, mode: "new", target: null, skillId: null, proposalRef: null, steerRequestId: null },
    });
    assert.equal(res.statusCode, 202, res.body);
    return (res.json() as { requestId: string }).requestId;
  };
  const snapshotOf = async (convId: string) => {
    const res = await assembly.app.inject({ method: "GET", url: `/api/agent/v1/conversations/${convId}/snapshot`, headers });
    assert.equal(res.statusCode, 200);
    return res.json() as {
      activeRequestId: string | null;
      messages: { items: { role: string; state: string; text: string }[] };
      artifacts: { items: { id: string; title: string }[] };
      works: { id: string; title: string }[];
    };
  };

  // 场景 A：Call #1 start_work 成功 -> Call #2 命中 MALFORMED_FUNCTION_CALL -> 仅回卷 Call #2 后自动续跑 deliver_artifacts 并完成
  const convMalformed = await createConv("cmd-mfc-c1", "中段 MALFORMED_FUNCTION_CALL 恢复");
  let workIdFromCall1 = "";
  assembly.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("start_work", { title: "AI 基本原理科普视频" }),
    ], { stopReason: "toolUse" }),
    () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "Provider stopped with: MALFORMED_FUNCTION_CALL" }),
    () => {
      const workRow = assembly.database.prepare("SELECT id FROM works WHERE conversation_id = ?").get(convMalformed) as { id: string } | undefined;
      workIdFromCall1 = workRow?.id ?? "";
      return fauxAssistantMessage([
        fauxToolCall("deliver_artifacts", {
          items: [{
            mode: "create",
            kind: "script",
            title: "AI 科普脚本初稿",
            content: { format: "markdown", text: "# AI 基本原理\n\n从数据、模型到训练闭环。" },
          }],
          reviewGroups: [{
            workId: workIdFromCall1,
            group: { mode: "create", key: "content", title: "内容", nextIntent: null },
            items: [{
              item: { mode: "create", key: "script", label: "脚本", role: "content", required: true },
              itemIndex: 0,
              inputSources: [],
              reviewInputs: [],
              purpose: "draft",
            }],
          }],
        }),
      ], { stopReason: "toolUse" });
    },
    () => fauxAssistantMessage("已为您建立《AI 基本原理科普视频》并交付脚本初稿，请审阅。"),
  ]);

  const reqA = await sendTurn(convMalformed, "cmd-mfc-m1", "帮我做一个 AI 科普视频");
  await waitUntil(async () => (await snapshotOf(convMalformed)).activeRequestId === null);

  const snapA = await snapshotOf(convMalformed);
  assert.equal((assembly.database.prepare("SELECT state FROM requests WHERE id = ?").get(reqA) as { state: string }).state, "completed");
  assert.equal(snapA.works.length, 1, "start_work 只能执行一次，不得重复建作品");
  assert.equal(snapA.artifacts.items.length, 1, "续接后应成功交付脚本草稿");
  assert.equal(snapA.messages.items.filter(m => m.role === "user").length, 1);
  assert.equal(snapA.messages.items.filter(m => m.role === "system_notice").length, 0);
  assert.ok(snapA.messages.items.some(m => m.role === "assistant" && m.text.includes("脚本初稿")));

  // 场景 B：start_work 后（delivery_closed=0）遇到上游 503 UNAVAILABLE -> 仅续接失败步骤，绝不重复建作品
  const convMid503 = await createConv("cmd-mfc-c1b", "中段 503 自动继续");
  assembly.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "中段 503 恢复作品" })], { stopReason: "toolUse" }),
    () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 UNAVAILABLE: The model is overloaded" }),
    () => fauxAssistantMessage("作品已建立，现在可以继续完善分镜。"),
  ]);
  const reqMid503 = await sendTurn(convMid503, "cmd-mfc-m1b", "先帮我建立作品");
  await waitUntil(async () => (await snapshotOf(convMid503)).activeRequestId === null);
  const snapMid503 = await snapshotOf(convMid503);
  assert.equal((assembly.database.prepare("SELECT state FROM requests WHERE id = ?").get(reqMid503) as { state: string }).state, "completed");
  assert.equal(snapMid503.works.length, 1, "中段 503 续接不得重复建作品");
  assert.equal(snapMid503.messages.items.filter(m => m.role === "system_notice").length, 0);
  assert.ok(snapMid503.messages.items.some(m => m.role === "assistant" && m.text.includes("作品已建立")));

  // 场景 C：start_work 后连续耗尽 MALFORMED_FUNCTION_CALL 重试 -> 如实落 failed 并给出明确脱敏分类提示
  const convExhaust = await createConv("cmd-mfc-c2", "MALFORMED_FUNCTION_CALL 耗尽");
  assembly.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("start_work", { title: "耗尽测试作品" })], { stopReason: "toolUse" }),
    () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "Provider stopped with: MALFORMED_FUNCTION_CALL" }),
    () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "Provider stopped with: MALFORMED_FUNCTION_CALL" }),
    () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "Provider stopped with: MALFORMED_FUNCTION_CALL" }),
  ]);
  const reqB = await sendTurn(convExhaust, "cmd-mfc-m2", "继续测试");
  await waitUntil(async () => (await snapshotOf(convExhaust)).activeRequestId === null);

  const snapB = await snapshotOf(convExhaust);
  assert.equal((assembly.database.prepare("SELECT state FROM requests WHERE id = ?").get(reqB) as { state: string }).state, "failed");
  assert.equal(snapB.works.length, 1);
  assert.ok(snapB.messages.items.some(m => m.role === "system_notice" && m.text.includes("工具调用格式异常")));
});

test("上游 503 退避等待期间收到停止指令：立即中断等待并落为 stopped", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-503-stop-"));
  const assembly = await assembleOfflineAgent({
    dataDir,
    uiOrigin: "http://localhost:5173",
    transientRetry: { maxRetries: 2, delaysMs: [10_000, 10_000] },
  });
  t.after(async () => {
    await assembly.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const headers = {
    origin: "http://localhost:5173",
    "x-video-factory-request": "studio",
    "content-type": "application/json",
  };
  const convId = ((await assembly.app.inject({
    method: "POST", url: "/api/agent/v1/conversations", headers, payload: { commandId: "cmd-stop-c", title: "停止退避" },
  })).json() as { id: string }).id;

  let calls = 0;
  assembly.faux!.setResponses([
    () => {
      calls += 1;
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 UNAVAILABLE: overloaded" });
    },
    () => {
      calls += 1;
      return fauxAssistantMessage("不该执行到第二次");
    },
  ]);
  const sendRes = await assembly.app.inject({
    method: "POST",
    url: `/api/agent/v1/conversations/${convId}/messages`,
    headers,
    payload: { commandId: "cmd-stop-m", text: "等会停掉", mode: "new", target: null, skillId: null, proposalRef: null, steerRequestId: null },
  });
  assert.equal(sendRes.statusCode, 202, sendRes.body);
  const reqId = (sendRes.json() as { requestId: string }).requestId;

  // 等第一次 503 触发进入退避睡眠后立刻停止
  await waitUntil(async () => calls === 1);
  await new Promise(resolve => setTimeout(resolve, 40));
  const stopStarted = Date.now();
  const stopRes = await assembly.app.inject({
    method: "POST",
    url: `/api/agent/v1/requests/${reqId}/stop`,
    headers,
    payload: { commandId: "cmd-stop-req" },
  });
  assert.equal(stopRes.statusCode, 200);
  await waitUntil(async () => {
    const snap = (await assembly.app.inject({ method: "GET", url: `/api/agent/v1/conversations/${convId}/snapshot`, headers })).json() as { activeRequestId: string | null };
    return snap.activeRequestId === null;
  });
  assert.ok(Date.now() - stopStarted < 2000, "退避等待期间停止必须立即生效，不能死等 10 秒");
  assert.equal(calls, 1);
  assert.equal((assembly.database.prepare("SELECT state FROM requests WHERE id = ?").get(reqId) as { state: string }).state, "stopped");
});

test("审计回归：503 退避等待期间触发回合超时，必须如实落为 failed 并保留上游失败提示", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-503-timeout-"));
  const assembly = await assembleOfflineAgent({
    dataDir,
    uiOrigin: "http://localhost:5173",
    limits: { turnMs: 120, maxToolCalls: 8 },
    transientRetry: { maxRetries: 2, delaysMs: [5_000, 5_000] },
  });
  t.after(async () => {
    await assembly.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const headers = {
    origin: "http://localhost:5173",
    "x-video-factory-request": "studio",
    "content-type": "application/json",
  };
  const convId = ((await assembly.app.inject({
    method: "POST", url: "/api/agent/v1/conversations", headers, payload: { commandId: "cmd-to-c", title: "退避超时" },
  })).json() as { id: string }).id;

  assembly.faux!.setResponses([
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 UNAVAILABLE: overloaded" }),
  ]);
  const sendRes = await assembly.app.inject({
    method: "POST",
    url: `/api/agent/v1/conversations/${convId}/messages`,
    headers,
    payload: { commandId: "cmd-to-m", text: "超时测试", mode: "new", target: null, skillId: null, proposalRef: null, steerRequestId: null },
  });
  assert.equal(sendRes.statusCode, 202);
  const reqId = (sendRes.json() as { requestId: string }).requestId;

  await waitUntil(async () => {
    const snap = (await assembly.app.inject({ method: "GET", url: `/api/agent/v1/conversations/${convId}/snapshot`, headers })).json() as { activeRequestId: string | null };
    return snap.activeRequestId === null;
  });
  const snap = (await assembly.app.inject({ method: "GET", url: `/api/agent/v1/conversations/${convId}/snapshot`, headers })).json() as {
    messages: { items: { role: string; text: string }[] };
  };
  assert.equal((assembly.database.prepare("SELECT state FROM requests WHERE id = ?").get(reqId) as { state: string }).state, "failed");
  assert.ok(snap.messages.items.some(m => m.role === "system_notice" && m.text.includes("HTTP 5xx")));
});

test("审计回归：saveEdgeTtsServiceSettings 幂等重放不受后续 isDefault 变动影响", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-edge-idem-"));
  const assembly = await assembleOfflineAgent({ dataDir, uiOrigin: "http://localhost:5173" });
  t.after(async () => {
    await assembly.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const cmd = { commandId: "cmd-edge-1", expectedRevision: 0, enabled: true, voice: "zh-CN-XiaoxiaoNeural", isDefault: true };
  const first = assembly.service.saveFreeServiceSettings("local-owner", "edge-tts", cmd);
  assert.equal(first.replayed, false);
  assert.equal(first.settings.serviceId, "edge-tts");
  assert.equal(first.settings.isDefault, true);

  // 后续其他操作把 edge-tts.isDefault 改为 false（例如切回付费配音）。
  const second = assembly.service.saveFreeServiceSettings("local-owner", "edge-tts", {
    commandId: "cmd-edge-2",
    expectedRevision: first.settings.revision,
    enabled: true,
    voice: "zh-CN-XiaoxiaoNeural",
    isDefault: false,
  });
  assert.equal(second.replayed, false);
  assert.equal(second.settings.serviceId, "edge-tts");
  assert.equal(second.settings.isDefault, false);

  // 重放第一条命令必须幂等返回原回执，不得因当前库内 isDefault 已变化而误抛 409 IDEMPOTENCY_CONFLICT。
  const replayed = assembly.service.saveFreeServiceSettings("local-owner", "edge-tts", cmd);
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.settings.serviceId, "edge-tts");
  assert.equal(replayed.settings.isDefault, true);
  // 重放也不得改写当前库中已生效的 isDefault=false。
  const current = assembly.service.readFreeServiceSettingsRow("local-owner", "edge-tts");
  assert.equal(current.serviceId, "edge-tts");
  assert.equal(current.isDefault, false);
});

test("Stage3-1 回归：供应商余额不足与 HTTP 402 归入 quota_exceeded，固定脱敏提示含供应商与余额不足且不误伤 429/上下文/输出上限", () => {
  const realCreditsMsg =
    "You have no credits remaining. Add credits to continue using the API at https://billing.example.test/topup?secret=tok-9981";
  const cases: Array<[string | undefined, number | null | undefined]> = [
    [realCreditsMsg, 200],
    ["402 Payment Required", 402],
    ["Request failed", 402],
    [undefined, 402],
    ["400 {\"type\":\"error\",\"error\":{\"message\":\"Your credit balance is too low to access the Anthropic API.\"}}", 400],
    ["Insufficient Balance: account balance is 0", 402],
    ["账户欠费，当前余额不足，请充值后重试", 200],
  ];
  for (const [msg, status] of cases) {
    const classified = classifyProviderFailure(msg, status);
    assert.equal(classified?.category, "quota_exceeded", `msg=${String(msg)} status=${String(status)}`);
    const notice = noticeFor("failed", null, msg, "error", status)!;
    assert.match(notice, /当前供应商 API 余额不足/);
    assert.match(notice, /供应商/);
    assert.match(notice, /余额不足/);
    assert.match(notice, /同一供应商下切换其他型号不会恢复额度/);
    assert.match(notice, /充值/);
    assert.match(notice, /另一家已配置供应商/);
    assert.doesNotMatch(notice, /请稍后重试|billing\.example\.test|tok-9981|工具调用上限/);
    assert.equal(safeErrorText(msg, status), "本回合执行失败 [category=quota_exceeded]");
  }

  // 速率限流 429、单模型免费层 429、输出长度上限、上下文超长与十六进制内嵌 402 保持清晰区分
  assert.equal(classifyProviderFailure("429 Too Many Requests: rate_limit_exceeded", 429)?.category, "rate_limited");
  assert.doesNotMatch(noticeFor("failed", null, "429 Too Many Requests: rate_limit_exceeded", "error", 429)!, /余额不足/);
  const freeTier = '429 [{"error":{"code":429,"message":"You exceeded your current quota, limit: 0, quotaId: FreeTier"}}]';
  assert.equal(classifyProviderFailure(freeTier, 429)?.category, "quota_exceeded");
  assert.match(noticeFor("failed", null, freeTier, "error", 429)!, /免费层/);
  assert.equal(classifyProviderFailure("413 context_length_exceeded: maximum context length is 128000 tokens", 413)?.category, "context_too_long");
  assert.match(noticeFor("failed", null, undefined, "length", 200)!, /输出长度达到上限/);
  assert.equal(classifyProviderFailure("unexpected blob id=req402abc", 200), null);
});

test("Stage3-1 端到端回归：25 次工具成功后第 27 步遭遇 HTTP 200 欠费帧，归入 quota_exceeded、零重试且不回显原文", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-credits-exhausted-"));
  const assembly = await assembleOfflineAgent({
    dataDir,
    uiOrigin: "http://localhost:5173",
    transientRetry: { maxRetries: 2, delaysMs: [10, 10] },
  });
  t.after(async () => {
    await assembly.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const headers = {
    origin: "http://localhost:5173",
    "x-video-factory-request": "studio",
    "content-type": "application/json",
  };
  const convId = ((await assembly.app.inject({
    method: "POST",
    url: "/api/agent/v1/conversations",
    headers,
    payload: { commandId: "cmd-cred-c", title: "欠费回归" },
  })).json() as { id: string }).id;

  const billingUrl = "https://billing.example.invalid/credits?key=sk-live-secret-402";
  let upstreamCalls = 0;
  assembly.faux!.setResponses([
    () => {
      upstreamCalls += 1;
      return fauxAssistantMessage(
        Array.from({ length: 13 }, (_, i) => fauxToolCall("list_production", { kind: "proposals" }, { id: `ok1-${i}` })),
      );
    },
    () => {
      upstreamCalls += 1;
      return fauxAssistantMessage(
        Array.from({ length: 12 }, (_, i) => fauxToolCall("list_production", { kind: "runs" }, { id: `ok2-${i}` })),
      );
    },
    () => {
      upstreamCalls += 1;
      return fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: `You have no credits remaining. Add credits to continue using the API at ${billingUrl}`,
      });
    },
    () => {
      upstreamCalls += 1;
      return fauxAssistantMessage("绝不应触发重试");
    },
  ]);

  const sendRes = await assembly.app.inject({
    method: "POST",
    url: `/api/agent/v1/conversations/${convId}/messages`,
    headers,
    payload: {
      commandId: "cmd-cred-m",
      text: "帮我继续处理这批素材",
      mode: "new",
      target: null,
      skillId: null,
      proposalRef: null,
      steerRequestId: null,
    },
  });
  assert.equal(sendRes.statusCode, 202);
  const reqId = (sendRes.json() as { requestId: string }).requestId;

  await waitUntil(async () => {
    const snap = (await assembly.app.inject({ method: "GET", url: `/api/agent/v1/conversations/${convId}/snapshot`, headers })).json() as { activeRequestId: string | null };
    return snap.activeRequestId === null;
  });

  assert.equal(upstreamCalls, 3, "欠费不可自动重试，第 3 次上游失败后应立即停止");
  assert.equal((assembly.database.prepare("SELECT state FROM requests WHERE id = ?").get(reqId) as { state: string }).state, "failed");
  const snap = (await assembly.app.inject({ method: "GET", url: `/api/agent/v1/conversations/${convId}/snapshot`, headers })).json() as {
    messages: { items: { role: string; text: string; requestId?: string | null }[] };
  };
  const notice = snap.messages.items.find(m => m.role === "system_notice" && m.requestId === reqId)?.text ?? "";
  assert.match(notice, /当前供应商 API 余额不足/);
  assert.match(notice, /供应商/);
  assert.match(notice, /余额不足/);
  assert.match(notice, /同一供应商下切换其他型号不会恢复额度/);
  assert.doesNotMatch(notice, /billing\.example\.invalid|sk-live-secret-402|请稍后重试/);

  const diagRow = assembly.database.prepare("SELECT server_json FROM turn_diagnostics WHERE request_id = ?").get(reqId) as { server_json: string };
  const diag = JSON.parse(diagRow.server_json) as {
    failureCategory: string | null;
    summary: { toolCallCount: number; retryCount: number };
  };
  assert.equal(diag.failureCategory, "quota_exceeded");
  assert.equal(diag.summary.toolCallCount, 25);
  assert.equal(diag.summary.retryCount, 0);
  assert.doesNotMatch(diagRow.server_json, /billing\.example\.invalid|sk-live-secret-402/);
});
