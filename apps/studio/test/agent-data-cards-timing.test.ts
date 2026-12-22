import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type {
  InputRef,
  TimedDataCard,
  ToolRenderProject,
} from "../src/shared/agent/generated/contracts.js";
import { applyPrepareProposal, MIXED_CATALOG_KEY, type RenderFileProbe } from "../src/server/agent/artifact-store.js";
import { nextQueueSeq, nextSeq } from "../src/server/agent/conversation-store.js";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { resolveDataCardLayout, validateDataCardsTiming } from "../src/server/agent/finishing-cards.js";
import { EventHub } from "../src/server/agent/event-log.js";
import { mixedRenderCatalogEntry } from "../src/server/agent/media-config.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { ProductionService } from "../src/server/agent/production-service.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";

const ownerId = "owner-datacards-timing";
const nowIso = "2026-12-22T03:00:00.000Z";
const clock = () => nowIso;

interface CardFixture {
  dir: string;
  db: AgentDatabase;
  blobs: ProductionBlobs;
  production: ProductionService;
  conversationId: string;
  workId: string;
  request: { requestId: string; messageId: string };
  clipRef: Extract<InputRef, { kind: "artifact_revision" }>;
  blobId: string;
  probes: Map<string, RenderFileProbe>;
}

async function setupCardFixture(t: TestContext, prefix: string): Promise<CardFixture> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  const db = openAgentDatabase(path.join(dir, "data"));
  const blobs = new ProductionBlobs(db, path.join(dir, "blobs"), clock);
  const hub = new EventHub();
  const production = new ProductionService(
    db,
    clock,
    hub,
    () => ({ [MIXED_CATALOG_KEY]: mixedRenderCatalogEntry() }),
    blobs,
  );
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const conversationId = newAgentId("conv");
  db.prepare(
    `INSERT INTO conversations(id,owner_id,title,revision,created_seq,epoch,pi_session_id,created_at,updated_at)
     VALUES(?,?,?,1,1,0,?,?,?)`,
  ).run(conversationId, ownerId, "数据字卡时序校验回归", `pi-${conversationId}`, nowIso, nowIso);
  const seeded = seedConfirmedWork(db, nowIso, { ownerId, conversationId });

  const msgId = newAgentId("msg");
  const reqId = newAgentId("req");
  db.prepare(
    `INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,references_json,created_seq,created_at,updated_at)
     VALUES(?,?,?,?, 'user','chat','running', ?, ?, ?, ?, ?)`,
  ).run(
    msgId,
    conversationId,
    ownerId,
    reqId,
    "按指定时间线混剪成片并叠加数据字卡。",
    JSON.stringify({ artifacts: [], proposalIds: [], runIds: [], materialBatchIds: [] }),
    nextSeq(db, "messages", conversationId),
    nowIso,
    nowIso,
  );
  db.prepare(
    `INSERT INTO requests(id,conversation_id,owner_id,command_id,message_id,text,mode,state,queue_seq,execution_epoch,created_at,updated_at)
     VALUES(?,?,?,?,?,?,'new','running',?,1,?,?)`,
  ).run(reqId, conversationId, ownerId, "cmd-dc-1", msgId, "按指定时间线混剪成片并叠加数据字卡。", nextQueueSeq(db, conversationId), nowIso, nowIso);

  const blob = blobs.persist(ownerId, conversationId, Buffer.from("synthetic-mp4-placeholder"), "video/mp4", 65_000);
  const content = {
    format: "media",
    blobId: blob.id,
    mimeType: "video/mp4",
    durationMs: 65_000,
  };
  const artifactId = newAgentId("art");
  const revisionId = newAgentId("rev");
  const revDigest = digestOf(content);
  db.prepare(
    `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
     VALUES(?,?,?,?, 'video', ?, ?, 1, ?, ?, ?)`,
  ).run(artifactId, conversationId, ownerId, "长空镜底片", seeded.workId, revisionId, nextSeq(db, "artifacts", conversationId), nowIso, nowIso);
  db.prepare(
    `INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,created_at)
     VALUES(?,?,1,NULL,?,?,?)`,
  ).run(revisionId, artifactId, revDigest, canonicalJson(content), nowIso);

  const probes = new Map<string, RenderFileProbe>([[
    blob.id,
    {
      ok: true,
      kind: "video",
      width: 1920,
      height: 1080,
      durationMs: 65_000,
      videoDurationMs: 65_000,
      hasAudio: false,
      mimeType: "video/mp4",
    },
  ]]);

  return {
    dir,
    db,
    blobs,
    production,
    conversationId,
    workId: seeded.workId,
    request: { requestId: reqId, messageId: msgId },
    clipRef: { kind: "artifact_revision", artifactId, revisionId, digest: revDigest },
    blobId: blob.id,
    probes,
  };
}

