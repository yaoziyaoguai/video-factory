import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtemp, open, rm, stat } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { sizedMp4 } from "./helpers/sized-mp4.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { assembleOfflineAgent, type OfflineAgentAssembly } from "../src/server/agent/offline.js";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { FAUX_PROVIDER, FAUX_TEXT_MODEL, defaultSkillsRoot } from "../src/server/agent/offline.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { realRenderValidator } from "../src/server/agent/media-config.js";
import { saveKeyedServiceSettings, saveKeylessServiceSettings, saveNewsNowServiceSettings, savePexelsServiceSettings } from "../src/server/agent/free-service-settings.js";
import { StockClient } from "../src/server/agent/stock-providers.js";
import { importMaterial } from "../src/server/agent/material-store.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { AgentError } from "../src/server/agent/errors.js";
import { canonicalJson, systemClock } from "../src/server/agent/util.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { localRenderIntentOf } from "./helpers/tool-args.js";
import type { ArtifactRevision, MaterialBatch, MaterialImportResult, MaterialSearchResult, ProductionIntent, TrendReadResult } from "../src/shared/agent/generated/contracts.js";

// §0.3 完整 Pi 链验收：Faux 模型经真实 Pi SDK 队列调用素材/资讯/交付/提案工具，
// 证据落在服务端事实（artifacts/request_deliveries/material_*/production_*）与模型可见回执上。
// Pexels 回源走注入替身 fetch；NewsNow 一律真实 fetch 指向本地 HTTP 桩（T3-12）。

const run = promisify(execFile);
const origin = "http://127.0.0.1:4399";
const httpHeaders = { origin, "content-type": "application/json", "x-video-factory-request": "studio" };
let sequence = 0;
const cmd = () => `pi-${++sequence}`;
const input = (text: string) => ({ commandId: cmd(), text, target: null, skillId: null, proposalRef: null, mode: "new" as const, steerRequestId: null });

async function waitFor(check: () => boolean, ms = 15_000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < until, "条件等待超时");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

const activeRequests = (assembly: { database: OfflineAgentAssembly["database"] }, conversationId: string) =>
  assembly.database.prepare("SELECT id FROM requests WHERE conversation_id=? AND state IN ('queued','running')").all(conversationId).length;
async function done(assembly: OfflineAgentAssembly, conversationId: string): Promise<void> {
  await waitFor(() => activeRequests(assembly, conversationId) === 0);
}

function imageBytes(codec: "png" | "mjpeg", width: number, height: number): Buffer {
  return execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `testsrc=size=${width}x${height}:rate=1`,
    "-frames:v", "1", "-c:v", codec, "-f", "image2pipe", "pipe:1"]);
}

async function makeClip(file: string, color: "red" | "blue", rate: number, seconds: number): Promise<void> {
  await run("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", `color=c=${color}:s=640x360:r=${rate}:d=${seconds}`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", file]);
}

interface PexelsCall { url: string; init: RequestInit | undefined }

const photoEntry = (id: number, name: string) => ({
  id, width: 1280, height: 720, url: `https://www.pexels.com/photo/${id}/`, alt: `${name} photo`,
  photographer: `${name} Author`, photographer_url: `https://www.pexels.com/@${id}/`,
  src: { original: `https://images.pexels.com/photos/${id}/o.jpg` },
});

const videoEntry = (id: number, name: string, file: string) => ({
  id, width: 640, height: 360, duration: 1.2, url: `https://www.pexels.com/video/${id}/`,
  user: { name: `${name} Author`, url: `https://www.pexels.com/@${id}/` },
  image: `https://images.pexels.com/videos/${id}.jpg`,
  video_files: [{ id: 1, file_type: "video/mp4", quality: "sd", width: 640, height: 360, link: `https://videos.pexels.com/${id}/${file}` }],
});

// faux 上下文 → 工具结果（本套件的模型脚本用它把动态 candidateId/blobId 串进下一步）。
// 结果形状由对应工具的 canonical 合同保证；faux 回传与契约同形的普通 JSON。
type ToolMessage = { role: string; toolName: string; content: Array<{ type: string; text?: string }>; isError: boolean };
function lastToolResult(context: { messages: unknown[] }): ToolMessage {
  const all = context.messages.filter(message => (message as ToolMessage).role === "toolResult") as ToolMessage[];
  const message = all.at(-1)!;
  assert.ok(message, "faux 上下文里应有工具结果");
  assert.equal(message.isError, false, "意外的工具错误");
  return message;
}
function toolResults(context: { messages: unknown[] }, toolName: string): ToolMessage[] {
  const messages = context.messages.filter(message => {
    const tool = message as ToolMessage;
    return tool.role === "toolResult" && tool.toolName === toolName;
  }) as ToolMessage[];
  assert.ok(messages.length > 0, `faux 上下文里应有 ${toolName} 结果`);
  return messages;
}
const toolJson = <T>(message: ToolMessage): T => JSON.parse(message.content.find(part => part.type === "text")!.text!) as T;
const lastToolJson = <T>(context: { messages: unknown[] }): T => toolJson<T>(lastToolResult(context));
const toolJsons = <T>(context: { messages: unknown[] }, toolName: string): T[] => toolResults(context, toolName).map(message => toolJson<T>(message));

// render_project 立即返回后台运行摘要；纯本地行为不再准备 ¥0 提案卡。
function localRenderSummary(context: { messages: unknown[] }): { runId: string; state: string } {
  const text = lastToolResult(context).content.find(part => part.type === "text")!.text!;
  const prefix = "本地渲染已受理：";
  assert.ok(text.startsWith(prefix), "render_project 应返回本地受理摘要");
  return JSON.parse(text.slice(prefix.length)) as { runId: string; state: string };
}

const renderProjectArgs = (spec: ProductionIntent) => JSON.parse(canonicalJson(localRenderIntentOf(spec)));

function count(db: OfflineAgentAssembly["database"] | AgentRuntime["database"], table: string, where = "1=1"): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n;
}

