import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import Fastify from "fastify";
import { agentRoutes } from "../src/server/agent/routes.js";
import { applyPrepareProposal, insertRevision, getArtifactRow } from "../src/server/agent/artifact-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { readArkVideoCurrent } from "../src/server/agent/ark-video-settings.js";
import { additionalMediaCatalog, readAdditionalMediaCurrent } from "../src/server/agent/additional-media-settings.js";
import {
  connectedTextModels,
  readProviderConnections,
} from "../src/server/agent/provider-connections.js";
import { defaultTextBindingOf, readTextModelView } from "../src/server/agent/text-model-settings.js";
import { readActiveTextPool } from "../src/server/agent/text-failover.js";
import { DEFAULT_ARK_VIDEO_PROFILE } from "../src/server/agent/media-config.js";
import { defaultSkillsRoot } from "../src/server/agent/offline.js";
import { newAgentId } from "../src/server/agent/util.js";
import type { ConnectionModel, ProductionIntent, ProviderConnection } from "../src/shared/agent/generated/contracts.js";

const ORIGIN = "http://studio.local";
const ADMIN_OWNER = "owner-admin";
const CREATOR_OWNER = "owner-creator";
const BASE_TIME = "2026-12-23T08:00:00.000Z";

let dir: string;
let runtime: AgentRuntime;
let tick = 0;
const clock = () => {
  tick += 1000;
  return new Date(Date.parse(BASE_TIME) + tick).toISOString();
};

const textModel = (id: string, modelId: string, isDefault = false): ConnectionModel => ({
  id,
  kind: "text",
  name: id,
  modelId,
  features: ["工具调用"],
  contextWindowTokens: 128_000,
  maxOutputTokens: 8_192,
  enabled: true,
  isDefault,
});

const mediaModel = (id: string, kind: "image" | "speech" | "video", modelId: string, isDefault = false): ConnectionModel => ({
  id,
  kind,
  name: id,
  modelId,
  features: [],
  contextWindowTokens: null,
  maxOutputTokens: null,
  enabled: true,
  isDefault,
});

beforeEach(async () => {
  tick = 0;
  dir = mkdtempSync(path.join(tmpdir(), "frame-remove-conn-"));
  runtime = await createAgentRuntime({
    dataDir: dir,
    skillsRoot: defaultSkillsRoot,
    providerConnections: true,
    importedSettings: [],
    host: {},
    models: [],
    defaultModelId: "unconfigured",
    clock,
  });
});

afterEach(async () => {
  await runtime.close();
  rmSync(dir, { recursive: true, force: true });
});

function saveConn(connection: ProviderConnection, ownerId = ADMIN_OWNER) {
  return runtime.service.saveProviderConnection(ownerId, {
    commandId: newAgentId("cmd"),
    expectedRevision: runtime.service.readProviderConnections().revision,
    connection,
  });
}

