import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { emptyReferences, insertConversation, insertMessage, insertQueuedRequest, nextQueueSeq, nextSeq } from "../src/server/agent/conversation-store.js";
import { openAgentDatabase } from "../src/server/agent/db.js";
import { buildAgentTools, extractExplicitSubtitleReference, resolveTrustedSubtitleReference } from "../src/server/agent/pi-tools.js";
import type { PiBusinessTools, RequestContext } from "../src/shared/agent/ports.js";
import type { SubtitleReceipt, ToolCreateSubtitles } from "../src/shared/agent/generated/contracts.js";

const OWNER_ID = "local-owner";
const NOW = "2026-12-16T05:30:00.000Z";

const LIVE_USER_PROMPT =
  "请只用这四个附件直接合成 10 秒横屏 MP4。前 5 秒用灯塔视频开头，后 5 秒用咖啡视频开头，两段都关原声。"
  + "music.mp3 铺底，音量 15%，最后 1 秒淡出，minimax-voice.mp3 放在第 1 秒开始按原音量完整播放。"
  + "配音同步显示中文字幕「海上的雾散了，电车正好到站。」不要再搜素材或生成音视频。";

describe("extractExplicitSubtitleReference：严格单句字幕提取与排除", () => {
  test("正例：真实例与三种引号（「」、“”、\"...\"）及字幕引导写法", () => {
    assert.equal(extractExplicitSubtitleReference(LIVE_USER_PROMPT), "海上的雾散了，电车正好到站。");
    assert.equal(
      extractExplicitSubtitleReference("给这段配音加上字幕“海上的雾散了，电车正好到站。”"),
      "海上的雾散了，电车正好到站。",
    );
    assert.equal(
      extractExplicitSubtitleReference('请给配音同步显示字幕 "The sea fog lifted, and the tram arrived."'),
      "The sea fog lifted, and the tram arrived.",
    );
    assert.equal(
      extractExplicitSubtitleReference("中文字幕：「海上的雾散了，电车正好到站。」"),
      "海上的雾散了，电车正好到站。",
    );
    assert.equal(
      extractExplicitSubtitleReference("配音字幕内容为“海上的雾散了，电车正好到站。”"),
      "海上的雾散了，电车正好到站。",
    );
    assert.equal(
      extractExplicitSubtitleReference("配音同步显示中文字幕「电车正好到站了吗？」不要再搜素材。"),
      "电车正好到站了吗？",
    );
    assert.equal(
      extractExplicitSubtitleReference("配音加字幕「海上的雾散了，电车正好到站。」，不用加背景音乐。"),
      "海上的雾散了，电车正好到站。",
    );
  });

  test("反例：排除否定、引用示例、多句多引号、未闭合、非字幕对象与歧义", () => {
    const rejected: Array<[string, string]> = [
      ["前置否定", "不要显示字幕「海上的雾散了，电车正好到站。」"],
      ["不用加字幕", "不用加中文字幕“海上的雾散了，电车正好到站。”"],
      ["全局无字幕", "不要任何字幕。配音同步显示中文字幕「海上的雾散了，电车正好到站。」"],
      ["紧后先别加", "配音同步显示中文字幕「海上的雾散了，电车正好到站。」先别加字幕。"],
      ["紧后别照抄", "配音同步显示中文字幕「海上的雾散了，电车正好到站。」别照抄。"],
      ["引用示例", "配音字幕比如「海上的雾散了，电车正好到站。」"],
      ["参考之类", "配音显示字幕「海上的雾散了，电车正好到站。」仅供参考"],
      ["不确定猜测", "字幕大概是「海上的雾散了，电车正好到站。」，不太确定"],
      ["选择歧义", "配音同步显示中文字幕「海上的雾散了，电车正好到站。」或者按原声来"],
      ["试探疑问", "能给配音同步显示中文字幕「海上的雾散了，电车正好到站。」吗？"],
      ["旧稿报错", "刚才生成的字幕「海上的雾散了，电车正好到站。」有错别字"],
      ["非字幕对象", "加字幕，片头标题用「海上的雾散了，电车正好到站。」"],
      ["无字幕动词", "配音说的是「海上的雾散了，电车正好到站。」"],
      ["引号内多句", "配音同步显示中文字幕「海上的雾散了。电车正好到站。」"],
      ["多引号两句", "配音同步显示字幕「海上的雾散了，」和「电车正好到站。」"],
      ["候选斜杠", "配音同步显示中文字幕「海上的雾散了 / 电车到站了」"],
      ["未闭合引号", "配音同步显示中文字幕「海上的雾散了，电车正好到站。"],
      ["嵌套引号", "配音同步显示中文字幕「海上的“雾”散了，电车正好到站。」"],
      ["异类引号", "配音同步显示中文字幕『海上的雾散了，电车正好到站。』"],
      ["单字过短", "配音同步显示中文字幕「雾」"],
      ["文件名", "配音同步显示中文字幕「minimax-voice.mp3」"],
    ];
    for (const [label, input] of rejected) {
      assert.equal(extractExplicitSubtitleReference(input), undefined, `反例「${label}」不应提取`);
    }
  });
});

