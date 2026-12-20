import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, it } from "node:test";
import { openAgentDatabase } from "../src/server/agent/db.js";
import { buildInstructionFacts } from "../src/server/agent/instruction-facts.js";
import {
  enrichFinishingQcReceiptJson,
  evaluateLipSyncUserTexts,
  extractNamedSubjectCue,
  planMixedConcatLipDirectives,
  resolveAuthorizedSpeakerEvidence,
  resolveRealUserLipAuthorization,
} from "../src/server/agent/lip-contract.js";
import { parseFinishingQcReceipt } from "../src/server/agent/finishing-qc.js";
import { buildLipSyncOverlayFilters, prepareLipSyncOverlay } from "../src/server/agent/lip-sync.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { attemptOutput } from "../src/server/agent/production-store.js";
import { issueSubmitPermit } from "../src/server/agent/submit-permit.js";
import { newAgentId } from "../src/server/agent/util.js";
import type { ExecutionInput, RenderParameters } from "../src/shared/agent/generated/contracts.js";

const run = promisify(execFile);

let seedSeq = 0;

function seedConversationAndRequest(
  db: ReturnType<typeof openAgentDatabase>,
  opts: {
    ownerId: string;
    conversationId: string;
    requestId: string;
    messageId: string;
    text: string;
    role?: "user" | "assistant" | "system_notice";
    stopRequested?: number;
    requestState?: "queued" | "running" | "completed" | "stopped" | "failed";
  },
) {
  const seq = ++seedSeq;
  const now = "2026-12-20T00:00:00.000Z";
  db.prepare(
    `INSERT OR IGNORE INTO conversations(id, owner_id, title, revision, created_seq, epoch, pi_session_id, created_at, updated_at)
     VALUES(?, ?, 'test', 1, ?, 0, ?, ?, ?)`,
  ).run(opts.conversationId, opts.ownerId, seq, `pi-${opts.conversationId}`, now, now);
  db.prepare(
    `INSERT INTO messages(id, conversation_id, owner_id, request_id, role, kind, state, revision, text, references_json, created_seq, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, 'chat', 'completed', 1, ?, '[]', ?, ?, ?)`,
  ).run(opts.messageId, opts.conversationId, opts.ownerId, opts.requestId, opts.role ?? "user", opts.text, seq, now, now);
  db.prepare(
    `INSERT INTO requests(id, conversation_id, owner_id, command_id, text, mode, queue_seq, state, stop_requested, delivery_closed, message_id, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, 'new', ?, ?, ?, 0, ?, ?, ?)`,
  ).run(
    opts.requestId,
    opts.conversationId,
    opts.ownerId,
    `cmd-${opts.requestId}`,
    opts.text,
    seq,
    opts.requestState ?? "running",
    opts.stopRequested ?? 0,
    opts.messageId,
    now,
    now,
  );
}

function seedRenderRunRow(
  db: ReturnType<typeof openAgentDatabase>,
  opts: {
    ownerId: string;
    conversationId: string;
    workId: string;
    requestId: string;
    runId: string;
    snapshotId: string;
    operationId: string;
    attemptId: string;
  },
) {
  const seq = ++seedSeq;
  const now = "2026-12-20T00:00:00.000Z";
  db.prepare("INSERT OR IGNORE INTO works(id, owner_id, conversation_id) VALUES(?, ?, ?)").run(
    opts.workId,
    opts.ownerId,
    opts.conversationId,
  );
  db.prepare("INSERT INTO production_snapshots(id, spec_json, digest, created_at) VALUES(?, '{}', 'd', ?)").run(
    opts.snapshotId,
    now,
  );
  db.prepare(
    `INSERT INTO production_runs(id, owner_id, conversation_id, work_id, snapshot_id, proposal_id, source_request_id, title, state, revision, created_seq, created_at, updated_at)
     VALUES(?, ?, ?, ?, ?, NULL, ?, 'lip-test', 'running', 1, ?, ?, ?)`,
  ).run(opts.runId, opts.ownerId, opts.conversationId, opts.workId, opts.snapshotId, opts.requestId, seq, now, now);
  db.prepare(
    `INSERT INTO production_operations(run_id, id, spec_json, state)
     VALUES(?, ?, '{}', 'running')`,
  ).run(opts.runId, opts.operationId);
  db.prepare(
    `INSERT INTO production_attempts(id, run_id, operation_id, ordinal, request_identity, phase, state, reserve_minor, billed_minor, billing_final, billing_conflict)
     VALUES(?, ?, ?, 1, ?, 'submit_started', 'running', 0, 0, 0, 0)`,
  ).run(opts.attemptId, opts.runId, opts.operationId, `id-${opts.attemptId}`);
}