test("M1 Pi原生工具：音频搜索→闲聊→原批次第二首→采用与音频草稿，保持普通聊天", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-pi-audio-"));
  const audioFile = path.join(directory, "local-signal.mp3");
  await run("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:a", "libmp3lame", audioFile]);
  const audio = readFileSync(audioFile);
  const tracks = ["one", "two"].map(id => ({ id, title: `Local fixture ${id}`, is_premium: false, duration: 2,
    artists: [[0, { id: "artist-a", name: "本地作者A" }], [1, { id: "artist-b", name: "本地作者B" }]], lyrics: id === "two" ? "en" : null,
    files: { mp3: `https://eu.data.freetouse.com/${id}.mp3` } }));
  const calls: string[] = [];
  const a = await assembleOfflineAgent({ dataDir: directory, uiOrigin: origin, stockFetch: async (url) => {
    calls.push(String(url));
    const target = new URL(String(url));
    if (target.host === "eu.data.freetouse.com") return new Response(new Uint8Array(audio));
    return new Response(JSON.stringify({ ok: true, data: target.pathname.endsWith("/search") ? tracks : tracks.find(track => target.pathname.endsWith(`/${track.id}`)) }));
  } });
  t.after(async () => { await a.close(); await rm(directory, { recursive: true, force: true }); });
  saveKeylessServiceSettings(a.database, systemClock, "local-owner", "freetouse", { commandId: "enable-audio-fixture", expectedRevision: 0, enabled: true });
  const conversationId = a.service.createConversation("local-owner", { commandId: cmd(), title: "Pi音频本地夹具" }).conversation.id;
  let original!: MaterialSearchResult;
  let adopted!: MaterialImportResult;
  a.faux!.setResponses([
    context => {
      const search = getCurrentTools(context.messages).find(tool => tool.name === "search_materials");
      assert.ok(search && JSON.stringify(search.parameters).includes('"audio"'), "Pi实际获得扩展后的同一工具schema");
      return fauxAssistantMessage([fauxToolCall("search_materials", { kind: "audio", query: "quiet", limit: 2 })]);
    },
    context => { original = lastToolJson<MaterialSearchResult>(context); return fauxAssistantMessage("两首候选已返回，尚未采用。"); },
  ]);
  await a.service.sendMessage("local-owner", conversationId, input("找两首音乐，先不做视频"));
  await done(a, conversationId);
  assert.equal(original.results[1]!.vocalKind, "song");
  a.faux!.setResponses([fauxAssistantMessage("我们也可以先聊别的。")]);
  await a.service.sendMessage("local-owner", conversationId, input("先聊一会儿天气"));
  await done(a, conversationId);
  a.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("read_material_batch", { batchId: original.batchId })]),
    context => {
      const batch = lastToolJson<MaterialBatch>(context);
      assert.equal(batch.results[1]!.candidateId, original.results[1]!.candidateId);
      return fauxAssistantMessage([fauxToolCall("import_material", { candidateId: batch.results[1]!.candidateId, usage: "personal_social_ugc" })]);
    },
    context => {
      adopted = lastToolJson<MaterialImportResult>(context);
      return fauxAssistantMessage([fauxToolCall("deliver_artifacts", { items: [{ mode: "create", title: "第二首音乐草稿", kind: "audio", content: { format: "media_reference", blobId: adopted.blobId } }] })]);
    },
    fauxAssistantMessage("已采用第二首，音频仍是草稿。"),
  ]);
  await a.service.sendMessage("local-owner", conversationId, input("用刚才第二首，用于我个人社交账号自制视频"));
  await done(a, conversationId);
  const snapshot = a.service.snapshot("local-owner", conversationId);
  const artifact = snapshot.artifacts.items.find(item => item.kind === "audio")!;
  assert.ok(artifact);
  const revision = a.service.readRevision("local-owner", artifact.id, artifact.revisionId);
  assert.equal(revision.content.format === "media" && revision.content.blobId, adopted.blobId);
  assert.equal(adopted.provenance.creatorName, "本地作者A; 本地作者B");
  assert.ok(adopted.durationMs! >= 2000);
  assert.equal(snapshot.works.length, 0);
  assert.equal(count(a.database, "production_runs"), 0);
  assert.deepEqual(calls.filter(url => new URL(url).host === "eu.data.freetouse.com"), ["https://eu.data.freetouse.com/two.mp3"]);
  const playback = await a.app.inject({ method: "GET", url: `/api/agent/v1/blobs/${adopted.blobId}/content`, headers: httpHeaders });
  assert.equal(playback.statusCode, 200); assert.ok(playback.rawPayload.equals(audio));
  const refreshed = await a.app.inject({ method: "GET", url: `/api/agent/v1/material-batches/${original.batchId}`, headers: httpHeaders });
  assert.equal(refreshed.statusCode, 200); assert.deepEqual(refreshed.json().results, original.results);
});

