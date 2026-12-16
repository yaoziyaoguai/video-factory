import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { BusinessTools } from "../src/server/agent/pi-tools.js";
import {
  saveKeyedServiceSettings,
  saveKeylessServiceSettings,
  savePexelsServiceSettings,
} from "../src/server/agent/free-service-settings.js";
import { StockClient } from "../src/server/agent/stock-providers.js";
import { StockUnavailableError } from "../src/server/agent/stock-http.js";
import { parseStoredQuery, readMaterialBatch } from "../src/server/agent/material-store.js";
import { systemClock } from "../src/server/agent/util.js";
import {
  claimNextRequest,
  emptyReferences,
  insertConversation,
  insertMessage,
  insertQueuedRequest,
  nextSeq,
} from "../src/server/agent/conversation-store.js";

interface TestCtx {
  after: (fn: () => Promise<void> | void) => void;
}

interface StockHarness {
  db: AgentDatabase;
  tools: BusinessTools;
  calls: string[];
  context: (toolCallId: string) => Parameters<BusinessTools["searchMaterials"]>[0];
}

async function createStockHarness(
  t: TestCtx,
  handler: (url: URL, init?: RequestInit) => Response | Promise<Response>,
): Promise<StockHarness> {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-stock-sel-"));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const db = openAgentDatabase(directory);
  t.after(() => { if (db.open) db.close(); });
  insertConversation(db, systemClock(), { id: "conv-stock", ownerId: "local-owner", title: "免费素材路由", createdSeq: 1, piSessionId: "s-stock" });
  insertMessage(db, systemClock(), {
    id: "msg-stock-1",
    conversationId: "conv-stock",
    ownerId: "local-owner",
    requestId: "req-stock",
    role: "user",
    kind: "chat",
    state: "queued",
    text: "帮我找一些免费素材",
    target: null,
    createdSeq: nextSeq(db, "messages", "conv-stock"),
    references: emptyReferences(),
  });
  insertQueuedRequest(db, systemClock(), {
    id: "req-stock",
    conversationId: "conv-stock",
    ownerId: "local-owner",
    commandId: "cmd-stock",
    text: "帮我找一些免费素材",
    target: null,
    skillId: null,
    modelId: null,
    queueSeq: 1,
    messageId: "msg-stock-1",
  });
  const claimed = claimNextRequest(db, systemClock(), "conv-stock")!;
  const calls: string[] = [];
  const stubFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(raw);
    return handler(new URL(raw), init);
  }) as typeof fetch;

  const blobs = new ProductionBlobs(db, directory, systemClock);
  const tools = new BusinessTools(db, systemClock, () => ({}), undefined, blobs, {
    workRoot: path.join(directory, "work"),
    stockFetch: stubFetch,
  });
  const context = (toolCallId: string) => ({
    actorId: "local-owner",
    conversationId: "conv-stock",
    requestId: "req-stock",
    executionEpoch: claimed.epoch,
    target: null,
    toolCallId,
  }) as Parameters<BusinessTools["searchMaterials"]>[0];
  return { db, tools, calls, context };
}