test("1. 物理移除含多型号与封存凭据的连接：provider_connections 与全部投影 0 残留，不静默升格其他付费默认，未受理提案转 stale，历史版本/作品/产物完整保留", () => {
  const db = runtime.database;

  // 连接 A：主力默认文本 + 默认图片 + 默认配音（含封存 Key）
  const connA: ProviderConnection = {
    id: "conn-openai-primary",
    name: "OpenAI 主力连接",
    protocol: "openai",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-synthetic-openai-secret-a",
    credentialConfigured: true,
    enabled: true,
    models: [
      textModel("m-oa-text", "gpt-6.1-sol", true),
      mediaModel("m-oa-image", "image", "gpt-image-2.5-flare", true),
      mediaModel("m-oa-speech", "speech", "gpt-realtime-2.1-mini", true),
    ],
  };
  // 连接 B：备选文本（非默认）+ 火山视频默认
  const connB: ProviderConnection = {
    id: "conn-backup-text",
    name: "备选文本网关",
    protocol: "openai-chat-completions",
    baseUrl: "https://gateway-b.example.test/v1",
    apiKey: "sk-synthetic-gateway-b",
    credentialConfigured: true,
    enabled: true,
    models: [textModel("m-gw-text", "deepseek-chat", false)],
  };
  const connArk: ProviderConnection = {
    id: "conn-ark-media",
    name: "火山视频通道",
    protocol: "ark",
    baseUrl: DEFAULT_ARK_VIDEO_PROFILE.baseUrl,
    apiKey: "sk-synthetic-ark-secret",
    credentialConfigured: true,
    enabled: true,
    models: [mediaModel("m-ark-vid", "video", DEFAULT_ARK_VIDEO_PROFILE.modelId, true)],
  };

  saveConn(connA);
  saveConn(connB);
  saveConn(connArk);

  // 确认历史不可变版本已生成，且写入真实作品/产物与一条引用 OpenAI 图片的未受理 ready 提案
  const textVersionsBefore = db.prepare("SELECT COUNT(*) FROM text_model_versions").pluck().get() as number;
  const mediaVersionsBefore = db.prepare("SELECT COUNT(*) FROM additional_media_versions").pluck().get() as number;
  assert.ok(textVersionsBefore >= 2);
  assert.ok(mediaVersionsBefore >= 2);

  const conv = runtime.service.createConversation(ADMIN_OWNER, { commandId: newAgentId("cmd"), title: "历史资产保留" }).conversation;
  const work = createWork(db, clock(), { ownerId: ADMIN_OWNER, conversationId: conv.id }, "测试作品");
  const artId = newAgentId("art");
  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
  ).run(artId, conv.id, ADMIN_OWNER, "提示词稿", "prompt", work.id, nextSeq(db, "artifacts", conv.id), clock(), clock());
  const rev = insertRevision(db, clock(), getArtifactRow(db, ADMIN_OWNER, artId)!, null, {
    title: "提示词稿",
    kind: "prompt",
    content: { format: "markdown", text: "测试画面说明" },
  }, null, "delivered");

  // 构造一条引用 connA 图片通道的未受理 ready 提案
  const catalog = additionalMediaCatalog(db, true);
  const imgEntry = catalog["image:gpt-image-2.5-flare"];
  assert.ok(imgEntry?.binding, "移除前 OpenAI 默认图片应已进入媒体目录");
  const intent: ProductionIntent = {
    workId: work.id,
    title: "测试生图提案",
    scope: "生成 1 张参考图",
    purpose: "production",
    inputSources: [{ kind: "artifact_revision", artifactId: artId, revisionId: rev.id, digest: rev.digest }],
    reviewInputs: [],
    operations: [{
      operationId: "op-img-1",
      outputSlot: "img-1",
      kind: "image",
      model: imgEntry.binding,
      inputs: [{ kind: "artifact_revision", artifactId: artId, revisionId: rev.id, digest: rev.digest }],
      parameters: { aspectRatio: "16:9", resolution: "1536x864" },
      maxCreateAttempts: 1,
    }],
    finalOutput: { operationId: "op-img-1", outputSlot: "img-1" },
    maxSpend: { amountMinor: 5000, currency: "CNY" },
  };
  const { proposal } = applyPrepareProposal(
    db,
    clock(),
    { ownerId: ADMIN_OWNER, conversationId: conv.id },
    intent,
    catalog,
    { requestId: "req-prop-1", messageId: "msg-prop-1" },
  );
  assert.equal(proposal.state, "ready");

  // 执行物理移除连接 A
  const revBefore = runtime.service.readProviderConnections().revision;
  const receipt = runtime.service.removeProviderConnection(ADMIN_OWNER, {
    commandId: "cmd-remove-a",
    expectedRevision: revBefore,
    connectionId: connA.id,
  });
  assert.deepEqual(receipt, { revision: revBefore + 1, replayed: false });

  // 1) provider_connections 表物理无该行、无残余封存 Key
  const rawRows = db.prepare("SELECT id, configuration_json FROM provider_connections").all() as Array<{ id: string; configuration_json: string }>;
  assert.equal(rawRows.some(r => r.id === connA.id), false, "provider_connections 表不得残留被删连接行");
  assert.equal(rawRows.some(r => r.configuration_json.includes("sk-synthetic-openai-secret-a")), false, "不得残留被删连接的封存或明文 Key");

  // 2) readProviderConnections / modelStatuses / bootstrap.models / connectedTextModels / readActiveTextPool 全部 0 残留
  const afterConnView = runtime.service.readProviderConnections();
  assert.equal(afterConnView.connections.some(c => c.id === connA.id), false);
  assert.equal(afterConnView.modelStatuses.some(s => ["m-oa-text", "m-oa-image", "m-oa-speech"].includes(s.modelEntryId)), false);

  const textModels = connectedTextModels(db);
  assert.equal(textModels.some(m => m.binding.modelId === "gpt-6.1-sol"), false);
  assert.equal(textModels.some(m => m.binding.modelId === "deepseek-chat"), true);

  const activePool = readActiveTextPool(db);
  assert.equal(activePool.routes.some(r => r.connectionId === connA.id), false);
  assert.equal(activePool.routes.some(r => r.connectionId === connB.id), true);

  const bootstrap = runtime.service.bootstrap(ADMIN_OWNER);
  assert.equal(bootstrap.models.some(m => m.binding.modelId === "gpt-6.1-sol"), false);
  assert.equal(bootstrap.models.some(m => m.binding.modelId === "gpt-image-2.5-flare"), false);
  assert.equal(bootstrap.models.some(m => m.binding.modelId === "gpt-realtime-2.1-mini"), false);

  // 3) 孤立 text_model_entries 已清理；默认文本/图片/配音已清空且未静默升格备选付费模型，无关火山视频默认保持完好
  const remainingTextEntries = readTextModelView(db).entries.map(e => e.entry.id);
  assert.deepEqual(remainingTextEntries, ["m-gw-text"]);
  assert.equal(defaultTextBindingOf(db), null, "被删连接持有默认文本型号时应清空默认，绝不偷切备选付费模型");
  assert.equal(readAdditionalMediaCurrent(db, "openai-image"), null);
  assert.equal(readAdditionalMediaCurrent(db, "openai-speech"), null);
  assert.ok(readArkVideoCurrent(db), "其他连接的默认视频配置必须不受影响");

  // 4) 引用被删媒体绑定的未受理 ready 提案已转 stale
  const proposalStateAfter = db.prepare("SELECT state FROM proposals WHERE id = ?").pluck().get(proposal.id);
  assert.equal(proposalStateAfter, "stale");

  // 5) 历史不可变版本、作品与产物修订 100% 完整保留
  assert.equal(db.prepare("SELECT COUNT(*) FROM text_model_versions").pluck().get(), textVersionsBefore);
  assert.equal(db.prepare("SELECT COUNT(*) FROM additional_media_versions").pluck().get(), mediaVersionsBefore);
  assert.ok(db.prepare("SELECT id FROM works WHERE id = ?").get(work.id));
  assert.ok(db.prepare("SELECT id FROM artifact_revisions WHERE id = ?").get(rev.id));
});