test("T3-06 Pi 链：prompt+采用图片正式交付，PC 来源与刷新一致；候选原作和采用实测分开；视频同样保留", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-pi-t306-"));
  const calls: PexelsCall[] = [];
  const jpeg = imageBytes("mjpeg", 1280, 720);
  const regularJpeg = imageBytes("mjpeg", 1080, 720);
  await makeClip(path.join(directory, "clip.mp4"), "red", 12, 1);
  const clip = readFileSync(path.join(directory, "clip.mp4"));
  const pexelsFetch: typeof fetch = (async (request, init) => {
    const url = String(request);
    calls.push({ url, init });
    const target = new URL(url);
    if (target.host === "api.unsplash.com" && target.pathname === "/search/photos") return new Response(JSON.stringify({ results: [{
      id: "rain-42", width: 5472, height: 3648, alt_description: "Rain",
      user: { name: "Rain Author", links: { html: "https://unsplash.com/@rain" } },
      links: { html: "https://unsplash.com/photos/rain-42", download_location: "https://api.unsplash.com/photos/rain-42/download" },
      urls: { small: "https://images.unsplash.com/rain-42?w=400", regular: "https://images.unsplash.com/rain-42?w=1080&fit=max" },
    }] }), { status: 200 });
    if (target.host === "api.unsplash.com" && target.pathname === "/photos/rain-42/download") {
      return new Response(JSON.stringify({ url: "https://images.unsplash.com/rain-42" }), { status: 200 });
    }
    if (target.host === "images.unsplash.com") return new Response(new Uint8Array(regularJpeg), { status: 200 });
    if (target.pathname.includes("/videos/search")) return new Response(JSON.stringify({ videos: [videoEntry(5566, "Road", "clip.mp4")] }), { status: 200 });
    if (target.pathname.endsWith("/search")) return new Response(JSON.stringify({ photos: [photoEntry(2018293, "Rainy")] }), { status: 200 });
    if (target.host === "images.pexels.com") return new Response(new Uint8Array(jpeg), { status: 200 });
    if (target.host === "videos.pexels.com") return new Response(new Uint8Array(clip), { status: 200 });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  const a = await assembleOfflineAgent({ dataDir: directory, uiOrigin: origin, stockFetch: pexelsFetch });
  t.after(async () => { await a.close(); await rm(directory, { recursive: true, force: true }); });
  savePexelsServiceSettings(a.database, systemClock, "local-owner", { commandId: "enable", expectedRevision: 0, enabled: true, apiKey: "secret-key" });
  const conversationId = a.service.createConversation("local-owner", { commandId: cmd(), title: "素材交付" }).conversation.id;

  a.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("search_materials", { query: "mountain road", kind: "image", limit: 3 })]),
    context => fauxAssistantMessage([fauxToolCall("import_material", { candidateId: lastToolJson<MaterialSearchResult>(context).results[0]!.candidateId })]),
    context => fauxAssistantMessage([fauxToolCall("deliver_artifacts", { items: [
      { mode: "create", title: "配图思路", kind: "prompt", content: { format: "markdown", text: "用这张图开场。" } },
      { mode: "create", title: "山路配图", kind: "image", content: { format: "media_reference", blobId: lastToolJson<MaterialImportResult>(context).blobId } },
    ] })]),
    fauxAssistantMessage("已交付。"),
  ]);
  await a.service.sendMessage("local-owner", conversationId, input("找一张山路图并交付"));
  await done(a, conversationId);

  const imageArtifact = a.service.snapshot("local-owner", conversationId).artifacts.items.find(item => item.kind === "image")!;
  assert.ok(imageArtifact, "图片产物应已交付");
  const revision = a.service.readRevision("local-owner", imageArtifact.id, imageArtifact.revisionId);
  assert.equal(revision.content.format, "media");
  if (revision.content.format !== "media") return;
  assert.equal(revision.content.mimeType, "image/jpeg");
  assert.deepEqual(
    revision.content.sources?.map(source => [source.provider, source.assetId, source.creatorName]),
    [["pexels", "2018293", "Rainy Author"]],
  );

  // PC 视角走真实 HTTP：同一修订两次读取（刷新）给同一事实；预览 URL 不带任何查询串。
  const revisionUrl = `/api/agent/v1/artifacts/${imageArtifact.id}/revisions/${imageArtifact.revisionId}`;
  const first = await a.app.inject({ method: "GET", url: revisionUrl, headers: httpHeaders });
  const refreshed = await a.app.inject({ method: "GET", url: revisionUrl, headers: httpHeaders });
  assert.equal(first.statusCode, 200);
  assert.deepEqual(refreshed.json(), first.json(), "刷新后署名来源保持一致");
  assert.deepEqual(refreshed.json().content.sources, revision.content.sources);

  const blobUrl = `/api/agent/v1/blobs/${encodeURIComponent(revision.content.blobId)}/content`;
  assert.equal(new URL(blobUrl, origin).search, "", "完整预览 URL 不携带查询串");
  const blobResponse = await a.app.inject({ method: "GET", url: blobUrl, headers: httpHeaders });
  assert.equal(blobResponse.statusCode, 200);
  assert.ok(blobResponse.rawPayload.equals(jpeg), "PC 下载到采用的原字节");
  assert.ok(!blobResponse.rawPayload.toString().includes("secret-key"));

  // 同一 Pi 工具链分别读到来源尺寸和首次采用实测，不从 regular URL 推算像素。
  saveKeyedServiceSettings(a.database, systemClock, "local-owner", "unsplash", { commandId: "enable-unsplash", expectedRevision: 0, enabled: true, apiKey: "unsplash-key" });
  let search!: MaterialSearchResult, batch!: MaterialBatch, imported!: MaterialImportResult, replay!: MaterialImportResult;
  a.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("search_materials", { provider: "unsplash", query: "rain", kind: "image", limit: 1 })]),
    context => {
      search = lastToolJson<MaterialSearchResult>(context);
      return fauxAssistantMessage([fauxToolCall("read_material_batch", { batchId: search.batchId })]);
    },
    context => {
      batch = lastToolJson<MaterialBatch>(context);
      return fauxAssistantMessage([fauxToolCall("import_material", { candidateId: batch.results[0]!.candidateId })]);
    },
    context => {
      imported = lastToolJson<MaterialImportResult>(context);
      return fauxAssistantMessage([fauxToolCall("import_material", { candidateId: batch.results[0]!.candidateId })]);
    },
    context => { replay = lastToolJson<MaterialImportResult>(context); return fauxAssistantMessage("已读取候选与采用文件的尺寸。"); },
  ]);
  await a.service.sendMessage("local-owner", conversationId, input("找 Unsplash 雨景，说明来源图和采用文件的尺寸"));
  await done(a, conversationId);
  assert.deepEqual([search.results[0]!.width, search.results[0]!.height, search.results[0]!.dimensionsKind], [5472, 3648, "source"]);
  assert.deepEqual(batch.results, search.results, "模型搜索和读回批次时的尺寸含义一致");
  assert.deepEqual(imported.dimensions, { width: 1080, height: 720 }, "模型看到的采用回执是实际像素");
  assert.deepEqual(replay, imported, "模型重复采用仍读到首次实测");
  assert.equal(calls.filter(call => new URL(call.url).host === "images.unsplash.com").length, 1);
  assert.equal(calls.filter(call => new URL(call.url).pathname === "/photos/rain-42/download").length, 1);
  const batchUrl = `/api/agent/v1/material-batches/${search.batchId}`;
  const pcBatch = await a.app.inject({ method: "GET", url: batchUrl, headers: httpHeaders });
  const refreshedBatch = await a.app.inject({ method: "GET", url: batchUrl, headers: httpHeaders });
  assert.equal(pcBatch.statusCode, 200);
  assert.deepEqual(pcBatch.json().results, search.results, "PC 与 Pi 取得相同候选语义");
  assert.deepEqual(refreshedBatch.json(), pcBatch.json(), "PC 刷新不混入采用尺寸");

  a.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("search_materials", { query: "mountain", kind: "video", limit: 3 })]),
    context => { search = lastToolJson<MaterialSearchResult>(context); return fauxAssistantMessage("片段已可预览。"); },
  ]);
  await a.service.sendMessage("local-owner", conversationId, input("先只看候选视频"));
  await done(a, conversationId);
  const candidateId = search.results[0]!.candidateId;
  const previewPath = `/api/agent/v1/material-batches/${search.batchId}/candidates/${candidateId}/preview`;
  const count = () => a.database.prepare("SELECT COUNT(*) AS n FROM production_blobs").get();
  const priorBlobs = count();
  const preview = await a.app.inject({ method: "GET", url: previewPath, headers: httpHeaders });
  assert.equal(preview.statusCode, 200); assert.equal(preview.headers["content-type"], "video/mp4");
  assert.equal(preview.headers["x-content-type-options"], "nosniff");
  assert.deepEqual(preview.rawPayload, clip);
  assert.deepEqual(count(), priorBlobs, "预览不登记采用");
  assert.equal((a.database.prepare("SELECT imported_blob_id FROM material_candidates WHERE id=?").get(candidateId) as { imported_blob_id: string | null }).imported_blob_id, null);
  assert.equal((await a.app.inject({ method: "GET", url: previewPath.replace(search.batchId, "batch-other"), headers: httpHeaders })).statusCode, 404);
  await assert.rejects(async () => a.service.previewMaterialVideo("other-owner", search.batchId, candidateId, new AbortController().signal), { code: "NOT_FOUND" });
  // 视频路径同样保留：搜索→采用→交付 video 修订可读、来源仍在。
  a.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("search_materials", { query: "mountain", kind: "video", limit: 3 })]),
    context => fauxAssistantMessage([fauxToolCall("import_material", { candidateId: lastToolJson<MaterialSearchResult>(context).results[0]!.candidateId })]),
    context => fauxAssistantMessage([fauxToolCall("deliver_artifacts", { items: [
      { mode: "create", title: "山路片段", kind: "video", content: { format: "media_reference", blobId: lastToolJson<MaterialImportResult>(context).blobId } },
    ] })]),
    fauxAssistantMessage("已交付。"),
  ]);
  await a.service.sendMessage("local-owner", conversationId, input("再要一段山路视频"));
  await done(a, conversationId);
  const videoArtifact = a.service.snapshot("local-owner", conversationId).artifacts.items.find(item => item.kind === "video")!;
  assert.ok(videoArtifact, "视频产物应已交付");
  const videoRevision = a.service.readRevision("local-owner", videoArtifact.id, videoArtifact.revisionId);
  if (videoRevision.content.format !== "media") { assert.fail("视频修订应为媒体内容"); return; }
  assert.equal(videoRevision.content.mimeType, "video/mp4");
  assert.ok((videoRevision.content.durationMs ?? 0) > 0);
  assert.equal(videoRevision.content.sources?.[0]?.assetId, "5566");
  const videoBlob = await a.app.inject({ method: "GET", url: `/api/agent/v1/blobs/${encodeURIComponent(videoRevision.content.blobId)}/content`, headers: httpHeaders });
  assert.equal(videoBlob.statusCode, 200);
  assert.equal(videoBlob.headers["content-type"], "video/mp4");

  // Authorization 只发固定 API 入口；媒体域名回源不携带 Key。
  for (const call of calls) {
    const host = new URL(call.url).host;
    const authorization = (call.init?.headers as Record<string, string> | undefined)?.authorization;
    if (host === "images.pexels.com" || host === "videos.pexels.com" || host === "images.unsplash.com") {
      assert.equal(authorization, undefined, `媒体下载不得携带 Key：${call.url}`);
    } else if (host === "api.unsplash.com") assert.equal(authorization, "Client-ID unsplash-key");
    else assert.equal(authorization, "secret-key");
  }
});