test("Wikimedia Commons HTTP 200 带 cirrussearch-too-busy-error：准确报短暂繁忙并附同类可用候选，绝不报格式不可识别或自动广播", async t => {
  const h = await createStockHarness(t, url => {
    if (url.host === "commons.wikimedia.org") {
      return new Response(JSON.stringify({
        error: {
          code: "cirrussearch-too-busy-error",
          info: "Search is currently too busy. Please try again later.",
          "*": "See https://commons.wikimedia.org/w/api.php for API usage.",
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.host === "images-api.nasa.gov" && url.pathname === "/search") {
      return new Response(JSON.stringify({
        collection: {
          items: [{
            data: [{ nasa_id: "NASA_COFFEE_01", media_type: "video", title: "Orbital Coffee", center: "JSC" }],
            links: [{ render: "image", href: "https://images-assets.nasa.gov/video/NASA_COFFEE_01/thumb.jpg" }],
          }],
        },
      }), { status: 200 });
    }
    if (url.host === "images-api.nasa.gov" && url.pathname.startsWith("/asset/")) {
      return new Response(JSON.stringify({
        collection: {
          items: [{ href: "https://images-assets.nasa.gov/video/NASA_COFFEE_01/NASA_COFFEE_01~orig.mp4" }],
        },
      }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  });

  saveKeylessServiceSettings(h.db, systemClock, "local-owner", "wikimedia", { commandId: "wm-on", expectedRevision: 0, enabled: true });
  saveKeylessServiceSettings(h.db, systemClock, "local-owner", "nasa", { commandId: "nasa-on", expectedRevision: 0, enabled: true });
  saveKeylessServiceSettings(h.db, systemClock, "local-owner", "archive", { commandId: "arc-on", expectedRevision: 0, enabled: true });

  await assert.rejects(
    h.tools.searchMaterials(h.context("c-wm-busy"), { provider: "wikimedia", query: "coffee steam", kind: "video", limit: 3 }),
    (error: { code?: string; message?: string }) => {
      assert.equal(error.code, "TEMPORARILY_UNAVAILABLE");
      assert.match(error.message ?? "", /短暂繁忙/);
      assert.match(error.message ?? "", /cirrussearch-too-busy-error/);
      assert.doesNotMatch(error.message ?? "", /响应格式不可识别/);
      assert.match(error.message ?? "", /NASA \(nasa\)/);
      assert.match(error.message ?? "", /Internet Archive \(archive\)/);
      assert.match(error.message ?? "", /不会自动切换或广播查询/);
      return true;
    },
  );
  // 严禁广播查询或私自切换第三方来源：只发了 1 次请求到 Wikimedia
  assert.equal(h.calls.length, 1);
  assert.equal(new URL(h.calls[0]!).host, "commons.wikimedia.org");

  // Pi 根据提示显式点选 NASA 后成功返回，且完整保留 NASA 署名与许可规则
  const nasaRes = await h.tools.searchMaterials(h.context("c-nasa-pick"), { provider: "nasa", query: "coffee", kind: "video", limit: 3 });
  assert.equal(nasaRes.results.length, 1);
  assert.equal(nasaRes.results[0]!.provider, "nasa");
  assert.equal(nasaRes.results[0]!.creatorName, "NASA / JSC");
  assert.equal(nasaRes.results[0]!.licenseUrl, "https://www.nasa.gov/nasa-brand-center/images-and-media/");
});

test("Wikimedia Commons 其他 MediaWiki API error、空结果 batchcomplete 与真畸形响应区分准确", async () => {
  const makeClient = (payload: unknown) => new StockClient(
    { wikimedia: { enabled: true, apiKey: null } },
    async () => new Response(JSON.stringify(payload), { status: 200 }),
  );

  // 查询语法错误明确说明拒绝查询，不报格式不可识别
  await assert.rejects(
    makeClient({ error: { code: "cirrussearch-query-error", info: "Invalid query syntax" } }).search(
      "wikimedia",
      { query: "bad:[", kind: "image", limit: 3, newCandidateId: () => "c1" },
    ),
    (error: unknown) => error instanceof StockUnavailableError
      && /拒绝了本次查询/.test(error.message)
      && /cirrussearch-query-error/.test(error.message)
      && !/响应格式不可识别/.test(error.message),
  );

  // 正常无命中 batchcomplete 且无 error 仍返回空数组
  const empty = await makeClient({ batchcomplete: true }).search(
    "wikimedia",
    { query: "no-such-file", kind: "image", limit: 3, newCandidateId: () => "c2" },
  );
  assert.deepEqual(empty, []);

  // 真正的畸形结构仍报响应格式不可识别
  await assert.rejects(
    makeClient({ unexpected: true }).search(
      "wikimedia",
      { query: "x", kind: "image", limit: 3, newCandidateId: () => "c3" },
    ),
    (error: unknown) => error instanceof StockUnavailableError && /Wikimedia 响应格式不可识别/.test(error.message),
  );
});

test("未指定 provider 且 Pexels 未配置/无凭据时：优先已启用可用的同类来源（单源、不广播），并保留署名规则", async t => {
  const h = await createStockHarness(t, url => {
    if (url.host === "commons.wikimedia.org") {
      return new Response(JSON.stringify({
        query: {
          pages: [
            {
              pageid: 1001,
              title: "File:Bad License.jpg",
              imageinfo: [{
                mime: "image/jpeg", width: 1200, height: 800, size: 50000,
                url: "https://upload.wikimedia.org/wikipedia/commons/bad.jpg",
                descriptionurl: "https://commons.wikimedia.org/wiki/File:Bad_License.jpg",
                thumburl: "https://upload.wikimedia.org/wikipedia/commons/thumb/bad.jpg",
                extmetadata: {
                  Artist: { value: "Someone" },
                  LicenseShortName: { value: "CC BY 4.0" },
                  LicenseUrl: { value: "https://creativecommons.org/licenses/by/4.0/" },
                  Categories: { value: "License review needed" },
                },
              }],
            },
            {
              pageid: 1002,
              title: "File:Pour Over Coffee.jpg",
              imageinfo: [{
                mime: "image/jpeg", width: 1600, height: 1066, size: 120000,
                url: "https://upload.wikimedia.org/wikipedia/commons/coffee.jpg",
                descriptionurl: "https://commons.wikimedia.org/wiki/File:Pour_Over_Coffee.jpg",
                thumburl: "https://upload.wikimedia.org/wikipedia/commons/thumb/coffee.jpg",
                extmetadata: {
                  Artist: { value: "<a>Barista Jane</a>" },
                  LicenseShortName: { value: "CC BY 4.0" },
                  LicenseUrl: { value: "https://creativecommons.org/licenses/by/4.0/" },
                },
              }],
            },
          ],
        },
      }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  });

  // Pexels 未启用；启用了 Wikimedia 与 NASA
  saveKeylessServiceSettings(h.db, systemClock, "local-owner", "wikimedia", { commandId: "w-on", expectedRevision: 0, enabled: true });
  saveKeylessServiceSettings(h.db, systemClock, "local-owner", "nasa", { commandId: "n-on", expectedRevision: 0, enabled: true });

  const result = await h.tools.searchMaterials(h.context("c-default-img"), { query: "pour over coffee", kind: "image", limit: 5 });
  assert.equal(h.calls.length, 1, "只向优先选定的单一可用来源发一次请求，严禁广播");
  assert.equal(new URL(h.calls[0]!).host, "commons.wikimedia.org");
  assert.equal(result.results.length, 1, "保留许可复核过滤规则（Bad License 被剔除）");
  assert.equal(result.results[0]!.provider, "wikimedia");
  assert.equal(result.results[0]!.creatorName, "Barista Jane");
  assert.equal(result.results[0]!.licenseUrl, "https://creativecommons.org/licenses/by/4.0/");
  const stored = readMaterialBatch(h.db, "local-owner", result.batchId);
  assert.equal(stored?.query.provider, "wikimedia", "批次记录准确落盘实际选中的 provider");
});

test("StockClient 在 Pexels 启用但无 API Key 时跳过无凭据来源，直接优先已启用可用的同类免凭据来源", () => {
  const client = new StockClient({
    pexels: { enabled: true, apiKey: null },
    nasa: { enabled: true, apiKey: null },
  });
  const picked = client.resolveSearchProvider(undefined, "video");
  assert.deepEqual(picked, { ok: true, provider: "nasa" });

  // 当没有任何可用同类来源时，给出精确的缺凭据原因
  const onlyMissingKey = new StockClient({ pexels: { enabled: true, apiKey: null } });
  const failed = onlyMissingKey.resolveSearchProvider(undefined, "video");
  assert.equal(failed.ok, false);
  if (!failed.ok) {
    assert.match(failed.reason, /Pexels \(pexels\) 已启用但未配置 API Key/);
  }
});

test("显式指定不可用或不支持类型的 provider 时：绝不私自换源，准确报原因并列出可用同类候选", async t => {
  const h = await createStockHarness(t, () => new Response("{}", { status: 200 }));
  saveKeylessServiceSettings(h.db, systemClock, "local-owner", "wikimedia", { commandId: "w-on", expectedRevision: 0, enabled: true });
  saveKeylessServiceSettings(h.db, systemClock, "local-owner", "nasa", { commandId: "n-on", expectedRevision: 0, enabled: true });
  saveKeyedServiceSettings(h.db, systemClock, "local-owner", "coverr", { commandId: "cv-on", expectedRevision: 0, enabled: true, apiKey: "cov-key" });

  // 显式指定未启用的 pexels -> 绝不自动改查 wikimedia/nasa，零外部请求，返回可用同类候选
  await assert.rejects(
    h.tools.searchMaterials(h.context("c-exp-pexels"), { provider: "pexels", query: "city", kind: "video", limit: 3 }),
    (error: { code?: string; message?: string }) => {
      assert.equal(error.code, "CAPABILITY_UNAVAILABLE");
      assert.match(error.message ?? "", /Pexels 素材服务未启用/);
      assert.match(error.message ?? "", /Coverr \(coverr\)/);
      assert.match(error.message ?? "", /Wikimedia Commons \(wikimedia\)/);
      assert.match(error.message ?? "", /NASA \(nasa\)/);
      return true;
    },
  );
  assert.equal(h.calls.length, 0);

  // 显式指定仅支持视频的 coverr 去搜图片 -> INVALID_INPUT 且附已启用的图片候选
  await assert.rejects(
    h.tools.searchMaterials(h.context("c-exp-coverr"), { provider: "coverr", query: "city", kind: "image", limit: 3 }),
    (error: { code?: string; message?: string }) => {
      assert.equal(error.code, "INVALID_INPUT");
      assert.match(error.message ?? "", /Coverr 只提供视频素材/);
      assert.match(error.message ?? "", /Wikimedia Commons \(wikimedia\)/);
      assert.match(error.message ?? "", /NASA \(nasa\)/);
      return true;
    },
  );
  assert.equal(h.calls.length, 0);
});

test("Pexels 已启用且已配凭据时未指定 provider 仍优先 Pexels；全部停用时返回 CAPABILITY_UNAVAILABLE 且零外呼；历史 parseStoredQuery 保持不变", async t => {
  const h = await createStockHarness(t, url => {
    if (url.host === "api.pexels.com") {
      return new Response(JSON.stringify({
        photos: [{
          id: 777, width: 1200, height: 800, url: "https://www.pexels.com/photo/777/",
          alt: "Coffee", photographer: "Alex", photographer_url: "https://www.pexels.com/@alex/",
          src: { original: "https://images.pexels.com/photos/777/o.jpg" },
        }],
      }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  });

  // 全部未启用：未指定 provider -> CAPABILITY_UNAVAILABLE，零外呼
  await assert.rejects(
    h.tools.searchMaterials(h.context("c-none"), { query: "coffee", kind: "image", limit: 3 }),
    (error: { code?: string; message?: string }) => error.code === "CAPABILITY_UNAVAILABLE" && /没有已启用的图片素材来源/.test(error.message ?? ""),
  );
  assert.equal(h.calls.length, 0);

  // 同时启用 Pexels（带 Key）与 Wikimedia：未指定 provider 仍按高优先级选 Pexels（单源不广播）
  savePexelsServiceSettings(h.db, systemClock, "local-owner", { commandId: "px-on", expectedRevision: 0, enabled: true, apiKey: "px-key" });
  saveKeylessServiceSettings(h.db, systemClock, "local-owner", "wikimedia", { commandId: "wm-on", expectedRevision: 0, enabled: true });

  const res = await h.tools.searchMaterials(h.context("c-pexels-first"), { query: "coffee", kind: "image", limit: 3 });
  assert.equal(h.calls.length, 1);
  assert.equal(new URL(h.calls[0]!).host, "api.pexels.com");
  assert.equal(res.results[0]!.provider, "pexels");

  // 历史批次缺少 provider 字段仍由 parseStoredQuery 按 pexels 读取
  assert.deepEqual(parseStoredQuery(JSON.stringify({ kind: "image", query: "old", limit: 3 })), {
    provider: "pexels",
    kind: "image",
    query: "old",
    limit: 3,
  });
});
