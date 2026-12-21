import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import { assembleOfflineAgent, OFFLINE_QUOTE_CATALOG } from "../src/server/agent/offline.js";
import { getMessageRow, projectBoundContinueContext, rowToMessage, storeCommandReceipt } from "../src/server/agent/conversation-store.js";
import { canonicalJson, digestOf } from "../src/server/agent/util.js";
import { toolIntentOf } from "./helpers/tool-args.js";
import type { ContentSource, ContentSourceInput, DeliveryItem, ProductionIntent, Work } from "../src/shared/agent/generated/contracts.js";

// 修复 A 全链路服务端与执行回归：
// 1. 同版重放返回实时 requests.state + 只读 GET 核对端点 + 跨账号隔离 + 服务端重启保持；
// 2. 同组异版/异动作在途 409 RUN_BUSY 不写入回执、缺来源旧继续拒绝（已受理旧命令仍可重放）、普通组上下文兼容；
// 3. 同组多个均叫 v1 的事项互不串并、message_text 原文校验；
// 4. supersedesCommandId 原子事务防竞态双受理与封堵迟到旧 POST（含重启后）；
// 5. 真实执行层换稿即停（排队前/工具副作用前）不无限重试，且拒绝工具串用旧修订。

const origin = "http://127.0.0.1:4396";
const headers = { origin, "content-type": "application/json", "x-video-factory-request": "studio" };
let seq = 0;
const cmd = (prefix = "ra") => `${prefix}-${++seq}`;
const chatInput = (text: string, extra: Record<string, unknown> = {}) => ({
  commandId: cmd(),
  text,
  target: null,
  skillId: null,
  proposalRef: null,
  mode: "new" as const,
  steerRequestId: null,
  ...extra,
});

interface Fixture {
  app: Awaited<ReturnType<typeof assembleOfflineAgent>>;
  directory: string;
  conversation: { id: string };
  close(): Promise<void>;
}