/** 构造 17 段合计 59856 ms 的 mixed_concat 渲染请求（复现线上 17 段场景）。 */
function make17SegmentMixedIntent(
  fx: CardFixture,
  dataCards: [TimedDataCard, ...TimedDataCard[]],
  options: { fps?: 24 | 25 | 30 | 60 } = {},
): ToolRenderProject {
  // 16 × 3520 + 3536 = 56320 + 3536 = 59856 ms
  const durations = [...Array.from({ length: 16 }, () => 3520), 3536];
  const segments = durations.map((durationMs, idx) => ({
    kind: "video" as const,
    inputSlot: 0,
    startMs: idx * 3520,
    durationMs,
    originalGain: 0,
  }));
  const segmentIds = durations.map((_, idx) => `seg-${idx + 1}`);
  return {
    workId: fx.workId,
    title: "17段混剪字卡测试",
    scope: "复现17段数据字卡冻结前校验",
    purpose: "draft",
    inputSources: [fx.clipRef],
    reviewInputs: [],
    operations: [{
      operationId: "render-17",
      outputSlot: "video",
      inputs: [fx.clipRef],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        ...(options.fps !== undefined ? { fps: options.fps } : {}),
        segmentIds: segmentIds as [string, ...string[]],
        segments: segments as Extract<ToolRenderProject["operations"][number]["parameters"], { assembly: "mixed_concat" }>["segments"],
        dataCards,
      },
      target: finalVideoTarget("17段混剪成片"),
    }],
  };
}