test("T3-12 Pi 链：read_trends 无内部 ID 读配置榜单；读取中改配置本次沿快照、下次用新值；全部失败非空 unavailable 榜", async t => {
  // 本机回环 NewsNow 桩按联调口径显式放行私网（默认拒绝的用例在设置测试里）。
  const previousPolicy = process.env.NEWSNOW_ALLOW_PRIVATE_NETWORK;
  process.env.NEWSNOW_ALLOW_PRIVATE_NETWORK = "1";
  t.after(() => {
    if (previousPolicy === undefined) delete process.env.NEWSNOW_ALLOW_PRIVATE_NETWORK;
    else process.env.NEWSNOW_ALLOW_PRIVATE_NETWORK = previousPolicy;
  });
  const directory = await mkdtemp(path.join(tmpdir(), "frame-pi-t312-"));
  const a = await assembleOfflineAgent({ dataDir: directory, uiOrigin: origin });
  t.after(async () => { await a.close(); await rm(directory, { recursive: true, force: true }); });

  const updatedTime = "2026-10-27T08:00:00Z";
  let failAll = false;
  let reconfigured = false;
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1");
    response.setHeader("content-type", "application/json");
    const id = url.searchParams.get("id");
    if (url.pathname !== "/api/s" || !id || failAll) { response.destroy(); return; }
    if (id === "github") {
      // 首次读取进行中改配置：本次调用已捕获旧快照，下一次调用才会用新值。
      if (!reconfigured) {
        reconfigured = true;
        saveNewsNowServiceSettings(a.database, systemClock, "local-owner", {
          commandId: "swap", expectedRevision: 1, enabled: true, endpoint: `http://127.0.0.1:${(server.address() as { port: number }).port}`, sourceIds: ["weibo"], topics: [],
        });
      }
      response.end(JSON.stringify({ status: "success", id: "github", updatedTime, items: [
        { id: "g1", title: "某项目发布 1.0", url: "https://github.com/a/b" },
        { id: "g2", title: "第二条", url: "https://github.com/a/c" },
      ] }));
      return;
    }
    response.end(JSON.stringify({ status: "cache", id: "weibo", updatedTime, items: [{ id: "w1", title: "热搜一条", url: "https://weibo.example/hot" }] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  saveNewsNowServiceSettings(a.database, systemClock, "local-owner", { commandId: "init", expectedRevision: 0, enabled: true, endpoint, sourceIds: ["github"], topics: ["科技"] });

  const conversationId = a.service.createConversation("local-owner", { commandId: cmd(), title: "热点" }).conversation.id;
  let firstBoard!: TrendReadResult, secondBoard!: TrendReadResult, failedBoard!: TrendReadResult;
  a.faux!.setResponses([
    // 用户不提供内部 sourceId：省略即读当前配置集合。
    fauxAssistantMessage([fauxToolCall("read_trends", { limit: 2 })]),
    context => { firstBoard = lastToolJson<TrendReadResult>(context); return fauxAssistantMessage("读到了。"); },
  ]);
  await a.service.sendMessage("local-owner", conversationId, input("现在有什么热点？"));
  await done(a, conversationId);
  assert.deepEqual(firstBoard.sources.map((source: any) => [source.sourceId, source.status]), [["github", "success"]], "本次沿调用开始时的快照");
  assert.equal(firstBoard.topics.length, 1);
  assert.equal(firstBoard.sources[0].items.length, 2);

  a.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("read_trends", { limit: 2 })]),
    context => { secondBoard = lastToolJson<TrendReadResult>(context); return fauxAssistantMessage("换了一批。"); },
  ]);
  await a.service.sendMessage("local-owner", conversationId, input("再读一次"));
  await done(a, conversationId);
  assert.deepEqual(secondBoard.sources.map((source: any) => [source.sourceId, source.status]), [["weibo", "cache"]], "下次调用使用新配置");
  assert.deepEqual(secondBoard.topics, []);

  failAll = true;
  a.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("read_trends", { limit: 2 })]),
    context => { failedBoard = lastToolJson<TrendReadResult>(context); return fauxAssistantMessage("来源暂时不可用。"); },
  ]);
  await a.service.sendMessage("local-owner", conversationId, input("再试一次"));
  await done(a, conversationId);
  assert.equal(failedBoard.sources.length, 1, "全部失败也不是空榜");
  assert.equal(failedBoard.sources[0].status, "unavailable");
  assert.ok(failedBoard.sources[0].error, "unavailable 快照带原因");
  assert.deepEqual(failedBoard.sources[0].items, []);
});