test("2. 物理移除空停用连接壳（enabled=false, models=[] 且含封存 Key）：彻底清除且不影响其余默认文本/视频/图片/配音连接", () => {
  const db = runtime.database;

  const activeText: ProviderConnection = {
    id: "conn-active-text",
    name: "当前默认文本",
    protocol: "openai-chat-completions",
    baseUrl: "https://active-text.example.test/v1",
    apiKey: "sk-active-text",
    credentialConfigured: true,
    enabled: true,
    models: [textModel("m-active-text", "qwen-max", true)],
  };
  const activeArk: ProviderConnection = {
    id: "conn-active-ark",
    name: "当前默认视频与图片",
    protocol: "ark",
    baseUrl: DEFAULT_ARK_VIDEO_PROFILE.baseUrl,
    apiKey: "sk-active-ark",
    credentialConfigured: true,
    enabled: true,
    models: [
      mediaModel("m-active-vid", "video", DEFAULT_ARK_VIDEO_PROFILE.modelId, true),
      mediaModel("m-active-img", "image", "doubao-seedream-5-0-flash-260915", true),
    ],
  };
  const emptyDisabledShell: ProviderConnection = {
    id: "conn-disabled-shell",
    name: "已停用旧连接壳",
    protocol: "anthropic-messages",
    baseUrl: "https://retired-gateway.example.test",
    apiKey: "sk-retired-shell-secret",
    credentialConfigured: true,
    enabled: false,
    models: [],
  };

  saveConn(activeText);
  saveConn(activeArk);
  saveConn(emptyDisabledShell);

  const revBefore = runtime.service.readProviderConnections().revision;
  const receipt = runtime.service.removeProviderConnection(ADMIN_OWNER, {
    commandId: "cmd-remove-shell",
    expectedRevision: revBefore,
    connectionId: emptyDisabledShell.id,
  });
  assert.deepEqual(receipt, { revision: revBefore + 1, replayed: false });

  // 空连接壳彻底从 DB 与读视图消失
  const rawShell = db.prepare("SELECT 1 FROM provider_connections WHERE id = ?").get(emptyDisabledShell.id);
  assert.equal(rawShell, undefined);
  assert.equal(readProviderConnections(db).connections.some(c => c.id === emptyDisabledShell.id), false);

  // 其余启用中的默认文本、视频、图片配置全部保持原样
  assert.ok(defaultTextBindingOf(db));
  assert.equal(defaultTextBindingOf(db)!.modelId, "qwen-max");
  assert.ok(readArkVideoCurrent(db));
  assert.ok(readAdditionalMediaCurrent(db, "ark-image"));
});