test("1. validateDataCardsTiming 准确拆分逆序、零长、过短与真实越界提示，不误报越过总时长且不改动输入", () => {
  const durationMs = 59_856;

  // 1a) 复现线上逆序：34400 -> 34200，绝不能误报“超出成片总时长 59856 ms”
  const reversedCards: TimedDataCard[] = [
    { id: "card-rev-12", startMs: 34_400, endMs: 34_200, label: "核心指标", value: "98%" },
  ];
  const snapshotBefore = structuredClone(reversedCards);
  assert.throws(
    () => validateDataCardsTiming(reversedCards, { durationMs, fps: 24 }),
    (err: { code?: string; message?: string }) => {
      assert.equal(err.code, "INVALID_INPUT");
      const msg = err.message ?? "";
      assert.match(msg, /card-rev-12/, "必须包含字卡 ID");
      assert.match(msg, /34400–34200 ms/, "必须包含字卡原始时间区间");
      assert.match(msg, /逆序|结束时间必须大于开始时间/, "必须明确指出时间逆序");
      assert.doesNotMatch(msg, /超出成片总时长/, "逆序绝不能误报超出成片总时长");
      return true;
    },
  );
  assert.deepEqual(reversedCards, snapshotBefore, "校验失败时不得对调、猜测或删除字卡");

  // 1b) 起止相同（零长）：34400 -> 34400，不误报超出总时长
  assert.throws(
    () => validateDataCardsTiming(
      [{ id: "card-zero", startMs: 34_400, endMs: 34_400, label: "零长", value: "0" }],
      { durationMs, fps: 24 },
    ),
    (err: { code?: string; message?: string }) => {
      assert.equal(err.code, "INVALID_INPUT");
      const msg = err.message ?? "";
      assert.match(msg, /card-zero/);
      assert.match(msg, /34400–34400 ms/);
      assert.match(msg, /0 ms|结束时间必须大于开始时间/);
      assert.doesNotMatch(msg, /超出成片总时长/);
      return true;
    },
  );

  // 1c) 过短（不足一帧）：24fps 下 41ms < 42ms，30fps 下 33ms < 34ms，60fps 下 16ms < 17ms
  for (const [fps, spanMs, minMs] of [[24, 41, 42], [30, 33, 34], [60, 16, 17]] as const) {
    assert.throws(
      () => validateDataCardsTiming(
        [{ id: `card-short-${fps}`, startMs: 10_000, endMs: 10_000 + spanMs, label: "短卡", value: "1" }],
        { durationMs, fps },
      ),
      (err: { code?: string; message?: string }) => {
        assert.equal(err.code, "INVALID_INPUT");
        const msg = err.message ?? "";
        assert.match(msg, new RegExp(`card-short-${fps}`));
        assert.match(msg, new RegExp(`10000–${10_000 + spanMs} ms`));
        assert.match(msg, /不足一帧/);
        assert.match(msg, new RegExp(`${minMs} ms`));
        assert.doesNotMatch(msg, /超出成片总时长/);
        return true;
      },
    );
  }

  // 1d) 真实越界：endMs > durationMs 与负起点
  assert.throws(
    () => validateDataCardsTiming(
      [{ id: "card-oob", startMs: 58_000, endMs: 59_857, label: "越界", value: "1" }],
      { durationMs, fps: 24 },
    ),
    (err: { code?: string; message?: string }) => {
      assert.equal(err.code, "INVALID_INPUT");
      const msg = err.message ?? "";
      assert.match(msg, /card-oob/);
      assert.match(msg, /58000–59857 ms/);
      assert.match(msg, /超出成片总时长 59856 ms/);
      return true;
    },
  );
  assert.throws(
    () => validateDataCardsTiming(
      [{ id: "card-neg", startMs: -1, endMs: 1_000, label: "负起点", value: "1" }],
      { durationMs, fps: 24 },
    ),
    (err: { code?: string; message?: string }) => {
      assert.equal(err.code, "INVALID_INPUT");
      const msg = err.message ?? "";
      assert.match(msg, /card-neg/);
      assert.match(msg, /-1–1000 ms/);
      assert.match(msg, /不能小于 0 ms/);
      return true;
    },
  );

  // 1e) 合法邻界：全长 [0, 59856]、相邻贴合 [0, 34200]+[34200, 59856]、各 fps 恰好 1 帧边界与尾端贴齐
  assert.doesNotThrow(() => validateDataCardsTiming(
    [
      { id: "full-span", startMs: 0, endMs: durationMs, label: "全程", value: "100%" },
    ],
    { durationMs, fps: 24 },
  ));
  assert.doesNotThrow(() => validateDataCardsTiming(
    [
      { id: "adj-left", startMs: 0, endMs: 34_200, label: "前半", value: "1" },
      { id: "adj-right", startMs: 34_200, endMs: durationMs, label: "后半", value: "2" },
    ],
    { durationMs, fps: 24 },
  ));
  for (const [fps, minMs] of [[24, 42], [25, 40], [30, 34], [60, 17]] as const) {
    assert.doesNotThrow(() => validateDataCardsTiming(
      [
        { id: `edge-start-${fps}`, startMs: 0, endMs: minMs, label: "首帧", value: "A" },
        { id: `edge-end-${fps}`, startMs: durationMs - minMs, endMs: durationMs, label: "末帧", value: "B" },
      ],
      { durationMs, fps },
    ));
  }

  // 执行端 resolveDataCardLayout 保留校验：同样拒绝逆序且放行同槽相邻贴合字卡
  assert.throws(
    () => resolveDataCardLayout(reversedCards, 1920, 1080, durationMs, 24),
    (err: { code?: string; message?: string }) =>
      err.code === "INVALID_INPUT" && /card-rev-12/.test(err.message ?? "") && /逆序/.test(err.message ?? ""),
  );
  const placedAdj = resolveDataCardLayout(
    [
      { id: "adj-1", startMs: 0, endMs: 34_200, label: "段一", value: "1", placement: "top_left" },
      { id: "adj-2", startMs: 34_200, endMs: durationMs, label: "段二", value: "2", placement: "top_left" },
    ],
    1920,
    1080,
    durationMs,
    24,
  );
  assert.equal(placedAdj.length, 2, "同位置首尾相邻贴合字卡应合法通过执行端布局");
});