test("T3-13a Pi 链：默认超过两分钟不中断下载，用户 stop 仍生效；下一消息正常执行", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-pi-t313a-"));
  let downloadStarted = false;
  let downloadSignal: AbortSignal | null = null;
  const pexelsFetch: typeof fetch = (async (request, init) => {
    const target = new URL(String(request));
    if (target.pathname.endsWith("/search")) return new Response(JSON.stringify({ photos: [photoEntry(7, "Seven")] }), { status: 200 });
    if (target.host === "images.pexels.com") {
      downloadStarted = true;
      downloadSignal = init?.signal ?? null;
      // 可控挂起流：只在原取消 signal 上退出，模拟真实 fetch 的中止行为。
      return new Response(new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(new Error("download aborted")), { once: true });
        },
      }), { status: 200, headers: { "content-length": "4096" } });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  const a = await assembleOfflineAgent({ dataDir: directory, uiOrigin: origin, stockFetch: pexelsFetch });
  t.after(async () => { await a.close(); await rm(directory, { recursive: true, force: true }); });
  savePexelsServiceSettings(a.database, systemClock, "local-owner", { commandId: "enable", expectedRevision: 0, enabled: true, apiKey: "key" });
  const conversationId = a.service.createConversation("local-owner", { commandId: cmd(), title: "停止采用" }).conversation.id;

  a.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("search_materials", { query: "seven", kind: "image", limit: 3 })]),
    context => fauxAssistantMessage([fauxToolCall("import_material", { candidateId: lastToolJson<MaterialSearchResult>(context).results[0]!.candidateId })]),
    // 若停止未贯穿工具，这一步会执行并被登记：断言其从未发生。
    fauxAssistantMessage([fauxToolCall("deliver_artifacts", { items: [
      { mode: "create", title: "迟到交付", kind: "prompt", content: { format: "markdown", text: "不应出现" } },
    ] })]),
    fauxAssistantMessage("不应到达"),
  ]);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());
  const sent = await a.service.sendMessage("local-owner", conversationId, input("采用这张图"));
  const startedDeadline = Date.now() + 10_000;
  while (!downloadStarted && Date.now() < startedDeadline) {
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
  }
  if (!downloadStarted) t.mock.timers.reset();
  assert.ok(downloadStarted);
  t.mock.timers.tick(120_001);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((downloadSignal as AbortSignal | null)?.aborted, false, "正常下载没有被宿主取消");
  assert.equal((a.database.prepare("SELECT state FROM requests WHERE id=?").get(sent.receipt.requestId) as { state: string }).state, "running", "正常工具等待不受整个回合两分钟截断");
  assert.ok(!a.service.snapshot("local-owner", conversationId).messages.items.some(message => message.text?.includes("时间上限")));
  t.mock.timers.reset();
  a.service.stopRequest("local-owner", sent.receipt.requestId!, { commandId: "stop-1" });
  await done(a, conversationId);

  assert.equal((a.database.prepare("SELECT state FROM requests WHERE id=?").get(sent.receipt.requestId) as { state: string }).state, "stopped");
  assert.equal(count(a.database, "production_blobs"), 0, "截止后不登记采用");
  assert.equal(count(a.database, "material_blob_sources"), 0);
  assert.equal((a.database.prepare("SELECT imported_blob_id IS NULL AS pending FROM material_candidates").get() as { pending: number }).pending, 1);
  assert.equal(count(a.database, "artifacts"), 0, "无迟到交付");
  assert.equal(count(a.database, "request_deliveries"), 0);
  assert.equal(count(a.database, "tool_invocations", "tool_name='deliver_artifacts'"), 0, "交付调用从未发生");

  const stopped = a.database.prepare("SELECT id,execution_epoch FROM requests WHERE id=?").get(sent.receipt.requestId) as { id: string; execution_epoch: number };
  const candidateId = a.database.prepare("SELECT id FROM material_candidates").pluck().get() as string;
  const stage = path.join(directory, "should-not-start");
  const fetchAgain = t.mock.fn(pexelsFetch);
  await assert.rejects(importMaterial(a.database, systemClock, new ProductionBlobs(a.database, directory, systemClock),
    stage, new StockClient({}, fetchAgain), { ownerId: "local-owner", conversationId, requestId: stopped.id },
    { executionEpoch: stopped.execution_epoch }, candidateId), (error: unknown) => error instanceof AgentError && error.code === "REQUEST_NOT_RUNNING");
  assert.equal(fetchAgain.mock.callCount(), 0);
  await assert.rejects(stat(stage), { code: "ENOENT" });

  a.faux!.setResponses([fauxAssistantMessage("我们继续聊。")]);
  const next = await a.service.sendMessage("local-owner", conversationId, input("继续聊"));
  await done(a, conversationId);
  assert.equal((a.database.prepare("SELECT state FROM requests WHERE id=?").get(next.receipt.requestId) as { state: string }).state, "completed");
  const messages = a.service.snapshot("local-owner", conversationId).messages.items;
  assert.ok(messages.some(message => message.role === "assistant" && message.text === "我们继续聊。"));
});

test("T3-13b Pi 链：短 turnMs 截止挂起下载，不登记采用、不正式交付；下一消息正常执行", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-pi-t313b-"));
  let downloadStarted = false;
  const pexelsFetch: typeof fetch = (async (request, init) => {
    const target = new URL(String(request));
    if (target.pathname.endsWith("/search")) return new Response(JSON.stringify({ photos: [photoEntry(9, "Nine")] }), { status: 200 });
    if (target.host === "images.pexels.com") {
      downloadStarted = true;
      return new Response(new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(new Error("download aborted")), { once: true });
        },
      }), { status: 200, headers: { "content-length": "4096" } });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  const a = await assembleOfflineAgent({ dataDir: directory, uiOrigin: origin, stockFetch: pexelsFetch, limits: { turnMs: 600, maxToolCalls: 32 } });
  t.after(async () => { await a.close(); await rm(directory, { recursive: true, force: true }); });
  savePexelsServiceSettings(a.database, systemClock, "local-owner", { commandId: "enable", expectedRevision: 0, enabled: true, apiKey: "key" });
  const conversationId = a.service.createConversation("local-owner", { commandId: cmd(), title: "超时采用" }).conversation.id;

  a.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("search_materials", { query: "nine", kind: "image", limit: 3 })]),
    context => fauxAssistantMessage([fauxToolCall("import_material", { candidateId: lastToolJson<MaterialSearchResult>(context).results[0]!.candidateId })]),
    fauxAssistantMessage([fauxToolCall("deliver_artifacts", { items: [
      { mode: "create", title: "迟到交付", kind: "prompt", content: { format: "markdown", text: "不应出现" } },
    ] })]),
    fauxAssistantMessage("不应到达"),
  ]);
  const sent = await a.service.sendMessage("local-owner", conversationId, input("采用这张图"));
  await waitFor(() => downloadStarted);
  await done(a, conversationId);

  assert.equal((a.database.prepare("SELECT state FROM requests WHERE id=?").get(sent.receipt.requestId) as { state: string }).state, "completed");
  assert.ok(a.service.snapshot("local-owner", conversationId).messages.items.some(message => message.text?.includes("时间上限")), "超时通知如实呈现");
  assert.equal(count(a.database, "production_blobs"), 0, "截止后不登记采用");
  assert.equal(count(a.database, "artifacts"), 0, "无迟到交付");
  assert.equal(count(a.database, "request_deliveries"), 0);
  assert.equal(count(a.database, "tool_invocations", "tool_name='deliver_artifacts'"), 0);

  a.faux!.setResponses([fauxAssistantMessage("我们继续聊。")]);
  const next = await a.service.sendMessage("local-owner", conversationId, input("继续聊"));
  await done(a, conversationId);
  assert.equal((a.database.prepare("SELECT state FROM requests WHERE id=?").get(next.receipt.requestId) as { state: string }).state, "completed");
});