async function setup(): Promise<Fixture> {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-review-a-"));
  const app = await assembleOfflineAgent({ dataDir: directory, uiOrigin: origin, media: { autoStart: false, delayMs: 0 } });
  const conversation = app.service.createConversation("local-owner", { commandId: cmd("conv"), title: "继续绑定验证" }).conversation;
  const fixture: Fixture = {
    app,
    directory,
    conversation,
    close: async () => {
      await fixture.app.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
  return fixture;
}

async function waitIdle(f: Fixture) {
  for (let i = 0; i < 300 && f.app.service.snapshot("local-owner", f.conversation.id).activeRequestId; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(f.app.service.snapshot("local-owner", f.conversation.id).activeRequestId, null, "回合应已结束");
}

async function waitRequestState(f: Fixture, requestId: string, expected: readonly string[]) {
  for (let i = 0; i < 200; i++) {
    const row = f.app.database.prepare("SELECT state FROM requests WHERE id=?").get(requestId) as { state: string } | undefined;
    if (row && expected.includes(row.state)) return row.state;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const actual = (f.app.database.prepare("SELECT state FROM requests WHERE id=?").get(requestId) as { state: string } | undefined)?.state;
  assert.fail(`请求 ${requestId} 未进入预期状态 ${expected.join("/")}, 当前=${actual}`);
}

async function postMessage(f: Fixture, payload: Record<string, unknown>) {
  return f.app.app.inject({
    method: "POST",
    url: `/api/agent/v1/conversations/${f.conversation.id}/messages`,
    headers,
    payload,
  });
}

async function getCommandReceipt(f: Fixture, commandId: string) {
  return f.app.app.inject({
    method: "GET",
    url: `/api/agent/v1/conversations/${f.conversation.id}/messages/commands/${encodeURIComponent(commandId)}`,
    headers: { origin },
  });
}

async function turn(f: Fixture, steps: FauxResponseStep[], text = "请处理") {
  f.app.faux!.setResponses(steps);
  await f.app.service.sendMessage("local-owner", f.conversation.id, chatInput(text));
  await waitIdle(f);
}

async function holdRequest(f: Fixture, text = "占位执行中") {
  let entered!: () => void;
  let release!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.app.faux!.setResponses([async () => { entered(); await gate; return fauxAssistantMessage("占位结束。"); }]);
  const sent = await f.app.service.sendMessage("local-owner", f.conversation.id, chatInput(text));
  await ready;
  return { release, requestId: sent.receipt.requestId };
}

function workOf(f: Fixture, workId: string): Work {
  const work = f.app.service.snapshot("local-owner", f.conversation.id).works.find(w => w.id === workId);
  assert.ok(work, `应能读到作品 ${workId}`);
  return work;
}

function pushApprovedRevisionInline(
  f: Fixture,
  target: { workId: string; groupId: string; itemId: string; artifactId: string },
  opts: { revisionId: string; revisionNumber: number; baseRevisionId: string; text: string },
): Extract<ContentSourceInput, { kind: "artifact_revision" }> {
  const now = new Date().toISOString();
  const content = { format: "markdown", text: opts.text };
  const digest = digestOf(content);
  f.app.database.prepare(
    `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, digest, content_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(opts.revisionId, target.artifactId, opts.revisionNumber, opts.baseRevisionId, digest, canonicalJson(content), now);
  f.app.database.prepare("UPDATE artifacts SET head_revision_id=?, head_revision_number=?, updated_at=? WHERE id=?")
    .run(opts.revisionId, opts.revisionNumber, now, target.artifactId);
  const nextSource: Extract<ContentSourceInput, { kind: "artifact_revision" }> = {
    kind: "artifact_revision",
    artifactId: target.artifactId,
    revisionId: opts.revisionId,
    digest,
  };
  const workRow = f.app.database.prepare("SELECT creation_state_json FROM works WHERE id=?").get(target.workId) as { creation_state_json: string };
  const state = JSON.parse(workRow.creation_state_json) as { groups: Array<{ id: string; items: Array<{ id: string; draft: unknown; approved: unknown }> }> };
  const itemRow = state.groups.find(g => g.id === target.groupId)!.items.find(i => i.id === target.itemId)!;
  itemRow.draft = nextSource;
  itemRow.approved = nextSource;
  f.app.database.prepare("UPDATE works SET creation_state_json=?, revision=revision+1, updated_at=? WHERE id=?")
    .run(JSON.stringify(state), now, target.workId);
  return nextSource;
}

async function seedApprovedScriptV1(f: Fixture, title = "示例作品") {
  await turn(f, [
    fauxAssistantMessage([fauxToolCall("start_work", { title })]),
    fauxAssistantMessage("已建作品。"),
  ]);
  const work = f.app.service.snapshot("local-owner", f.conversation.id).works.at(-1)!;
  const itemSpec: DeliveryItem = {
    mode: "create",
    title: `${title}脚本`,
    kind: "script",
    content: { format: "markdown", text: "# 第一版\n原始分镜台词。" },
  };
  await turn(f, [
    fauxAssistantMessage([fauxToolCall("deliver_artifacts", {
      items: [itemSpec],
      reviewGroups: [{
        workId: work.id,
        group: { mode: "create", key: "grp-script", title: "脚本", nextIntent: null },
        items: [{ item: { mode: "create", key: "script", label: "脚本", role: "content", required: true }, itemIndex: 0, inputSources: [], reviewInputs: [], purpose: "draft" }],
      }],
    } as never)]),
    fauxAssistantMessage("已交付 v1。"),
  ]);
  const group = workOf(f, work.id).reviewGroups[0]!;
  const item = group.items[0]!;
  const v1 = item.draft as Extract<ContentSource, { kind: "artifact_revision" }>;
  assert.equal(v1.kind, "artifact_revision");
  const approve = await postMessage(f, {
    ...chatInput("认可 v1"),
    reviewConfirmation: { workId: work.id, groupId: group.id, items: [{ itemId: item.id, source: v1 }], action: "approve" },
  });
  assert.equal(approve.statusCode, 202);
  return { workId: work.id, groupId: group.id, itemId: item.id, v1 };
}

async function reviseAndApproveV2(
  f: Fixture,
  seeded: { workId: string; groupId: string; itemId: string; v1: Extract<ContentSource, { kind: "artifact_revision" }> },
  approveV2 = true,
) {
  await turn(f, [
    fauxAssistantMessage([fauxToolCall("deliver_artifacts", {
      items: [{
        mode: "revise",
        artifactId: seeded.v1.artifactId,
        baseRevisionId: seeded.v1.revisionId,
        title: "脚本 v2",
        kind: "script",
        content: { format: "markdown", text: "# 第二版\n校对后最新台词。" },
      }],
      reviewGroups: [{
        workId: seeded.workId,
        group: { mode: "existing", groupId: seeded.groupId },
        items: [{ item: { mode: "existing", itemId: seeded.itemId }, itemIndex: 0, inputSources: [], reviewInputs: [], purpose: "draft" }],
      }],
    } as never)]),
    fauxAssistantMessage("已交付 v2。"),
  ]);
  const item = workOf(f, seeded.workId).reviewGroups.find(g => g.id === seeded.groupId)!.items.find(i => i.id === seeded.itemId)!;
  const v2 = item.draft as Extract<ContentSource, { kind: "artifact_revision" }>;
  assert.notEqual(v2.revisionId, seeded.v1.revisionId);
  if (approveV2) {
    const approve = await postMessage(f, {
      ...chatInput("认可 v2"),
      reviewConfirmation: { workId: seeded.workId, groupId: seeded.groupId, items: [{ itemId: seeded.itemId, source: v2 }], action: "approve" },
    });
    assert.equal(approve.statusCode, 202);
  }
  return v2;
}

describe("修复 A：审阅继续来源强绑定、只读核对、防串版与执行层校验", () => {
  it("同版重放返回实时 state，GET 只读核对跨状态/重启生效，且严格隔离其他账号", async () => {
    const f = await setup();
    let release = () => {};
    try {
      const seeded = await seedApprovedScriptV1(f);
      const held = await holdRequest(f);
      release = held.release;

      const commandId = cmd("continue-live");
      const body = {
        ...chatInput("用 v1 继续", { commandId }),
        reviewContext: { workId: seeded.workId, groupId: seeded.groupId, intent: "continue", itemId: seeded.itemId, source: seeded.v1 },
      };

      const first = await postMessage(f, body);
      assert.equal(first.statusCode, 202);
      assert.equal(first.json().state, "queued");
      assert.equal(first.json().replayed, false);

      // 排队中重放与只读查询均为 queued
      const replayQueued = await postMessage(f, body);
      assert.equal(replayQueued.statusCode, 202);
      assert.equal(replayQueued.json().replayed, true);
      assert.equal(replayQueued.json().requestId, first.json().requestId);
      assert.equal(replayQueued.json().state, "queued");

      const lookupQueued = await getCommandReceipt(f, commandId);
      assert.equal(lookupQueued.statusCode, 200);
      assert.equal(lookupQueued.json().requestId, first.json().requestId);
      assert.equal(lookupQueued.json().state, "queued");

      // 切到执行中：重放与 GET 均实时返回 running
      let entered!: () => void;
      let finish!: () => void;
      const inRun = new Promise<void>(resolve => { entered = resolve; });
      const runGate = new Promise<void>(resolve => { finish = resolve; });
      f.app.faux!.setResponses([async () => { entered(); await runGate; return fauxAssistantMessage("v1 继续完成。"); }]);
      release();
      release = finish;
      await inRun;

      const lookupRunning = await getCommandReceipt(f, commandId);
      assert.equal(lookupRunning.statusCode, 200);
      assert.equal(lookupRunning.json().state, "running");
      const replayRunning = await postMessage(f, body);
      assert.equal(replayRunning.json().state, "running");

      // 完成后：重放与 GET 必须实时返回 completed，绝不返回过时的 queued 快照
      release();
      release = () => {};
      await waitRequestState(f, first.json().requestId, ["completed"]);

      const lookupDone = await getCommandReceipt(f, commandId);
      assert.equal(lookupDone.statusCode, 200);
      assert.equal(lookupDone.json().state, "completed");
      const replayDone = await postMessage(f, body);
      assert.equal(replayDone.statusCode, 202);
      assert.equal(replayDone.json().replayed, true);
      assert.equal(replayDone.json().state, "completed");

      // 跨账号严格隔离：other-owner 查不到且报 NOT_FOUND
      assert.throws(
        () => f.app.service.readMessageCommandReceipt("other-owner", f.conversation.id, commandId),
        /没有找到|不存在/,
      );

      // 服务端重启后继续保持实时状态
      await f.app.close();
      const reopened = await assembleOfflineAgent({ dataDir: f.directory, uiOrigin: origin, media: { autoStart: false, delayMs: 0 } });
      f.app = reopened;
      const afterRestartGet = await getCommandReceipt(f, commandId);
      assert.equal(afterRestartGet.statusCode, 200);
      assert.equal(afterRestartGet.json().state, "completed");
      assert.equal(afterRestartGet.json().requestId, first.json().requestId);
      const afterRestartReplay = await postMessage(f, body);
      assert.equal(afterRestartReplay.statusCode, 202);
      assert.equal(afterRestartReplay.json().replayed, true);
      assert.equal(afterRestartReplay.json().state, "completed");
    } finally {
      release();
      await f.close();
    }
  });

  it("同组异版在途返回 409 RUN_BUSY 且不落假回执；旧版缺来源新请求拒收，已受理旧命令可重放，普通组上下文兼容", async () => {
    const f = await setup();
    let release = () => {};
    try {
      const seeded = await seedApprovedScriptV1(f);
      const held = await holdRequest(f);
      release = held.release;

      // 1) v1 继续入队排队
      const cmdV1 = cmd("v1");
      const firstV1 = await postMessage(f, {
        ...chatInput("用 v1 继续", { commandId: cmdV1 }),
        reviewContext: { workId: seeded.workId, groupId: seeded.groupId, intent: "continue", itemId: seeded.itemId, source: seeded.v1 },
      });
      assert.equal(firstV1.statusCode, 202);

      // 2) 另行推进稿件并认可 v2（模拟用户在 v1 排队期间改完 v2 并认可）
      // 先准备 v2 修订并直接更新到草稿和认可状态（验证同一组里 v1 在途、当前已是 v2）
      const now = new Date().toISOString();
      const v2Source = pushApprovedRevisionInline(
        f,
        { workId: seeded.workId, groupId: seeded.groupId, itemId: seeded.itemId, artifactId: seeded.v1.artifactId },
        { revisionId: "rev-inline-v2", revisionNumber: 2, baseRevisionId: seeded.v1.revisionId, text: "# v2" },
      );

      // 3) v1 仍在途时发 v2 继续 -> 409 RUN_BUSY + 带 v1 的 requestId，且绝不为 cmd-v2 写入回执
      const cmdV2 = cmd("v2");
      const v2Body = {
        ...chatInput("用 v2 继续", { commandId: cmdV2 }),
        reviewContext: { workId: seeded.workId, groupId: seeded.groupId, intent: "continue", itemId: seeded.itemId, source: v2Source },
      };
      const busyV2 = await postMessage(f, v2Body);
      assert.equal(busyV2.statusCode, 409);
      assert.equal(busyV2.json().code, "RUN_BUSY");
      assert.equal(busyV2.json().requestId, firstV1.json().requestId);
      assert.equal((await getCommandReceipt(f, cmdV2)).statusCode, 404, "被 RUN_BUSY 拒绝的新命令绝不能存回执");

      // 4) 释放占位：v1 被领取时因已换稿会直接停掉；随后再用原 cmdV2 可作为全新请求正常受理
      f.app.faux!.setResponses([fauxAssistantMessage("v2 正常执行完成。")]);
      release();
      release = () => {};
      await waitRequestState(f, firstV1.json().requestId, ["stopped"]);

      const acceptedV2 = await postMessage(f, v2Body);
      assert.equal(acceptedV2.statusCode, 202);
      assert.equal(acceptedV2.json().replayed, false);
      assert.notEqual(acceptedV2.json().requestId, firstV1.json().requestId);
      await waitRequestState(f, acceptedV2.json().requestId, ["completed"]);

      // 5) 过时的 v1 继续（新 commandId） -> 409 STALE_REVISION
      const staleV1 = await postMessage(f, {
        ...chatInput("过时的 v1"),
        reviewContext: { workId: seeded.workId, groupId: seeded.groupId, intent: "continue", itemId: seeded.itemId, source: seeded.v1 },
      });
      assert.equal(staleV1.statusCode, 409);
      assert.equal(staleV1.json().code, "STALE_REVISION");

      // 6) 新发起的缺来源旧版 continue -> 409 STALE_REVISION；但已受理的旧版同命令同体仍可重放并刷新实时 state
      const legacyNew = await postMessage(f, {
        ...chatInput("旧页面点击继续"),
        reviewContext: { workId: seeded.workId, groupId: seeded.groupId, intent: "continue" },
      });
      assert.equal(legacyNew.statusCode, 409);
      assert.equal(legacyNew.json().code, "STALE_REVISION");

      const legacyReplayBody = {
        ...chatInput("升级前已受理的旧继续", { commandId: "cmd-legacy-accepted" }),
        reviewContext: { workId: seeded.workId, groupId: seeded.groupId, intent: "continue" },
      };
      storeCommandReceipt(
        f.app.database,
        now,
        { ownerId: "local-owner", operation: "sendMessage", targetId: f.conversation.id, commandId: "cmd-legacy-accepted" },
        legacyReplayBody,
        { requestId: acceptedV2.json().requestId, messageId: acceptedV2.json().messageId, state: "queued", replayed: false, runId: null },
      );
      const legacyReplayed = await postMessage(f, legacyReplayBody);
      assert.equal(legacyReplayed.statusCode, 202);
      assert.equal(legacyReplayed.json().replayed, true);
      assert.equal(legacyReplayed.json().state, "completed", "已受理旧命令重放同样返回实时终态");

      // 7) 普通组上下文 { workId, groupId } 不带 intent 仍兼容
      f.app.faux!.setResponses([fauxAssistantMessage("收到普通组上下文讨论。")]);
      const ordinary = await postMessage(f, {
        ...chatInput("把第二段节奏调快一点"),
        reviewContext: { workId: seeded.workId, groupId: seeded.groupId },
      });
      assert.equal(ordinary.statusCode, 202);
      await waitRequestState(f, ordinary.json().requestId, ["completed"]);
    } finally {
      release();
      await f.close();
    }
  });

  it("同组两项均叫 v1 互不串并；message_text 来源逐字核对且变更后拒绝旧文", async () => {
    const f = await setup();
    let release = () => {};
    try {
      await turn(f, [
        fauxAssistantMessage([fauxToolCall("start_work", { title: "双项同组" })]),
        fauxAssistantMessage("已创建。"),
      ]);
      const workId = f.app.service.snapshot("local-owner", f.conversation.id).works[0]!.id;
      await turn(f, [
        fauxAssistantMessage([fauxToolCall("deliver_artifacts", {
          items: [
            { mode: "create", title: "分镜稿 A", kind: "script", content: { format: "markdown", text: "A 文本 v1" } },
            { mode: "create", title: "旁白稿 B", kind: "script", content: { format: "markdown", text: "B 文本 v1" } },
          ],
          reviewGroups: [{
            workId,
            group: { mode: "create", key: "grp-dual", title: "内容组", nextIntent: null },
            items: [
              { item: { mode: "create", key: "item-a", label: "分镜稿 A", role: "content", required: true }, itemIndex: 0, inputSources: [], reviewInputs: [], purpose: "draft" },
              { item: { mode: "create", key: "item-b", label: "旁白稿 B", role: "content", required: true }, itemIndex: 1, inputSources: [], reviewInputs: [], purpose: "draft" },
            ],
          }],
        } as never)]),
        fauxAssistantMessage("两项均已交付 v1。"),
      ]);
      const group = workOf(f, workId).reviewGroups[0]!;
      const itemA = group.items[0]!;
      const itemB = group.items[1]!;
      const srcA = itemA.draft as Extract<ContentSource, { kind: "artifact_revision" }>;
      const srcB = itemB.draft as Extract<ContentSource, { kind: "artifact_revision" }>;
      assert.equal((await postMessage(f, {
        ...chatInput("认可两项"),
        reviewConfirmation: { workId, groupId: group.id, items: [{ itemId: itemA.id, source: srcA }, { itemId: itemB.id, source: srcB }], action: "approve" },
      })).statusCode, 202);

      const held = await holdRequest(f);
      release = held.release;
      const contA = await postMessage(f, {
        ...chatInput("用 A 继续"),
        reviewContext: { workId, groupId: group.id, intent: "continue", itemId: itemA.id, source: srcA },
      });
      assert.equal(contA.statusCode, 202);

      // B 同样是 v1，但在途为 A -> 必须 409 RUN_BUSY，绝不能合并到 A
      const contBCmd = cmd("dual-b");
      const contB = await postMessage(f, {
        ...chatInput("用 B 继续", { commandId: contBCmd }),
        reviewContext: { workId, groupId: group.id, intent: "continue", itemId: itemB.id, source: srcB },
      });
      assert.equal(contB.statusCode, 409);
      assert.equal(contB.json().code, "RUN_BUSY");
      assert.equal(contB.json().requestId, contA.json().requestId);
      assert.equal((await getCommandReceipt(f, contBCmd)).statusCode, 404);

      f.app.faux!.setResponses([fauxAssistantMessage("A 完成。")]);
      release();
      release = () => {};
      await waitRequestState(f, contA.json().requestId, ["completed"]);

      // message_text 来源测试：在单独作品上用真实消息原文作为内容来源
      await turn(f, [
        fauxAssistantMessage([fauxToolCall("start_work", { title: "消息文稿作品" })]),
        fauxAssistantMessage("这是经核对的正式文稿内容。"),
      ]);
      const msgWork = f.app.service.snapshot("local-owner", f.conversation.id).works.find(w => w.title === "消息文稿作品")!;
      const assistantMsg = f.app.service.snapshot("local-owner", f.conversation.id).messages.items.find(m => m.text === "这是经核对的正式文稿内容。")!;
      const msgSource: ContentSourceInput = { kind: "message_text", messageId: assistantMsg.id, text: assistantMsg.text };
      const now = new Date().toISOString();
      const msgState = {
        groups: [{
          id: "grp-msg",
          title: "脚本",
          revision: 1,
          nextIntent: null,
          items: [{
            id: "item-msg",
            label: "脚本",
            role: "content",
            required: true,
            draft: { ...msgSource, author: "assistant" },
            approved: { ...msgSource, author: "assistant" },
            confirmationId: "conf-msg",
            approvedAt: now,
          }],
        }],
      };
      f.app.database.prepare("UPDATE works SET creation_state_json=?, revision=revision+1, updated_at=? WHERE id=?")
        .run(JSON.stringify(msgState), now, msgWork.id);

      // 篡改 text -> 400 INVALID_INPUT
      const tampered = await postMessage(f, {
        ...chatInput("篡改正文"),
        reviewContext: {
          workId: msgWork.id,
          groupId: "grp-msg",
          intent: "continue",
          itemId: "item-msg",
          source: { kind: "message_text", messageId: assistantMsg.id, text: "被篡改后的文字" },
        },
      });
      assert.equal(tampered.statusCode, 400);
      assert.equal(tampered.json().code, "INVALID_INPUT");

      // 原文逐字匹配 -> 202
      f.app.faux!.setResponses([fauxAssistantMessage("已按消息原文继续。")]);
      const validMsgCont = await postMessage(f, {
        ...chatInput("按消息原文继续"),
        reviewContext: { workId: msgWork.id, groupId: "grp-msg", intent: "continue", itemId: "item-msg", source: msgSource },
      });
      assert.equal(validMsgCont.statusCode, 202);
      await waitRequestState(f, validMsgCont.json().requestId, ["completed"]);

      // 消息稿切换为更新的消息后，再按旧消息原文继续 -> 409 STALE_REVISION
      const newerMsg = f.app.service.snapshot("local-owner", f.conversation.id).messages.items.find(m => m.text === "已按消息原文继续。")!;
      const newerSource: ContentSourceInput = { kind: "message_text", messageId: newerMsg.id, text: newerMsg.text };
      msgState.groups[0]!.items[0]!.draft = { ...newerSource, author: "assistant" };
      msgState.groups[0]!.items[0]!.approved = { ...newerSource, author: "assistant" };
      f.app.database.prepare("UPDATE works SET creation_state_json=?, revision=revision+1, updated_at=? WHERE id=?")
        .run(JSON.stringify(msgState), new Date().toISOString(), msgWork.id);
      const staleMsgCont = await postMessage(f, {
        ...chatInput("仍按旧消息原文继续"),
        reviewContext: { workId: msgWork.id, groupId: "grp-msg", intent: "continue", itemId: "item-msg", source: msgSource },
      });
      assert.equal(staleMsgCont.statusCode, 409);
      assert.equal(staleMsgCont.json().code, "STALE_REVISION");
    } finally {
      release();
      await f.close();
    }
  });

  it("supersedesCommandId 原子防双受理并永久封死迟到旧命令（含重启后）", async () => {
    const f = await setup();
    let release = () => {};
    try {
      const seeded = await seedApprovedScriptV1(f);
      const v2 = await reviseAndApproveV2(f, seeded);

      // 场景 A：cmd-lost 未到达服务端，客户端核对 404 后带 supersedesCommandId 发 v2
      const lostCmd = cmd("lost-v1");
      assert.equal((await getCommandReceipt(f, lostCmd)).statusCode, 404);

      // 自取代非法 -> 400
      const selfSupersede = await postMessage(f, {
        ...chatInput("自取代", { commandId: "cmd-self" }),
        reviewContext: {
          workId: seeded.workId, groupId: seeded.groupId, intent: "continue",
          itemId: seeded.itemId, source: v2, supersedesCommandId: "cmd-self",
        },
      });
      assert.equal(selfSupersede.statusCode, 400);

      f.app.faux!.setResponses([fauxAssistantMessage("v2 已完成。")]);
      const v2Cmd = cmd("v2-supersede");
      const acceptedV2 = await postMessage(f, {
        ...chatInput("用 v2 继续", { commandId: v2Cmd }),
        reviewContext: {
          workId: seeded.workId, groupId: seeded.groupId, intent: "continue",
          itemId: seeded.itemId, source: v2, supersedesCommandId: lostCmd,
        },
      });
      assert.equal(acceptedV2.statusCode, 202);
      await waitRequestState(f, acceptedV2.json().requestId, ["completed"]);

      // 被作废的旧命令：GET 仍 404，迟到 POST（即便带最新 v2 来源或旧来源）一律 409 STALE_REVISION
      assert.equal((await getCommandReceipt(f, lostCmd)).statusCode, 404);
      const lateV1 = await postMessage(f, {
        ...chatInput("迟到的旧请求", { commandId: lostCmd }),
        reviewContext: { workId: seeded.workId, groupId: seeded.groupId, intent: "continue", itemId: seeded.itemId, source: v2 },
      });
      assert.equal(lateV1.statusCode, 409);
      assert.equal(lateV1.json().code, "STALE_REVISION");

      // 服务端重启后，封死记录依然有效
      await f.app.close();
      const reopened = await assembleOfflineAgent({ dataDir: f.directory, uiOrigin: origin, media: { autoStart: false, delayMs: 0 } });
      f.app = reopened;
      assert.equal((await getCommandReceipt(f, lostCmd)).statusCode, 404);
      const lateAfterRestart = await postMessage(f, {
        ...chatInput("重启后迟到", { commandId: lostCmd }),
        reviewContext: { workId: seeded.workId, groupId: seeded.groupId, intent: "continue", itemId: seeded.itemId, source: v2 },
      });
      assert.equal(lateAfterRestart.statusCode, 409);
      assert.equal(lateAfterRestart.json().code, "STALE_REVISION");

      // 场景 B（竞态）：旧命令刚好先一步到达并受理，随后带 supersedesCommandId 的新命令必须 409 RUN_BUSY 防双受理
      const held = await holdRequest(f);
      release = held.release;
      const raceOldCmd = cmd("race-old");
      const raceOld = await postMessage(f, {
        ...chatInput("旧命令抢先到达", { commandId: raceOldCmd }),
        reviewContext: { workId: seeded.workId, groupId: seeded.groupId, intent: "continue", itemId: seeded.itemId, source: v2 },
      });
      assert.equal(raceOld.statusCode, 202);

      const raceNewCmd = cmd("race-new");
      const raceNew = await postMessage(f, {
        ...chatInput("新命令试图取代已受理的旧命令", { commandId: raceNewCmd }),
        reviewContext: {
          workId: seeded.workId, groupId: seeded.groupId, intent: "continue",
          itemId: seeded.itemId, source: v2, supersedesCommandId: raceOldCmd,
        },
      });
      assert.equal(raceNew.statusCode, 409);
      assert.equal(raceNew.json().code, "RUN_BUSY");
      assert.equal(raceNew.json().requestId, raceOld.json().requestId);
      assert.equal((await getCommandReceipt(f, raceNewCmd)).statusCode, 404);

      f.app.faux!.setResponses([fauxAssistantMessage("raceOld 完成。")]);
      release();
      release = () => {};
      await waitRequestState(f, raceOld.json().requestId, ["completed"]);
    } finally {
      release();
      await f.close();
    }
  });

  it("真实执行层：排队期换稿领取即停零调用；运行期换稿在副作用前立即中止不循环；工具引用旧修订被拒且正确修订放行", async () => {
    const f = await setup();
    let release = () => {};
    try {
      const seeded = await seedApprovedScriptV1(f);

      // —— Case A：排队期间外部换稿 v2 -> v1 领取后直接 stopped，不调用模型 ——
      const held = await holdRequest(f);
      release = held.release;
      const queuedV1 = await postMessage(f, {
        ...chatInput("按 v1 继续（排队后过期）"),
        reviewContext: { workId: seeded.workId, groupId: seeded.groupId, intent: "continue", itemId: seeded.itemId, source: seeded.v1 },
      });
      assert.equal(queuedV1.statusCode, 202);

      // 模拟外部把该事项改到 v2
      const v2RevId = "rev-exec-v2";
      const v2Source = pushApprovedRevisionInline(
        f,
        { workId: seeded.workId, groupId: seeded.groupId, itemId: seeded.itemId, artifactId: seeded.v1.artifactId },
        { revisionId: v2RevId, revisionNumber: 2, baseRevisionId: seeded.v1.revisionId, text: "# v2 新稿" },
      );

      let llmCalledForStale = 0;
      f.app.faux!.setResponses([() => { llmCalledForStale += 1; return fauxAssistantMessage("不应执行。"); }]);
      release();
      release = () => {};
      await waitRequestState(f, queuedV1.json().requestId, ["stopped"]);
      assert.equal(llmCalledForStale, 0, "排队期间已换稿，领取后应直接中止且零模型调用");

      // —— Case B：运行中、副作用工具执行前外部换到 v3 -> 立即中止（不写新产物、不无限重试） ——
      const v3RevId = "rev-exec-v3";
      let v3Source!: Extract<ContentSourceInput, { kind: "artifact_revision" }>;
      let midTurnSteps = 0;
      f.app.faux!.setResponses([
        () => {
          midTurnSteps += 1;
          // 在模型决定调用 deliver_artifacts 的瞬间，外部已经把事项推进到 v3
          v3Source = pushApprovedRevisionInline(
            f,
            { workId: seeded.workId, groupId: seeded.groupId, itemId: seeded.itemId, artifactId: seeded.v1.artifactId },
            { revisionId: v3RevId, revisionNumber: 3, baseRevisionId: v2RevId, text: "# v3 最新稿" },
          );
          return fauxAssistantMessage([fauxToolCall("deliver_artifacts", {
            items: [{ mode: "create", title: "过期计划", kind: "script", content: { format: "markdown", text: "基于 v2 的计划" } }],
          } as never)]);
        },
        () => { midTurnSteps += 1; return fauxAssistantMessage("不应再重试。"); },
      ]);
      const midTurnV2 = await postMessage(f, {
        ...chatInput("按 v2 继续（运行中过期）"),
        reviewContext: { workId: seeded.workId, groupId: seeded.groupId, intent: "continue", itemId: seeded.itemId, source: v2Source },
      });
      assert.equal(midTurnV2.statusCode, 202);
      await waitRequestState(f, midTurnV2.json().requestId, ["stopped"]);
      assert.equal(midTurnSteps, 1, "副作用前检测到换稿应立即停止，不得无限重试");
      const leakedPlan = f.app.service.snapshot("local-owner", f.conversation.id).artifacts.items.find(a => a.title === "过期计划");
      assert.equal(leakedPlan, undefined, "换稿中止前绝不能落库过期产物");

      // —— Case C：按 v3 继续时，工具误引用 v1 被 STALE_REVISION 拦截；改引正确 v3 后成功创建提案且输入精确指向 v3 ——
      const speechIntent = (src: Extract<ContentSourceInput, { kind: "artifact_revision" }>): ProductionIntent => ({
        workId: seeded.workId,
        title: "v3 配音提案",
        inputSources: [src],
        reviewInputs: [],
        purpose: "draft",
        scope: "按绑定版本配音",
        operations: [{
          operationId: "voice-1",
          outputSlot: "voice",
          kind: "speech",
          model: OFFLINE_QUOTE_CATALOG["speech:faux-speech"].binding,
          inputs: [src],
          maxCreateAttempts: 1,
          parameters: { voiceId: "narrator-main", format: "mp3" },
        }],
        finalOutput: { operationId: "voice-1", outputSlot: "voice" },
        maxSpend: { currency: "CNY", amountMinor: 500 },
      });
      let staleToolResult: { isError: boolean; text: string } | null = null;
      f.app.faux!.setResponses([
        // 第一次故意误传 v1，必须被工具层 STALE_REVISION 拦截
        fauxAssistantMessage([fauxToolCall("prepare_production", { spec: toolIntentOf(speechIntent(seeded.v1)) } as never, { id: "call-stale-v1" })]),
        // 收到错误后改传精确绑定的 v3，必须放行
        context => {
          const result = context.messages.find(m => m.role === "toolResult" && m.toolCallId === "call-stale-v1");
          if (result && result.role === "toolResult") {
            const first = result.content[0];
            staleToolResult = { isError: result.isError, text: first && first.type === "text" ? first.text : "" };
          }
          return fauxAssistantMessage([fauxToolCall("prepare_production", { spec: toolIntentOf(speechIntent(v3Source)) } as never, { id: "call-bound-v3" })]);
        },
        fauxAssistantMessage("已按 v3 准备配音提案。"),
      ]);
      const boundV3 = await postMessage(f, {
        ...chatInput("按 v3 继续准备配音"),
        reviewContext: { workId: seeded.workId, groupId: seeded.groupId, intent: "continue", itemId: seeded.itemId, source: v3Source },
      });
      assert.equal(boundV3.statusCode, 202);
      await waitRequestState(f, boundV3.json().requestId, ["completed"]);
      assert.ok(staleToolResult, "应记录误传 v1 的工具回执");
      assert.equal((staleToolResult as { isError: boolean; text: string }).isError, true, "误传 v1 必须返回工具错误");
      assert.match((staleToolResult as { isError: boolean; text: string }).text, /STALE_REVISION|指定版本|其他修订/, "误传 v1 必须因绑定修订不匹配被拦截");
      const proposals = f.app.service.snapshot("local-owner", f.conversation.id).proposals.items;
      assert.equal(proposals.length, 1, "误传 v1 不应落库提案，仅正确 v3 成功创建 1 份提案");
      const spec = proposals[0]!.spec;
      assert.ok("inputSources" in spec, "新提案快照应为 ProductionSpec");
      assert.equal(spec.inputSources[0]!.kind, "artifact_revision");
      if (spec.inputSources[0]!.kind === "artifact_revision") {
        assert.equal(spec.inputSources[0]!.revisionId, v3RevId);
      }
    } finally {
      release();
      await f.close();
    }
  });

  it("区分幂等重放、GET 实时核对与继续制作：普通消息与非继续组消息重放保留原 queued 快照，GET 与继续重放返回实时态", async () => {
    const f = await setup();
    try {
      const seeded = await seedApprovedScriptV1(f);
      const cases: Array<{
        label: string;
        commandId: string;
        buildBody: () => Promise<Record<string, unknown>> | Record<string, unknown>;
        expectedReplayState: "queued" | "completed";
      }> = [
        {
          label: "普通消息",
          commandId: cmd("normal-chat"),
          buildBody: () => chatInput("普通聊天消息，完成后重放应回原快照"),
          expectedReplayState: "queued",
        },
        {
          label: "非继续组上下文",
          commandId: cmd("group-discuss"),
          buildBody: () => ({
            ...chatInput("把第二段节奏调快一点"),
            reviewContext: { workId: seeded.workId, groupId: seeded.groupId },
          }),
          expectedReplayState: "queued",
        },
        {
          label: "带来源继续制作",
          commandId: cmd("bound-continue"),
          buildBody: () => ({
            ...chatInput("用 v1 继续制作"),
            reviewContext: { workId: seeded.workId, groupId: seeded.groupId, intent: "continue", itemId: seeded.itemId, source: seeded.v1 },
          }),
          expectedReplayState: "completed",
        },
        {
          label: "认可并继续",
          commandId: cmd("approve-continue"),
          buildBody: async () => {
            const v2 = await reviseAndApproveV2(f, seeded, false);
            return {
              ...chatInput("认可 v2 并继续"),
              reviewConfirmation: { workId: seeded.workId, groupId: seeded.groupId, items: [{ itemId: seeded.itemId, source: v2 }], action: "approve_and_continue" },
            };
          },
          expectedReplayState: "completed",
        },
      ];

      const assertReplayAndGet = async (
        entry: { label: string; commandId: string; body: Record<string, unknown>; requestId: string; expectedReplayState: "queued" | "completed" },
        phase: string,
      ) => {
        const replay = await postMessage(f, entry.body);
        assert.equal(replay.statusCode, 202, `${phase}/${entry.label} POST 重放应为 202`);
        assert.equal(replay.json().replayed, true, `${phase}/${entry.label} POST 重放标记应为 true`);
        assert.equal(replay.json().requestId, entry.requestId, `${phase}/${entry.label} POST 重放 requestId 应一致`);
        assert.equal(replay.json().state, entry.expectedReplayState, `${phase}/${entry.label} POST 重放状态不符`);

        const lookup = await getCommandReceipt(f, entry.commandId);
        assert.equal(lookup.statusCode, 200, `${phase}/${entry.label} GET 核对应为 200`);
        assert.equal(lookup.json().replayed, true, `${phase}/${entry.label} GET 回执标记应为 true`);
        assert.equal(lookup.json().requestId, entry.requestId, `${phase}/${entry.label} GET requestId 应一致`);
        assert.equal(lookup.json().state, "completed", `${phase}/${entry.label} GET 应返回实时 completed`);
      };

      const submitted: Array<{ label: string; commandId: string; body: Record<string, unknown>; requestId: string; expectedReplayState: "queued" | "completed" }> = [];
      for (const item of cases) {
        const body = { ...(await item.buildBody()), commandId: item.commandId };
        f.app.faux!.setResponses([fauxAssistantMessage(`${item.label}完成。`)]);
        const first = await postMessage(f, body);
        assert.equal(first.statusCode, 202, `${item.label} 首次提交应为 202`);
        assert.equal(first.json().replayed, false, `${item.label} 首次提交 replayed 应为 false`);
        assert.equal(first.json().state, "queued", `${item.label} 首次提交状态应为 queued`);
        const requestId = first.json().requestId as string;
        await waitRequestState(f, requestId, ["completed"]);
        const record = { label: item.label, commandId: item.commandId, body, requestId, expectedReplayState: item.expectedReplayState };
        await assertReplayAndGet(record, "完成后");
        submitted.push(record);
      }

      // 服务端重启后，四种场景的 POST 幂等重放与 GET 实时核对语义保持一致
      await f.app.close();
      f.app = await assembleOfflineAgent({ dataDir: f.directory, uiOrigin: origin, media: { autoStart: false, delayMs: 0 } });
      for (const record of submitted) {
        await assertReplayAndGet(record, "重启后");
      }
    } finally {
      await f.close();
    }
  });

  it("单项 approve_and_continue 共用精确投影：失败回合重试过 855 且仅续已认可版；多项/纯认可/无效/旧版不越权", async () => {
    const f = await setup();
    try {
      const seeded = await seedApprovedScriptV1(f, "一步重试验证");
      const v2 = await reviseAndApproveV2(f, seeded, false);

      // 1) 单项 approve_and_continue 入库后执行失败：认可已在受理事务提交，rowToMessage 投影带准确 itemId/source
      f.app.faux!.setResponses([() => { throw new Error("simulated provider timeout"); }]);
      const failedApproveContinue = await postMessage(f, {
        ...chatInput("认可「脚本」v2 这版脚本并继续制作。"),
        reviewConfirmation: {
          workId: seeded.workId,
          groupId: seeded.groupId,
          items: [{ itemId: seeded.itemId, source: v2 }],
          action: "approve_and_continue",
        },
      });
      assert.equal(failedApproveContinue.statusCode, 202);
      const failedReqId = failedApproveContinue.json().requestId as string;
      const failedMsgId = failedApproveContinue.json().messageId as string;
      await waitRequestState(f, failedReqId, ["failed"]);

      const failedRow = getMessageRow(f.app.database, "local-owner", failedMsgId)!;
      const expectedBound = {
        workId: seeded.workId,
        groupId: seeded.groupId,
        intent: "continue" as const,
        itemId: seeded.itemId,
        source: v2,
      };
      assert.deepEqual(projectBoundContinueContext(failedRow), expectedBound);
      assert.deepEqual(rowToMessage(failedRow).reviewContext, expectedBound);
      const projectedFromSnap = f.app.service.snapshot("local-owner", f.conversation.id).messages.items.find(m => m.id === failedMsgId);
      assert.deepEqual(projectedFromSnap?.reviewContext, expectedBound);

      // 模拟前端 useTurnRetry.ts:334 重试：沿用服务端投影的 reviewContext（无 reviewConfirmation），不得被 agent-service:855 409 拒绝
      f.app.faux!.setResponses([fauxAssistantMessage("已按已认可的 v2 续作完成。")]);
      const retriedV2 = await postMessage(f, {
        ...chatInput(projectedFromSnap!.text),
        reviewContext: projectedFromSnap!.reviewContext,
      });
      assert.equal(retriedV2.statusCode, 202);
      await waitRequestState(f, retriedV2.json().requestId, ["completed"]);

      // 2) 草稿更新为未认可 v3 后，再拿旧失败消息投影的 v2 重试 -> 必须 409 STALE_REVISION，绝不续未认可新版或旧版
      const v3Unapproved = await reviseAndApproveV2(f, { ...seeded, v1: v2 }, false);
      assert.notEqual(v3Unapproved.revisionId, v2.revisionId);
      const staleRetry = await postMessage(f, {
        ...chatInput(projectedFromSnap!.text),
        reviewContext: projectedFromSnap!.reviewContext,
      });
      assert.equal(staleRetry.statusCode, 409);
      assert.equal(staleRetry.json().code, "STALE_REVISION");

      // 3) 纯认可（action=approve）绝不投影 reviewContext，也绝不触发继续
      const approveOnly = await postMessage(f, {
        ...chatInput("仅认可 v3"),
        reviewConfirmation: {
          workId: seeded.workId,
          groupId: seeded.groupId,
          items: [{ itemId: seeded.itemId, source: v3Unapproved }],
          action: "approve",
        },
      });
      assert.equal(approveOnly.statusCode, 202);
      const approveOnlyRow = getMessageRow(f.app.database, "local-owner", approveOnly.json().messageId as string)!;
      assert.equal(projectBoundContinueContext(approveOnlyRow), null);
      assert.equal(rowToMessage(approveOnlyRow).reviewContext, null);

      // 4) message_text 来源单项 approve_and_continue 同样准确投影且失败重试成功
      await turn(f, [
        fauxAssistantMessage([fauxToolCall("start_work", { title: "消息稿一步重试" })]),
        fauxAssistantMessage("这是一版待一步认可并继续的口播脚本。"),
      ]);
      const msgWork = f.app.service.snapshot("local-owner", f.conversation.id).works.find(w => w.title === "消息稿一步重试")!;
      const draftMsg = f.app.service.snapshot("local-owner", f.conversation.id).messages.items.find(m => m.text === "这是一版待一步认可并继续的口播脚本。")!;
      const msgSource: ContentSourceInput = { kind: "message_text", messageId: draftMsg.id, text: draftMsg.text };
      const now = new Date().toISOString();
      f.app.database.prepare("UPDATE works SET creation_state_json=?, revision=revision+1, updated_at=? WHERE id=?")
        .run(JSON.stringify({
          groups: [{
            id: "grp-msg-ac",
            title: "脚本",
            revision: 1,
            nextIntent: null,
            items: [{
              id: "item-msg-ac",
              label: "口播稿",
              role: "content",
              required: true,
              draft: { ...msgSource, author: "assistant" },
              approved: null,
              confirmationId: null,
              approvedAt: null,
            }],
          }],
        }), now, msgWork.id);
      f.app.faux!.setResponses([() => { throw new Error("simulated timeout on message_text"); }]);
      const failedMsgAc = await postMessage(f, {
        ...chatInput("认可「口播稿」这版脚本并继续制作。"),
        reviewConfirmation: {
          workId: msgWork.id,
          groupId: "grp-msg-ac",
          items: [{ itemId: "item-msg-ac", source: msgSource }],
          action: "approve_and_continue",
        },
      });
      assert.equal(failedMsgAc.statusCode, 202);
      await waitRequestState(f, failedMsgAc.json().requestId, ["failed"]);
      const msgAcRow = getMessageRow(f.app.database, "local-owner", failedMsgAc.json().messageId as string)!;
      const expectedMsgBound = {
        workId: msgWork.id,
        groupId: "grp-msg-ac",
        intent: "continue" as const,
        itemId: "item-msg-ac",
        source: msgSource,
      };
      assert.deepEqual(projectBoundContinueContext(msgAcRow), expectedMsgBound);
      assert.deepEqual(rowToMessage(msgAcRow).reviewContext, expectedMsgBound);
      f.app.faux!.setResponses([fauxAssistantMessage("消息稿重试续作完成。")]);
      const retriedMsgAc = await postMessage(f, {
        ...chatInput("认可「口播稿」这版脚本并继续制作。"),
        reviewContext: rowToMessage(msgAcRow).reviewContext,
      });
      assert.equal(retriedMsgAc.statusCode, 202);
      await waitRequestState(f, retriedMsgAc.json().requestId, ["completed"]);

      // 5) 多项整组 approve_and_continue 不投影 itemId/source，projectBoundContinueContext 返回 null，重试不得越权
      await turn(f, [
        fauxAssistantMessage([fauxToolCall("start_work", { title: "多项整组不越权" })]),
        fauxAssistantMessage("已建多项目作品。"),
      ]);
      const multiWorkId = f.app.service.snapshot("local-owner", f.conversation.id).works.find(w => w.title === "多项整组不越权")!.id;
      await turn(f, [
        fauxAssistantMessage([fauxToolCall("deliver_artifacts", {
          items: [
            { mode: "create", title: "分镜 A", kind: "script", content: { format: "markdown", text: "A" } },
            { mode: "create", title: "台词 B", kind: "script", content: { format: "markdown", text: "B" } },
          ],
          reviewGroups: [{
            workId: multiWorkId,
            group: { mode: "create", key: "grp-multi", title: "双项组", nextIntent: null },
            items: [
              { item: { mode: "create", key: "ma", label: "分镜 A", role: "content", required: true }, itemIndex: 0, inputSources: [], reviewInputs: [], purpose: "draft" },
              { item: { mode: "create", key: "mb", label: "台词 B", role: "content", required: true }, itemIndex: 1, inputSources: [], reviewInputs: [], purpose: "draft" },
            ],
          }],
        } as never)]),
        fauxAssistantMessage("双项已交付。"),
      ]);
      const multiGroup = workOf(f, multiWorkId).reviewGroups[0]!;
      const multiItemA = multiGroup.items[0]!;
      const multiItemB = multiGroup.items[1]!;
      f.app.faux!.setResponses([() => { throw new Error("simulated failure on multi"); }]);
      const failedMulti = await postMessage(f, {
        ...chatInput("整组认可并继续"),
        reviewConfirmation: {
          workId: multiWorkId,
          groupId: multiGroup.id,
          items: [
            { itemId: multiItemA.id, source: multiItemA.draft as ContentSourceInput },
            { itemId: multiItemB.id, source: multiItemB.draft as ContentSourceInput },
          ],
          action: "approve_and_continue",
        },
      });
      assert.equal(failedMulti.statusCode, 202);
      await waitRequestState(f, failedMulti.json().requestId, ["failed"]);
      const multiRow = getMessageRow(f.app.database, "local-owner", failedMulti.json().messageId as string)!;
      assert.equal(projectBoundContinueContext(multiRow), null);
      assert.deepEqual(rowToMessage(multiRow).reviewContext, {
        workId: multiWorkId,
        groupId: multiGroup.id,
        intent: "continue",
      });
      const multiRetry = await postMessage(f, {
        ...chatInput("整组认可并继续"),
        reviewContext: rowToMessage(multiRow).reviewContext,
      });
      assert.equal(multiRetry.statusCode, 409);
      assert.equal(multiRetry.json().code, "STALE_REVISION");

      // 6) 损坏/互斥/旧版行不越权投影（旧版保留只读可见但不进绑定继续；未过 strict 校验的 review_context_json 不得绕过）
      const legacyRow = { ...failedRow, review_context_json: JSON.stringify({ workId: seeded.workId, groupId: seeded.groupId, intent: "continue" }), review_confirmation_json: null };
      assert.equal(projectBoundContinueContext(legacyRow), null);
      assert.deepEqual(rowToMessage(legacyRow).reviewContext, { workId: seeded.workId, groupId: seeded.groupId, intent: "continue" });

      const invalidContextRow = { ...failedRow, review_context_json: JSON.stringify({ workId: seeded.workId, groupId: seeded.groupId, intent: "continue", itemId: seeded.itemId }), review_confirmation_json: null };
      assert.equal(projectBoundContinueContext(invalidContextRow), null);
      assert.equal(rowToMessage(invalidContextRow).reviewContext, null);

      assert.equal(projectBoundContinueContext({
        review_context_json: JSON.stringify(expectedBound),
        review_confirmation_json: failedRow.review_confirmation_json,
      }), null);
      assert.equal(projectBoundContinueContext({
        review_context_json: null,
        review_confirmation_json: JSON.stringify({
          workId: seeded.workId,
          groupId: seeded.groupId,
          action: "approve_and_continue",
          items: [{ itemId: seeded.itemId, source: { kind: "artifact_revision", artifactId: v2.artifactId, revisionId: v2.revisionId } }],
        }),
      }), null);
    } finally {
      await f.close();
    }
  });
});