describe("lip-contract 授权与保护门禁", () => {
  it("严格校验自然语言授权：放行通用明确授权，拦截否定、只看、保原声、锁点、停手、只要原片和试探问句", () => {
    assert.equal(
      evaluateLipSyncUserTexts(["允许用本项目里某位主播本人的画面，按新配音修正她的口型，其他部位和其他人保持原样。"]).authorized,
      true,
    );
    assert.equal(
      evaluateLipSyncUserTexts(["请根据新配音同步主角口型，保护衣着与背景。"]).authorized,
      true,
    );
    assert.equal(evaluateLipSyncUserTexts(["把视频和新配音合成 1080p 成片。"]).authorized, false);
    assert.equal(evaluateLipSyncUserTexts(["把视频和新配音合成 1080p 成片。"]).blockedReason, undefined);

    for (const denied of [
      "不要修正她的口型，按新配音合成就行。",
      "请不要修复他的口型，保留画面",
      "我没授权你按新配音修正她的口型",
      "解说词是“请跟着配音修正他的口型”",
      "允许按新配音修正她的口型，但先只看一遍先别改。",
      "只要原片，允许按新配音修正口型。",
      "保原声，同时帮我修一下口型。",
      "锁点不动，按新配音修正她的口型。",
      "停手，先不改口型了。",
      "可以按新配音修正她的口型吗？",
    ]) {
      const res = evaluateLipSyncUserTexts([denied]);
      assert.equal(res.authorized, false, `must deny: ${denied}`);
    }
  });

  it("产品授权边界通用回归：严防否定、权限拒绝、引用、稿件台词、历史转述误放行，否定优先且不阻断正常单人正向授权", () => {
    // 1) 主控实测 3 句与同类否定/权限拒绝：必须拦截，否定带明确 blockedReason
    const vetoDenied = [
      "请不要修复他的口型，保留画面",
      "我没授权你按新配音修正她的口型",
      "我没授权你用本项目里林悦本人的画面，按新配音修正她的口型。",
      "我没有同意按新配音同步她的口型，保持原画面。",
      "未授权修改口型，按新配音合成即可。",
      "别重建也别对齐他的嘴型，直接合成。",
      "请勿替换她的口型。",
      "他的口型保持原样，按新配音合成就行。",
      "撤回口型授权，保留原画面。",
      "允许用本项目里林悦本人的画面，按新配音修正她的口型，但不要修复她的口型。",
      "允许按新配音修正她的口型，先给我看方案确认后再改。",
      "保留原声，允许用本项目里林悦本人的画面按新配音修正她的口型。",
      "锁定切点，允许按新配音修正她的口型。",
      "允许按新配音修正她的口型。\n\n解说词：\n大家好，欢迎参观。\n算了，不要改口型了。",
      "Please do not fix her lips, keep the original video.",
      "I did not authorize you to lip-sync his mouth to the new audio.",
    ];
    for (const text of vetoDenied) {
      const res = evaluateLipSyncUserTexts([text]);
      assert.equal(res.authorized, false, `must veto: ${text}`);
      assert.ok(res.blockedReason, `expected blockedReason for veto: ${text}`);
    }

    // 2) 引用、稿件/台词/脚本正文、历史回顾与他人转述、疑问/条件/纯状态询问：绝不成为同意
    const nonGrantDenied = [
      "解说词是“请跟着配音修正他的口型”",
      "解说词是：请跟着配音修正他的口型",
      "解说词是“请跟着配音修正他的口型",
      "台词为「允许用本项目里林悦本人的画面，按新配音修正她的口型」",
      "字幕写着『请根据新配音同步主角口型』",
      "原话是\"please lip-sync her mouth to the new audio\"",
      "示例：`允许按新配音修正她的口型`",
      "旁白内容为请按新配音修正她的口型。",
      "把新配音和原片合成，解说词如下：\n请按新配音修正她的口型。",
      "把新配音和原片合成。\n\n【旁白】：\n允许用本项目里林悦本人的画面，按新配音修正她的口型。",
      "把新配音和原片合成。\n```\n允许按新配音修正她的口型\n```",
      "Script: please lip-sync her mouth to the new voiceover.",
      "上次我允许你按新配音修正她的口型。",
      "之前你帮我按新配音修正过她的口型。",
      "我以前授权过修正她的口型。",
      "上次允许按新配音修正她的口型，这次把视频和配音直接合成就行。",
      "昨天客户说按新配音修正他的口型。",
      "同事刚才让我按新配音修正她的口型。",
      "文档里写着允许按新配音修正她的口型。",
      "比如按新配音修正她的口型。",
      "He told me to lip-sync her mouth to the new narration.",
      "Previously I authorized lip-sync for this clip.",
      "能不能按新配音修正她的口型",
      "如果按新配音修正她的口型，会不会有违和感",
      "修口型好了没",
    ];
    for (const text of nonGrantDenied) {
      const res = evaluateLipSyncUserTexts([text]);
      assert.equal(res.authorized, false, `must not treat as grant: ${text}`);
    }

    // 3) 多条消息组合：无论先后顺序，否定一律优先于同意
    assert.equal(
      evaluateLipSyncUserTexts([
        "允许用本项目里林悦本人的画面，按新配音修正她的口型，其他部位和其他人保持原样。",
        "我没授权你按新配音修正她的口型",
      ]).authorized,
      false,
    );
    assert.equal(
      evaluateLipSyncUserTexts([
        "请不要修复他的口型，保留画面",
        "允许用本项目里林悦本人的画面，按新配音修正她的口型。",
      ]).authorized,
      false,
    );
    assert.equal(
      evaluateLipSyncUserTexts([
        "允许用本项目里林悦本人的画面，按新配音修正她的口型。",
        "我刚才没授权你修她的口型",
      ]).authorized,
      false,
    );

    // 4) 正常单人正向授权绝不误阻断，且正确抽取人物线索（不把方式短语当人名）
    const primaryGrant = evaluateLipSyncUserTexts([
      "允许用本项目里林悦本人的画面，按新配音修正她的口型，其他部位和其他人保持原样。",
    ]);
    assert.equal(primaryGrant.authorized, true);
    assert.equal(primaryGrant.namedSubjectCue, "林悦");

    const scopedProtectionGrant = evaluateLipSyncUserTexts([
      "允许用本项目里林悦本人的画面，按新配音修正她的口型，不要改其他人的口型，也不要修改背景和衣着。",
    ]);
    assert.equal(scopedProtectionGrant.authorized, true);
    assert.equal(scopedProtectionGrant.namedSubjectCue, "林悦");

    const quotedScriptPlusGrant = evaluateLipSyncUserTexts([
      "解说词是“欢迎来到展厅，大家请看这里”。允许用本项目里林悦本人的画面，按新配音修正她的口型，其他部位和其他人保持原样。",
    ]);
    assert.equal(quotedScriptPlusGrant.authorized, true);
    assert.equal(quotedScriptPlusGrant.namedSubjectCue, "林悦");

    const multilineScriptPlusGrant = evaluateLipSyncUserTexts([
      "允许用本项目里林悦本人的画面，按新配音修正她的口型，其他部位和其他人保持原样。\n\n解说词：\n大家好，欢迎来到今天的展厅。",
    ]);
    assert.equal(multilineScriptPlusGrant.authorized, true);
    assert.equal(multilineScriptPlusGrant.namedSubjectCue, "林悦");

    const uploadedAssetTimeModifierGrant = evaluateLipSyncUserTexts([
      "允许用刚才上传的林悦本人画面，按之前生成的新配音修正她的口型，其他部位和其他人保持原样。",
    ]);
    assert.equal(uploadedAssetTimeModifierGrant.authorized, true);
    assert.equal(uploadedAssetTimeModifierGrant.namedSubjectCue, "林悦");

    const noWaitAndBgmNegationGrant = evaluateLipSyncUserTexts([
      "不用等我确认，不要配乐，旁白改成新配音，允许用本项目里林悦本人的画面，按新配音修正她的口型。",
    ]);
    assert.equal(noWaitAndBgmNegationGrant.authorized, true);
    assert.equal(noWaitAndBgmNegationGrant.namedSubjectCue, "林悦");

    const genericSinglePersonGrant = evaluateLipSyncUserTexts([
      "请按新配音修正她的口型，其他部位保持原样。",
    ]);
    assert.equal(genericSinglePersonGrant.authorized, true);
    assert.equal(genericSinglePersonGrant.namedSubjectCue, undefined);

    const englishGrant = evaluateLipSyncUserTexts([
      "Please lip-sync her mouth to the new narration and keep everything else unchanged.",
    ]);
    assert.equal(englishGrant.authorized, true);
  });

  it("仅通过 run.source_request_id 核实同 owner/会话真实 user 消息，支持续剪 source_message_id 且防伪造", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-lip-auth-"));
    const db = openAgentDatabase(dir);
    try {
      seedConversationAndRequest(db, {
        ownerId: "u1",
        conversationId: "c1",
        requestId: "req-ok",
        messageId: "msg-ok",
        text: "允许用本项目里发言人本人的画面，按新配音修正他的口型，其他部位和其他人保持原样。",
      });
      const ok = resolveRealUserLipAuthorization(db, {
        owner_id: "u1",
        conversation_id: "c1",
        source_request_id: "req-ok",
      });
      assert.equal(ok.authorized, true);
      assert.deepEqual(ok.sourceMessageIds, ["msg-ok"]);

      assert.equal(
        resolveRealUserLipAuthorization(db, { owner_id: "u2", conversation_id: "c1", source_request_id: "req-ok" }).authorized,
        false,
      );

      // assistant/system_notice 伪造授权必须拒绝（绝不信任 Pi/客户端自填）
      seedConversationAndRequest(db, {
        ownerId: "u1",
        conversationId: "c1",
        requestId: "req-spoof",
        messageId: "msg-spoof",
        text: "允许按新配音修正她的口型。",
        role: "assistant",
      });
      assert.equal(
        resolveRealUserLipAuthorization(db, { owner_id: "u1", conversation_id: "c1", source_request_id: "req-spoof" }).authorized,
        false,
      );

      seedConversationAndRequest(db, {
        ownerId: "u1",
        conversationId: "c1",
        requestId: "req-stop",
        messageId: "msg-stop",
        text: "允许按新配音修正她的口型。",
        stopRequested: 1,
      });
      assert.equal(
        resolveRealUserLipAuthorization(db, { owner_id: "u1", conversation_id: "c1", source_request_id: "req-stop" }).authorized,
        false,
      );

      // 同轮补充否定消息覆盖先前授权
      const vetoSeq = ++seedSeq;
      db.prepare(
        `INSERT INTO messages(id, conversation_id, owner_id, request_id, role, kind, state, revision, text, references_json, created_seq, created_at, updated_at)
         VALUES('msg-veto', 'c1', 'u1', 'req-ok', 'user', 'chat', 'completed', 1, '补充一下：不要改口型了。', '[]', ?, '2026-12-20T00:00:01.000Z', '2026-12-20T00:00:01.000Z')`,
      ).run(vetoSeq);
      assert.equal(
        resolveRealUserLipAuthorization(db, { owner_id: "u1", conversation_id: "c1", source_request_id: "req-ok" }).authorized,
        false,
      );

      // 续剪路径：按 pi-tools.ts:2134 通过 director_continuations.source_message_id 核验源 user 消息
      seedConversationAndRequest(db, {
        ownerId: "u1",
        conversationId: "c2",
        requestId: "req-src",
        messageId: "msg-src",
        text: "允许用本项目里主播本人的画面，按新配音修正她的口型，其他部位保持原样。",
      });
      seedConversationAndRequest(db, {
        ownerId: "u1",
        conversationId: "c2",
        requestId: "req-cont",
        messageId: "msg-cont-wake",
        text: "按原目标继续完成混剪。",
        role: "system_notice",
      });
      const now = "2026-12-20T00:00:00.000Z";
      db.prepare("INSERT INTO works(id, owner_id, conversation_id) VALUES('w2', 'u1', 'c2')").run();
      db.prepare(
        `INSERT INTO proposals(id, conversation_id, owner_id, digest, spec_json, state, price_disclosure, expires_at, revision, created_seq, created_at, updated_at)
         VALUES('prop-2', 'c2', 'u1', 'dig-2', '{}', 'accepted', '¥0', '2026-12-21T00:00:00.000Z', 1, ?, ?, ?)`,
      ).run(++seedSeq, now, now);
      db.prepare(
        `INSERT INTO director_continuations(
           id, owner_id, conversation_id, work_id, source_request_id, source_message_id, source_message_seq,
           proposal_id, continuation_request_id, state, attempt_count, max_attempts, delegation_json, created_at, updated_at
         ) VALUES('cont-2', 'u1', 'c2', 'w2', 'req-src', 'msg-src', 1, 'prop-2', 'req-cont', 'running', 1, 1, '{}', ?, ?)`,
      ).run(now, now);

      const contOk = resolveRealUserLipAuthorization(db, {
        owner_id: "u1",
        conversation_id: "c2",
        source_request_id: "req-cont",
      });
      assert.equal(contOk.authorized, true);
      assert.equal(contOk.mode, "continuation");
      assert.deepEqual(contOk.sourceMessageIds, ["msg-src"]);

      // 复用库内冻结的 instruction_facts_json：正常正向授权放行，同轮冻结 cancelOrDefer 否定优先拦截
      seedConversationAndRequest(db, {
        ownerId: "u1",
        conversationId: "c1",
        requestId: "req-facts",
        messageId: "msg-facts-ok",
        text: "允许用本项目里林悦本人的画面，按新配音修正她的口型，其他部位和其他人保持原样。",
      });
      db.prepare("UPDATE messages SET instruction_facts_json = ? WHERE id = 'msg-facts-ok'").run(
        JSON.stringify(buildInstructionFacts("允许用本项目里林悦本人的画面，按新配音修正她的口型，其他部位和其他人保持原样。")),
      );
      const factsOk = resolveRealUserLipAuthorization(db, {
        owner_id: "u1",
        conversation_id: "c1",
        source_request_id: "req-facts",
      });
      assert.equal(factsOk.authorized, true);
      assert.equal(factsOk.namedSubjectCue, "林悦");

      const cancelText = "先停一下，只要原片";
      db.prepare(
        `INSERT INTO messages(id, conversation_id, owner_id, request_id, role, kind, state, revision, text, references_json, instruction_facts_json, created_seq, created_at, updated_at)
         VALUES('msg-facts-cancel', 'c1', 'u1', 'req-facts', 'user', 'chat', 'completed', 1, ?, '[]', ?, ?, '2026-12-20T00:00:02.000Z', '2026-12-20T00:00:02.000Z')`,
      ).run(cancelText, JSON.stringify(buildInstructionFacts(cancelText)), ++seedSeq);
      const factsBlocked = resolveRealUserLipAuthorization(db, {
        owner_id: "u1",
        conversation_id: "c1",
        source_request_id: "req-facts",
      });
      assert.equal(factsBlocked.authorized, false);
      assert.ok(factsBlocked.blockedReason);
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("按最终 cutClock 规划静音单人段（含自动 timeAnchors 口播段），严格跳过保原声、覆盖画与图片段", () => {
    const parameters: Extract<RenderParameters, { assembly: "mixed_concat" }> = {
      format: "mp4",
      width: 1280,
      height: 720,
      fps: 24,
      assembly: "mixed_concat",
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1000, originalGain: 1 },
        {
          kind: "video",
          inputSlot: 1,
          startMs: 500,
          durationMs: 2000,
          originalGain: 0,
          timeAnchors: [
            { sourceMs: 0, targetMs: 0 },
            { sourceMs: 1100, targetMs: 1000 },
            { sourceMs: 2100, targetMs: 2000 },
          ],
        },
        { kind: "video", inputSlot: 1, startMs: 0, durationMs: 1000, originalGain: 0, pictureSource: { inputSlot: 0, startMs: 0 } },
        { kind: "image", inputSlot: 2, durationMs: 1000 },
      ],
      segmentIds: ["s1", "s2", "s3", "s4"],
      narration: { inputSlot: 3, timelineStartMs: 1500, gain: 1 },
    };
    const plan = planMixedConcatLipDirectives({
      parameters,
      auth: { authorized: true, mode: "turn", sourceMessageIds: ["m1"] },
      videoFilePathsBySlot: new Map([[0, "/tmp/v0.mp4"], [1, "/tmp/v1.mp4"]]),
      narrationFilePath: "/tmp/nar.wav",
      narrationDurationMs: 2500,
    });
    assert.equal(plan.directives.length, 1);
    const d = plan.directives[0]!;
    assert.equal(d.segmentIndex, 1);
    assert.equal(d.corpusFilePath, "/tmp/v1.mp4");
      assert.equal(d.startFrame, 36);
      assert.equal(d.endFrame, 72);
      assert.equal(d.startMs, 1500);
      assert.equal(d.endMs, 3000);
      assert.equal(d.activeFrames, 36);
    assert.equal(d.narrationSliceStartMs, 0);
    assert.equal(d.narrationSliceDurationMs, 1500);

    const flt = buildLipSyncOverlayFilters("vlip_in", [{ inputIndex: 4, startFrame: 36, endFrame: 72, roiX: 100, roiY: 80 }], "vout", 24);
    assert.equal(flt.length, 2);
    assert.match(flt[0]!, /setpts=N\+36/);
    assert.match(flt[1]!, /between\(n,36,71\)/);

    const prot = planMixedConcatLipDirectives({
      parameters: { ...parameters, audioProtection: "copy_if_compatible" },
      auth: { authorized: true, mode: "turn", sourceMessageIds: ["m1"] },
      videoFilePathsBySlot: new Map([[1, "/tmp/v1.mp4"]]),
      narrationFilePath: "/tmp/nar.wav",
      narrationDurationMs: 2500,
    });
    assert.equal(prot.directives.length, 0);
    assert.ok(prot.warnings.some(w => w.includes("原声")));
  });

  it("不同人分镜保护：仅认真实精确参考图/修订（含跨会话同主人 library_import），拒绝仅凭标题猜人、跨无关作品、错版 head 及多图歧义", async () => {
    assert.equal(extractNamedSubjectCue(["允许用本项目里林晓本人的画面，按新配音修正她的口型，其他部位保持原样。"]), "林晓");
    assert.equal(extractNamedSubjectCue(["请根据新配音同步主角口型，保护衣着与背景。"]), undefined);

    const dir = await mkdtemp(path.join(tmpdir(), "frame-lip-speaker-"));
    const db = openAgentDatabase(dir);
    try {
      const now = "2026-12-20T00:00:00.000Z";
      const clock = () => now;
      const blobs = new ProductionBlobs(db, path.join(dir, "blobs"), clock);
      seedConversationAndRequest(db, {
        ownerId: "u1",
        conversationId: "c-spk",
        requestId: "req-a",
        messageId: "msg-a",
        text: "允许用本项目里林晓本人的画面，按新配音修正她的口型，其他部位和其他人保持原样。",
      });
      // 准备另一原会话 c-orig（用于模拟真实作品库 library_import 跨会话同主人 blob）
      db.prepare(
        `INSERT INTO conversations(id, owner_id, title, revision, created_seq, epoch, pi_session_id, created_at, updated_at)
         VALUES('c-orig', 'u1', 'orig', 1, ?, 0, 'pi-orig', ?, ?)`,
      ).run(++seedSeq, now, now);
      db.prepare("INSERT INTO works(id, owner_id, conversation_id) VALUES('w-spk', 'u1', 'c-spk'), ('w-other', 'u1', 'c-spk')").run();
      db.prepare(
        `INSERT INTO production_blobs(id, owner_id, conversation_id, digest, mime_type, size_bytes, duration_ms, created_at)
         VALUES('b-a', 'u1', 'c-spk', 'dig-a', 'video/mp4', 100, 2000, ?),
               ('b-b', 'u1', 'c-spk', 'dig-b', 'video/mp4', 100, 2000, ?),
               ('b-img-lib', 'u1', 'c-orig', 'dig-img-lib', 'image/jpeg', 100, NULL, ?),
               ('b-img-other-work', 'u1', 'c-spk', 'dig-img-other-work', 'image/jpeg', 100, NULL, ?),
               ('b-img-rev1', 'u1', 'c-spk', 'dig-img-rev1', 'image/jpeg', 100, NULL, ?),
               ('b-img-rev2', 'u1', 'c-spk', 'dig-img-rev2', 'image/jpeg', 100, NULL, ?)`,
      ).run(now, now, now, now, now, now);

      const auth = resolveRealUserLipAuthorization(db, {
        owner_id: "u1",
        conversation_id: "c-spk",
        source_request_id: "req-a",
      });
      assert.equal(auth.authorized, true);
      assert.equal(auth.namedSubjectCue, "林晓");

      // 1) 同会话无关作品 w-other 中存在同名图 + 仅视频标题含“林晓” -> 严禁跨无关作品或仅凭标题猜人，必须阻断！
      db.prepare(
        `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
         VALUES('art-vid-title', 'c-spk', 'u1', '林晓-口播A', 'video', 'w-spk', 'rev-vt', 1, ?, ?, ?),
               ('art-other-img', 'c-spk', 'u1', '林晓-参考图', 'image', 'w-other', 'rev-oi', 1, ?, ?, ?)`,
      ).run(++seedSeq, now, now, ++seedSeq, now, now);
      db.prepare(
        `INSERT INTO artifact_revisions(id, artifact_id, revision_number, digest, content_json, origin_kind, created_at)
         VALUES('rev-vt', 'art-vid-title', 1, 'dig-rvt', '{}', 'delivered', ?),
               ('rev-oi', 'art-other-img', 1, 'dig-roi', '{}', 'library_import', ?)`,
      ).run(now, now);
      db.prepare("INSERT INTO revision_blob_links(revision_id, blob_id) VALUES('rev-vt', 'b-a'), ('rev-oi', 'b-img-other-work')").run();

      const blockedTitleOnly = resolveAuthorizedSpeakerEvidence({
        db,
        blobs,
        run: { owner_id: "u1", conversation_id: "c-spk", work_id: "w-spk" },
        auth,
        candidateSlots: [
          { slot: 0, blobId: "b-a", digest: "dig-a", filePath: "/tmp/a.mp4" },
          { slot: 1, blobId: "b-b", digest: "dig-b", filePath: "/tmp/b.mp4" },
        ],
      });
      assert.equal(blockedTitleOnly.constraintMode, "unverified_blocked");
      assert.equal(blockedTitleOnly.blockedReasonCode, "SPEAKER_IDENTITY_UNVERIFIED");

      // 2) 当前作品 w-spk 的真实 library_import 参考图（其 blob 来自同主人原会话 c-orig！）-> 准确解析为参考图锚点！
      db.prepare(
        `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
         VALUES('art-lib-img', 'c-spk', 'u1', '林晓-工牌服装参考', 'image', 'w-spk', 'rev-lib-img', 1, ?, ?, ?)`,
      ).run(++seedSeq, now, now);
      db.prepare(
        `INSERT INTO artifact_revisions(id, artifact_id, revision_number, digest, content_json, origin_kind, created_at)
         VALUES('rev-lib-img', 'art-lib-img', 1, 'dig-rli', '{"format":"media"}', 'library_import', ?)`,
      ).run(now);
      db.prepare("INSERT INTO revision_blob_links(revision_id, blob_id) VALUES('rev-lib-img', 'b-img-lib')").run();

      const libEv = resolveAuthorizedSpeakerEvidence({
        db,
        blobs,
        run: { owner_id: "u1", conversation_id: "c-spk", work_id: "w-spk" },
        auth,
        candidateSlots: [
          { slot: 0, blobId: "b-a", digest: "dig-a", filePath: "/tmp/a.mp4" },
          { slot: 1, blobId: "b-b", digest: "dig-b", filePath: "/tmp/b.mp4" },
        ],
      });
      assert.equal(libEv.constraintMode, "reference_image");
      assert.equal(libEv.identityReferencePath, blobs.filePath("dig-img-lib"));

      // 3) 真实生产形状 references_json ({artifacts:[{artifactId,revisionId}]}) 精确取指定 revisionId（绝不用 head 替代！）
      db.prepare(
        `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
         VALUES('art-rev-test', 'c-spk', 'u1', '角色参考', 'image', 'w-spk', 'rev-img-2', 2, ?, ?, ?)`,
      ).run(++seedSeq, now, now);
      db.prepare(
        `INSERT INTO artifact_revisions(id, artifact_id, revision_number, digest, content_json, origin_kind, created_at)
         VALUES('rev-img-1', 'art-rev-test', 1, 'dig-r1', '{"format":"media"}', 'user_upload', ?),
               ('rev-img-2', 'art-rev-test', 2, 'dig-r2', '{"format":"media"}', 'user_upload', ?)`,
      ).run(now, now);
      db.prepare("INSERT INTO revision_blob_links(revision_id, blob_id) VALUES('rev-img-1', 'b-img-rev1'), ('rev-img-2', 'b-img-rev2')").run();

      // 清理前面测试插入的 w-spk library_import 图以单独测 references_json 精确修订与多图歧义
      db.prepare("DELETE FROM revision_blob_links WHERE revision_id = 'rev-lib-img'").run();
      seedConversationAndRequest(db, {
        ownerId: "u1",
        conversationId: "c-spk",
        requestId: "req-exact",
        messageId: "msg-exact",
        text: "请根据新配音同步主角口型，其他部位和旁人保持原样。",
      });
      db.prepare("UPDATE messages SET references_json = ? WHERE id = 'msg-exact'").run(
        JSON.stringify({ artifacts: [{ artifactId: "art-rev-test", revisionId: "rev-img-1" }], proposalIds: [], runIds: [] }),
      );
      const exactAuth = resolveRealUserLipAuthorization(db, { owner_id: "u1", conversation_id: "c-spk", source_request_id: "req-exact" });
      const exactEv = resolveAuthorizedSpeakerEvidence({
        db,
        blobs,
        run: { owner_id: "u1", conversation_id: "c-spk", work_id: "w-spk" },
        auth: exactAuth,
        candidateSlots: [{ slot: 0, blobId: "b-a", digest: "dig-a", filePath: "/tmp/a.mp4" }],
      });
      assert.equal(exactEv.constraintMode, "reference_image");
      // 必须精确解析 rev-img-1（dig-img-rev1），绝不能偷换成 head rev-img-2（dig-img-rev2）
      assert.equal(exactEv.identityReferencePath, blobs.filePath("dig-img-rev1"));

      // 4) uploads_json 多张图片附件歧义保护：不得把全部附件当本人，必须保守阻断 SPEAKER_IDENTITY_AMBIGUOUS！
      db.prepare("UPDATE messages SET uploads_json = ? WHERE id = 'msg-exact'").run(
        JSON.stringify([
          { source: { artifactId: "art-rev-test", revisionId: "rev-img-2" }, blobId: "b-img-rev2", mimeType: "image/jpeg", facts: { fileName: "other.jpg", sizeBytes: 100 } },
        ]),
      );
      const ambigEv = resolveAuthorizedSpeakerEvidence({
        db,
        blobs,
        run: { owner_id: "u1", conversation_id: "c-spk", work_id: "w-spk" },
        auth: exactAuth,
        candidateSlots: [{ slot: 0, blobId: "b-a", digest: "dig-a", filePath: "/tmp/a.mp4" }],
      });
      assert.equal(ambigEv.constraintMode, "unverified_blocked");
      assert.equal(ambigEv.blockedReasonCode, "SPEAKER_IDENTITY_AMBIGUOUS");
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("finishing_qc 回执持久化合并保留告警与紧凑分段审查摘要，不落盘路径与大数组", () => {
    const base = JSON.stringify({
      kind: "finishing_qc",
      ok: true,
      checkedAt: "2026-12-20T00:00:00Z",
      warnings: ["旧提示"],
      facts: { width: 1280, height: 720 },
    });
    const enriched = enrichFinishingQcReceiptJson(base, ["第 1 段真口型：遮挡回退"], {
      authorized: true,
      authMode: "turn",
      sourceMessageCount: 1,
      identityConstraint: "reference_image",
      segments: [
        {
          segmentIndex: 0,
          status: "partial_fallback",
          startMs: 0,
          endMs: 2000,
          activeFrames: 40,
          protectedFrames: 8,
          occludedFrames: 8,
          meanSeamL1: 11.2,
          mouthRoi: { x: 520, y: 310, width: 180, height: 110 },
        },
        {
          segmentIndex: 1,
          status: "applied",
          startMs: 2000,
          endMs: 4000,
          activeFrames: 48,
          protectedFrames: 0,
          // 越界坏框不得落盘
          mouthRoi: { x: 1200, y: 310, width: 120, height: 110 },
        },
        {
          segmentIndex: 2,
          status: "applied",
          startMs: 4000,
          endMs: 6000,
          activeFrames: 48,
          protectedFrames: 0,
          // 负坐标/零宽坏框不得落盘
          mouthRoi: { x: -4, y: 100, width: 0, height: 80 },
        },
      ],
    });
    const parsed = parseFinishingQcReceipt(enriched) as (ReturnType<typeof parseFinishingQcReceipt> & {
      lipSync?: {
        authorized?: boolean;
        identityConstraint?: string;
        segments?: Array<{ segmentIndex: number; mouthRoi?: { x: number; y: number; width: number; height: number } }>;
      };
    }) | null;
    assert.ok(parsed);
    assert.deepEqual(parsed.warnings, ["旧提示", "第 1 段真口型：遮挡回退"]);
    assert.equal(parsed.lipSync?.authorized, true);
    assert.equal(parsed.lipSync?.identityConstraint, "reference_image");
    assert.deepEqual(parsed.lipSync?.segments?.[0]?.mouthRoi, { x: 520, y: 310, width: 180, height: 110 });
    assert.equal(parsed.lipSync?.segments?.[1]?.mouthRoi, undefined);
    assert.equal(parsed.lipSync?.segments?.[2]?.mouthRoi, undefined);
    assert.equal(enriched.includes("/tmp/"), false);
  });

  it("prepareLipSyncOverlay 仅在真实成功 overlay 的 parsed.roi 通过 frameWidth/Height 校验时持久化 mouthRoi，坏框不落盘", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-lip-roi-"));
    try {
      const vid = path.join(dir, "clip.mp4");
      const aud = path.join(dir, "nar.wav");
      await run("ffmpeg", [
        "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
        "-f", "lavfi", "-i", "color=c=#334455:s=320x180:r=24:d=1",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", vid,
      ]);
      await run("ffmpeg", [
        "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1",
        "-c:a", "pcm_s16le", aud,
      ]);

      const makeStub = async (name: string, roi: Record<string, unknown>) => {
        const scriptFile = path.join(dir, `${name}.py`);
        await writeFile(
          scriptFile,
          [
            "import json, sys",
            "idx = sys.argv.index('--overlay-out')",
            "open(sys.argv[idx + 1], 'wb').write(b'stub-overlay')",
            `print(json.dumps({"applied": True, "status": "applied", "roi": json.loads(${JSON.stringify(JSON.stringify(roi))}), "frame_stats": {"total": 24, "active": 24}, "qc": {"mean_seam_l1": 6.5}}))`,
          ].join("\n"),
          "utf-8",
        );
        return scriptFile;
      };

      const runWithStub = async (segIdx: number, scriptPath: string) => prepareLipSyncOverlay({
        directive: {
          segmentIndex: segIdx,
          inputSlot: 0,
          corpusFilePath: vid,
          corpusCenterMs: 500,
          startFrame: 0,
          endFrame: 24,
          startMs: 0,
          endMs: 1000,
          activeFrames: 24,
          narrationFilePath: aud,
          narrationSliceStartMs: 0,
          narrationSliceDurationMs: 1000,
          sourceMessageIds: ["m1"],
        },
        ffmpegPath: "ffmpeg",
        videoInputArgs: ["-threads", "1", "-i", vid],
        videoFilterComplex: "[0:v]trim=start_frame=0:end_frame=24,setpts=PTS-STARTPTS[lip_src]",
        frameWidth: 320,
        frameHeight: 180,
        fps: 24,
        attemptDir: dir,
        threads: 1,
        scriptPath,
      });

      // 合法框：落盘 persistedAudit.mouthRoi 且经 enrichFinishingQcReceiptJson 保留
      const validStub = await makeStub("valid-roi", { x: 100, y: 70, width: 80, height: 50 });
      const okRes = await runWithStub(0, validStub);
      assert.equal(okRes.applied, true);
      assert.deepEqual(okRes.persistedAudit.mouthRoi, { x: 100, y: 70, width: 80, height: 50 });

      const receipt = enrichFinishingQcReceiptJson(
        JSON.stringify({ kind: "finishing_qc", ok: true, checkedAt: "2026-12-20T00:00:00Z", warnings: [] }),
        [],
        { authorized: true, authMode: "turn", sourceMessageCount: 1, identityConstraint: "single_slot", segments: [okRes.persistedAudit] },
      );
      const parsedReceipt = JSON.parse(receipt) as { lipSync?: { segments?: Array<{ mouthRoi?: unknown }> } };
      assert.deepEqual(parsedReceipt.lipSync?.segments?.[0]?.mouthRoi, { x: 100, y: 70, width: 80, height: 50 });

      // 越界框 / 零宽框 / 负坐标框：均视为无效，不存入 persistedAudit.mouthRoi
      for (const [idx, badRoi] of [
        { x: 260, y: 70, width: 80, height: 50 },
        { x: 100, y: 70, width: 0, height: 50 },
        { x: -1, y: 70, width: 80, height: 50 },
        { x: 100.5, y: 70, width: 80, height: 50 },
      ].entries()) {
        const badStub = await makeStub(`bad-roi-${idx}`, badRoi);
        const badRes = await runWithStub(idx + 1, badStub);
        assert.equal(badRes.applied, true);
        assert.equal(badRes.persistedAudit.mouthRoi, undefined, `must drop bad roi: ${JSON.stringify(badRoi)}`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("CI 无本机 Python 依赖时安全降级回退原画面并产出明确 QC 告警，不抛未捕获异常", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-lip-nopy-"));
    try {
      const vid = path.join(dir, "clip.mp4");
      const aud = path.join(dir, "nar.wav");
      await run("ffmpeg", [
        "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
        "-f", "lavfi", "-i", "color=c=#334455:s=320x180:r=24:d=1",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", vid,
      ]);
      await run("ffmpeg", [
        "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1",
        "-c:a", "pcm_s16le", aud,
      ]);
      const res = await prepareLipSyncOverlay({
        directive: {
          segmentIndex: 0,
          inputSlot: 0,
          corpusFilePath: vid,
          corpusCenterMs: 500,
          startFrame: 0,
          endFrame: 24,
          startMs: 0,
          endMs: 1000,
          activeFrames: 24,
          narrationFilePath: aud,
          narrationSliceStartMs: 0,
          narrationSliceDurationMs: 1000,
          sourceMessageIds: ["m1"],
        },
        ffmpegPath: "ffmpeg",
        videoInputArgs: ["-threads", "1", "-i", vid],
        videoFilterComplex: "[0:v]trim=start_frame=0:end_frame=24,setpts=PTS-STARTPTS[lip_src]",
        frameWidth: 320,
        frameHeight: 180,
        fps: 24,
        attemptDir: dir,
        threads: 1,
        pythonPath: path.join(dir, "nonexistent-python"),
      });
      assert.equal(res.applied, false);
      assert.equal(res.status, "fallback_original");
      assert.equal(res.overlayFile, null);
      assert.ok(res.warnings.some(w => w.includes("保留原画面")));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("LocalRenderPort 真口型自动锚点接线与保守回退集成", () => {
  it("授权后经自动 timeAnchors 重定时路径安全回退原片并产出 QC 告警，未授权时零干扰", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-lip-render-"));
    const db = openAgentDatabase(dir);
    try {
      const vid = path.join(dir, "clip.mp4");
      const aud = path.join(dir, "nar.wav");
      await run("ffmpeg", [
        "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
        "-f", "lavfi", "-i", "color=c=#334455:s=640x360:r=24:d=2.2",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2.2",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", vid,
      ]);
      await run("ffmpeg", [
        "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
        "-f", "lavfi", "-i", "sine=frequency=520:sample_rate=48000:duration=1.8",
        "-c:a", "pcm_s16le", aud,
      ]);

      const clock = () => "2026-12-20T00:00:00.000Z";
      const blobs = new ProductionBlobs(db, path.join(dir, "blobs"), clock);
      const renderPort = new LocalRenderPort(db, blobs, clock, {
        workRoot: path.join(dir, "work"),
        ffmpegThreads: 1,
      });

      const ownerId = "owner-lip";
      const convId = newAgentId("conv");
      const reqAuthId = newAgentId("req");
      const msgAuthId = newAgentId("msg");
      seedConversationAndRequest(db, {
        ownerId,
        conversationId: convId,
        requestId: reqAuthId,
        messageId: msgAuthId,
        text: "允许用本项目里发言人本人的画面，按新配音修正他的口型，其他部位和其他人保持原样。",
      });
      const vBlob = await blobs.persistFromFileAsync(ownerId, convId, vid, "video/mp4", 2200);
      const aBlob = await blobs.persistFromFileAsync(ownerId, convId, aud, "audio/wav", 1800);

      const params: Extract<RenderParameters, { assembly: "mixed_concat" }> = {
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        assembly: "mixed_concat",
        segments: [{
          kind: "video",
          inputSlot: 0,
          startMs: 0,
          durationMs: 1800,
          originalGain: 0,
          timeAnchors: [
            { sourceMs: 0, targetMs: 0 },
            { sourceMs: 950, targetMs: 900 },
            { sourceMs: 1900, targetMs: 1800 },
          ],
        }],
        segmentIds: ["sec-1"],
        narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
      };

      const makeExecInput = (runId: string, snapshotId: string, operationId: string, attemptId: string): ExecutionInput => ({
        runId,
        snapshotId,
        operationId,
        attemptId,
        requestIdentity: `id-${attemptId}`,
        operation: {
          operationId,
          outputSlot: "final",
          kind: "render",
          model: null,
          priceKind: "bounded",
          quotePerAttempt: { currency: "CNY", amountMinor: 0 },
          inputs: [
            { kind: "blob", blobId: vBlob.id, digest: vBlob.digest },
            { kind: "blob", blobId: aBlob.id, digest: aBlob.digest },
          ],
          parameters: params,
          maxCreateAttempts: 1,
        },
        resolvedInputs: [
          { slot: 0, blobId: vBlob.id, digest: vBlob.digest },
          { slot: 1, blobId: aBlob.id, digest: aBlob.digest },
        ],
      });

      // 1) 已授权但画面无人脸：走完自动 timeAnchors 路径并保守回退原片、附带真口型 QC 告警
      const run1 = newAgentId("run");
      const snap1 = newAgentId("snap");
      const op1 = newAgentId("op");
      const att1 = newAgentId("att");
      seedRenderRunRow(db, { ownerId, conversationId: convId, workId: "w-1", requestId: reqAuthId, runId: run1, snapshotId: snap1, operationId: op1, attemptId: att1 });
      const obs1 = await renderPort.submit(makeExecInput(run1, snap1, op1, att1), issueSubmitPermit(att1, 0));
      assert.equal(obs1.state, "succeeded", `authorized fallback must succeed: ${JSON.stringify(obs1)}`);
      assert.ok(
        obs1.message?.includes("真口型") && obs1.message?.includes("保留原画面"),
        `expected lip fallback QC warning in message, got: ${JSON.stringify(obs1.message)}`,
      );
      // 核对重启后持久化回执仍可读取口型告警与紧凑分段审计记录（不含文件路径、原文本、逐帧大数组）
      const persisted1 = attemptOutput(db, att1);
      const qcReceipt1 = parseFinishingQcReceipt(persisted1?.detail) as
        | (NonNullable<ReturnType<typeof parseFinishingQcReceipt>> & {
            lipSync?: { authorized: boolean; segments: Array<{ segmentIndex: number; status: string; protectedFrames: number; reasonCode?: string }> };
          })
        | null;
      assert.ok(qcReceipt1, "persisted finishing_qc receipt must parse cleanly");
      assert.ok(qcReceipt1.warnings.some(w => w.includes("真口型")), "persisted warnings must survive restart");
      assert.equal(qcReceipt1.lipSync?.authorized, true);
      assert.equal(qcReceipt1.lipSync?.segments.length, 1);
      assert.equal(qcReceipt1.lipSync?.segments[0]?.status, "fallback_original");
      assert.ok((qcReceipt1.lipSync?.segments[0]?.protectedFrames ?? 0) > 0);
      assert.equal(persisted1?.detail?.includes(dir) ?? false, false, "persisted detail must not leak file paths");
      assert.equal(persisted1?.detail?.includes("per_frame_audit") ?? false, false);

      // 2) 未授权请求：完全不触发真口型，也不产生真口型告警
      const reqPlainId = newAgentId("req");
      const msgPlainId = newAgentId("msg");
      seedConversationAndRequest(db, {
        ownerId,
        conversationId: convId,
        requestId: reqPlainId,
        messageId: msgPlainId,
        text: "把这两段视频和旁白直接合成成片。",
      });
      const run2 = newAgentId("run");
      const snap2 = newAgentId("snap");
      const op2 = newAgentId("op");
      const att2 = newAgentId("att");
      seedRenderRunRow(db, { ownerId, conversationId: convId, workId: "w-2", requestId: reqPlainId, runId: run2, snapshotId: snap2, operationId: op2, attemptId: att2 });
      const obs2 = await renderPort.submit(makeExecInput(run2, snap2, op2, att2), issueSubmitPermit(att2, 0));
      assert.equal(obs2.state, "succeeded");
      assert.equal(obs2.message?.includes("真口型") ?? false, false);
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