describe("可信消息来源与 create_subtitles 工具返回 JSON / 按钮指引", () => {
  test("resolveTrustedSubtitleReference 仅认本会话本轮可信 user chat 消息（含 steer），拒跨会话/旧轮/非 user", async t => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-pi-sub-ref-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const db = openAgentDatabase(dir);
    t.after(() => db.close());

    const convA = "cnv-a";
    const convB = "cnv-b";
    insertConversation(db, NOW, { id: convA, ownerId: OWNER_ID, title: "A", createdSeq: 1, piSessionId: "s1" });
    insertConversation(db, NOW, { id: convB, ownerId: OWNER_ID, title: "B", createdSeq: 2, piSessionId: "s1" });

    const addMsg = (id: string, conversationId: string, requestId: string, role: "user" | "assistant", kind: "chat" | "feedback", text: string) => {
      insertMessage(db, NOW, {
        id, conversationId, ownerId: OWNER_ID, requestId, role, kind, state: "completed", text, target: null,
        createdSeq: nextSeq(db, "messages", conversationId), references: emptyReferences(),
      });
    };
    addMsg("msg-live", convA, "req-1", "user", "chat", LIVE_USER_PROMPT);
    insertQueuedRequest(db, NOW, {
      id: "req-1", conversationId: convA, ownerId: OWNER_ID, commandId: "cmd-1", text: LIVE_USER_PROMPT,
      target: null, skillId: null, modelId: "faux", queueSeq: nextQueueSeq(db, convA), messageId: "msg-live",
    });
    addMsg("msg-steer", convA, "req-1", "user", "chat", "补充：配音同步显示中文字幕「海雾散去，电车准点进站。」");
    addMsg("msg-other-conv", convB, "req-1", "user", "chat", LIVE_USER_PROMPT);
    addMsg("msg-old-req", convA, "req-old", "user", "chat", LIVE_USER_PROMPT);
    addMsg("msg-assistant", convA, "req-1", "assistant", "chat", LIVE_USER_PROMPT);
    addMsg("msg-feedback", convA, "req-1", "user", "feedback", LIVE_USER_PROMPT);

    const ctxOf = (actionSourceMessageId: string) => ({
      actorId: OWNER_ID, conversationId: convA, requestId: "req-1", executionEpoch: 1,
      target: null, toolCallId: "tc-1", actionSourceMessageId,
    }) as unknown as RequestContext;

    assert.equal(resolveTrustedSubtitleReference(db, ctxOf("msg-live")), "海上的雾散了，电车正好到站。");
    assert.equal(resolveTrustedSubtitleReference(db, ctxOf("msg-steer")), "海雾散去，电车准点进站。");
    assert.equal(resolveTrustedSubtitleReference(db, ctxOf("msg-other-conv")), undefined);
    assert.equal(resolveTrustedSubtitleReference(db, ctxOf("msg-old-req")), undefined);
    assert.equal(resolveTrustedSubtitleReference(db, ctxOf("msg-assistant")), undefined);
    assert.equal(resolveTrustedSubtitleReference(db, ctxOf("msg-feedback")), undefined);
    assert.equal(resolveTrustedSubtitleReference(db, ctxOf("msg-missing")), undefined);
  });

  test("create_subtitles 工具描述与可 JSON.parse 的返回准确引导 校对字幕 → 认可 vN → 空闲时「用这版字幕继续制作」或对话要求出片，不开放自由文本入参且无旧「继续下一步」", async () => {
    const fakeReceipt: SubtitleReceipt = {
      artifact: { artifactId: "art-sub-1", revisionId: "rev-sub-1" },
      revisionNumber: 1,
      workId: "work-1",
    };
    const stubTools = {
      async createSubtitles() { return fakeReceipt; },
    } as unknown as PiBusinessTools;
    const holder = {
      current: {
        actorId: OWNER_ID, conversationId: "cnv-a", requestId: "req-1", executionEpoch: 1,
        target: null, actionSourceMessageId: "msg-live",
      },
    };
    const builtTools = buildAgentTools(holder, stubTools);
    const createSubtitlesTool = builtTools.find(t => t.name === "create_subtitles")!;
    const deliverTool = builtTools.find(t => t.name === "deliver_artifacts")!;
    const props = (createSubtitlesTool.parameters as { properties?: Record<string, unknown> }).properties ?? {};
    assert.ok(!("subtitleReference" in props), "不开放模型自由文本入参");
    assert.match(createSubtitlesTool.description, /以工作台当前审阅状态为准/);
    assert.match(createSubtitlesTool.description, /校对字幕.*认可 vN/);
    assert.match(createSubtitlesTool.description, /不要点名旧版或催促重复认可/);
    assert.match(createSubtitlesTool.description, /勿用 deliver_artifacts 替代校对字幕/);
    assert.match(createSubtitlesTool.description, /用这版字幕继续制作.*对话中明确要求出片/);
    assert.match(createSubtitlesTool.description, /无需重复提交/);
    assert.match(createSubtitlesTool.description, /勿编造「确认并继续」/);
    assert.doesNotMatch(createSubtitlesTool.description, /继续下一步/);
    assert.match(deliverTool.description, /勿用本工具替代校对字幕/);

    const out = await createSubtitlesTool.execute(
      "tc-1",
      { workId: "work-1", source: { artifactId: "art-v", revisionId: "rev-v" }, stylePreset: "clean_bottom" } satisfies ToolCreateSubtitles,
      new AbortController().signal,
      undefined as never,
      undefined as never,
    );
    assert.deepEqual(out.details, fakeReceipt);
    const rawText = out.content.flatMap(b => (b.type === "text" ? [b.text] : [])).join("");
    const parsed = JSON.parse(rawText) as SubtitleReceipt & { nextStep?: string };
    assert.deepEqual(parsed.artifact, fakeReceipt.artifact);
    assert.equal(parsed.revisionNumber, 1);
    assert.equal(parsed.workId, "work-1");
    assert.match(parsed.nextStep ?? "", /以工作台当前字幕审阅状态为准/);
    assert.match(parsed.nextStep ?? "", /校对字幕.*若仍为刚生成的未认可版才点「认可 v1」，已保存新版时只认对应的「认可 vN」/);
    assert.match(parsed.nextStep ?? "", /已认可则按当前工作台状态为准.*不要点名旧版或催促重复认可.*勿用 deliver_artifacts 替代校对字幕/);
    assert.match(parsed.nextStep ?? "", /待审项.*无需重复提交/);
    assert.match(parsed.nextStep ?? "", /用这版字幕继续制作.*对话中明确要求出片/);
    assert.match(parsed.nextStep ?? "", /不保证总有按钮.*勿编造「确认并继续」/);
    assert.doesNotMatch(parsed.nextStep ?? "", /继续下一步/);
  });
});