test("T3-14 Pi 链：未采用媒体整批拒绝；免费 render_project 复用已有 blob；合法交付写 revision_blob_links", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-pi-t314-"));
  await makeClip(path.join(directory, "a.mp4"), "red", 12, 1.2);
  await makeClip(path.join(directory, "b.mp4"), "blue", 30, 0.8);
  const clipA = readFileSync(path.join(directory, "a.mp4")), clipB = readFileSync(path.join(directory, "b.mp4"));
  const pexelsFetch: typeof fetch = (async (request) => {
    const target = new URL(String(request));
    if (target.pathname.includes("/videos/search")) return new Response(JSON.stringify({ videos: [
      videoEntry(101, "Red", "a.mp4"), videoEntry(202, "Blue", "b.mp4"),
    ] }), { status: 200 });
    if (target.host === "videos.pexels.com") {
      return new Response(new Uint8Array(target.pathname.endsWith("a.mp4") ? clipA : clipB), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  const a = await assembleOfflineAgent({ dataDir: directory, uiOrigin: origin, stockFetch: pexelsFetch, media: { autoStart: false } });
  t.after(async () => { await a.close(); await rm(directory, { recursive: true, force: true }); });
  savePexelsServiceSettings(a.database, systemClock, "local-owner", { commandId: "enable", expectedRevision: 0, enabled: true, apiKey: "key" });
  const conversationId = a.service.createConversation("local-owner", { commandId: cmd(), title: "引用边界" }).conversation.id;

  // 请求 1：采用 A/B 两段视频，只正式交付 A；B 保持“已采用未交付”。
  a.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("search_materials", { query: "road", kind: "video", limit: 5 })]),
    context => fauxAssistantMessage([fauxToolCall("import_material", { candidateId: toolJsons<MaterialSearchResult>(context, "search_materials")[0]!.results[0]!.candidateId })]),
    context => fauxAssistantMessage([fauxToolCall("import_material", { candidateId: toolJsons<MaterialSearchResult>(context, "search_materials")[0]!.results[1]!.candidateId })]),
    context => { const [first, second] = toolJsons<MaterialImportResult>(context, "import_material"); return fauxAssistantMessage([fauxToolCall("deliver_artifacts", { items: [
      { mode: "create", title: "片段说明", kind: "prompt", content: { format: "markdown", text: "只交付 A。" } },
      { mode: "create", title: "片段 A", kind: "video", content: { format: "media_reference", blobId: first!.blobId } },
    ] })]); },
    fauxAssistantMessage("已交付 A。"),
  ]);
  await a.service.sendMessage("local-owner", conversationId, input("采用两段，交付 A"));
  await done(a, conversationId);
  const delivered = a.service.snapshot("local-owner", conversationId).artifacts.items.find(item => item.kind === "video")!;
  assert.ok(delivered, "A 应已正式交付");
  const deliveredRevision = a.service.readRevision("local-owner", delivered.id, delivered.revisionId);
  assert.equal(deliveredRevision.content.format, "media");
  assert.equal(count(a.database, "revision_blob_links", `revision_id='${delivered.revisionId}'`), 1, "合法交付登记修订-blob 关联");
  const blobs = a.database.prepare("SELECT id, digest FROM production_blobs ORDER BY rowid").all() as Array<{ id: string; digest: string }>;
  assert.equal(blobs.length, 2);
  const undeliveredBlob = blobs.find(blob => blob.id !== (deliveredRevision.content as { blobId: string }).blobId)!;

  // 请求 2：伪造“交付从未采用的媒体”→ 整批拒绝（S2-04 决定已采用 blob 跨轮可交付，
  // 原“上一请求未交付 blob 不能再交付”反例由该决定替换，见 DOGFOOD-STAGES-1-3-EXECUTION.md S2-04）；
  // 再走 render_project 复用同 owner/conversation 的已有 blob 与已交付修订；只排队，worker 尚未领取。
  let deliveryError = "";
  let prepared!: { runId: string; state: string };
  // 组审阅模型：正式成片提案引用真实认可事实（reviewInputs）；夹具为此多交付 1 条脚本产物与 1 条交付事务。
  const confirmed = seedConfirmedWork(a.database, systemClock(), { ownerId: "local-owner", conversationId }, "片段成片");
  const spec: ProductionIntent = {
    workId: confirmed.workId, title: "片段成片",
    inputSources: [{ kind: "artifact_revision", artifactId: delivered.id, revisionId: delivered.revisionId, digest: deliveredRevision.digest }],
    reviewInputs: [confirmed.reviewInput], purpose: "production", scope: "把已交付片段拼成正式成片",
    operations: [{ operationId: "render", outputSlot: "final", kind: "render", model: null,
      inputs: [
        { kind: "artifact_revision", artifactId: delivered.id, revisionId: delivered.revisionId, digest: deliveredRevision.digest },
        { kind: "blob", blobId: undeliveredBlob.id, digest: undeliveredBlob.digest },
      ],
      maxCreateAttempts: 1,
      parameters: { assembly: "ordered_concat", format: "mp4", width: 1280, height: 720, fps: 24 } }],
    finalOutput: { operationId: "render", outputSlot: "final" },
    outputTarget: finalVideoTarget(),
    maxSpend: { currency: "CNY", amountMinor: 0 },
  };
  a.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("deliver_artifacts", { items: [
      { mode: "create", title: "说明", kind: "prompt", content: { format: "markdown", text: "连带交付。" } },
      { mode: "create", title: "片段 B", kind: "video", content: { format: "media_reference", blobId: "blb-never-adopted" } },
    ] })]),
    context => {
      const results = context.messages.filter(message => (message as ToolMessage).role === "toolResult") as ToolMessage[];
      const last = results.at(-1)!;
      assert.equal(last.isError, true, "引用未采用媒体的交付应整体失败");
      deliveryError = JSON.stringify(last.content);
      return fauxAssistantMessage([fauxToolCall("render_project", renderProjectArgs(spec))]);
    },
    context => { prepared = localRenderSummary(context); return fauxAssistantMessage("已有片段已受理，后台等待制作。"); },
  ]);
  await a.service.sendMessage("local-owner", conversationId, input("把 B 也交付，再准备成片"));
  await done(a, conversationId);

  assert.match(deliveryError, /不能作为产物交付/, "模型看到整批拒绝的真实原因");
  assert.equal(count(a.database, "artifacts", "kind!='script'"), 2, "整批回滚，无部分交付");
  assert.equal(count(a.database, "request_deliveries"), 2, "只有请求 1 与认可夹具的合法交付");
  assert.equal(prepared.state, "queued", "免费受理复用同会话已有 blob 与已交付修订");
  assert.equal(a.service.getRun("local-owner", prepared.runId).finance, null);
  assert.equal(count(a.database, "production_runs"), 1);
  assert.equal(count(a.database, "production_attempts"), 0, "worker 领取前零制作");
  assert.equal(count(a.database, "proposals"), 0);
  assert.equal(count(a.database, "authorizations"), 0);
});