test("3. HTTP 路由边界验收：STALE_REVISION(409)、NOT_FOUND(404)、commandId 幂等重放(200 replayed=true) 与非管理员 403", async t => {
  let currentActor = ADMIN_OWNER;
  const app = Fastify({ logger: false });
  await app.register(agentRoutes, {
    prefix: "/api/agent/v1",
    service: runtime.service,
    uiOrigin: ORIGIN,
    resolveOwner: () => currentActor,
    isAdmin: ownerId => ownerId === ADMIN_OWNER,
  });
  await app.ready();
  t.after(() => app.close());

  saveConn({
    id: "conn-http-1",
    name: "待删连接",
    protocol: "openai-chat-completions",
    baseUrl: "https://http-test.example.test/v1",
    apiKey: "sk-http-secret",
    credentialConfigured: true,
    enabled: true,
    models: [textModel("m-http-1", "test-model-1", true)],
  });

  const headers = {
    origin: ORIGIN,
    "content-type": "application/json",
    "x-video-factory-request": "studio",
  };
  const revNow = runtime.service.readProviderConnections().revision;

  // (a) 非管理员返回 403 FORBIDDEN
  currentActor = CREATOR_OWNER;
  const res403 = await app.inject({
    method: "POST",
    url: "/api/agent/v1/settings/model-connections/remove",
    headers,
    payload: { commandId: "cmd-non-admin", expectedRevision: revNow, connectionId: "conn-http-1" },
  });
  assert.equal(res403.statusCode, 403);
  assert.equal(res403.json().code, "FORBIDDEN");

  // (b) 切回管理员：STALE_REVISION 返回 409
  currentActor = ADMIN_OWNER;
  const res409 = await app.inject({
    method: "POST",
    url: "/api/agent/v1/settings/model-connections/remove",
    headers,
    payload: { commandId: "cmd-stale", expectedRevision: revNow + 99, connectionId: "conn-http-1" },
  });
  assert.equal(res409.statusCode, 409);
  assert.equal(res409.json().code, "STALE_REVISION");

  // (c) NOT_FOUND 返回 404
  const res404 = await app.inject({
    method: "POST",
    url: "/api/agent/v1/settings/model-connections/remove",
    headers,
    payload: { commandId: "cmd-missing", expectedRevision: revNow, connectionId: "conn-does-not-exist" },
  });
  assert.equal(res404.statusCode, 404);
  assert.equal(res404.json().code, "NOT_FOUND");

  // (d) 合法移除返回 200 (replayed=false)，同 commandId 重放返回 200 (replayed=true, 同 revision)
  const payload = { commandId: "cmd-rm-idem-1", expectedRevision: revNow, connectionId: "conn-http-1" };
  const resOk = await app.inject({
    method: "POST",
    url: "/api/agent/v1/settings/model-connections/remove",
    headers,
    payload,
  });
  assert.equal(resOk.statusCode, 200);
  assert.deepEqual(resOk.json(), { revision: revNow + 1, replayed: false });
  assert.equal(resOk.headers["cache-control"], "no-store");

  const resReplay = await app.inject({
    method: "POST",
    url: "/api/agent/v1/settings/model-connections/remove",
    headers,
    payload,
  });
  assert.equal(resReplay.statusCode, 200);
  assert.deepEqual(resReplay.json(), { revision: revNow + 1, replayed: true });
});
