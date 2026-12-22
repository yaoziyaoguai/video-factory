import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, type FauxResponseStep, type TranscriptContext } from "@earendil-works/pi-ai";
import { createAgentRuntime, type AgentRuntime, type AgentRuntimeOptions } from "../src/server/agent/assembly.js";
import { RealMediaGateway } from "../src/server/agent/ark-media.js";
import { getArtifactRow, insertRevision, type QuoteCatalog } from "../src/server/agent/artifact-store.js";
import { emptyReferences, insertMessage, nextSeq } from "../src/server/agent/conversation-store.js";
import { requireWork } from "../src/server/agent/creative-work.js";
import { getContinuationForProposal } from "../src/server/agent/director/continuation.js";
import type { ReviewMediaResult } from "../src/server/agent/director/media-review.js";
import {
  allowsPureSpeechProposalDespiteRenderDeferral,
  allowsPureTextNewVideoProposalDespitePreservedShotNoRedo,
  assessCandidateReviewIntent,
  assessMediaReadIntent,
  extractExplicitVersionNumbers,
  forbidsExtraPaidProduction,
  hasExplicitRevisionInstruction,
  isTranscriptInspectionAuthorized,
  isWatchOnlyInstruction,
} from "../src/server/agent/director/review-intent.js";
import { hasExplicitFlowEditInstruction } from "../src/server/agent/flow-edit-intent.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import {
  FLOW_VIDEO_BASE_URL,
  flowVideoBinding,
  flowVideoCatalogEntry,
  flowVideoProfile,
  mixedRenderCatalogEntry,
} from "../src/server/agent/media-config.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import type { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { consumeSubmitPermit } from "../src/server/agent/submit-permit.js";
import { createSubtitle } from "../src/server/agent/subtitle-service.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import type { MediaExecutionPort } from "../src/shared/agent/ports.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";

const runExec = promisify(execFile);
const ownerId = "local-owner";
const clock = () => "2026-12-17T00:00:00.000Z";
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

let seq = 0;
const cmd = () => `dir-rev-${++seq}`;
const asJsonArgs = <T,>(value: T): Record<string, never> => JSON.parse(JSON.stringify(value)) as Record<string, never>;

const FAUX_TEXT_ENTRY = {
  binding: {
    providerId: FAUX_PROVIDER,
    modelId: FAUX_TEXT_MODEL,
    connectionId: "offline-fixture",
    configurationRevisionId: "director-review-test",
  },
  name: "Faux 文本模型",
  kind: "text" as const,
  features: ["chat", "tools"],
  availability: "configured" as const,
  verificationNote: "离线 Faux 文本",
  isDefault: true,
};

type ToolPart = { type: string; text?: string; data?: string; mimeType?: string };
type CapturedToolResult = { isError: boolean; parts: ToolPart[] };

function lastToolResult(ctx: TranscriptContext): CapturedToolResult {
  const result = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
  return { isError: result.isError, parts: result.content as ToolPart[] };
}

function textsOf(parts: readonly ToolPart[]): string[] {
  return parts.filter(p => p.type === "text").map(p => p.text ?? "");
}

function imagesOf(parts: readonly ToolPart[]): ToolPart[] {
  return parts.filter(p => p.type === "image");
}

async function waitIdle(runtime: AgentRuntime, conversationId: string): Promise<void> {
  for (let i = 0; i < 600; i++) {
    const pending = runtime.database.prepare(
      "SELECT COUNT(*) FROM requests WHERE conversation_id = ? AND state IN ('queued','running')",
    ).pluck().get(conversationId) as number;
    if (pending === 0) return;
    await sleep(15);
  }
  throw new Error(`conversation ${conversationId} did not become idle`);
}

async function sendTurn(
  runtime: AgentRuntime,
  conversationId: string,
  text: string,
  steps: FauxResponseStep[],
  extra: Record<string, unknown> = {},
): Promise<string> {
  runtime.host.faux!.setResponses(steps);
  const sent = await runtime.service.sendMessage(ownerId, conversationId, {
    commandId: cmd(),
    text,
    target: null,
    skillId: null,
    proposalRef: null,
    mode: "new",
    steerRequestId: null,
    ...extra,
  });
  await waitIdle(runtime, conversationId);
  const req = runtime.database.prepare("SELECT state FROM requests WHERE id = ?").get(sent.receipt.requestId) as { state: string };
  assert.equal(req.state, "completed", `请求应完成: ${text}`);
  return sent.receipt.requestId;
}