test("T3-15 Pi 链+真实 FFmpeg：正式交付后免费受理 ordered_concat A/B/A，来源只 A/B 首现序且刷新保持", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-pi-t315-"));
  await makeClip(path.join(directory, "a.mp4"), "red", 12, 1.2);
  await makeClip(path.join(directory, "b.mp4"), "blue", 30, 0.8);
  const clipA = readFileSync(path.join(directory, "a.mp4")), clipB = readFileSync(path.join(directory, "b.mp4"));
  const pexelsFetch: typeof fetch = (async (request) => {
    const target = new URL(String(request));
    if (target.pathname.includes("/videos/search")) return new Response(JSON.stringify({ videos: [
      videoEntry(101, "Red", "a.mp4"), videoEntry(202, "Blue", "b.mp4"), videoEntry(303, "Unused", "c.mp4"),
    ] }), { status: 200 });
    if (target.host === "videos.pexels.com") {
      return new Response(new Uint8Array(target.pathname.endsWith("a.mp4") ? clipA : clipB), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  const clock = () => "2026-10-27T00:00:00.000Z";
  const catalog = () => ({ "render:ordered_concat": { binding: null, quoteMinor: 0, priceKind: "bounded" as const, validate: realRenderValidator, probeRenderInputs: true } });
  const runtime = await createAgentRuntime({
    dataDir: directory, skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [{ binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline-fixture", configurationRevisionId: "increment-a-offline" },
      name: "Faux 文本模型", kind: "text" as const, features: ["chat", "tools"], availability: "configured" as const,
      verificationNote: "离线 Faux 文本", isDefault: true }],
    defaultModelId: FAUX_TEXT_MODEL, clock, materials: { stockFetch: pexelsFetch },
    media: { autoStart: false, factory: (db, blobs) => ({
      port: new LocalRenderPort(db, blobs, clock, { workRoot: path.join(directory, "media-work") }),
      catalog, models: () => [],
    }) },
  });
  t.after(async () => { await runtime.close(); await rm(directory, { recursive: true, force: true }); });
  savePexelsServiceSettings(runtime.database, clock, "local-owner", { commandId: "enable", expectedRevision: 0, enabled: true, apiKey: "key" });
  const conversationId = runtime.service.createConversation("local-owner", { commandId: cmd(), title: "A/B/A" }).conversation.id;

  // 请求 1：搜索（三个候选）→ 只采用 A/B → 正式交付两段；未采用候选 C 不进任何来源。
  runtime.host.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("search_materials", { query: "road", kind: "video", limit: 5 })]),
    context => fauxAssistantMessage([fauxToolCall("import_material", { candidateId: toolJsons<MaterialSearchResult>(context, "search_materials")[0]!.results[0]!.candidateId })]),
    context => fauxAssistantMessage([fauxToolCall("import_material", { candidateId: toolJsons<MaterialSearchResult>(context, "search_materials")[0]!.results[1]!.candidateId })]),
    context => { const [first, second] = toolJsons<MaterialImportResult>(context, "import_material"); return fauxAssistantMessage([fauxToolCall("deliver_artifacts", { items: [
      { mode: "create", title: "片段 A", kind: "video", content: { format: "media_reference", blobId: first!.blobId } },
      { mode: "create", title: "片段 B", kind: "video", content: { format: "media_reference", blobId: second!.blobId } },
    ] })]); },
    fauxAssistantMessage("两段都已交付。"),
  ]);
  await runtime.service.sendMessage("local-owner", conversationId, input("采用前两段并交付"));
  await waitFor(() => count(runtime.database, "requests", `conversation_id='${conversationId}' AND state IN ('queued','running')`) === 0);
  const artifacts = runtime.service.snapshot("local-owner", conversationId).artifacts.items.filter(item => item.kind === "video");
  assert.equal(artifacts.length, 2);
  // 快照列表顺序不等于交付顺序；按标题定位 A/B，spec 冻结的顺序才是断言对象。
  const clipAArtifact = artifacts.find(item => item.title === "片段 A")!, clipBArtifact = artifacts.find(item => item.title === "片段 B")!;
  assert.ok(clipAArtifact && clipBArtifact);
  const clipARevision = runtime.service.readRevision("local-owner", clipAArtifact.id, clipAArtifact.revisionId);
  const clipBRevision = runtime.service.readRevision("local-owner", clipBArtifact.id, clipBArtifact.revisionId);
  assert.deepEqual((clipARevision.content as { sources?: Array<{ assetId: string }> }).sources?.map(source => source.assetId), ["101"]);

  // 请求 2：明确免费受理 ordered_concat A/B/A，已有认可不重复确认费用。
  const confirmed = seedConfirmedWork(runtime.database, clock(), { ownerId: "local-owner", conversationId }, "A/B/A 成片");
  const renderSpec = (order: Array<{ artifactId: string; revisionId: string; digest: string }>): ProductionIntent => {
    const sources = order.map(ref => ({ kind: "artifact_revision" as const, artifactId: ref.artifactId, revisionId: ref.revisionId, digest: ref.digest }));
    const inputs = order.map(ref => ({ kind: "artifact_revision" as const, artifactId: ref.artifactId, revisionId: ref.revisionId, digest: ref.digest }));
    return {
      workId: confirmed.workId, title: "A/B/A 成片",
      inputSources: sources, reviewInputs: [confirmed.reviewInput], purpose: "production", scope: "按认可顺序把两段素材拼成正式成片",
      operations: [{ operationId: "render", outputSlot: "final", kind: "render", model: null,
        inputs: inputs as ProductionIntent["operations"][number]["inputs"],
        maxCreateAttempts: 1,
        parameters: { assembly: "ordered_concat", format: "mp4", width: 1280, height: 720, fps: 24 } }],
      finalOutput: { operationId: "render", outputSlot: "final" },
      outputTarget: finalVideoTarget(),
      maxSpend: { currency: "CNY", amountMinor: 0 },
    };
  };
  runtime.host.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("render_project", renderProjectArgs(renderSpec([
      { artifactId: clipAArtifact.id, revisionId: clipAArtifact.revisionId, digest: clipARevision.digest },
      { artifactId: clipBArtifact.id, revisionId: clipBArtifact.revisionId, digest: clipBRevision.digest },
      { artifactId: clipAArtifact.id, revisionId: clipAArtifact.revisionId, digest: clipARevision.digest },
    ])))]),
    context => { localRenderSummary(context); return fauxAssistantMessage("成片已受理。"); },
  ]);
  await runtime.service.sendMessage("local-owner", conversationId, input("按 A/B/A 准备成片"));
  await waitFor(() => count(runtime.database, "requests", `conversation_id='${conversationId}' AND state IN ('queued','running')`) === 0);
  const runsSnapshot = runtime.service.snapshot("local-owner", conversationId).runs.items;
  assert.equal(runsSnapshot.length, 1);
  const prepared = { runId: runsSnapshot[0]!.id, state: runsSnapshot[0]!.state };
  assert.equal(prepared.state, "queued");

  // 唯一免费 run → 真实 FFmpeg 渲染；不新增提案、授权或费用。
  assert.equal(count(runtime.database, "production_runs"), 1);
  assert.equal(count(runtime.database, "proposals"), 0);
  assert.equal(count(runtime.database, "authorizations"), 0);
  let finished = runtime.service.getRun("local-owner", prepared.runId);
  assert.equal(finished.finance, null);
  for (let i = 0; i < 40 && !["succeeded", "failed", "cancelled"].includes(finished.state); i++) {
    await runtime.worker!.pollOnce();
    finished = runtime.service.getRun("local-owner", prepared.runId);
  }
  assert.equal(finished.state, "succeeded");
  const output = finished.outputRevisions.at(-1)!;
  const readOutput = () => runtime.service.readRevision("local-owner", output.artifactId, output.revisionId);
  const outputRevision = readOutput();
  assert.equal(outputRevision.content.format, "media");
  if (outputRevision.content.format !== "media") return;
  assert.equal(outputRevision.content.mimeType, "video/mp4");
  const assetIds = outputRevision.content.sources?.map(source => source.assetId);
  assert.deepEqual(assetIds, ["101", "202"], "来源只 A/B，按首次出现顺序去重");
  assert.ok(!JSON.stringify(outputRevision.content.sources).includes("303"), "未采用候选不混入");
  assert.deepEqual(readOutput().content, outputRevision.content, "再次读取（刷新）来源保持");
});