test("2. 冻结生产单前（admitLocalRender / applyPrepareProposal）按真实最终时长和 fps 提前拒绝异常字卡且不落库，放行合法邻界", async (t: TestContext) => {
  const fx = await setupCardFixture(t, "frame-datacards-admit-");
  const countFrozenRows = () => ({
    runs: (fx.db.prepare("SELECT COUNT(*) AS n FROM production_runs").get() as { n: number }).n,
    snapshots: (fx.db.prepare("SELECT COUNT(*) AS n FROM production_snapshots").get() as { n: number }).n,
    ops: (fx.db.prepare("SELECT COUNT(*) AS n FROM production_operations").get() as { n: number }).n,
  });

  // 2a) 17 段 59856ms 含逆序字卡（34400 -> 34200）：冻结前必须直接抛 INVALID_INPUT，零行落库
  const reversedIntent = make17SegmentMixedIntent(fx, [
    { id: "card-ok-1", startMs: 1_000, endMs: 5_000, label: "开场", value: "17段" },
    { id: "card-bad-rev", startMs: 34_400, endMs: 34_200, label: "逆序卡", value: "59.8s" },
  ]);
  assert.throws(
    () => fx.production.admitLocalRender(ownerId, fx.conversationId, fx.request, reversedIntent, fx.probes),
    (err: { code?: string; message?: string }) => {
      assert.equal(err.code, "INVALID_INPUT");
      const msg = err.message ?? "";
      assert.match(msg, /card-bad-rev/);
      assert.match(msg, /34400–34200 ms/);
      assert.match(msg, /逆序|结束时间必须大于开始时间/);
      assert.doesNotMatch(msg, /超出成片总时长/);
      return true;
    },
  );
  assert.deepEqual(countFrozenRows(), { runs: 0, snapshots: 0, ops: 0 }, "逆序字卡绝不能冻结入生产单");

  // 2b) 过短（未显式传 fps 时按 resolveRenderCanvas 默认 24fps 冻结 -> 41ms 不足一帧提前拒绝；改传 30fps 则 41ms 放行、33ms 拒绝）
  const shortAtDefault24 = make17SegmentMixedIntent(fx, [
    { id: "card-short-default", startMs: 10_000, endMs: 10_041, label: "短一帧", value: "41ms" },
  ]);
  assert.throws(
    () => fx.production.admitLocalRender(ownerId, fx.conversationId, fx.request, shortAtDefault24, fx.probes),
    (err: { code?: string; message?: string }) =>
      err.code === "INVALID_INPUT" && /card-short-default/.test(err.message ?? "") && /不足一帧/.test(err.message ?? "") && /24 fps/.test(err.message ?? ""),
  );
  assert.deepEqual(countFrozenRows(), { runs: 0, snapshots: 0, ops: 0 });

  const shortAt30 = make17SegmentMixedIntent(
    fx,
    [{ id: "card-short-30", startMs: 10_000, endMs: 10_033, label: "短30fps", value: "33ms" }],
    { fps: 30 },
  );
  assert.throws(
    () => fx.production.admitLocalRender(ownerId, fx.conversationId, fx.request, shortAt30, fx.probes),
    (err: { code?: string; message?: string }) =>
      err.code === "INVALID_INPUT" && /card-short-30/.test(err.message ?? "") && /30 fps/.test(err.message ?? ""),
  );
  assert.deepEqual(countFrozenRows(), { runs: 0, snapshots: 0, ops: 0 });

  // 2c) 真实越界（endMs = 59857 > 59856）：冻结前精准报越界且零行落库
  const oobIntent = make17SegmentMixedIntent(fx, [
    { id: "card-oob-end", startMs: 58_000, endMs: 59_857, label: "尾越界", value: "+1ms" },
  ]);
  assert.throws(
    () => fx.production.admitLocalRender(ownerId, fx.conversationId, fx.request, oobIntent, fx.probes),
    (err: { code?: string; message?: string }) =>
      err.code === "INVALID_INPUT" && /card-oob-end/.test(err.message ?? "") && /58000–59857 ms/.test(err.message ?? "") && /59856 ms/.test(err.message ?? ""),
  );
  assert.deepEqual(countFrozenRows(), { runs: 0, snapshots: 0, ops: 0 });

  // 2d) 提案准备路径（applyPrepareProposal）同样在冻结提案前拦截异常字卡
  const paidCatalog = {
    [MIXED_CATALOG_KEY]: mixedRenderCatalogEntry(),
    "video:mock:t2v": {
      binding: { providerId: "mock", modelId: "t2v", connectionId: "c1", configurationRevisionId: "r1" },
      quoteMinor: 100,
      priceKind: "bounded" as const,
      maxCreateAttempts: 1,
      outputDurationBoundMs: 65_000,
    },
  };
  assert.throws(
    () => applyPrepareProposal(
      fx.db,
      nowIso,
      { ownerId, conversationId: fx.conversationId },
      {
        workId: fx.workId,
        title: "含异常字卡提案",
        scope: "测试提案冻结前拦截",
        purpose: "draft",
        maxSpend: { amountMinor: 500, currency: "CNY" },
        inputSources: [fx.clipRef],
        reviewInputs: [],
        operations: [
          {
            operationId: "render-17",
            outputSlot: "video",
            kind: "render",
            model: null,
            maxCreateAttempts: 1,
            inputs: [fx.clipRef],
            parameters: {
              assembly: "mixed_concat",
              format: "mp4",
              fps: 24,
              segmentIds: ["s1", "s2"],
              segments: [
                { kind: "video", inputSlot: 0, startMs: 0, durationMs: 30_000, originalGain: 0 },
                { kind: "video", inputSlot: 0, startMs: 30_000, durationMs: 29_856, originalGain: 0 },
              ],
              dataCards: [{ id: "prop-rev", startMs: 34_400, endMs: 34_200, label: "提案逆序", value: "1" }],
            },
          },
        ],
        finalOutput: { operationId: "render-17", outputSlot: "video" },
        outputTarget: finalVideoTarget("提案成片"),
      },
      paidCatalog,
      fx.request,
      fx.probes,
    ),
    (err: { code?: string; message?: string }) =>
      err.code === "INVALID_INPUT" && /prop-rev/.test(err.message ?? "") && /逆序/.test(err.message ?? ""),
  );
  const propCount = (fx.db.prepare("SELECT COUNT(*) AS n FROM proposals").get() as { n: number }).n;
  assert.equal(propCount, 0, "提案冻结前拦截时不得写入 proposals");

  // 2e) 合法邻界：30fps 下 34ms 首帧、相邻贴合与 59856ms 尾端贴齐 -> 正常受理冻结且保留全部原字卡不变
  const validCards: [TimedDataCard, ...TimedDataCard[]] = [
    { id: "card-head-34ms", startMs: 0, endMs: 34, label: "首帧", value: "1" },
    { id: "card-mid-a", startMs: 34, endMs: 34_200, label: "前半", value: "2" },
    { id: "card-mid-b", startMs: 34_200, endMs: 59_822, label: "后半", value: "3" },
    { id: "card-tail-34ms", startMs: 59_822, endMs: 59_856, label: "末帧", value: "4" },
  ];
  const validIntent = make17SegmentMixedIntent(fx, validCards, { fps: 30 });
  const receipt = fx.production.admitLocalRender(ownerId, fx.conversationId, fx.request, validIntent, fx.probes);
  assert.equal(receipt.run.state, "queued");
  const opRow = fx.db.prepare("SELECT spec_json FROM production_operations WHERE run_id = ?").get(receipt.run.id) as { spec_json: string };
  const frozenOp = JSON.parse(opRow.spec_json) as { parameters: { dataCards?: TimedDataCard[] } };
  assert.deepEqual(frozenOp.parameters.dataCards, validCards, "合法字卡冻结后必须原样保留，不做改写或删除");
});