async function seedMediaArtifact(
  runtime: AgentRuntime,
  blobs: ProductionBlobs,
  conversationId: string,
  file: string,
  mimeType: "video/mp4" | "audio/wav" | "audio/mpeg" | "image/png",
  durationMs: number | null,
  options: {
    title?: string;
    workId?: string | null;
    secondFile?: string;
    uploadFileName?: string;
    dub?: { text: string; boundaries: Array<{ text: string; offsetMs: number; durationMs: number }> };
  } = {},
): Promise<{ artifactId: string; revisionId: string; v2RevisionId?: string; blobId: string; digest: string }> {
  const bytes = await readFile(file);
  const blob = blobs.persist(ownerId, conversationId, bytes, mimeType, durationMs);
  const content: Record<string, unknown> = {
    format: "media",
    blobId: blob.id,
    mimeType,
    durationMs,
    ...(options.uploadFileName
      ? {
          upload: {
            fileName: options.uploadFileName,
            sizeBytes: bytes.length,
            rights: "owned_or_licensed",
          },
        }
      : {}),
    ...(options.dub
      ? {
          dub: {
            text: options.dub.text,
            voice: "zh-CN-XiaoxiaoNeural",
            rate: "+0%",
            granularity: "word",
            boundaries: options.dub.boundaries,
          },
        }
      : {}),
  };
  const artifactId = newAgentId("art");
  const revisionId = newAgentId("rev");
  const now = clock();
  const db = runtime.database;
  const kind = mimeType.startsWith("video/") ? "video" : mimeType.startsWith("image/") ? "image" : "audio";
  db.prepare(
    `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    artifactId,
    conversationId,
    ownerId,
    options.title ?? options.uploadFileName ?? "测试媒体",
    kind,
    options.workId ?? null,
    revisionId,
    1,
    nextSeq(db, "artifacts", conversationId),
    now,
    now,
  );
  db.prepare(
    `INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,created_at,origin_kind)
     VALUES(?,?,1,NULL,?,?,?,?)`,
  ).run(revisionId, artifactId, digestOf(content), canonicalJson(content), now, options.uploadFileName ? "user_upload" : "delivered");

  let v2RevisionId: string | undefined;
  if (options.secondFile) {
    const bytes2 = await readFile(options.secondFile);
    const blob2 = blobs.persist(ownerId, conversationId, bytes2, mimeType, durationMs);
    const content2 = { format: "media", blobId: blob2.id, mimeType, durationMs };
    v2RevisionId = newAgentId("rev");
    db.prepare(
      `INSERT INTO artifact_revisions(id,artifact_id,revision_number,base_revision_id,run_id,digest,content_json,created_at)
       VALUES(?,?,2,?,NULL,?,?,?)`,
    ).run(v2RevisionId, artifactId, revisionId, digestOf(content2), canonicalJson(content2), now);
    db.prepare("UPDATE artifacts SET head_revision_id=?, head_revision_number=2 WHERE id=?")
      .run(v2RevisionId, artifactId);
  }
  return { artifactId, revisionId, ...(v2RevisionId ? { v2RevisionId } : {}), blobId: blob.id, digest: blob.digest };
}

async function until(condition: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
    await sleep(25);
  }
}

test("1. 自然审片/比较/返修与整片授权意图门控：正例、区间、禁外发、只看、先确认、引文与版本", () => {
  // 真实复杂委托：90s 是成片目标时长，绝不能误当 allowedTimesMs 或 ambiguousTime，同时允许缩略图与对白审片。
  const wholeFilmText =
    "把这些人物原片、展厅和工厂画面剪成一条约90秒的横屏1080p企业参观导览，直接交完整可继续修改的成片。对照各段选同一造型，检查穿帮。可以用本次素材的必要缩略图和对白片段给当前模型对照选镜、审片。";
  const wholeFilmGate = assessMediaReadIntent(wholeFilmText, "video");
  assert.equal(wholeFilmGate.restricted, false);
  assert.equal(wholeFilmGate.requested, true);
  assert.equal(wholeFilmGate.ambiguousTime, false);
  assert.deepEqual(wholeFilmGate.allowedTimesMs, []);
  assert.deepEqual(wholeFilmGate.allowedRangesMs, []);
  assert.equal(wholeFilmGate.allowComparisonContext, true);
  assert.equal(isTranscriptInspectionAuthorized(wholeFilmText).allowed, true);

  // 直接局部换画：允许本地 patch，但无看帧/审片动词，绝不自动外发画面或转写给模型。
  const localReplaceText = "00:33-00:37的主角不对，换成之前穿蓝裙子的那个，配音和字幕别动。";
  assert.equal(hasExplicitFlowEditInstruction(localReplaceText), true);
  const localReplaceGate = assessMediaReadIntent(localReplaceText, "video");
  assert.equal(localReplaceGate.requested, false);
  assert.equal(localReplaceGate.ambiguousTime, false);
  assert.deepEqual(localReplaceGate.allowedRangesMs, [{ startMs: 33_000, endMs: 37_000 }]);
  assert.equal(isTranscriptInspectionAuthorized(localReplaceText).allowed, false);

  // “请看第12秒到15秒的画面”必须放行区间读取，且不给相邻对照帧权限。
  const rangeOnlyGate = assessMediaReadIntent("请看第12秒到15秒的画面", "video");
  assert.equal(rangeOnlyGate.restricted, false);
  assert.equal(rangeOnlyGate.requested, true);
  assert.equal(rangeOnlyGate.ambiguousTime, false);
  assert.deepEqual(rangeOnlyGate.allowedRangesMs, [{ startMs: 12_000, endMs: 15_000 }]);
  assert.equal(rangeOnlyGate.allowComparisonContext, false);

  // 真实复合指令：看区间 + 与其他出镜比较 + 明确局部返修。
  const compareAndFixText = "你看下 12 秒到 18 秒的角色和其他出镜的角色不一样 这个地方要修的";
  const compareAndFixGate = assessMediaReadIntent(compareAndFixText, "video");
  assert.equal(compareAndFixGate.restricted, false);
  assert.equal(compareAndFixGate.requested, true);
  assert.equal(compareAndFixGate.ambiguousTime, false);
  assert.deepEqual(compareAndFixGate.allowedRangesMs, [{ startMs: 12_000, endMs: 18_000 }]);
  assert.equal(compareAndFixGate.allowComparisonContext, true);
  assert.equal(compareAndFixGate.explicitRevision, true);
  assert.equal(compareAndFixGate.watchOnly, false);
  assert.equal(compareAndFixGate.confirmFirst, false);
  assert.equal(hasExplicitRevisionInstruction(compareAndFixText), true);
  assert.equal(hasExplicitFlowEditInstruction(compareAndFixText), true);

  // 长稿数字、年份冒号标题与画幅比例不干扰明确区间解析。
  const scriptWithNumbers = "2026：3个亮点，比例 16:9，总时长 1:30，预算300万，增长15%，请看 00:12-00:18 画面";
  const numGate = assessMediaReadIntent(scriptWithNumbers, "video");
  assert.equal(numGate.requested, true);
  assert.equal(numGate.ambiguousTime, false);
  assert.deepEqual(numGate.allowedRangesMs, [{ startMs: 12_000, endMs: 18_000 }]);

  // 真实剪辑与局部换画语句（含主控实测多句与业务名词）：现有素材剪成完整目标、讲解员/公司介绍/教学活动/产品演示不误拦、省略宾语换画保声、带“的”字的裁片头。
  for (const okEdit of [
    "把这些人物原片和工厂画面剪成一条约90秒的横屏企业导览。",
    "把这些人物原片和工厂画面剪成一条约90秒的横屏企业导览。按附图中讲解员的米白西装。",
    "把这些人物原片和工厂画面剪成一条约90秒的横屏企业导览。长讲解稿里客户说体验很好，保留公司介绍和产品演示画面。",
    "把公司介绍和教学活动这两段实拍剪成 30 秒横屏视频，保留产品演示画面。",
    "用同一批里穿蓝外套的备选换掉，别动声音和字幕。",
    "删掉片头的 3 秒，保留原声。",
    "把这段换掉，声音和字幕不要改。",
  ]) {
    assert.equal(hasExplicitFlowEditInstruction(okEdit), true, `应放行明确剪辑/换画指令: ${okEdit}`);
    assert.equal(isWatchOnlyInstruction(okEdit), false, `保声/保字幕否定不得误判为只看: ${okEdit}`);
  }
  // 保留：纯长时长生成、全权生成委托（走 continuation 非直剪）、话术教学、询问、引文、换行转述与先确认均不自动剪。
  for (const noEdit of [
    "用 Flow 生成一条约90秒的横屏企业导览。",
    "全权委托你用Flow做一条20秒完整成片",
    "讲解一下怎么把这些原片剪成90秒企业导览",
    "教我怎么用穿蓝外套的备选换掉这段",
    "把这些人物原片和工厂画面剪成一条约90秒的横屏企业导览可以吗？",
    "同事说“用同一批里穿蓝外套的备选换掉”",
    "同事说：\n把这些人物原片剪成 90 秒企业导览。",
    "删掉片头的 3 秒，保留原声，确认后再出片。",
  ]) {
    assert.equal(hasExplicitFlowEditInstruction(noEdit), false, `必须继续拦截: ${noEdit}`);
  }

  // 负向边界：只看、先确认、禁外发、后置否定、保留/烧录字幕不误授转写、引文、他人转述、版本号解析、禁止追加付费。
  for (const blockedTranscript of [
    "保留字幕，看看画面。",
    "保留原声或对白，看看第 1 秒到第 4 秒的画面。",
    "看看第 1 秒到第 4 秒的画面并保留原声或对白。",
    "看看第 1 秒到第 4 秒的画面原声或对白都保留。",
    "烧录字幕，帮我检查一下画面。",
    "检查一下带字幕的视频画面。",
    "只看画面。",
    "只看第 1 秒到第 4 秒的画面。",
    "只看第 1 秒到第 4 秒的画面，顺便核对一下对白。",
    "仅需看画面，字幕不用发，检查画面口型。",
    "片子和字幕都不用外发，检查一下声画。",
    "禁止外发，可以看第 1 秒到第 4 秒的画面和对白。",
    "不要把第 1 秒到第 4 秒的画面和对白发给模型。",
    "不可以看第 1 秒到第 4 秒的画面和对白。",
    "不要看第 1 秒到第 4 秒的画面和对白。",
    "对白别传给模型，看看画面就行。",
    "不要外发给模型，核对一下口播字幕",
    "他说“帮我核对一下口播字幕有没有漏读”",
  ]) {
    assert.equal(isTranscriptInspectionAuthorized(blockedTranscript).allowed, false, `不得授权转写外发: ${blockedTranscript}`);
  }
  // “仅需看画面，字幕不用发，检查画面口型。”仅禁字幕，仍允许查看视频画面；“片子和字幕都不用外发”则全局双禁。
  assert.equal(assessMediaReadIntent("仅需看画面，字幕不用发，检查画面口型。", "video").restricted, false);
  assert.equal(assessMediaReadIntent("仅需看画面，字幕不用发，检查画面口型。", "video").requested, true);
  assert.equal(assessMediaReadIntent("仅需看画面，字幕不用发，检查画面口型。", "subtitles").restricted, true);
  assert.equal(assessMediaReadIntent("片子和字幕都不用外发，检查一下声画。", "video").restricted, true);
  assert.equal(assessMediaReadIntent("片子和字幕都不用外发，检查一下声画。", "subtitles").restricted, true);
  assert.equal(assessMediaReadIntent("不要把第 1 秒到第 4 秒的画面和对白发给模型。", "video").restricted, true);
  assert.equal(assessMediaReadIntent("不可以看第 1 秒到第 4 秒的画面和对白。", "video").restricted, true);
  // 正向转写授权保持放行。
  for (const allowedTranscript of [
    wholeFilmText,
    "可以用本次素材的必要缩略图和对白片段给当前模型对照选镜、审片。",
    "帮我审一下刚才合成的成片，可以看第 1 秒到第 4 秒的画面和对白；然后把第 1 镜做水平镜像并把 1 秒到 2.5 秒的右下角做局部柔化遮罩，原声尽量直拷贝保音。",
    "可以看第 1 秒到第 4 秒的画面和对白",
    "可以看 00:01:10 到 00:01:25 的画面和对白",
    "请看第 1 秒到第 4 秒的画面和对白",
    "保留字幕，同时核对一下字幕有没有错字。",
    "请核对 12 到 18 秒的对白有没有漏读数字。",
  ]) {
    assert.equal(isTranscriptInspectionAuthorized(allowedTranscript).allowed, true, `应放行明确转写审稿授权: ${allowedTranscript}`);
  }
  assert.equal(isWatchOnlyInstruction("只看 12 秒到 18 秒，别修"), true);
  for (const politeWatchOnly of [
    "先只帮我看看原片，别生成。",
    "只帮我看一眼原片",
    "仅帮我们检查一下原片",
    "只替我核对一下第 3 到 6 秒",
    "只看一眼原片",
  ]) {
    assert.equal(isWatchOnlyInstruction(politeWatchOnly), true, `受限礼貌修饰只看句应判只看: ${politeWatchOnly}`);
  }
  for (const notWatchOnly of [
    "只要帮我看看没问题就剪成成片",
    "只用现有素材剪成成片，别生成新素材",
    "写一版脚本，只给我看",
    "不仅帮我检查原片，还要直接修掉第 2 镜",
    "同事说“先只帮我看看原片，别生成。”，你直接帮我剪成成片",
    "只保留旧原声和第 2 镜锁点，不要加背景音乐，直接剪成成片",
  ]) {
    assert.equal(isWatchOnlyInstruction(notWatchOnly), false, `非只看正反例不得误判为只看: ${notWatchOnly}`);
  }
  assert.equal(hasExplicitFlowEditInstruction("只看 12 秒到 18 秒，别修"), false);
  assert.equal(assessMediaReadIntent("看下 12 到 18 秒，先给我方案确认后再修", "video").confirmFirst, true);
  assert.equal(hasExplicitFlowEditInstruction("看下 12 到 18 秒，先给我方案确认后再修"), false);
  assert.equal(assessMediaReadIntent("不要外发给模型，看看 12 到 18 秒", "video").restricted, true);
  assert.equal(hasExplicitFlowEditInstruction("不要修 12 到 18 秒"), false);
  assert.equal(assessMediaReadIntent("他说“你看下 12 秒到 18 秒的角色不一样，这个地方要修的”", "video").requested, false);
  assert.equal(hasExplicitFlowEditInstruction("他说“你看下 12 秒到 18 秒的角色不一样，这个地方要修的”"), false);
  assert.deepEqual(extractExplicitVersionNumbers("检查 v2 的第 12 到 18 秒"), [2]);
  assert.deepEqual(extractExplicitVersionNumbers("LTX-2.5 生成的 v1.2 样片"), []);
  assert.deepEqual(extractExplicitVersionNumbers("核对第 3 版成片"), [3]);
  assert.equal(forbidsExtraPaidProduction("不要追加付费，用现有素材直接合成"), true);

  // ④c 精准区分“不发文字方案”与“不外发”，并在独立明确查看授权下消歧纯成片编排时长；保留全部 9 种外发否定、“只看前4秒”等范围限制与跨会话边界。
  const allowNoPlan = "你可以查看本项目所需的原片画面、台词和字幕。请直接执行到成片，不用再发文字方案。";
  const allowNoPlanVideo = assessMediaReadIntent(allowNoPlan, "video");
  const allowNoPlanSub = assessMediaReadIntent(allowNoPlan, "subtitles");
  assert.equal(allowNoPlanVideo.globalOutboundRestricted, false);
  assert.equal(allowNoPlanVideo.restricted, false);
  assert.equal(allowNoPlanVideo.requested, true);
  assert.equal(allowNoPlanVideo.ambiguousTime, false);
  assert.equal(allowNoPlanSub.globalOutboundRestricted, false);
  assert.equal(allowNoPlanSub.restricted, false);
  assert.equal(allowNoPlanSub.requested, true);
  assert.equal(allowNoPlanSub.ambiguousTime, false);
  assert.equal(isTranscriptInspectionAuthorized(allowNoPlan).allowed, true);
  // 真实完整试片指令（含临时换模、60秒版 MP4 交付、以前面最后一版 90 秒基线、配音（59.856秒）附注、独立查看授权、前4秒编排与不用再发文字方案）：
  // 绝不把 60 秒/90 秒/59.856 秒/前4秒误判为采样时刻或 ambiguousTime。
  const fullWithEditPlacement =
    "这次用 gemini-4-neon 处理改片。现在直接剪辑、混音、渲染并交付 60 秒版 MP4。以前面最后一版 90 秒的导览为基线，旧版保留。附件是已听过、确认使用的新版完整配音（59.856秒）和同一人物的全新开场 Flow 原片。你可以查看本项目所需的原片画面、台词和字幕。前4秒用新开场挥手口播，再切展厅。请直接执行到成片，不用再发文字方案。";
  const editPlaceVideo = assessMediaReadIntent(fullWithEditPlacement, "video");
  assert.equal(editPlaceVideo.requested, true);
  assert.equal(editPlaceVideo.restricted, false);
  assert.equal(editPlaceVideo.globalOutboundRestricted, false);
  assert.equal(editPlaceVideo.ambiguousTime, false);
  assert.deepEqual(editPlaceVideo.allowedTimesMs, []);
  assert.deepEqual(editPlaceVideo.allowedRangesMs, []);
  assert.equal(assessMediaReadIntent(fullWithEditPlacement, "subtitles").ambiguousTime, false);
  assert.deepEqual(assessMediaReadIntent(fullWithEditPlacement, "subtitles").allowedTimesMs, []);
  assert.equal(isTranscriptInspectionAuthorized(fullWithEditPlacement).allowed, true);
  // 缩短形式与配音时长括号附注均准确放行；但显式“请看第59.856秒”“视频（第59.856秒）”必须保留精确采样限制。
  const shortEditPlacement =
    "附件是已听过、确认使用的新版完整配音（59.856秒）和同一人物的全新开场 Flow 原片。你可以查看本项目所需的原片画面、台词和字幕。前4秒用新开场挥手口播，再切展厅。请直接执行到成片，不用再发文字方案。";
  assert.equal(assessMediaReadIntent(shortEditPlacement, "video").ambiguousTime, false);
  assert.deepEqual(assessMediaReadIntent(shortEditPlacement, "video").allowedTimesMs, []);
  assert.deepEqual(assessMediaReadIntent("请看第59.856秒画面", "video").allowedTimesMs, [59_856]);
  assert.deepEqual(assessMediaReadIntent("请查看视频（第59.856秒）画面", "video").allowedTimesMs, [59_856]);
  assert.deepEqual(assessMediaReadIntent("请查看原片（4秒）这一帧，其他不看", "video").allowedTimesMs, [4_000]);
  assert.deepEqual(assessMediaReadIntent("请查看视频（4秒）那个点的画面", "video").allowedTimesMs, [4_000]);
  assert.deepEqual(assessMediaReadIntent("请查看配音（4秒）处的画面", "video").allowedTimesMs, [4_000]);
  assert.deepEqual(assessMediaReadIntent("附件是原片（时长15秒），请查看原片画面", "video").allowedTimesMs, []);
  // “只看前4秒”“只允许读前4秒”等范围限定或带精确时刻基线表达必须继续拒绝/限范围，绝不扩大外发。
  assert.deepEqual(assessMediaReadIntent("以最后一版第 12 秒的画面为基线，看看画面", "video").allowedTimesMs, [12_000]);
  for (const restrictedRelative of [
    "只看前4秒",
    "只允许读前4秒",
    "你可以查看本项目所需的原片画面、台词和字幕。只看前4秒。",
    "你可以查看本项目所需的原片画面、台词和字幕。只允许读前4秒。",
    "你可以查看本项目所需的原片画面、台词和字幕。前4秒用新开场挥手口播，但只允许读前4秒。",
    "你可以查看前4秒的画面。前4秒用新开场挥手口播，再切展厅。",
    "前4秒用新开场挥手口播，再切展厅。",
  ]) {
    const gated = assessMediaReadIntent(restrictedRelative, "video");
    assert.equal(gated.ambiguousTime || !gated.requested || gated.restricted, true, `必须继续限范围或拒绝: ${restrictedRelative}`);
    if (gated.requested) {
      assert.equal(gated.ambiguousTime, true, `相对范围限制必须保持 ambiguousTime 拦截: ${restrictedRelative}`);
    }
  }
  // 跨会话备选授权绝不因不发文字方案被放大。
  const candCheck = assessCandidateReviewIntent(allowNoPlan);
  assert.equal(candCheck.visualAllowed, false);
  assert.equal(candCheck.transcriptAllowed, false);
  // 指定时间范围仍严格锁定。
  const scopedNoPlan = assessMediaReadIntent("你可以查看 12 到 18 秒的原片画面，请直接执行到成片，不用再发文字方案。", "video");
  assert.equal(scopedNoPlan.globalOutboundRestricted, false);
  assert.deepEqual(scopedNoPlan.allowedRangesMs, [{ startMs: 12_000, endMs: 18_000 }]);

  // 全部外发否定反例继续严格拦截（保留原否定门禁词表）。
  const baseInspect = "你可以查看本项目所需的原片画面、台词和字幕。";
  for (const forbiddenTail of [
    "请别发出去",
    "不允许传出去",
    "不要发送",
    "别发给外人",
    "不要让模型处理",
    "不用再发文字方案给模型",
    "不用再发文字方案，请别发出去",
    "不用再发文字方案和视频",
    "他说不用再发文字方案，别发出去",
  ]) {
    const blocked = assessMediaReadIntent(`${baseInspect}${forbiddenTail}`, "video");
    assert.equal(blocked.globalOutboundRestricted, true, `必须拦截外发否定: ${forbiddenTail}`);
    assert.equal(blocked.restricted, true, `必须限制读帧: ${forbiddenTail}`);
    assert.equal(isTranscriptInspectionAuthorized(`${baseInspect}${forbiddenTail}`).allowed, false, `必须拦截转写: ${forbiddenTail}`);
  }

  // ④a 纯配音提案放行收窄：仅明确非含混纯配音请求且仅暂缓渲染/剪辑时放行，只看/禁配音/含混条件/文案/引用/后到停止均拒绝。
  assert.equal(allowsPureSpeechProposalDespiteRenderDeferral(["先只做一条完整普通话配音和配套的同步字幕供我校对，先不渲染。"]), true);
  for (const deniedSpeech of [
    ["只看 3 到 6 秒，别改也别渲染"],
    ["先不渲染，请帮我准备配音文案"],
    ["先不渲染，顺便做条配音"],
    ["先不渲染，要不先做条配音"],
    ["如果可以的话先做条配音，先不渲染"],
    ["先做条配音还是先剪片，先不渲染"],
    ["先给我方案确认后再做配音，先不渲染"],
    ["先不渲染，先别改也先做条配音"],
    ["先只做一条完整普通话配音，先不渲染，不要配音"],
    ["先不渲染，无需重新生成原片或配音"],
    ["他说“先只做一条完整普通话配音，先不渲染”"],
  ]) {
    assert.equal(allowsPureSpeechProposalDespiteRenderDeferral(deniedSpeech), false, `必须拒绝含混或禁止的配音请求: ${deniedSpeech.join(" | ")}`);
  }
  assert.equal(
    allowsPureSpeechProposalDespiteRenderDeferral(["先只做一条完整普通话配音和配套的同步字幕供我校对，先不渲染。"], ["先停一下"]),
    false,
    "后到未消费停止消息必须收紧拒绝",
  );
  assert.equal(
    allowsPureSpeechProposalDespiteRenderDeferral(["先只做一条完整普通话配音和配套的同步字幕供我校对，先不渲染。"], ["不要做配音了"]),
    false,
    "后到未消费禁止配音必须收紧拒绝",
  );

  // ④b 局部精准识别：明确保留具体旧镜不重做 + 同一消息明确授权另做纯文生新视频原片（含仅后期剪辑延后），
  // 全局 isWatchOnlyInstruction 保持 true 不变，且引用转述/STOP/停手/只看/否定新镜/无新授权/混合编辑/后到停手全部继续拦截。
  const preserveAndNewPureTextPrompt =
    "保留 B 到 E，绝不重做。我明确授权制作以下3条此前未生成、互不相同的纯文生视频原片。只生成原片，后续剪辑等我说。";
  assert.equal(isWatchOnlyInstruction(preserveAndNewPureTextPrompt), true, "全局 watchOnly 语义必须维持不变");
  assert.equal(
    allowsPureTextNewVideoProposalDespitePreservedShotNoRedo([preserveAndNewPureTextPrompt]),
    true,
    "同消息明确保留具体旧镜且明确授权另做纯文生新原片时应放行独立 draft 提案准备",
  );
  assert.equal(
    allowsPureTextNewVideoProposalDespitePreservedShotNoRedo([
      `${preserveAndNewPureTextPrompt}\n1. First frame extreme close-up: a bright circle.`,
    ]),
    true,
  );
  // 纯文字/提示词层面的拼接/合并（明确限文字宾语，无视频剪辑/合并动作）不得误判为剪片。
  for (const allowedPromptCombine of [
    `${preserveAndNewPureTextPrompt} 只要把各句英文和公共风格拼到一起给每一镜，不需要解释与重写。`,
    `${preserveAndNewPureTextPrompt} 把提示词拼到一起。`,
    `${preserveAndNewPureTextPrompt} 把提示词拼到一起给每一镜。`,
    `${preserveAndNewPureTextPrompt} 把每条英文提示词与公共风格合并。`,
  ]) {
    assert.equal(
      allowsPureTextNewVideoProposalDespitePreservedShotNoRedo([allowedPromptCombine]),
      true,
      `纯文字提示词拼接不应误判剪片: ${allowedPromptCombine}`,
    );
  }
  for (const deniedNewVideo of [
    ["保留 B 到 E，绝不重做。"],
    ["绝不重做。我明确授权制作以下3条此前未生成、互不相同的纯文生视频原片。只生成原片，后续剪辑等我说。"],
    ["保留 B 到 E，绝不重做。", "我明确授权制作以下3条此前未生成、互不相同的纯文生视频原片。"],
    ["保留 B 到 E，绝不重做。我没有授权制作新的纯文生视频原片。"],
    ["保留 B 到 E，绝不重做。我拒绝生成新的纯文生视频原片。"],
    ["保留 B 到 E，绝不重做。未授权制作新的纯文生视频原片。"],
    ["保留 B 到 E，绝不重做。我明确授权制作以下3条此前未生成、互不相同的纯文生视频原片。去把前面的重新生成。"],
    ["保留 B 到 E，绝不重做。我明确授权制作以下3条此前未生成、互不相同的纯文生视频原片。别下单。"],
    ["保留 B 到 E，绝不重做。我明确授权制作以下3条此前未生成、互不相同的纯文生视频原片。这轮不做了。"],
    ["保留 B 到 E，绝不重做。我明确授权制作以下3条此前未生成、互不相同的纯文生视频原片。还是过会儿再说。"],
    [`${preserveAndNewPureTextPrompt} 把原片拼到一起。`],
    [`${preserveAndNewPureTextPrompt} 把画面拼到一起。`],
    [`${preserveAndNewPureTextPrompt} 把提示词和原片拼到一起。`],
    [`${preserveAndNewPureTextPrompt} 把各句英文和旧原片合并。`],
    [`${preserveAndNewPureTextPrompt} 把它们拼到一起。`],
    [`${preserveAndNewPureTextPrompt} 把上面的合并一下。`],
    [`${preserveAndNewPureTextPrompt} 把提示词拼成成片。`],
    [`${preserveAndNewPureTextPrompt} 把提示词拼到一起再合并视频。`],
    [`${preserveAndNewPureTextPrompt} 把提示词拼到一起，再合并视频。`],
    [`${preserveAndNewPureTextPrompt} 把提示词拼到一起给每一镜，再剪视频。`],
    [`${preserveAndNewPureTextPrompt} 把提示词拼到一起给每一镜，再剪原片。`],
    [`${preserveAndNewPureTextPrompt} 把提示词拼到一起给每一镜，再拼视频。`],
    [`${preserveAndNewPureTextPrompt} 只要把各句英文和公共风格拼到一起给每一镜，生成后剪辑成成片。`],
    [`${preserveAndNewPureTextPrompt} 只要把各句英文和公共风格拼到一起给每一镜，再把原片拼到一起。`],
    ["保留 B 到 E，绝不重做。另外还有3条此前未生成、互不相同的纯文生视频原片。"],
    ["保留 B 到 E，绝不重做。以下是3条此前未生成的纯文生视频原片提示词方案。"],
    ["保留 B 到 E，绝不重做。先不要生成这3条此前未生成的纯文生视频原片。"],
    [`${preserveAndNewPureTextPrompt} 只看一下问题。`],
    [`${preserveAndNewPureTextPrompt} STOP`],
    [`${preserveAndNewPureTextPrompt} 先停手`],
    ["保留 B 到 E，绝不重做。我明确授权制作以下3条此前未生成的纯文生视频原片，并一起剪成成片。"],
    ["保留 B 到 E，绝不重做。我明确授权制作以下3条此前未生成的纯文生视频原片，等我确认后再制作。"],
    [`他说“${preserveAndNewPureTextPrompt}”`],
    ["保留 B 到 E，绝不重做。要不要制作以下3条此前未生成的纯文生视频原片？"],
  ]) {
    assert.equal(
      allowsPureTextNewVideoProposalDespitePreservedShotNoRedo(deniedNewVideo),
      false,
      `必须继续拦截不安全或无授权表达: ${deniedNewVideo.join(" | ")}`,
    );
  }
  for (const laterMsg of ["别下单", "这轮不做了", "还是过会儿再说", "停手", "先停一下", "STOP", "只看先别动"]) {
    assert.equal(
      allowsPureTextNewVideoProposalDespitePreservedShotNoRedo([preserveAndNewPureTextPrompt], [laterMsg]),
      false,
      `后到未消费「${laterMsg}」必须保守拒绝本例外`,
    );
  }
});

test("2. read_artifact 合成多镜头视频：按区间自动抽最多 8 帧覆盖不同镜头、对照上下文帧、越界/版本/禁外发拒绝与跨轮裁剪", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-dir-range-"));
  let runtimeToClose: AgentRuntime | null = null;
  t.after(async () => {
    if (runtimeToClose) await runtimeToClose.close();
    await rm(dir, { recursive: true, force: true });
  });

  // 合成 12 秒 4 镜头（每 3 秒明显换色与几何图形），便于真实 FFmpeg 识别镜头切点。
  const multiShotFile = path.join(dir, "multi-shot.mp4");
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0xc92a2a:s=160x90:r=15:d=3",
    "-f", "lavfi", "-i", "color=c=0x2b8a3e:s=160x90:r=15:d=3",
    "-f", "lavfi", "-i", "color=c=0x1864ab:s=160x90:r=15:d=3",
    "-f", "lavfi", "-i", "color=c=0xe67700:s=160x90:r=15:d=3",
    "-filter_complex", "[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0[v]",
    "-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p", multiShotFile,
  ]);

  const runtime = await createAgentRuntime({
    dataDir: path.join(dir, "data"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY],
    defaultModelId: FAUX_TEXT_MODEL,
    clock,
    catalog: () => ({}),
  } satisfies AgentRuntimeOptions);
  runtimeToClose = runtime;

  const conversationId = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "区间抽帧" }).conversation.id;
  const video = await seedMediaArtifact(runtime, runtime.production!.blobs, conversationId, multiShotFile, "video/mp4", 12_000, {
    title: "四镜成片",
    secondFile: multiShotFile,
  });

  const callRead = async (text: string, revisionId: string, frameTimesMs?: number[]) => {
    let captured: CapturedToolResult | undefined;
    await sendTurn(runtime, conversationId, text, [
      fauxAssistantMessage([fauxToolCall("read_artifact", { artifactId: video.artifactId, revisionId, ...(frameTimesMs ? { frameTimesMs } : {}) })]),
      ctx => {
        captured = lastToolResult(ctx);
        return fauxAssistantMessage("已处理。");
      },
    ]);
    assert.ok(captured, "应捕获 read_artifact 结果");
    return captured!;
  };

  // A) “请看第3秒到9秒的画面”：自动抽 <=8 帧，全部严格落在 3000..9000ms 内，且覆盖绿镜(3-6s)和蓝镜(6-9s)，无对照帧。
  const rangeRes = await callRead("请看第3秒到9秒的画面", video.v2RevisionId!);
  assert.equal(rangeRes.isError, false, textsOf(rangeRes.parts).join("\n"));
  const rangeImgs = imagesOf(rangeRes.parts);
  assert.ok(rangeImgs.length >= 2 && rangeImgs.length <= 8, `应抽取 2..8 帧，实际 ${rangeImgs.length}`);
  const rangeTexts = textsOf(rangeRes.parts);
  assert.ok(!rangeTexts.some(line => line.includes("对照上下文帧")), "无对比语境时不应附对照上下文帧");
  const sampledMs = rangeTexts
    .map(line => /^t=(\d+)ms/.exec(line)?.[1])
    .filter((v): v is string => Boolean(v))
    .map(Number);
  assert.equal(sampledMs.length, rangeImgs.length);
  assert.ok(sampledMs.every(ms => ms >= 3000 && ms <= 9000), `所有时间点必须严格在授权区间内: ${sampledMs.join(",")}`);
  assert.ok(sampledMs.some(ms => ms < 6000) && sampledMs.some(ms => ms >= 6000), `应覆盖区间内两个不同镜头: ${sampledMs.join(",")}`);

  // B) 明确对比语境：“你看下 3 秒到 9 秒的角色和其他出镜的角色不一样 这个地方要修的” -> 允许受限相邻对照上下文帧，总计仍 <= 8 帧。
  const cmpRes = await callRead("你看下 3 秒到 9 秒的角色和其他出镜的角色不一样 这个地方要修的", video.v2RevisionId!);
  assert.equal(cmpRes.isError, false, textsOf(cmpRes.parts).join("\n"));
  assert.ok(imagesOf(cmpRes.parts).length <= 8);
  assert.ok(textsOf(cmpRes.parts).some(line => line.includes("对照上下文帧")), "明确与其他出镜比较时应提供受限相邻对照帧");

  // C) 显式越界 frameTimesMs 必须拒绝且零图像外发。
  const oob = await callRead("请看第3秒到9秒的画面", video.v2RevisionId!, [1000]);
  assert.equal(oob.isError, true);
  assert.equal(imagesOf(oob.parts).length, 0);

  // D) 指定版本 v2 时，禁止读 v1（且禁止截 v1 的快照）。
  const wrongVer = await callRead("请看 v2 第 3 秒到 9 秒的画面", video.revisionId);
  assert.equal(wrongVer.isError, true);
  assert.equal(imagesOf(wrongVer.parts).length, 0);

  let snapCaptured: CapturedToolResult | undefined;
  await sendTurn(runtime, conversationId, "帮我截 v2 第 3 秒做参考图", [
    fauxAssistantMessage([fauxToolCall("capture_video_frame", { artifactId: video.artifactId, revisionId: video.revisionId, timeMs: 3000 })]),
    ctx => {
      snapCaptured = lastToolResult(ctx);
      return fauxAssistantMessage("版本不对。");
    },
  ]);
  assert.equal(snapCaptured?.isError, true, "截帧同样应核对用户指定的版本号");

  // E) 禁止外发、引文转述、以及仅局部换画（无看帧授权）一律拒读且零图像外发。
  for (const blockedText of [
    "不要外发，请看第3秒到9秒的画面",
    "同事刚才说“请看第3秒到9秒的画面”",
    "00:03-00:09的主角不对，换成之前穿蓝裙子的那个，配音和字幕别动。",
  ]) {
    const blocked = await callRead(blockedText, video.v2RevisionId!);
    assert.equal(blocked.isError, true, `${blockedText} 应拒绝外发画面`);
    assert.equal(imagesOf(blocked.parts).length, 0);
  }

  // F) 跨轮历史媒体裁剪：下一轮发普通消息时，上轮看过的视频帧不得重复发给模型。
  let nextTurnCtx: TranscriptContext | undefined;
  await sendTurn(runtime, conversationId, "好，下一步怎么做", [
    ctx => {
      nextTurnCtx = ctx;
      return fauxAssistantMessage("收到。");
    },
  ]);
  assert.ok(nextTurnCtx);
  const historicalReadResults = nextTurnCtx!.messages.filter(m => m.role === "toolResult" && m.toolName === "read_artifact");
  const historicalImageCount = historicalReadResults.flatMap(m => (m.content as ToolPart[]).filter(p => p.type === "image")).length;
  assert.equal(historicalImageCount, 0, "历史轮次读取的视频帧必须已被裁剪，不能再次发给模型");
  assert.ok(
    historicalReadResults.some(m => textsOf(m.content as ToolPart[]).some(line => line.includes("上轮已读取，画面和字幕未重复发送"))),
    "应替换为隐私裁剪占位说明",
  );
});

test("3. review_media 真实本机 FFmpeg 诊断、同进程单并发 ASR、分句/词界锚点、禁全稿误报局部、隐私零泄露与错误脱敏", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-dir-review-"));
  const asrHome = path.join(dir, "asr-home");
  const records = path.join(dir, "records");
  await mkdir(path.join(asrHome, "bin"), { recursive: true });
  await mkdir(path.join(asrHome, "model"), { recursive: true });
  await mkdir(records, { recursive: true });
  await writeFile(path.join(asrHome, "transcribe.py"), "# stub\n");

  const stubPython = `#!/bin/sh
echo "$$ $4" >> "$FRAME_TEST_ASR_STUB_DIR/calls.log"
case "$FRAME_TEST_ASR_STUB_MODE" in
  hang)
    trap 'echo $$ >> "$FRAME_TEST_ASR_STUB_DIR/terminated.log"; exit 143' TERM
    i=0; while [ $i -lt 160 ]; do sleep 0.05; i=$((i+1)); done
    ;;
  badjson)
    echo "SECRET_RAW_DIALOGUE /private/secret/clip.mp4"
    exit 0
    ;;
  crash)
    echo "Traceback /private/secret/internal.py SECRET_ERR_LINE" >&2
    exit 1
    ;;
  partial)
    echo '{"words":[{"text":"欢迎","offsetMs":200,"durationMs":350},{"text":"来到","offsetMs":560,"durationMs":350},{"text":"展厅","offsetMs":920,"durationMs":400},{"text":"预算","offsetMs":1500,"durationMs":350},{"text":"300万","offsetMs":1880,"durationMs":420},{"text":"尾段","offsetMs":5200,"durationMs":400},{"text":"说明","offsetMs":5650,"durationMs":400}],"starts":[200],"ends":[6050]}'
    exit 0
    ;;