test("ISS-04 导入和落库存储 512 MiB 真实可解码视频时保持流式内存与事件循环上限", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-stock-large-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const clip = path.join(directory, "clip.mp4");
  const source = path.join(directory, "source.mp4");
  const bytes = 512 * 1024 ** 2;
  await makeClip(clip, "blue", 4, 1);
  await sizedMp4(clip, source, bytes, 1);
  // 供应商端在独立进程发送文件，本进程的 RSS 只测真实 fetch 接收、探测与落库。
  const provider = spawn(process.execPath, ["-e", `
    const fs = require("node:fs"), http = require("node:http");
    http.createServer((req, res) => {
      if (req.url.startsWith("/v1/videos/search")) { res.setHeader("content-type","application/json"); res.end(process.argv[2]); return; }
      res.writeHead(200, { "content-length": fs.statSync(process.argv[1]).size, "content-type": "video/mp4" });
      fs.createReadStream(process.argv[1]).pipe(res);
    }).listen(0, "127.0.0.1", function() { console.log(this.address().port); });
  `, source, JSON.stringify({ videos: [videoEntry(71, "Large", "video.mp4")] })], { stdio: ["ignore", "pipe", "inherit"] });
  const closed = once(provider, "exit");
  t.after(async () => { provider.kill(); await closed; });
  const port = Number(String((await once(provider.stdout, "data"))[0]).trim());
  assert.ok(port > 0);

  const previous = getGlobalDispatcher();
  const local = new Agent();
  const mapped = local.compose(dispatch => (opts, handler) => {
    assert.ok(["api.pexels.com", "videos.pexels.com"].includes(new URL(String(opts.origin)).host));
    return dispatch({ ...opts, origin: `http://127.0.0.1:${port}` }, handler);
  });
  setGlobalDispatcher(mapped);
  t.after(async () => { setGlobalDispatcher(previous); await local.close(); });
  const a = await assembleOfflineAgent({ dataDir: directory, uiOrigin: origin, media: { autoStart: false } });
  t.after(() => a.close());
  assert.ok(a.production);
  savePexelsServiceSettings(a.database, systemClock, "local-owner", { commandId: cmd(), expectedRevision: 0, enabled: true, apiKey: "fixture" });
  const owner = "local-owner";
  const conversationId = a.service.createConversation(owner, { commandId: cmd(), title: "大文件实测" }).conversation.id;
  let candidateId = "";
  a.faux!.setResponses([fauxAssistantMessage([fauxToolCall("search_materials", { kind: "video", query: "large", limit: 1, provider: "pexels" })]),
    context => { candidateId = lastToolJson<MaterialSearchResult>(context).results[0]!.candidateId; return fauxAssistantMessage("已找到视频。"); }]);
  await a.service.sendMessage(owner, conversationId, input("搜索视频"));
  await done(a, conversationId);
  assert.ok(candidateId);
  let result: MaterialImportResult | undefined;
  a.faux!.setResponses([fauxAssistantMessage([fauxToolCall("import_material", { candidateId })]),
    context => { result = lastToolJson<MaterialImportResult>(context); return fauxAssistantMessage("已采用。"); }]);
  const initial = process.memoryUsage.rss();
  let peak = initial;
  const monitor = monitorEventLoopDelay({ resolution: 4 });
  const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage.rss()); }, 5);
  monitor.enable();
  try {
    await a.service.sendMessage(owner, conversationId, input("采用这段视频"));
    await waitFor(() => activeRequests(a, conversationId) === 0, 60_000);
    assert.ok(result, "应收到真实下载、探测、登记后的素材");
    const imported = a.production.blobs.get(owner, result.blobId);
    assert.equal(imported.size_bytes, bytes);
    // 模拟编码器写完一个独立成片，此处只改变合法 free box 的内容。
    const handle = await open(source, "r+");
    try { await handle.write(Buffer.from([2]), 0, 1, bytes - 1); } finally { await handle.close(); }
    const output = await a.production.blobs.persistFromFileAsync(owner, conversationId, source, "video/mp4", result.durationMs);
    assert.notEqual(output.digest, imported.digest);
    assert.equal((await stat(a.production.blobs.filePath(output.digest))).size, bytes);
    const rssMiB = (Math.max(peak, process.memoryUsage.rss()) - initial) / 1024 ** 2;
    const lagP99Ms = monitor.percentile(99) / 1e6;
    console.log("ISS-04 512 MiB", JSON.stringify({ importBytes: imported.size_bytes, outputBytes: output.size_bytes, rssMiB, lagP99Ms, samples: monitor.count }));
    assert.ok(monitor.count > 0);
    assert.ok(rssMiB < 64, String(rssMiB));
    assert.ok(lagP99Ms < 20, String(lagP99Ms));
  } finally { clearInterval(sampler); monitor.disable(); }
});