esac
echo '{"words":[{"text":"欢迎","offsetMs":100,"durationMs":350},{"text":"欢迎","offsetMs":500,"durationMs":350},{"text":"来到","offsetMs":900,"durationMs":350},{"text":"展厅","offsetMs":1280,"durationMs":380},{"text":"定价","offsetMs":2100,"durationMs":350},{"text":"是","offsetMs":2480,"durationMs":200},{"text":"150元","offsetMs":2700,"durationMs":500}],"starts":[100],"ends":[3200],"uncertainMs":[2700]}'
`;
  await writeFile(path.join(asrHome, "bin", "python"), stubPython, { mode: 0o755 });

  const savedEnv = {
    FRAME_ASR_HOME: process.env.FRAME_ASR_HOME,
    FRAME_TEST_ASR_STUB_DIR: process.env.FRAME_TEST_ASR_STUB_DIR,
    FRAME_TEST_ASR_STUB_MODE: process.env.FRAME_TEST_ASR_STUB_MODE,
  };
  Object.assign(process.env, {
    FRAME_ASR_HOME: asrHome,
    FRAME_TEST_ASR_STUB_DIR: records,
    FRAME_TEST_ASR_STUB_MODE: "ok",
  });
  let runtimeToClose: AgentRuntime | null = null;
  t.after(async () => {
    if (runtimeToClose) await runtimeToClose.close();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(dir, { recursive: true, force: true });
  });

  const readLog = async (name: string): Promise<string[]> => {
    try {
      return (await readFile(path.join(records, name), "utf8")).split("\n").filter(Boolean);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
  };

  // 合成 10s 含黑帧 + 静音 + 冻结配活跃音轨 + A-B-A 重复画面的真实 MP4。
  const diagVideo = path.join(dir, "diag.mp4");
  const candidateVideo = path.join(dir, "cand.mp4");
  const ttsAudio = path.join(dir, "tts.wav");
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=15:duration=2",
    "-f", "lavfi", "-i", "color=c=black:s=160x90:r=15:d=1.5",
    "-f", "lavfi", "-i", "color=c=0x2b8a3e:s=160x90:r=15:d=2.5",
    "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=15:duration=2",
    "-f", "lavfi", "-i", "smptebars=size=160x90:rate=15:duration=2",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=1.5",
    "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=48000:duration=2.5",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4",
    "-filter_complex", "[0:v][1:v][2:v][3:v][4:v]concat=n=5:v=1:a=0[v];[5:a][6:a][7:a][8:a]concat=n=4:v=0:a=1[a]",
    "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", diagVideo,
  ]);
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0x364fc7:s=160x90:r=15:d=2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", candidateVideo,
  ]);
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "sine=frequency=500:sample_rate=16000:duration=3",
    ttsAudio,
  ]);

  const runtime = await createAgentRuntime({
    dataDir: path.join(dir, "data"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY],
    defaultModelId: FAUX_TEXT_MODEL,
    clock,
    catalog: () => ({}),
  } satisfies AgentRuntimeOptions);
  runtimeToClose = runtime;

  const conversationId = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "本机审片" }).conversation.id;
  const seededWork = seedConfirmedWork(runtime.database, clock(), {
    ownerId,
    conversationId,
  });
  const video = await seedMediaArtifact(runtime, runtime.production!.blobs, conversationId, diagVideo, "video/mp4", 10_000, {
    title: "待审粗剪",
    workId: seededWork.workId,
  });
  await seedMediaArtifact(runtime, runtime.production!.blobs, conversationId, candidateVideo, "video/mp4", 2_000, {
    title: "同组蓝裙备选镜头",
    workId: seededWork.workId,
  });
  const tts = await seedMediaArtifact(runtime, runtime.production!.blobs, conversationId, ttsAudio, "audio/wav", 3_000, {
    title: "配音音轨",
    workId: seededWork.workId,
    dub: {
      text: "欢迎来到展厅，预算300万。",
      boundaries: [
        { text: "欢迎", offsetMs: 100, durationMs: 320 },
        { text: "来到", offsetMs: 440, durationMs: 300 },
        { text: "展厅，", offsetMs: 760, durationMs: 360 },
        { text: "预算", offsetMs: 1400, durationMs: 300 },
        { text: "300万。", offsetMs: 1720, durationMs: 420 },
      ],
    },
  });

  const callReview = async (text: string, args: Record<string, unknown>): Promise<ReviewMediaResult> => {
    let captured: CapturedToolResult | undefined;
    await sendTurn(runtime, conversationId, text, [
      fauxAssistantMessage([fauxToolCall("review_media", asJsonArgs(args))]),
      ctx => {
        captured = lastToolResult(ctx);
        return fauxAssistantMessage("审片完成。");
      },
    ]);
    assert.ok(captured && !captured.isError, `review_media 应成功: ${captured ? textsOf(captured.parts).join("\n") : ""}`);
    return JSON.parse(textsOf(captured!.parts)[0]!) as ReviewMediaResult;
  };

  // A) 纯看画面请求：执行真实 FFmpeg 信号检测 + 列出备选锚点，但拒绝识音且零转写泄露、不启动 ASR 进程。
  const visualOnly = await callReview("检查这个视频有没有黑帧、冻结或重复画面", {
    artifactId: video.artifactId,
    revisionId: video.revisionId,
    workId: seededWork.workId,
    includeAsr: true,
  });
  assert.ok(visualOnly.signals.blackIntervals.length >= 1, "应检出黑帧区间");
  assert.ok(visualOnly.signals.freezeIntervals.length >= 1, "应检出冻结区间");
  assert.ok(visualOnly.signals.silenceIntervals.length >= 1, "应检出静音区间");
  assert.ok(visualOnly.signals.repeatedVisualPairs.length >= 1, "应检出 A-B-A 重复画面");
  assert.ok(visualOnly.issues.some(i => i.kind === "audio_on_frozen_visual"), "应检出冻结配音轨声画风险");
  assert.ok(visualOnly.candidateAnchors.some(a => a.kind === "existing_candidate"), "应列出同会话备选素材锚点");
  assert.equal(visualOnly.speech.status, "not_authorized");
  assert.equal(visualOnly.speech.segments, undefined);
  assert.equal(visualOnly.speech.wordAnchors, undefined);
  assert.equal(visualOnly.verificationBoundary.framesSentToModel, false);
  assert.equal(visualOnly.verificationBoundary.audioAuditedByModel, false);
  assert.equal(visualOnly.verificationBoundary.lipSyncCertified, false);
  assert.equal(visualOnly.verificationBoundary.transcriptExposed, false);
  assert.equal((await readLog("calls.log")).length, 0, "未授权核对口播时绝不能启动 ASR 进程");

  // B) 全局禁外发同样拦住识音与转写泄露，且隐去备选标题。
  const noOutbound = await callReview("不要外发，本地检查一下口播和画面", {
    artifactId: video.artifactId,
    revisionId: video.revisionId,
    includeAsr: true,
  });
  assert.equal(noOutbound.speech.status, "not_authorized");
  assert.equal(noOutbound.speech.segments, undefined);
  assert.equal(noOutbound.speech.wordAnchors, undefined);
  assert.equal((await readLog("calls.log")).length, 0);
  assert.ok(noOutbound.candidateAnchors.filter(a => a.kind === "existing_candidate").every(a => a.title === undefined));

  // C) 与 subtitle-service 共享进程级单并发保护：createSubtitle 占用槽位期间，review_media 返回 busy 且零新增进程。
  process.env.FRAME_TEST_ASR_STUB_MODE = "hang";
  const rawAudio = await seedMediaArtifact(runtime, runtime.production!.blobs, conversationId, ttsAudio, "audio/wav", 3_000, {
    title: "占用识音的音频",
    workId: seededWork.workId,
  });
  const abortCtrl = new AbortController();
  const holdingSubtitle = assert.rejects(
    createSubtitle(
      runtime.database,
      runtime.production!.blobs,
      clock,
      ownerId,
      seededWork.workId,
      {
        commandId: cmd(),
        expectedRevision: requireWork(runtime.database, ownerId, conversationId, seededWork.workId).revision,
        source: { artifactId: rawAudio.artifactId, revisionId: rawAudio.revisionId },
        stylePreset: "clean_bottom",
      },
      undefined,
      abortCtrl.signal,
    ),
    { name: "AbortError" },
  );
  await until(async () => (await readLog("calls.log")).length === 1, "subtitle-service 启动第一个 ASR 进程");

  const busyRes = await callReview("核对这段口播有没有漏读、重复和数字错误", {
    artifactId: video.artifactId,
    revisionId: video.revisionId,
    includeAsr: true,
  });
  assert.equal(busyRes.speech.status, "busy", "共享单并发锁被占时应返回 busy");
  assert.equal((await readLog("calls.log")).length, 1, "QUEUE_FULL 不得启动第二个 ASR 进程");

  abortCtrl.abort();
  await holdingSubtitle;
  await until(async () => (await readLog("terminated.log")).length === 1, "中止后释放单并发 ASR 槽位");

  // D) 授权全稿比对：返回有上限的分句短摘要、词界锚点，并检出重复/数字偏差/漏读；下一轮裁剪转写细节。
  process.env.FRAME_TEST_ASR_STUB_MODE = "ok";
  const fullSpeechRes = await callReview("请帮我核对这段口播有没有漏读、重复和数字错误", {
    artifactId: video.artifactId,
    revisionId: video.revisionId,
    includeAsr: true,
    referenceText: "欢迎来到展厅，今天展示三号机型，定价是199元",
  });
  assert.equal(fullSpeechRes.speech.status, "transcribed");
  assert.equal(fullSpeechRes.speech.sourceKind, "asr");
  assert.equal(fullSpeechRes.speech.comparisonMode, "full_script");
  assert.ok((fullSpeechRes.speech.segments?.length ?? 0) >= 1, "授权审稿时应返回分句摘要与起止时码");
  assert.ok((fullSpeechRes.speech.wordAnchors?.length ?? 0) >= 1, "授权审稿时应返回词界锚点辅助 timeAnchors");
  assert.ok(fullSpeechRes.issues.some(i => i.kind === "speech_repetition"), "应检出重复口播");
  assert.ok(fullSpeechRes.issues.some(i => i.kind === "speech_number_mismatch"), "应检出数字偏差 199 vs 150");
  assert.ok(fullSpeechRes.issues.some(i => i.kind === "speech_omission"), "应检出漏读分句");
  assert.equal(fullSpeechRes.verificationBoundary.transcriptExposed, true);

  let nextCtxAfterReview: TranscriptContext | undefined;
  await sendTurn(runtime, conversationId, "继续下一步", [
    ctx => {
      nextCtxAfterReview = ctx;
      return fauxAssistantMessage("好的。");
    },
  ]);
  const prunedReview = nextCtxAfterReview!.messages.filter(m => m.role === "toolResult" && m.toolName === "review_media");
  assert.ok(
    prunedReview.some(m => textsOf(m.content as ToolPart[]).some(line => line.includes("上轮已完成本机审片诊断，转写细节未重复发送"))),
    "下轮必须裁剪含转写细节的 review_media 结果",
  );
  assert.ok(
    prunedReview.every(m => !textsOf(m.content as ToolPart[]).join("\n").includes("150元")),
    "历史轮次不得保留未裁剪的转写词",
  );

  // E) TTS 词界直接复用（tts_boundaries），不新起 ASR 进程。
  const callsBeforeTts = (await readLog("calls.log")).length;
  const ttsReview = await callReview("可以用对白片段给模型对照审片和对齐节奏", {
    artifactId: tts.artifactId,
    revisionId: tts.revisionId,
    includeAsr: true,
  });
  assert.equal(ttsReview.speech.status, "reused_boundaries");
  assert.equal(ttsReview.speech.sourceKind, "tts_boundaries");
  assert.equal(ttsReview.speech.segments?.length, 2);
  assert.equal(ttsReview.speech.wordAnchors?.length, 5);
  assert.equal((await readLog("calls.log")).length, callsBeforeTts, "复用 TTS 词界不得启动新 ASR 进程");

  // F) 禁止用全稿对任意局部片段或局部区间误报全稿漏读，且按本轮范围裁剪暴露词界。
  process.env.FRAME_TEST_ASR_STUB_MODE = "partial";
  const longWorkScript = [
    "欢迎来到展厅，预算300万。",
    "第二段介绍自动化产线，占地面积8000平米。",
    "第三段讲解质检标准，误差低于0.02毫米。",
    "第四段展示研发中心，拥有200名工程师。",
    "第五段预告2030年全球交付计划。",
  ].join("");

  // F1: 局部候选素材对比长全稿 -> partial_clip，不报全稿漏读、不报其他段落的 8000/2030 数字偏差。
  const partialClipRes = await callReview("对照各段口播，帮我核对这条候选说到哪一句", {
    artifactId: video.artifactId,
    revisionId: video.revisionId,
    includeAsr: true,
    referenceText: longWorkScript,
  });
  assert.equal(partialClipRes.speech.comparisonMode, "partial_clip");
  assert.equal(partialClipRes.issues.filter(i => i.kind === "speech_omission").length, 0, "局部候选不得按全稿报全稿漏读");
  assert.equal(partialClipRes.issues.filter(i => i.kind === "speech_number_mismatch").length, 0, "不得因其他段数字误报数字偏差");
  assert.ok((partialClipRes.speech.segments?.length ?? 0) >= 1);

  // F2: 指定 rangeMs 局部区间 -> partial_range，只返回区间内词界，且不报全稿漏读。
  const partialRangeRes = await callReview("核对这段口播", {
    artifactId: video.artifactId,
    revisionId: video.revisionId,
    rangeMs: { startMs: 0, endMs: 2500 },
    includeAsr: true,
    referenceText: longWorkScript,
  });
  assert.equal(partialRangeRes.speech.comparisonMode, "partial_range");
  assert.equal(partialRangeRes.issues.filter(i => i.kind === "speech_omission").length, 0);
  assert.ok(
    (partialRangeRes.speech.wordAnchors ?? []).every(w => w.startMs < 2500),
    "局部 rangeMs 不得返回 5.2s 之后的区间外词界",
  );

  // F3: 用户消息限定区间“核对 1 到 3 秒的对白”，即使工具省略 rangeMs 也按用户区间裁剪；
  // 且当请求区间完全落在授权区间之外时直接拒识（not_authorized），不启动 ASR 也不暴露区间外转写。
  const userScopedSpeech = await callReview("核对 1 到 3 秒的对白", {
    artifactId: video.artifactId,
    revisionId: video.revisionId,
    includeAsr: true,
  });
  assert.ok(
    (userScopedSpeech.speech.wordAnchors ?? []).every(w => w.endMs > 1000 && w.startMs < 3000),
    `应按用户指定 1-3s 裁剪返回词界: ${JSON.stringify(userScopedSpeech.speech.wordAnchors)}`,
  );
  const callsBeforeOutOfRange = (await readLog("calls.log")).length;
  const outOfRangeSpeech = await callReview("可以看第 1 秒到第 4 秒的画面和对白", {
    artifactId: video.artifactId,
    revisionId: video.revisionId,
    rangeMs: { startMs: 4500, endMs: 6500 },
    includeAsr: true,
  });
  assert.equal(outOfRangeSpeech.speech.status, "not_authorized", "区间外识音必须返回 not_authorized");
  assert.equal(outOfRangeSpeech.speech.segments, undefined);
  assert.equal(outOfRangeSpeech.speech.wordAnchors, undefined);
  assert.equal(outOfRangeSpeech.verificationBoundary.transcriptExposed, false);
  assert.equal((await readLog("calls.log")).length, callsBeforeOutOfRange, "区间外请求不得启动 ASR 进程");

  // G) ASR 错误脱敏：无论非法 JSON（含原文/路径）还是进程崩溃，speech.note 与结果均不得泄露路径或原文。
  for (const mode of ["badjson", "crash"] as const) {
    process.env.FRAME_TEST_ASR_STUB_MODE = mode;
    const failRes = await callReview("核对这段口播有没有漏读", {
      artifactId: video.artifactId,
      revisionId: video.revisionId,
      includeAsr: true,
    });
    assert.equal(failRes.speech.status, "failed");
    const serialized = JSON.stringify(failRes);
    assert.ok(!serialized.includes("SECRET_RAW_DIALOGUE"), `${mode} 不得泄露原始转写`);
    assert.ok(!serialized.includes("SECRET_ERR_LINE"), `${mode} 不得泄露 stderr 原文`);
    assert.ok(!serialized.includes("/private/secret/"), `${mode} 不得泄露内部路径`);
    assert.ok(!serialized.includes(asrHome), `${mode} 不得泄露 FRAME_ASR_HOME 路径`);
  }
});

test("4. 只看/先确认拦截、独立局部返修、Flow patch/direct 权限、禁止追加付费与普通/混合来源自动续剪", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-dir-flow-"));
  let runtimeToClose: AgentRuntime | null = null;
  t.after(async () => {
    if (runtimeToClose) await runtimeToClose.close();
    await rm(dir, { recursive: true, force: true });
  });

  const clipA = path.join(dir, "clipA.mp4");
  const clipB = path.join(dir, "clipB.mp4");
  const speechFile = path.join(dir, "speech.wav");
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0x1c7ed6:s=160x90:r=15:d=8",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=8",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clipA,
  ]);
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0x5c940d:s=160x90:r=15:d=5",
    "-f", "lavfi", "-i", "sine=frequency=520:sample_rate=48000:duration=5",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clipB,
  ]);
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "sine=frequency=600:sample_rate=16000:duration=3",
    speechFile,
  ]);

  const flowProfile = flowVideoProfile("omni-flash-1.2", FLOW_VIDEO_BASE_URL)!;
  const flowModel = flowVideoBinding(flowProfile, "test-flow");
  const freeSpeechBinding = { providerId: "edge-tts", modelId: "zh-CN-XiaoxiaoNeural", connectionId: "edge-free", configurationRevisionId: "rev-edge" };
  const paidVideoBinding = { providerId: "ark", modelId: "doubao-seedance-test", connectionId: "ark-conn", configurationRevisionId: "rev-ark" };

  const catalog: QuoteCatalog = {
    "render:mixed_concat": mixedRenderCatalogEntry(),
    "video:omni-flash-1.2": flowVideoCatalogEntry(flowProfile, flowModel),
    "speech:zh-CN-XiaoxiaoNeural": {
      binding: freeSpeechBinding,
      quoteMinor: 0,
      priceKind: "bounded",
      maxCreateAttempts: 1,
    },
    "video:doubao-seedance-test": {
      binding: paidVideoBinding,
      quoteMinor: 500,
      priceKind: "bounded",
      maxCreateAttempts: 1,
    },
  };

  // 离线本地渲染 + 免费配音端口：真实本地 FFmpeg 渲染 + 预生成音频文件，不访问外网。
  const speechBytes = await readFile(speechFile);
  const workRoot = path.join(dir, "worker");
  const runtime = await createAgentRuntime({
    dataDir: path.join(dir, "data"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY],
    defaultModelId: FAUX_TEXT_MODEL,
    clock,
    media: {
      autoStart: true,
      factory: (db, blobs) => {
        const localRender = new LocalRenderPort(db, blobs, clock, { workRoot });
        const fakeSpeechPort: MediaExecutionPort = {
          reconcileTerminalBilling: false,
          queryRequiresProviderTaskId: false,
          async submit(input, permit) {
            consumeSubmitPermit(permit, input.attemptId);
            const run = db.prepare("SELECT owner_id, conversation_id FROM production_runs WHERE id = ?")
              .get(input.runId) as { owner_id: string; conversation_id: string };
            const blob = blobs.persist(run.owner_id, run.conversation_id, speechBytes, "audio/wav", 3000);
            return {
              observationId: `obs-${newAgentId("sp")}`,
              attemptId: input.attemptId,
              state: "succeeded",
              providerTaskId: null,
              blob: { id: blob.id, digest: blob.digest, mimeType: "audio/wav" },
              observedAt: clock(),
              message: null,
              billing: {
                kind: "authoritative",
                billingFactId: `bf-${input.attemptId}`,
                sourceRevision: "rev-edge",
                netAmount: { currency: "CNY", amountMinor: 0 },
                final: true,
                evidenceId: `ev-${input.attemptId}`,
              },
            };
          },
          async query(q) {
            return {
              observationId: `obs-${newAgentId("sq")}`,
              attemptId: q.attemptId,
              state: "failed",
              providerTaskId: null,
              blob: null,
              observedAt: clock(),
              message: "unexpected query",
              billing: null,
            };
          },
          async cancel(q) {
            return {
              observationId: `obs-${newAgentId("sc")}`,
              attemptId: q.attemptId,
              state: "cancelled",
              providerTaskId: null,
              blob: null,
              observedAt: clock(),
              message: null,
              billing: null,
            };
          },
        };
        const port = new RealMediaGateway(localRender, {
          resolveProviderPort: binding => binding.providerId === "edge-tts" ? fakeSpeechPort : null,
          clock,
        });
        return {
          port,
          catalog: () => catalog,
          models: () => [
            {
              binding: freeSpeechBinding,
              kind: "speech",
              name: "Edge 免费配音",
              features: ["tts"],
              availability: "configured",
              verificationNote: "offline",
              isDefault: true,
            },
            {
              binding: paidVideoBinding,
              kind: "video",
              name: "付费测试视频",
              features: ["t2v"],
              availability: "configured",
              verificationNote: "offline",
              isDefault: false,
            },
          ],
        };
      },
    },
  } satisfies AgentRuntimeOptions);
  runtimeToClose = runtime;

  const conversationId = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "返修与续剪" }).conversation.id;
  const seeded = seedConfirmedWork(runtime.database, clock(), { ownerId, conversationId });
  const blobs = runtime.production!.blobs;

  const uploadVideo = await seedMediaArtifact(runtime, blobs, conversationId, clipA, "video/mp4", 8_000, {
    title: "实拍视频",
    workId: seeded.workId,
    secondFile: clipA,
  });
  const replacementClip = await seedMediaArtifact(runtime, blobs, conversationId, clipB, "video/mp4", 5_000, {
    title: "穿蓝裙子备选",
    workId: seeded.workId,
  });

  // 造一条历史已完成的 Flow 原片（归属同一 workId）用于校验 Flow 权限门与混合来源续剪。
  const flowOriginal = await seedMediaArtifact(runtime, blobs, conversationId, clipA, "video/mp4", 8_000, {
    title: "历史 Flow 原片",
    workId: seeded.workId,
  });
  const oldReqId = newAgentId("req");
  const oldMsgId = newAgentId("msg");
  const oldProposalId = newAgentId("prop");
  const oldSnapId = newAgentId("snap");
  const oldRunId = newAgentId("run");
  const oldSpec = {
    workId: seeded.workId,
    title: "历史 Flow 镜头",
    purpose: "draft",
    scope: "Flow 原片\n目标 8 秒，先看原片（1 条，每条 8 秒），等用户另行要求再剪辑或合并。",
    type: "paid_production",
    requestSource: { requestId: oldReqId, messageId: oldMsgId },
    maxSpend: { currency: "CNY", amountMinor: 0 },
    inputSources: [],
    reviewInputs: [],
    finalOutput: { operationId: "op_flow_1", outputSlot: "v1" },
    operations: [{
      operationId: "op_flow_1",
      outputSlot: "v1",
      kind: "video",
      model: flowModel,
      inputs: [],
      maxCreateAttempts: 1,
      quotePerAttempt: { currency: "CNY", amountMinor: 0 },
      priceKind: "bounded",
      parameters: { durationSeconds: 8, aspectRatio: "16:9", prompt: "展厅人物讲解" },
    }],
  };
  const db = runtime.database;
  const emptyRefs = JSON.stringify({ artifacts: [], proposalIds: [], runIds: [], materialBatchIds: [] });
  db.prepare(
    `INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,references_json,created_seq,created_at,updated_at)
     VALUES(?,?,?,?, 'user','chat','completed', ?, ?, ?, ?, ?)`,
  ).run(oldMsgId, conversationId, ownerId, oldReqId, "生成一段展厅人物视频", emptyRefs, nextSeq(db, "messages", conversationId), clock(), clock());
  db.prepare(
    `INSERT INTO requests(id,conversation_id,owner_id,command_id,message_id,text,mode,state,queue_seq,execution_epoch,created_at,updated_at)
     VALUES(?,?,?,?,?,?,'new','completed',0,1,?,?)`,
  ).run(oldReqId, conversationId, ownerId, cmd(), oldMsgId, "生成一段展厅人物视频", clock(), clock());
  db.prepare(
    `INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,accepted_run_id,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,?, 'accepted', 'Flow 积分', '2027-01-01T00:00:00.000Z', ?, ?, ?, ?)`,
  ).run(oldProposalId, conversationId, ownerId, digestOf(oldSpec), canonicalJson(oldSpec), oldRunId, nextSeq(db, "proposals", conversationId), clock(), clock());
  db.prepare(
    `INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)`,
  ).run(oldSnapId, canonicalJson(oldSpec), digestOf(oldSpec), clock());
  const nextRunSeq = (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 AS n FROM production_runs WHERE conversation_id=?").get(conversationId) as { n: number }).n;
  db.prepare(
    `INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,source_request_id,title,state,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?, 'succeeded', ?, ?, ?)`,
  ).run(oldRunId, ownerId, conversationId, seeded.workId, oldSnapId, oldProposalId, oldReqId, "历史 Flow 镜头", nextRunSeq, clock(), clock());
  db.prepare(
    `INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id)
     VALUES(?, 'op_flow_1', ?, 'succeeded', ?, ?)`,
  ).run(oldRunId, canonicalJson(oldSpec.operations[0]), flowOriginal.blobId, flowOriginal.revisionId);

  const runCount = () => (db.prepare("SELECT COUNT(*) FROM production_runs WHERE conversation_id = ?").pluck().get(conversationId) as number);
  const proposalCount = () => (db.prepare("SELECT COUNT(*) FROM proposals WHERE conversation_id = ?").pluck().get(conversationId) as number);

  // A) 只看 / 先确认 均拦截 edit_video(patch)、render_project 与 prepare_production，0 新建 run/proposal。
  const runsBeforeWatch = runCount();
  const propsBeforeWatch = proposalCount();
  for (const blockedText of ["只看 3 到 6 秒，别改", "看下 3 到 6 秒，先给我方案确认后再修"]) {
    let captured: CapturedToolResult | undefined;
    await sendTurn(runtime, conversationId, blockedText, [
      fauxAssistantMessage([fauxToolCall("edit_video", asJsonArgs({
        action: "patch",
        workId: seeded.workId,
        sourceVideo: { artifactId: uploadVideo.artifactId, revisionId: uploadVideo.v2RevisionId! },
        pictureReplacements: [{
          startMs: 3000,
          endMs: 6000,
          source: { artifactId: replacementClip.artifactId, revisionId: replacementClip.revisionId },
          preserveOriginalAudio: true,
        }],
      }))]),
      ctx => {
        captured = lastToolResult(ctx);
        return fauxAssistantMessage("已停下等待。");
      },
    ]);
    assert.equal(captured?.isError, true, `${blockedText} 应拦截 edit_video patch`);
  }
  for (const watchPrompt of ["只看 3 到 6 秒，别改也别渲染", "先只帮我看看原片，别生成。"]) {
    let watchRenderBlocked: CapturedToolResult | undefined;
    let watchPrepareBlocked: CapturedToolResult | undefined;
    await sendTurn(runtime, conversationId, watchPrompt, [
      fauxAssistantMessage([
        fauxToolCall("render_project", asJsonArgs({
          workId: seeded.workId,
          title: "禁止的渲染",
          purpose: "draft",
          scope: "尝试渲染",
          inputSources: [],
          reviewInputs: [],
          outputTarget: finalVideoTarget(seeded.workId),
          finalOutput: { operationId: "op_r", outputSlot: "v1" },
          operations: [{
            operationId: "op_r",
            outputSlot: "v1",
            kind: "render",
            model: null,
            inputs: [{ kind: "blob", blobId: uploadVideo.blobId, digest: uploadVideo.digest }],
            parameters: {
              assembly: "mixed_concat",
              segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
              segmentIds: ["seg-1"],
            },
          }],
        })),
      ]),
      ctx => {
        watchRenderBlocked = lastToolResult(ctx);
        return fauxAssistantMessage([
          fauxToolCall("prepare_production", asJsonArgs({
            spec: {
              workId: seeded.workId,
              title: "只看时禁止的提案",
              purpose: "draft",
              scope: "尝试提案",
              maxSpend: { currency: "CNY", amountMinor: 0 },
              inputSources: [seeded.content],
              reviewInputs: [],
              finalOutput: { operationId: "op_w", outputSlot: "a1" },
              operations: [{
                operationId: "op_w",
                outputSlot: "a1",
                kind: "speech",
                model: freeSpeechBinding,
                inputs: [seeded.content],
                parameters: { voiceId: "zh-CN-XiaoxiaoNeural", format: "wav" },
              }],
            },
          })),
        ]);
      },
      ctx => {
        watchPrepareBlocked = lastToolResult(ctx);
        return fauxAssistantMessage("只看模式不改不动。");
      },
    ]);
    assert.equal(watchRenderBlocked?.isError, true, `${watchPrompt} 必须拦截 render_project`);
    assert.equal(watchPrepareBlocked?.isError, true, `${watchPrompt} 必须拦截 prepare_production`);
  }
  assert.equal(runCount(), runsBeforeWatch, "只看/先确认不得产生任何本地渲染 run");
  assert.equal(proposalCount(), propsBeforeWatch, "只看不得产生任何制作提案");

  // B) 独立局部返修（含直接换画与观察+返修两类原话）对历史 Flow 原片放行，创建可回退草稿且 0 付费提案；未授权闲聊调 direct/patch 仍被 Flow 权限门拦截；版本号不匹配拦截。
  let unauthorizedFlowDirect: CapturedToolResult | undefined;
  await sendTurn(runtime, conversationId, "这段 Flow 原片看着挺顺眼的", [
    fauxAssistantMessage([fauxToolCall("edit_video", asJsonArgs({
      action: "direct",
      workId: seeded.workId,
      clips: [{ source: { artifactId: flowOriginal.artifactId, revisionId: flowOriginal.revisionId }, startMs: 0, endMs: 4000 }],
    }))]),
    ctx => {
      unauthorizedFlowDirect = lastToolResult(ctx);
      return fauxAssistantMessage("等待指令。");
    },
  ]);
  assert.equal(unauthorizedFlowDirect?.isError, true, "无剪辑授权时 direct 引用 Flow 原片必须被拦截");

  let wrongVerPatch: CapturedToolResult | undefined;
  await sendTurn(runtime, conversationId, "把 v2 的 00:03-00:06 换成蓝裙子，配音和字幕别动", [
    fauxAssistantMessage([fauxToolCall("edit_video", asJsonArgs({
      action: "patch",
      workId: seeded.workId,
      sourceVideo: { artifactId: uploadVideo.artifactId, revisionId: uploadVideo.revisionId }, // v1 != v2
      pictureReplacements: [{
        startMs: 3000,
        endMs: 6000,
        source: { artifactId: replacementClip.artifactId, revisionId: replacementClip.revisionId },
        preserveOriginalAudio: true,
      }],
    }))]),
    ctx => {
      wrongVerPatch = lastToolResult(ctx);
      return fauxAssistantMessage("版本不符。");
    },
  ]);
  assert.equal(wrongVerPatch?.isError, true, "patch 指定 v2 但传入 v1 必须拦截");

  const proposalsBeforeFix = proposalCount();
  let localPatchRes: CapturedToolResult | undefined;
  await sendTurn(runtime, conversationId, "00:03-00:06的主角不对，换成之前穿蓝裙子的那个，配音和字幕别动。", [
    fauxAssistantMessage([fauxToolCall("edit_video", asJsonArgs({
      action: "patch",
      workId: seeded.workId,
      sourceVideo: { artifactId: flowOriginal.artifactId, revisionId: flowOriginal.revisionId },
      pictureReplacements: [{
        startMs: 3000,
        endMs: 6000,
        source: { artifactId: replacementClip.artifactId, revisionId: replacementClip.revisionId },
        preserveOriginalAudio: true,
      }],
    }))]),
    ctx => {
      localPatchRes = lastToolResult(ctx);
      return fauxAssistantMessage("已提交局部替换草稿。");
    },
  ]);
  assert.equal(localPatchRes?.isError, false, textsOf(localPatchRes!.parts).join("\n"));
  const patchPayload = JSON.parse(textsOf(localPatchRes!.parts)[0]!) as { runId: string; standaloneSource?: boolean; hasEditableProject?: boolean };
  assert.ok(patchPayload.runId);
  assert.equal(patchPayload.standaloneSource, true);
  assert.equal(patchPayload.hasEditableProject, false);
  assert.equal(proposalCount(), proposalsBeforeFix, "独立局部返修不得暗开新生成提案");

  // 等待本地渲染队列排空，避免后续续剪测试并发竞争。
  for (let i = 0; i < 400; i++) {
    const state = (db.prepare("SELECT state FROM production_runs WHERE id = ?").get(patchPayload.runId) as { state: string }).state;
    if (state === "succeeded" || state === "failed") break;
    await sleep(25);
  }

  // C) 禁止追加付费：拦付费提案（0 落库），放行 0 元免费配音提案。
  const proposalsBeforeForbid = proposalCount();
  let paidBlocked: CapturedToolResult | undefined;
  await sendTurn(runtime, conversationId, "不要追加付费，不要花钱，只用现有素材和免费工具", [
    fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
      spec: {
        workId: seeded.workId,
        title: "禁止的付费视频",
        purpose: "draft",
        scope: "尝试付费生成",
        maxSpend: { currency: "CNY", amountMinor: 500 },
        inputSources: [],
        reviewInputs: [],
        outputTarget: finalVideoTarget(seeded.workId),
        finalOutput: { operationId: "op_paid", outputSlot: "v1" },
        operations: [{
          operationId: "op_paid",
          outputSlot: "v1",
          kind: "video",
          model: paidVideoBinding,
          inputs: [],
          parameters: { durationSeconds: 5, aspectRatio: "16:9", prompt: "工厂外景" },
        }],
      },
    }))]),
    ctx => {
      paidBlocked = lastToolResult(ctx);
      return fauxAssistantMessage("已遵守不付费约束。");
    },
  ]);
  assert.equal(paidBlocked?.isError, true, "用户明确禁止追加付费时必须拦截付费提案");
  assert.equal(proposalCount(), proposalsBeforeForbid, "被拦付费提案不得落库");

  // D) 普通 + 混合来源明确完整成片委托：冻结历史同作品 Flow 原片 + 实拍上传视频 + 0 元免费配音，确认后自动唤醒受控续剪并混剪交付。
  // 把历史 Flow 原片与实拍视频登记为同作品已认可素材，使其合法进入本委托冻结清单。
  for (const [itemId, ref] of [
    ["i_flow", { artifactId: flowOriginal.artifactId, revisionId: flowOriginal.revisionId }],
    ["i_upload", { artifactId: uploadVideo.artifactId, revisionId: uploadVideo.v2RevisionId! }],
  ] as const) {
    db.prepare(
      `INSERT INTO work_review_confirmations(id,owner_id,conversation_id,subject_scope,work_id,group_id,item_id,action,subject_json,source_kind,source_id,created_at)
       VALUES(?,?,?, 'work_item', ?, 'g_assets', ?, 'approve', ?, 'user_message', ?, ?)`,
    ).run(
      newAgentId("conf"),
      ownerId,
      conversationId,
      seeded.workId,
      itemId,
      JSON.stringify({ kind: "artifact_revision", ...ref }),
      oldMsgId,
      clock(),
    );
  }

  let prepareRes: CapturedToolResult | undefined;
  await sendTurn(
    runtime,
    conversationId,
    "把这段免费配音、实拍视频和已认可原片全权交给你做成完整成片，出好后直接合并成 10 秒成片，不用等我，不要追加付费",
    [
      fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
        spec: {
          workId: seeded.workId,
          title: "导览免费配音",
          purpose: "draft",
          scope: "生成免费旁白",
          maxSpend: { currency: "CNY", amountMinor: 0 },
          inputSources: [seeded.content],
          reviewInputs: [],
          finalOutput: { operationId: "op_tts", outputSlot: "a1" },
          operations: [{
            operationId: "op_tts",
            outputSlot: "a1",
            kind: "speech",
            model: freeSpeechBinding,
            inputs: [seeded.content],
            parameters: { voiceId: "zh-CN-XiaoxiaoNeural", format: "wav" },
          }],
        },
      }))]),
      ctx => {
        prepareRes = lastToolResult(ctx);
        return fauxAssistantMessage("免费配音提案已准备好，请确认。");
      },
    ],
  );
  assert.ok(prepareRes && !prepareRes.isError, `0 元免费配音提案应获准创建: ${prepareRes ? textsOf(prepareRes.parts).join("\n") : ""}`);
  const preparedProposalId = /"proposalId":"([^"]+)"/.exec(textsOf(prepareRes!.parts)[0] ?? "")?.[1] ?? null;
  assert.ok(preparedProposalId, "应返回 proposalId");
  const armed = getContinuationForProposal(db, preparedProposalId!);
  assert.equal(armed?.state, "armed_on_proposal", "混合来源明确完整成片委托应武装自动续剪");

  // 预置续剪回合的 Faux 响应：检查工具白名单收窄（不含 review_media/prepare_production），再执行混合来源 direct 剪辑。
  let continuationTools: string[] = [];
  let continuationEditRes: CapturedToolResult | undefined;
  runtime.host.faux!.setResponses([
    ctx => {
      continuationTools = getCurrentTools(ctx.messages).map(tool => tool.name);
      return fauxAssistantMessage([fauxToolCall("edit_video", asJsonArgs({
        action: "direct",
        workId: seeded.workId,
        clips: [
          { source: { artifactId: uploadVideo.artifactId, revisionId: uploadVideo.v2RevisionId! }, startMs: 0, endMs: 5000 },
          { source: { artifactId: flowOriginal.artifactId, revisionId: flowOriginal.revisionId }, startMs: 0, endMs: 5000 },
        ],
      }))]);
    },
    ctx => {
      continuationEditRes = lastToolResult(ctx);
      return fauxAssistantMessage("已自动完成混合来源本地成片剪辑。");
    },
  ]);

  const proposalRow = db.prepare("SELECT digest FROM proposals WHERE id = ?").get(preparedProposalId!) as { digest: string };
  await runtime.service.acceptProposal(ownerId, preparedProposalId!, {
    commandId: cmd(),
    proposalDigest: proposalRow.digest,
  });

  // 等待配音运行成功并自动触发续剪完成。
  await until(async () => {
    const row = getContinuationForProposal(db, preparedProposalId!);
    return row?.state === "completed";
  }, "混合来源自动续剪完成");
  await waitIdle(runtime, conversationId);

  assert.ok(!continuationTools.includes("review_media"), "自动续剪回合不得暴露 review_media");
  assert.ok(!continuationTools.includes("prepare_production"), "自动续剪回合不得暴露 prepare_production");
  assert.ok(continuationTools.includes("edit_video") && continuationTools.includes("render_project"));
  assert.equal(continuationEditRes?.isError, false, `混合来源自动续剪 direct 应成功: ${continuationEditRes ? textsOf(continuationEditRes.parts).join("\n") : ""}`);

  // 等待续剪产出的本地渲染完成，验证成片确实落盘且避免清理时残留子进程。
  const contFinal = getContinuationForProposal(db, preparedProposalId!);
  assert.ok(contFinal?.delivery_run_id, "自动续剪应登记 delivery_run_id");
  await until(async () => {
    const state = (db.prepare("SELECT state FROM production_runs WHERE id = ?").get(contFinal!.delivery_run_id!) as { state: string }).state;
    return state === "succeeded" || state === "failed";
  }, "续剪交付本地渲染结束");
  const deliveryRunState = (db.prepare("SELECT state FROM production_runs WHERE id = ?").get(contFinal!.delivery_run_id!) as { state: string }).state;
  assert.equal(deliveryRunState, "succeeded", "混合来源续剪本地成片应成功落盘");

  // 下一轮普通对话应恢复完整工具集（含 review_media）。
  let normalToolsAfter: string[] = [];
  await sendTurn(runtime, conversationId, "帮我看看成片", [
    ctx => {
      normalToolsAfter = getCurrentTools(ctx.messages).map(tool => tool.name);
      return fauxAssistantMessage("好的。");
    },
  ]);
  assert.ok(normalToolsAfter.includes("review_media"), "续剪结束后下一轮普通对话应恢复 review_media");
});

test("5. ④a 纯配音提案放行与确认门保留 + ④c 不发文字方案时 read_artifact 正常且外发反例仍拦截", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-six-4ac-"));
  let runtimeToClose: AgentRuntime | null = null;
  t.after(async () => {
    if (runtimeToClose) await runtimeToClose.close();
    await rm(dir, { recursive: true, force: true });
  });

  const clipFile = path.join(dir, "clip.mp4");
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "testsrc2=duration=3:size=160x90:rate=10",
    "-c:v", "libx264", "-pix_fmt", "yuv420p",
    clipFile,
  ]);

  const freeSpeechBinding = {
    providerId: "edge-tts",
    modelId: "zh-CN-XiaoyiNeural",
    connectionId: "edge-free",
    configurationRevisionId: "cfg-edge-six",
  };
  const pureVideoBinding = {
    providerId: "ark",
    modelId: "seedance-2.0-fast",
    connectionId: "ark-conn-review",
    configurationRevisionId: "cfg-ark-review",
  };
  const runtime = await createAgentRuntime({
    dataDir: path.join(dir, "data"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY],
    defaultModelId: FAUX_TEXT_MODEL,
    clock,
    catalog: () => ({
      "render:mixed_concat": mixedRenderCatalogEntry(),
      "speech:zh-CN-XiaoyiNeural": {
        binding: freeSpeechBinding,
        quoteMinor: 0,
        priceKind: "bounded",
        maxCreateAttempts: 1,
      },
      "video:seedance-2.0-fast": {
        binding: pureVideoBinding,
        quoteMinor: 100,
        priceKind: "bounded",
        maxCreateAttempts: 1,
      },
    }),
  } satisfies AgentRuntimeOptions);
  runtimeToClose = runtime;
  const db = runtime.database;
  const conversationId = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "④a④c 回归" }).conversation.id;
  const seeded = seedConfirmedWork(db, clock(), { ownerId, conversationId });
  const videoRef = await seedMediaArtifact(runtime, runtime.production!.blobs, conversationId, clipFile, "video/mp4", 3000, {
    title: "测试原片",
    workId: seeded.workId,
  });

  const proposalCount = () => (db.prepare("SELECT COUNT(*) FROM proposals WHERE conversation_id = ?").pluck().get(conversationId) as number);
  const runCount = () => (db.prepare("SELECT COUNT(*) FROM production_runs WHERE conversation_id = ?").pluck().get(conversationId) as number);

  const pureSpeechSpec = () => ({
    workId: seeded.workId,
    title: "完整普通话配音提案",
    purpose: "draft",
    scope: "先生成完整普通话配音供校对，先不渲染",
    maxSpend: { currency: "CNY", amountMinor: 0 },
    inputSources: [seeded.content],
    reviewInputs: [],
    finalOutput: { operationId: "op_sp", outputSlot: "a1" },
    operations: [{
      operationId: "op_sp",
      outputSlot: "a1",
      kind: "speech",
      model: freeSpeechBinding,
      inputs: [seeded.content],
      parameters: { voiceId: "zh-CN-XiaoyiNeural", format: "wav" },
    }],
  });

  // ④a 正例：先只做纯配音供校对、先不渲染 -> 允许 prepare_production 创建待确认提案（state="ready"），不自动执行（0 run）。
  let speechAllowedRes: CapturedToolResult | undefined;
  await sendTurn(runtime, conversationId, "先只做一条完整普通话配音和配套的同步字幕供我校对，先不渲染。", [
    fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({ spec: pureSpeechSpec() }))]),
    ctx => {
      speechAllowedRes = lastToolResult(ctx);
      return fauxAssistantMessage("已准备好纯配音提案，请确认制作。");
    },
  ]);
  assert.equal(speechAllowedRes?.isError, false, `纯配音提案应放行: ${speechAllowedRes ? textsOf(speechAllowedRes.parts).join("\n") : ""}`);
  assert.equal(proposalCount(), 1, "应成功登记 1 条待确认提案");
  assert.equal(runCount(), 0, "必须保留用户确认门，不得自动开始制作");
  const readyState = db.prepare("SELECT state FROM proposals WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1").pluck().get(conversationId);
  assert.equal(readyState, "ready");

  // ④a 混单反例：同句尝试 speech + render 混单 -> 必须拒绝，不新增提案。
  let mixedRes: CapturedToolResult | undefined;
  await sendTurn(runtime, conversationId, "先只做一条完整普通话配音和配套的同步字幕供我校对，先不渲染。", [
    fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
      spec: {
        ...pureSpeechSpec(),
        title: "混单渲染提案",
        finalOutput: { operationId: "op_r", outputSlot: "v1" },
        operations: [
          ...pureSpeechSpec().operations,
          {
            operationId: "op_r",
            outputSlot: "v1",
            kind: "render",
            model: null,
            inputs: [{ kind: "blob", blobId: videoRef.blobId, digest: videoRef.digest }],
            parameters: {
              assembly: "mixed_concat",
              segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }],
              segmentIds: ["seg-1"],
            },
          },
        ],
      },
    }))]),
    ctx => {
      mixedRes = lastToolResult(ctx);
      return fauxAssistantMessage("已拒绝混单。");
    },
  ]);
  assert.equal(mixedRes?.isError, true, "混单提案必须继续被只读/暂缓门拒绝");
  assert.equal(proposalCount(), 1);

  // ④a 反例：只看、禁止配音、引用/转述、含混试探 -> 均拒绝纯配音提案。
  for (const blockedPrompt of [
    "只看 3 到 6 秒，别改也别渲染",
    "先不渲染，不要配音",
    "他说“先只做一条完整普通话配音和配套的同步字幕供我校对，先不渲染。”",
    "先不渲染，要不先做条配音",
  ]) {
    let res: CapturedToolResult | undefined;
    await sendTurn(runtime, conversationId, blockedPrompt, [
      fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({ spec: pureSpeechSpec() }))]),
      ctx => {
        res = lastToolResult(ctx);
        return fauxAssistantMessage("已拦截。");
      },
    ]);
    assert.equal(res?.isError, true, `${blockedPrompt} 必须拒绝 prepare_production`);
  }
  assert.equal(proposalCount(), 1);

  // ④a 后到未消费停止反例：工具调用前同请求数据库落库一条更新的用户停止消息 -> 立即收紧拒绝。
  let laterStopRes: CapturedToolResult | undefined;
  await sendTurn(runtime, conversationId, "先只做一条完整普通话配音和配套的同步字幕供我校对，先不渲染。", [
    () => {
      const runningReq = db.prepare("SELECT id FROM requests WHERE conversation_id = ? AND state = 'running' LIMIT 1").get(conversationId) as { id: string };
      insertMessage(db, clock(), {
        id: newAgentId("msg"),
        conversationId,
        ownerId,
        requestId: runningReq.id,
        role: "user",
        kind: "chat",
        state: "queued",
        text: "先停一下",
        target: null,
        references: emptyReferences(),
        createdSeq: nextSeq(db, "messages", conversationId),
      });
      return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({ spec: pureSpeechSpec() }))]);
    },
    ctx => {
      laterStopRes = lastToolResult(ctx);
      return fauxAssistantMessage("收到停止，不准备提案。");
    },
  ]);
  assert.equal(laterStopRes?.isError, true, "后到未消费停止必须拦截 prepare_production");
  assert.equal(proposalCount(), 1);

  // ④c 端到端 read_artifact：完整组合指令（含 60 秒版 MP4、90 秒基线、配音（59.856秒）附注、独立查看授权、前4秒编排与不用再发文字方案）放行真实视频帧；
  // 追加全部外发否定或“只看前4秒/只允许读前4秒”全部拦截且 0 图像外发。
  let okRead: CapturedToolResult | undefined;
  await sendTurn(
    runtime,
    conversationId,
    `这次用 ${FAUX_TEXT_MODEL} 处理改片。现在直接剪辑、混音、渲染并交付 60 秒版 MP4。以前面最后一版 90 秒的导览为基线，旧版保留。附件是已听过、确认使用的新版完整配音（59.856秒）和同一人物的全新开场 Flow 原片。你可以查看本项目所需的原片画面、台词和字幕。前4秒用新开场挥手口播，再切展厅。请直接执行到成片，不用再发文字方案。`,
    [
      fauxAssistantMessage([fauxToolCall("read_artifact", asJsonArgs({ artifactId: videoRef.artifactId, revisionId: videoRef.revisionId }))]),
      ctx => {
        okRead = lastToolResult(ctx);
        return fauxAssistantMessage("已核对原片画面。");
      },
    ],
  );
  assert.equal(okRead?.isError, false, `完整组合指令应放行 read_artifact: ${okRead ? textsOf(okRead.parts).join("\n") : ""}`);
  assert.equal(imagesOf(okRead!.parts).length, 3, "应返回 3 个真实代表帧");

  // 对照：显式“请看第59.856秒”对 3 秒视频必须严格受限于该采样点并因越界拒绝，绝不放开为全片 3 帧。
  let explicitTimeRead: CapturedToolResult | undefined;
  await sendTurn(
    runtime,
    conversationId,
    "你可以查看本项目所需的原片画面、台词和字幕。请看第59.856秒画面。",
    [
      fauxAssistantMessage([fauxToolCall("read_artifact", asJsonArgs({ artifactId: videoRef.artifactId, revisionId: videoRef.revisionId }))]),
      ctx => {
        explicitTimeRead = lastToolResult(ctx);
        return fauxAssistantMessage("未放开全片代表帧。");
      },
    ],
  );
  assert.equal(explicitTimeRead?.isError, true, "指定第59.856秒时省略 frameTimesMs 必须继续拦截");
  assert.equal(imagesOf(explicitTimeRead!.parts).length, 0);

  for (const negTail of ["请别发出去", "不允许传出去", "不要发送", "别发给外人", "不要让模型处理", "只看前4秒", "只允许读前4秒"]) {
    let blockedRead: CapturedToolResult | undefined;
    await sendTurn(runtime, conversationId, `你可以查看本项目所需的原片画面、台词和字幕。${negTail}`, [
      fauxAssistantMessage([fauxToolCall("read_artifact", asJsonArgs({ artifactId: videoRef.artifactId, revisionId: videoRef.revisionId }))]),
      ctx => {
        blockedRead = lastToolResult(ctx);
        return fauxAssistantMessage("未外发画面。");
      },
    ]);
    assert.equal(blockedRead?.isError, true, `追加「${negTail}」必须继续拦截 read_artifact`);
    assert.equal(imagesOf(blockedRead!.parts).length, 0, `拦截「${negTail}」后不得外发图像`);
  }

  // ④d 端到端 Pi 提案门：保留 B 到 E 绝不重做 + 明确授权制作 3 条纯文生新视频原片（含英文 First frame 运镜与“后续剪辑等我说”），
  // 仅放行独立纯文生 draft 提案准备（不自动剪出片、不直接扣费）；非 draft / 混剪 / 后到停手仍拦截。
  const preserveAndNewPrompt =
    "保留 B 到 E，绝不重做。我明确授权制作以下3条此前未生成、互不相同的纯文生视频原片。只生成原片，后续剪辑等我说。\n1. First frame extreme close-up: a bright circle.";
  const pureNewVideoDraftSpec = (overrides: Record<string, unknown> = {}) => ({
    workId: seeded.workId,
    title: "3条纯文生新原片",
    purpose: "draft",
    scope: "仅生成 3 条此前未生成的纯文生新原片，后续剪辑等用户通知",
    maxSpend: { currency: "CNY", amountMinor: 300 },
    inputSources: [],
    reviewInputs: [],
    outputTarget: finalVideoTarget(seeded.workId),
    finalOutput: { operationId: "op_v3", outputSlot: "v3" },
    operations: [
      {
        operationId: "op_v1", outputSlot: "v1", kind: "video", model: pureVideoBinding,
        inputs: [{ kind: "text", text: "First frame extreme close-up: a bright circle fading into dawn." }],
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
      },
      {
        operationId: "op_v2", outputSlot: "v2", kind: "video", model: pureVideoBinding,
        inputs: [{ kind: "text", text: "Slow pan over misty pine hills at sunrise." }],
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
      },
      {
        operationId: "op_v3", outputSlot: "v3", kind: "video", model: pureVideoBinding,
        inputs: [{ kind: "text", text: "Close-up of rain droplets rippling on a dark pond." }],
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
      },
    ],
    ...overrides,
  });

  const beforeProposals = proposalCount();
  let pureVideoRes: CapturedToolResult | undefined;
  await sendTurn(runtime, conversationId, preserveAndNewPrompt, [
    fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({ spec: pureNewVideoDraftSpec() }))]),
    ctx => {
      pureVideoRes = lastToolResult(ctx);
      return fauxAssistantMessage("已准备好 3 条纯文生新原片提案，待您确认后再扣费制作。");
    },
  ]);
  assert.equal(pureVideoRes?.isError, false, `独立纯文生 draft 提案应放行: ${pureVideoRes ? textsOf(pureVideoRes.parts).join("\n") : ""}`);
  assert.equal(proposalCount(), beforeProposals + 1, "应成功登记 1 条待用户确认的 draft 提案");
  assert.equal(runCount(), 0, "提案准备不得直接扣费或自动启动执行");
  const latestProposalId = db.prepare("SELECT id FROM proposals WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1").pluck().get(conversationId) as string;
  assert.equal(getContinuationForProposal(db, latestProposalId), undefined, "“后续剪辑等我说”必须继续阻止自动剪出片续剪");

  // 反例：同句提交非 draft（production）、输出指向已有旧项（item.mode=existing）、携带旧视频输入源、操作含旧视频输入、混剪 render 或后到未消费消息，均必须继续拦截。
  for (const [label, spec] of [
    ["非draft提案", pureNewVideoDraftSpec({ purpose: "production" })],
    ["输出指向已有旧项", pureNewVideoDraftSpec({
      outputTarget: {
        group: { mode: "existing", groupId: seeded.groupId },
        item: { mode: "existing", itemId: seeded.itemId },
      },
    })],
    ["inputSources含旧视频", pureNewVideoDraftSpec({
      inputSources: [{
        kind: "artifact_revision",
        artifactId: videoRef.artifactId,
        revisionId: videoRef.revisionId,
        digest: videoRef.digest,
      }],
    })],
    ["操作inputs含旧视频", pureNewVideoDraftSpec({
      operations: [
        {
          operationId: "op_v1", outputSlot: "v1", kind: "video", model: pureVideoBinding,
          inputs: [
            { kind: "text", text: "First frame extreme close-up: a bright circle fading into dawn." },
            { kind: "blob", blobId: videoRef.blobId, digest: videoRef.digest },
          ],
          parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
        },
        ...pureNewVideoDraftSpec().operations.slice(1),
      ],
    })],
    ["混剪旧片render", pureNewVideoDraftSpec({
      finalOutput: { operationId: "op_mix", outputSlot: "out" },
      operations: [
        ...pureNewVideoDraftSpec().operations,
        {
          operationId: "op_mix", outputSlot: "out", kind: "render", model: null,
          inputs: [{ kind: "blob", blobId: videoRef.blobId, digest: videoRef.digest }],
          parameters: {
            assembly: "mixed_concat",
            segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }],
            segmentIds: ["seg-old"],
          },
        },
      ],
    })],
  ] as const) {
    let blockedVidRes: CapturedToolResult | undefined;
    await sendTurn(runtime, conversationId, preserveAndNewPrompt, [
      fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({ spec }))]),
      ctx => {
        blockedVidRes = lastToolResult(ctx);
        return fauxAssistantMessage("已拒绝。");
      },
    ]);
    assert.equal(blockedVidRes?.isError, true, `${label} 必须被提案门拦截`);
  }
  assert.equal(proposalCount(), beforeProposals + 1);

  for (const laterUnconsumedText of ["停手", "别下单"]) {
    let laterStopVideoRes: CapturedToolResult | undefined;
    await sendTurn(runtime, conversationId, preserveAndNewPrompt, [
      () => {
        const runningReq = db.prepare("SELECT id FROM requests WHERE conversation_id = ? AND state = 'running' LIMIT 1").get(conversationId) as { id: string };
        insertMessage(db, clock(), {
          id: newAgentId("msg"),
          conversationId,
          ownerId,
          requestId: runningReq.id,
          role: "user",
          kind: "chat",
          state: "queued",
          text: laterUnconsumedText,
          target: null,
          references: emptyReferences(),
          createdSeq: nextSeq(db, "messages", conversationId),
        });
        return fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({ spec: pureNewVideoDraftSpec() }))]);
      },
      ctx => {
        laterStopVideoRes = lastToolResult(ctx);
        return fauxAssistantMessage("收到后到消息，保守取消准备提案。");
      },
    ]);
    assert.equal(laterStopVideoRes?.isError, true, `后到未消费「${laterUnconsumedText}」必须拦截纯文生新原片提案`);
  }
  assert.equal(proposalCount(), beforeProposals + 1);

  for (const blockedNegPrompt of [
    "保留 B 到 E，绝不重做。我没有授权制作新的纯文生视频原片。",
    "保留 B 到 E，绝不重做。我明确授权制作以下3条此前未生成、互不相同的纯文生视频原片。去把前面的重新生成。",
  ]) {
    let blockedNegRes: CapturedToolResult | undefined;
    await sendTurn(runtime, conversationId, blockedNegPrompt, [
      fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({ spec: pureNewVideoDraftSpec() }))]),
      ctx => {
        blockedNegRes = lastToolResult(ctx);
        return fauxAssistantMessage("已拦截。");
      },
    ]);
    assert.equal(blockedNegRes?.isError, true, `否定授权或重做旧镜必须拦截: ${blockedNegPrompt}`);
  }
  assert.equal(proposalCount(), beforeProposals + 1);
});

test("11. 复杂混剪嵌入片名 V2 标号与无关素材受控调用：放行真实新传 v1 并严守真正版本、画面权限、时段与多修订门禁", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-dir-v2-title-"));
  let runtimeToClose: AgentRuntime | null = null;
  t.after(async () => {
    if (runtimeToClose) await runtimeToClose.close();
    await rm(dir, { recursive: true, force: true });
  });

  const clipA = path.join(dir, "Xxx-V2-HD-1080p.mp4");
  const clipB = path.join(dir, "broll-line-01.mp4");
  const clipC = path.join(dir, "old-history.mp4");
  for (const [file, color] of [
    [clipA, "0x1864ab"],
    [clipB, "0x2b8a3e"],
    [clipC, "0x5f3dc4"],
  ] as const) {
    await runExec("ffmpeg", [
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", `color=c=${color}:s=160x90:r=15:d=4`,
      "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file,
    ]);
  }

  const runtime = await createAgentRuntime({
    dataDir: path.join(dir, "data"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY],
    defaultModelId: FAUX_TEXT_MODEL,
    clock,
    catalog: () => ({}),
  } satisfies AgentRuntimeOptions);
  runtimeToClose = runtime;

  const conversationId = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "复杂混剪V2标题回归" }).conversation.id;
  // 模拟线上独立新传素材（均为 v1）：标题含 V2 的 90 秒原片 + 无关素材，另有一件非本轮上传的历史素材。
  const mainV2Named = await seedMediaArtifact(runtime, runtime.production!.blobs, conversationId, clipA, "video/mp4", 90_000, {
    title: "Xxx-V2-HD-1080p.mp4",
    uploadFileName: "Xxx-V2-HD-1080p.mp4",
  });
  const unrelatedClip = await seedMediaArtifact(runtime, runtime.production!.blobs, conversationId, clipB, "video/mp4", 4_000, {
    title: "broll-line-01.mp4",
    uploadFileName: "broll-line-01.mp4",
  });
  const historyUnattached = await seedMediaArtifact(runtime, runtime.production!.blobs, conversationId, clipC, "video/mp4", 4_000, {
    title: "old-history.mp4",
  });
  const turnUploads = [
    { artifactId: mainV2Named.artifactId, revisionId: mainV2Named.revisionId },
    { artifactId: unrelatedClip.artifactId, revisionId: unrelatedClip.revisionId },
  ];

  const onlinePrompt =
    "请使用本对话刚上传的全部19件素材作为选材范围。把某人的90秒V2透明工厂导览重新精剪成约一分钟的1080p横屏成片";
  const onlineWithView = `${onlinePrompt}。允许查看这些画面。`;

  const callTool = async (
    convId: string,
    text: string,
    toolName: "review_media" | "read_artifact" | "capture_video_frame",
    args: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ) => {
    let captured: CapturedToolResult | undefined;
    await sendTurn(runtime, convId, text, [
      fauxAssistantMessage([fauxToolCall(toolName, asJsonArgs(args))]),
      ctx => {
        captured = lastToolResult(ctx);
        return fauxAssistantMessage("已完成检查。");
      },
    ], extra);
    assert.ok(captured, `应捕获 ${toolName} 结果`);
    return captured!;
  };

  // A) 线上原话（无看画授权）：review_media 应对含 V2 原片及其他无关素材（均 v1）全部放行；read_artifact 仍因未授看画而拒绝且 0 图外发。
  for (const [label, target] of [
    ["含V2原片", mainV2Named],
    ["无关素材", unrelatedClip],
  ] as const) {
    const revRes = await callTool(
      conversationId,
      onlinePrompt,
      "review_media",
      { artifactId: target.artifactId, revisionId: target.revisionId },
      { uploads: turnUploads },
    );
    assert.equal(revRes.isError, false, `线上原话 review_media 不应误拒${label}(v1): ${textsOf(revRes.parts).join("\n")}`);

    const readDenied = await callTool(
      conversationId,
      onlinePrompt,
      "read_artifact",
      { artifactId: target.artifactId, revisionId: target.revisionId },
      { uploads: turnUploads },
    );
    assert.equal(readDenied.isError, true, `未授看画权限时 read_artifact 仍须拒读${label}`);
    assert.equal(imagesOf(readDenied.parts).length, 0);
  }

  // B) 线上原话 + 明确看画授权：read_artifact 应对本轮上传的含 V2 原片和无关素材（均 v1）正常抽帧；非本轮上传历史素材仍严格拒绝。
  for (const [label, target] of [
    ["含V2原片", mainV2Named],
    ["无关素材", unrelatedClip],
  ] as const) {
    const readOk = await callTool(
      conversationId,
      onlineWithView,
      "read_artifact",
      { artifactId: target.artifactId, revisionId: target.revisionId },
      { uploads: turnUploads },
    );
    assert.equal(readOk.isError, false, `授看画后 read_artifact 不应误拒${label}(v1): ${textsOf(readOk.parts).join("\n")}`);
    assert.ok(imagesOf(readOk.parts).length > 0, `应正常抽取${label}关键帧`);
  }
  const historyBlocked = await callTool(
    conversationId,
    onlineWithView,
    "read_artifact",
    { artifactId: historyUnattached.artifactId, revisionId: historyUnattached.revisionId },
    { uploads: turnUploads },
  );
  assert.equal(historyBlocked.isError, true, "非本轮上传的历史无关素材绝不可被放宽读取");
  assert.equal(imagesOf(historyBlocked.parts).length, 0);

  // C) 即使本会话全部素材均仅有 v1 且存在 Xxx-V2-HD-1080p.mp4，真正版本锁定与同句另有明确版本必须继续拦截（不得按仅有 v1 全豁免）。
  for (const lockedPrompt of [
    "只看v2画面",
    "核对第2版画面",
    "核对V2成片画面",
    "只看V2透明工厂的v2成片",
    "检查90秒V2成片",
    `${onlinePrompt}，核对第2版画面。`,
  ]) {
    for (const [label, target] of [
      ["含V2原片", mainV2Named],
      ["无关素材", unrelatedClip],
    ] as const) {
      const revBlocked = await callTool(
        conversationId,
        lockedPrompt,
        "review_media",
        { artifactId: target.artifactId, revisionId: target.revisionId },
        { uploads: turnUploads },
      );
      assert.equal(revBlocked.isError, true, `review_media 对真正版本锁定句「${lockedPrompt}」必须拒审${label}(v1)`);
      assert.match(textsOf(revBlocked.parts).join("\n"), /版本 v2/);

      const readBlocked = await callTool(
        conversationId,
        lockedPrompt,
        "read_artifact",
        { artifactId: target.artifactId, revisionId: target.revisionId },
        { uploads: turnUploads },
      );
      assert.equal(readBlocked.isError, true, `read_artifact 对真正版本锁定句「${lockedPrompt}」必须拒读${label}(v1)`);
      assert.equal(imagesOf(readBlocked.parts).length, 0);
    }
  }

  // D) 真正存在 v1/v2 两版且没有任何含 V2 文件名的独立会话：必须反证收紧锁定 v2，同时严守时段门禁。
  const multiVerConvId = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "真实多版本反证收紧" }).conversation.id;
  const multiVerVideo = await seedMediaArtifact(runtime, runtime.production!.blobs, multiVerConvId, clipA, "video/mp4", 4_000, {
    title: "透明工厂导览",
    secondFile: clipB,
  });
  const revV1Blocked = await callTool(
    multiVerConvId,
    onlinePrompt,
    "review_media",
    { artifactId: multiVerVideo.artifactId, revisionId: multiVerVideo.revisionId },
  );
  assert.equal(revV1Blocked.isError, true, "存在真实 v2 修订且无 V2 文件名证据时，重剪句对 v1 必须保守拦截");
  const revV2Allowed = await callTool(
    multiVerConvId,
    onlinePrompt,
    "review_media",
    { artifactId: multiVerVideo.artifactId, revisionId: multiVerVideo.v2RevisionId! },
  );
  assert.equal(revV2Allowed.isError, false, `存在真实 v2 修订时对 v2 应正常放行: ${textsOf(revV2Allowed.parts).join("\n")}`);

  const scopedOob = await callTool(
    multiVerConvId,
    "检查90秒V2成片，请看第1秒到2秒的画面",
    "read_artifact",
    { artifactId: multiVerVideo.artifactId, revisionId: multiVerVideo.v2RevisionId!, frameTimesMs: [3500] },
  );
  assert.equal(scopedOob.isError, true, "越界时段必须继续拦截");
  assert.equal(imagesOf(scopedOob.parts).length, 0);

  const snapBlocked = await callTool(
    conversationId,
    "帮我截 v2 第 1 秒参考图",
    "capture_video_frame",
    { artifactId: unrelatedClip.artifactId, revisionId: unrelatedClip.revisionId, timeMs: 1000 },
    { uploads: turnUploads },
  );
  assert.equal(snapBlocked.isError, true, "截帧对明确指定 v2 时必须拦截 v1");
});
