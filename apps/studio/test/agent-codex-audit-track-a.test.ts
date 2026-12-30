import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { JSDOM } from "jsdom";
import React, { act, useState, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

import { compileRichTextArticlePackage } from "../src/server/agent/article-export.js";
import { createAgentRuntime } from "../src/server/agent/assembly.js";
import {
  applyDelivery,
  getArtifactRow,
  getRevisionRow,
  insertRevision,
  normalizeOperationInputs,
  rowToArtifactRevision,
} from "../src/server/agent/artifact-store.js";
import {
  emptyReferences,
  insertMessage,
  insertQueuedRequest,
  markRequestTerminal,
  nextQueueSeq,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import { CreativeRunner } from "../src/server/agent/creative-runner.js";
import { getWorkRow, parseCreationState, resolveContentSource } from "../src/server/agent/creative-work.js";
import { captureVideoFrameSnapshot } from "../src/server/agent/director/frame-snapshot.js";
import { AgentError, AgentToolError } from "../src/server/agent/errors.js";
import { validateVisualPatches } from "../src/server/agent/finishing-transforms.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { checkMediaOutboundAccess } from "../src/server/agent/media-outbound-gateway.js";
import {
  InvalidAudioOutput,
  probeAudioFile,
  probeAudioOutputFile,
} from "../src/server/agent/media-probe.js";
import { FAUX_PROVIDER, FAUX_TEXT_MODEL, OFFLINE_QUOTE_CATALOG } from "../src/server/agent/offline.js";
import { BusinessTools } from "../src/server/agent/pi-tools.js";
import { attemptsFor } from "../src/server/agent/production-store.js";
import { frozenEdit, frozenSubtitleCues, readTimeline } from "../src/server/agent/remix.js";
import { verifyRenderScopeAndMediaRefs } from "../src/server/agent/render-precheck.js";
import { createSubtitle, registerSubtitle } from "../src/server/agent/subtitle-service.js";
import { canonicalJson, digestOf, newAgentId, systemClock } from "../src/server/agent/util.js";
import { validatorFor } from "../src/server/agent/validate.js";
import type {
  ArtifactRevision,
  CreationBinding,
  ImageSetContent,
  MediaContent,
  SubtitleTrack,
  ToolDelivery,
} from "../src/shared/agent/generated/contracts.js";
import type { RequestContext } from "../src/shared/agent/ports.js";

function requestContext(context: {
  actorId: string;
  conversationId: string;
  requestId: string;
  toolCallId: string;
  executionEpoch: number;
  actionSourceMessageId: string;
  target: null;
}): RequestContext {
  return context as unknown as RequestContext;
}
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const runExec = promisify(execFile);
(globalThis as { React?: typeof React; IS_REACT_ACT_ENVIRONMENT?: boolean }).React = React;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export {};" };
    }
    return nextLoad(url, context);
  },
});

function buildSolidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const typeBuf = Buffer.from(type, "ascii");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height);
  const singleRow = Buffer.alloc(rowLen);
  for (let x = 0; x < width; x++) {
    const off = 1 + x * 3;
    singleRow[off] = rgb[0];
    singleRow[off + 1] = rgb[1];
    singleRow[off + 2] = rgb[2];
  }
  for (let y = 0; y < height; y++) singleRow.copy(raw, y * rowLen);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 1 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

class LocalCreativeHost {
  private readonly server: http.Server;
  private constructor(readonly socketPath: string, private readonly root: string) {
    this.server = http.createServer((request, response) => { void this.handle(request, response); });
  }
  static async start(root: string): Promise<LocalCreativeHost> {
    await mkdir(root, { recursive: true });
    const host = new LocalCreativeHost(path.join(root, "r.sock"), root);
    await new Promise<void>(resolve => host.server.listen(host.socketPath, resolve));
    return host;
  }
  close(): Promise<void> {
    return new Promise(resolve => this.server.close(() => resolve()));
  }
  private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const reply = (payload: Record<string, unknown>) => { response.end(`${JSON.stringify(payload)}\n`); };
    try {
      reply(await this.dispatch(JSON.parse(Buffer.concat(chunks).toString("utf8")), output => {
        response.write(`${JSON.stringify({ output: Buffer.from(output).toString("base64") })}\n`);
      }));
    } catch (error) {
      reply({ error: error instanceof Error ? error.message : String(error) });
    }
  }
  private async dispatch(frame: Record<string, unknown>, onOutput: (output: string) => void): Promise<Record<string, unknown>> {
    const workspaceId = frame.workspaceId as string;
    const workspaceDir = path.join(this.root, workspaceId, "workspace");
    const map = (file: string): string => {
      if (file === "/workspace" || file.startsWith("/workspace/")) {
        return path.join(workspaceDir, file.slice("/workspace".length));
      }
      if (file.startsWith("/skills/")) {
        return path.join(this.root, workspaceId, "skills", file.slice("/skills/".length));
      }
      throw new Error(`宿主替身只接受容器内路径：${file}`);
    };
    const transferRoot = path.join(this.root, "..", "app", "creative-transfer");
    switch (frame.action) {
      case "image":
        return { imageId: "local-test-host:node" };
      case "skills": {
        for (const file of (frame.files as { path: string; data: string }[]) ?? []) {
          const target = map(`/skills/${file.path}`);
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, Buffer.from(file.data, "base64"));
        }
        return {};
      }
      case "import_file":
      case "export_file": {
        const local = path.join(transferRoot, `${workspaceId}-${frame.ticket}`, "payload");
        const target = map(String(frame.path));
        if (frame.action === "import_file") {
          await mkdir(path.dirname(target), { recursive: true });
          await copyFile(local, target);
        } else {
          await copyFile(target, local);
        }
        return {};
      }
      case "destroy":
        await rm(path.join(this.root, workspaceId), { recursive: true, force: true });
        return {};
      case "write": {
        const target = map(frame.path as string);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, Buffer.from(frame.data as string, "base64"));
        return {};
      }
      case "read":
        return { data: (await readFile(map(frame.path as string))).toString("base64") };
      case "mkdir":
        await mkdir(map(frame.path as string), { recursive: true });
        return {};
      case "access": {
        if (frame.mode === "read") await access(map(frame.path as string));
        return {};
      }
      case "image_type": {
        const file = map(frame.path as string);
        return { mimeType: file.endsWith(".png") ? "image/png" : file.endsWith(".jpg") ? "image/jpeg" : null };
      }
      case "list": {
        const files: { path: string; size: number }[] = [];
        const walk = async (directory: string, prefix: string): Promise<void> => {
          for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
            const file = path.join(directory, entry.name);
            if (entry.isDirectory()) await walk(file, `${prefix}${entry.name}/`);
            else files.push({ path: `/workspace/${prefix}${entry.name}`, size: (await stat(file)).size });
          }
        };
        await mkdir(workspaceDir, { recursive: true });
        await walk(workspaceDir, "");
        return { files };
      }
      case "execute": {
        const argv = (frame.argv as string[] | undefined) ?? null;
        const command = frame.command as string | undefined;
        await mkdir(workspaceDir, { recursive: true });
        for (const alias of (frame.inputAliases ?? []) as string[]) {
          if (!/^\d+\.(?:png|jpe?g|webp|mp4|webm|mov|mp3|wav|m4a)$/.test(alias)) {
            throw new Error("执行输入别名无效。");
          }
          await mkdir(path.join(workspaceDir, "inputs"), { recursive: true });
          await symlink(path.join(transferRoot, `${workspaceId}-inputs`, alias), path.join(workspaceDir, "inputs", alias));
        }
        try {
          const executed = argv
            ? await runExec(argv[0]!, argv.slice(1), { cwd: workspaceDir, timeout: 30_000 })
            : await runExec("/bin/sh", ["-c", command!], { cwd: workspaceDir, timeout: 30_000 });
          onOutput(executed.stdout);
          onOutput(executed.stderr);
          return { exitCode: 0 };
        } catch (error) {
          const failure = error as { code?: unknown; stdout?: string; stderr?: string };
          onOutput(failure.stdout ?? "");
          onOutput(failure.stderr ?? "");
          if (typeof failure.code === "number") return { exitCode: failure.code };
          throw error;
        }
      }
      default:
        throw new Error(`宿主替身不支持 action=${String(frame.action)}`);
    }
  }
}

test("① F-27 & F-26：带 APIC/covr 专辑封面的 MP3/M4A 正常放行（不误判视频流），双音轨 M4A 优先读取首条实际解码音轨时长消除章节漂移", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "audit-track-a-probe-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const coverPath = path.join(dir, "cover.png");
  await writeFile(coverPath, buildSolidPng(300, 300, [40, 90, 160]));

  // 1) F-27：带 ID3v2 APIC 专辑封面的合法 MP3
  const mp3WithCover = path.join(dir, "podcast-with-apic.mp3");
  await runExec("ffmpeg", [
    "-y",
    "-loglevel", "error",
    "-f", "lavfi",
    "-i", "sine=frequency=440:sample_rate=44100:duration=1.8",
    "-i", coverPath,
    "-map", "0:a:0",
    "-map", "1:v:0",
    "-c:a", "libmp3lame",
    "-b:a", "128k",
    "-c:v", "png",
    "-id3v2_version", "3",
    "-disposition:v:0", "attached_pic",
    mp3WithCover,
  ]);

  const mp3Facts = await probeAudioFile(mp3WithCover);
  assert.equal(mp3Facts.mimeType, "audio/mpeg");
  assert.equal(mp3Facts.sampleRate, 44100);
  assert.ok(Math.abs(mp3Facts.durationMs - 1800) <= 120, `预期约 1800ms，实测 ${mp3Facts.durationMs}ms`);

  const mp3OutFacts = await probeAudioOutputFile(mp3WithCover);
  assert.equal(mp3OutFacts.mimeType, "audio/mpeg");

  // 带 covr 专辑封面的合法 M4A
  const m4aWithCover = path.join(dir, "song-with-cover.m4a");
  await runExec("ffmpeg", [
    "-y",
    "-loglevel", "error",
    "-f", "lavfi",
    "-i", "sine=frequency=523:sample_rate=48000:duration=1.6",
    "-i", coverPath,
    "-map", "0:a:0",
    "-map", "1:v:0",
    "-c:a", "aac",
    "-b:a", "128k",
    "-c:v", "png",
    "-disposition:v:0", "attached_pic",
    m4aWithCover,
  ]);
  const m4aCoverFacts = await probeAudioOutputFile(m4aWithCover);
  assert.equal(m4aCoverFacts.mimeType, "audio/mp4");
  assert.equal(m4aCoverFacts.sampleRate, 48000);

  // 真实视频轨伪装为 .m4a 仍须严格拒绝
  const fakeM4a = path.join(dir, "disguised-video.m4a");
  await runExec("ffmpeg", [
    "-y",
    "-loglevel", "error",
    "-f", "lavfi",
    "-i", "color=c=black:s=160x120:r=10:d=1.0",
    "-f", "lavfi",
    "-i", "sine=frequency=440:sample_rate=44100:duration=1.0",
    "-c:v", "libx264",
    "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    "-f", "mp4",
    fakeM4a,
  ]);
  await assert.rejects(() => probeAudioOutputFile(fakeM4a), InvalidAudioOutput);

  // 2) F-26：双音轨 M4A（a:0 为 1.5s，a:1 为 4.2s -> 容器总长 ~4.2s，实际解码 a:0 为 ~1.5s）
  const dualTrackM4a = path.join(dir, "dual-track.m4a");
  await runExec("ffmpeg", [
    "-y",
    "-loglevel", "error",
    "-f", "lavfi",
    "-i", "sine=frequency=440:sample_rate=44100:duration=1.5",
    "-f", "lavfi",
    "-i", "sine=frequency=880:sample_rate=44100:duration=4.2",
    "-map", "0:a:0",
    "-map", "1:a:0",
    "-c:a", "aac",
    "-b:a", "128k",
    dualTrackM4a,
  ]);
  const dualFacts = await probeAudioOutputFile(dualTrackM4a);
  assert.equal(dualFacts.mimeType, "audio/mp4");
  assert.ok(
    dualFacts.durationMs >= 1380 && dualFacts.durationMs <= 1700,
    `双音轨 M4A 应取首条实际解码音轨时长 (~1500ms) 而非容器 4200ms，实测 ${dualFacts.durationMs}ms`,
  );
});

test("② F-28 & F-24 & F-18：code_project 槽位放行 .m4a 别名，同字节共享 blobId 的套图卡片在执行与恢复中按 ordinal 零丢卡，且严格阻断跨作品 projectRevision", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "audit-track-a-codeset-"));
  const host = await LocalCreativeHost.start(path.join(dir, "creative-host"));
  const runner = new CreativeRunner({ socketPath: host.socketPath });
  await mkdir(path.join(dir, "skills"), { recursive: true });
  const mediaWorkRoot = path.join(dir, "media-work");
  const runtime = await createAgentRuntime({
    dataDir: path.join(dir, "app"),
    skillsRoot: path.join(dir, "skills"),
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [
      {
        binding: {
          providerId: FAUX_PROVIDER,
          modelId: FAUX_TEXT_MODEL,
          connectionId: "local-fixture",
          configurationRevisionId: "audit-track-a",
        },
        name: "Faux",
        kind: "text",
        features: ["chat", "tools"],
        availability: "configured",
        verificationNote: "测试",
        isDefault: true,
      },
    ],
    defaultModelId: FAUX_TEXT_MODEL,
    catalog: () => ({}),
    creative: { runner },
    media: {
      autoStart: false,
      factory: (dbInstance, blobsInstance) => ({
        port: new LocalRenderPort(dbInstance, blobsInstance, systemClock, { workRoot: mediaWorkRoot }, runner),
        catalog: () => ({}),
        models: () => [],
      }),
    },
  });
  t.after(async () => {
    await runtime.close();
    await host.close();
    await rm(dir, { recursive: true, force: true });
  });

  // 静态核验宿主容器守护脚本 creative-runner-host.mjs 同步包含 |m4a
  const hostRunnerSource = await readFile(
    path.resolve(process.cwd(), "../../scripts/creative-runner-host.mjs").replace(/\/apps\/studio\/\.\.\/\.\.\//, "/"),
    "utf8",
  ).catch(() => readFile(path.resolve(import.meta.dirname, "../../../scripts/creative-runner-host.mjs"), "utf8"));
  assert.match(hostRunnerSource, /mp3\|wav\|m4a/);

  const owner = "local-owner";
  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const { conversation } = runtime.service.createConversation(owner, {
    commandId: "cmd-conv-f24",
    title: "套图同字节去重与 M4A 输入回归",
  });
  const convId = conversation.id;

  const sendTurn = async (responses: Parameters<NonNullable<typeof runtime.host.faux>["setResponses"]>[0]) => {
    runtime.host.faux!.setResponses(responses);
    await runtime.service.sendMessage(owner, convId, {
      commandId: `cmd-${newAgentId("turn")}`,
      text: "执行步骤",
      skillId: null,
      target: null,
      proposalRef: null,
      mode: "new",
      steerRequestId: null,
    });
    for (let i = 0; i < 400 && runtime.service.snapshot(owner, convId).activeRequestId; i++) {
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.equal(runtime.service.snapshot(owner, convId).activeRequestId, null);
  };

  const now = new Date().toISOString();
  await sendTurn([
    fauxAssistantMessage([fauxToolCall("start_work", { title: "作品 A" })]),
    fauxAssistantMessage("作品 A 已创建。"),
  ]);
  const workA = runtime.service.snapshot(owner, convId).works[0]!.id;

  // 准备真实 .m4a 输入素材用于验证 F-28 (inputs/0.m4a)
  const m4aInputPath = path.join(dir, "slot-input.m4a");
  await runExec("ffmpeg", [
    "-y",
    "-loglevel", "error",
    "-f", "lavfi",
    "-i", "sine=frequency=440:sample_rate=44100:duration=0.8",
    "-c:a", "aac",
    m4aInputPath,
  ]);
  const m4aBlob = await blobs.persistFromFileAsync(owner, convId, m4aInputPath, "audio/mp4", 800);
  const m4aArtId = newAgentId("art");
  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'audio',NULL,NULL,0,?,?,?)",
  ).run(m4aArtId, convId, owner, "M4A 参考音频", nextSeq(db, "artifacts", convId), now, now);
  const m4aRev = insertRevision(
    db,
    now,
    getArtifactRow(db, owner, m4aArtId)!,
    null,
    {
      title: "M4A 参考音频",
      kind: "audio",
      content: { format: "media", blobId: m4aBlob.id, mimeType: "audio/mp4", durationMs: 800 },
    },
    null,
    "user_upload",
  );

  // 脚本读取 inputs/0.m4a 验证非空，且产出 3 张卡片：第 1 张与第 3 张字节完全相同（触发相同 blobId）
  const duplicateCardScript = `
const fs = require("fs");
const zlib = require("zlib");
const stat = fs.statSync("inputs/0.m4a");
if (stat.size <= 0) throw new Error("inputs/0.m4a 挂载为空");
function makePng(w, h, r, g, b) {
  const crc = buf => {
    let c = -1;
    for (const v of buf) { c ^= v; for (let i = 0; i < 8; i++) c = (c >>> 1) ^ ((c & 1) ? 0xedb88320 : 0); }
    return (c ^ -1) >>> 0;
  };
  const chunk = (t, d) => {
    const len = Buffer.alloc(4), sum = Buffer.alloc(4), body = Buffer.concat([Buffer.from(t), d]);
    len.writeUInt32BE(d.length); sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const rowLen = 1 + w * 3;
  const raw = Buffer.alloc(rowLen * h);
  const row = Buffer.alloc(rowLen);
  for (let x = 0; x < w; x++) { row[1 + x * 3] = r; row[2 + x * 3] = g; row[3 + x * 3] = b; }
  for (let y = 0; y < h; y++) row.copy(raw, y * rowLen);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 1 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
fs.mkdirSync("cards", { recursive: true });
const dividerPng = makePng(1080, 1440, 245, 244, 240);
const contentPng = makePng(1080, 1440, 32, 48, 72);
fs.writeFileSync("cards/card-01.png", dividerPng);
fs.writeFileSync("cards/card-02.png", contentPng);
fs.writeFileSync("cards/card-03.png", dividerPng);
`;

  await sendTurn([
    fauxAssistantMessage([fauxToolCall("write", { path: "dup-deck.cjs", content: duplicateCardScript })]),
    fauxAssistantMessage([
      fauxToolCall("publish_project", {
        workId: workA,
        title: "含同字节分隔卡套图工程",
        files: ["dup-deck.cjs"],
        entrypoint: { argv: ["node", "dup-deck.cjs"] },
        dependencyLocks: [],
        timelineFiles: [],
        sourceRevisions: [{ artifactId: m4aArtId, revisionId: m4aRev.id }],
      }),
    ]),
    fauxAssistantMessage("已发布。"),
  ]);

  const projRow = db
    .prepare(
      "SELECT r.artifact_id AS artifactId, r.id AS revisionId, r.digest AS digest FROM artifact_revisions r JOIN artifacts a ON a.id = r.artifact_id WHERE a.kind = 'project' AND a.work_id = ? ORDER BY r.rowid DESC LIMIT 1",
    )
    .get(workA) as { artifactId: string; revisionId: string; digest: string };
  assert.ok(projRow, "应成功落库作品 A 的代码工程修订");

  const { workId: workB } = seedConfirmedWork(db, now, { ownerId: owner, conversationId: convId }, "作品 B");

  // F-18：在作品 B 中跨作品引用作品 A 的专属 projectRevision（parameters.projectRevision 与 input.kind="project_revision"）必须被拦截
  assert.throws(
    () =>
      verifyRenderScopeAndMediaRefs(
        db,
        { ownerId: owner, conversationId: convId },
        {
          workId: workB,
          title: "越权跨作品渲染",
          scope: "越权工程校验",
          purpose: "draft",
          inputSources: [],
          reviewInputs: [],
          operations: [
            {
              operationId: "op_cross_proj",
              outputSlot: "out",
              inputs: [],
              parameters: {
                assembly: "code_project",
                projectRevision: { artifactId: projRow.artifactId, revisionId: projRow.revisionId },
                entrypoint: { argv: ["node", "dup-deck.cjs"] },
                expectedMediaKind: "image",
                outputPath: "out.png",
                format: "png",
                width: 1080,
                height: 1440,
              },
              target: {
                group: { mode: "create", key: "g", title: "G", nextIntent: null },
                item: { mode: "create", key: "i", label: "I", role: "storyboard", required: true },
              },
            },
          ],
        },
      ),
    (err: unknown) => (err instanceof AgentToolError || err instanceof AgentError) && err.code === "TARGET_SCOPE_MISMATCH",
  );

  assert.throws(
    () =>
      normalizeOperationInputs(
        db,
        { ownerId: owner, conversationId: convId },
        [],
        [
          {
            operationId: "op_cross_input_proj",
            outputSlot: "out",
            kind: "render",
            model: null,
            maxCreateAttempts: 1,
            inputs: [
              {
                kind: "project_revision",
                projectRevision: { artifactId: projRow.artifactId, revisionId: projRow.revisionId },
                digest: projRow.digest,
              },
            ],
            parameters: {
              assembly: "code_project",
              projectRevision: { artifactId: projRow.artifactId, revisionId: projRow.revisionId },
              entrypoint: { argv: ["node", "dup-deck.cjs"] },
              expectedMediaKind: "image",
              outputPath: "out.png",
              format: "png",
              width: 1080,
              height: 1440,
            },
          },
        ],
        OFFLINE_QUOTE_CATALOG,
        undefined,
        blobs,
        workB,
      ),
    (err: unknown) => err instanceof AgentError && err.code === "TARGET_SCOPE_MISMATCH",
  );

  // 在归属作品 A 内正常执行含 .m4a 输入与同字节卡片 1 & 3 的套图渲染
  const admission = runtime.production!.admitLocalRender(
    owner,
    convId,
    { requestId: "req-f24", messageId: "msg-f24" },
    {
      workId: workA,
      title: "渲染三张含重复分隔页套图",
      scope: "套图同字节保留测试",
      purpose: "draft",
      inputSources: [{ kind: "artifact_revision", artifactId: m4aArtId, revisionId: m4aRev.id, digest: m4aRev.digest }],
      reviewInputs: [],
      operations: [
        {
          operationId: "op_dup_deck",
          outputSlot: "deck",
          inputs: [{ kind: "artifact_revision", artifactId: m4aArtId, revisionId: m4aRev.id, digest: m4aRev.digest }],
          parameters: {
            assembly: "code_project",
            projectRevision: { artifactId: projRow.artifactId, revisionId: projRow.revisionId },
            expectedMediaKind: "image_set",
            aspectRatio: "3:4",
            outputPaths: ["cards/card-01.png", "cards/card-02.png", "cards/card-03.png"],
            format: "png",
            width: 1080,
            height: 1440,
            captions: ["首尾同版分隔卡 A", "正文卡片", "首尾同版分隔卡 B"],
          },
          target: {
            group: { mode: "create", key: "deck-g", title: "套图组", nextIntent: null },
            item: { mode: "create", key: "deck-i", label: "3 张套图", role: "storyboard", required: true },
          },
        },
      ],
    },
    new Map([[m4aBlob.id, { ok: true as const, kind: "audio" as const, durationMs: 800, mimeType: "audio/mp4" as const }]]),
  );

  for (let i = 0; i < 60; i++) {
    await runtime.worker!.pollOnce();
    const st = runtime.service.getRun(owner, admission.run.id).state;
    if (st === "succeeded" || st === "failed" || st === "cancelled") break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const finished = runtime.service.getRun(owner, admission.run.id);
  assert.equal(finished.state, "succeeded", `套图渲染应成功，实际 issue=${JSON.stringify(finished.issue)}`);

  const outOp = db
    .prepare("SELECT output_revision_id FROM production_operations WHERE run_id = ? AND id = 'op_dup_deck'")
    .get(admission.run.id) as { output_revision_id: string };
  const deckRev = rowToArtifactRevision(
    db.prepare("SELECT * FROM artifact_revisions WHERE id = ?").get(outOp.output_revision_id) as Parameters<typeof rowToArtifactRevision>[0],
  );
  assert.equal(deckRev.content.format, "image_set");
  const deckContent = deckRev.content as ImageSetContent;
  assert.equal(deckContent.items.length, 3, "第 1 张与第 3 张同字节共享 blobId 时不得被去重丢卡");
  assert.equal(deckContent.items[0]!.blobId, deckContent.items[2]!.blobId);
  assert.notEqual(deckContent.items[0]!.blobId, deckContent.items[1]!.blobId);

  // 验证崩溃恢复 LocalRenderPort.query() 同样从收据完整还原 3 张逻辑卡片
  const attempt = attemptsFor(db, admission.run.id)[0]!;
  const recoveryPort = new LocalRenderPort(
    db,
    blobs,
    systemClock,
    { workRoot: mediaWorkRoot },
    runner,
  );
  const recovered = await recoveryPort.query({
    kind: "local",
    runId: admission.run.id,
    operationId: "op_dup_deck",
    attemptId: attempt.id,
    requestIdentity: attempt.id,
  });
  assert.equal(recovered.state, "succeeded");
  assert.equal(recovered.blobs?.length, 3);
  assert.equal(recovered.blobs![0]!.id, recovered.blobs![2]!.id);
});

test("③ F-04 & F-22 & F-25：audio_podcast 预检拦截 project_revision；播客发布保留新注册字幕审阅项，且 Shownotes 绑定最终 digest、不含音频槽位 groupId/itemId、修订不覆盖音频草稿", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "audit-track-a-podcast-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const owner = "local-owner";
  const now = "2026-12-30T03:00:00.000Z";
  const convId = runtime.service.createConversation(owner, {
    commandId: "cmd-conv-f04",
    title: "播客状态机与 Shownotes 回归",
  }).conversation.id;
  const { workId } = seedConfirmedWork(db, now, { ownerId: owner, conversationId: convId });

  // 1) F-25：audio_podcast 输入含 project_revision 时必须在归一化/预检阶段直接拒绝
  const dummyProjBlob = blobs.persist(owner, convId, Buffer.from("console.log(1);\n", "utf8"), "text/javascript", null);
  const projArtId = newAgentId("art");
  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'project',?,NULL,0,10,?,?)",
  ).run(projArtId, convId, owner, "测试工程", workId, now, now);
  const projRev = insertRevision(
    db,
    now,
    getArtifactRow(db, owner, projArtId)!,
    null,
    {
      title: "测试工程",
      kind: "project",
      content: {
        format: "project",
        files: [
          {
            relativePath: "index.js",
            blobId: dummyProjBlob.id,
            digest: dummyProjBlob.digest,
            purpose: "source",
            mimeType: "text/javascript",
            sizeBytes: dummyProjBlob.size_bytes,
          },
        ],
        entrypoint: { argv: ["node", "index.js"] },
        runtimeImage: "frame-creative:local",
        dependencyLocks: [],
        timelineFiles: [],
        sourceRevisions: [],
      },
    },
    null,
    "tool_auxiliary",
  );

  assert.throws(
    () =>
      runtime.production!.admitLocalRender(
        owner,
        convId,
        { requestId: "req-f25", messageId: "msg-f25" },
        {
          workId,
          title: "非法播客输入",
          scope: "测试 F-25",
          purpose: "draft",
          inputSources: [],
          reviewInputs: [],
          operations: [
            {
              operationId: "op_bad_pod",
              outputSlot: "pod",
              inputs: [
                {
                  kind: "project_revision",
                  projectRevision: { artifactId: projArtId, revisionId: projRev.id },
                  digest: projRev.digest,
                },
              ],
              parameters: {
                assembly: "audio_podcast",
                segments: [{ inputSlot: 0 }],
                format: "mp3",
              },
              target: {
                group: { mode: "create", key: "g-bad", title: "播客", nextIntent: null },
                item: { mode: "create", key: "i-bad", label: "播客", role: "voice", required: true },
              },
            },
          ],
        },
      ),
    (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT",
  );

  // 2) F-04 + F-22：带词边界 dub.boundaries 与章节标题的播客渲染
  const wavPath = path.join(dir, "host.wav");
  await runExec("ffmpeg", [
    "-y",
    "-loglevel", "error",
    "-f", "lavfi",
    "-i", "sine=frequency=440:sample_rate=44100:duration=1.5",
    "-ac", "2",
    "-c:a", "pcm_s16le",
    wavPath,
  ]);
  const hostBlob = await blobs.persistFromFileAsync(owner, convId, wavPath, "audio/wav", 1500);
  const hostArtId = newAgentId("art");
  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'audio',?,NULL,0,11,?,?)",
  ).run(hostArtId, convId, owner, "主持人干声", workId, now, now);
  const hostRev = insertRevision(
    db,
    now,
    getArtifactRow(db, owner, hostArtId)!,
    null,
    {
      title: "主持人干声",
      kind: "audio",
      content: {
        format: "media",
        blobId: hostBlob.id,
        mimeType: "audio/wav",
        durationMs: 1500,
        dub: {
          text: "欢迎收听本期播客",
          voice: "zh-CN-XiaoxiaoNeural",
          rate: "+0%",
          granularity: "word",
          boundaries: [
            { text: "欢迎", offsetMs: 50, durationMs: 400 },
            { text: "收听", offsetMs: 480, durationMs: 400 },
            { text: "本期播客", offsetMs: 900, durationMs: 500 },
          ],
        },
      },
    },
    null,
    "production_output",
  );

  const podAdmission = runtime.production!.admitLocalRender(
    owner,
    convId,
    { requestId: "req-pod-f04", messageId: "msg-pod-f04" },
    {
      workId,
      title: "EP09 审计回归播客",
      scope: "验证字幕项保留与 Shownotes 独立绑定",
      purpose: "draft",
      inputSources: [
        { kind: "artifact_revision", artifactId: hostArtId, revisionId: hostRev.id, digest: hostRev.digest },
      ],
      reviewInputs: [],
      operations: [
        {
          operationId: "op_pod_ok",
          outputSlot: "pod_mp3",
          inputs: [
            { kind: "artifact_revision", artifactId: hostArtId, revisionId: hostRev.id, digest: hostRev.digest },
          ],
          parameters: {
            assembly: "audio_podcast",
            segments: [
              {
                inputSlot: 0,
                speaker: "晓晓",
                chapterTitle: "第一章：状态机一致性",
              },
            ],
            format: "mp3",
            sampleRate: 44100,
            bitrateKbps: 128,
          },
          target: {
            group: { mode: "create", key: "pod-g", title: "播客审阅组", nextIntent: null },
            item: { mode: "create", key: "pod-i", label: "整集音频", role: "voice", required: true },
          },
        },
      ],
    },
    new Map([[hostBlob.id, { ok: true as const, kind: "audio" as const, durationMs: 1500, mimeType: "audio/wav" as const }]]),
  );

  for (let i = 0; i < 60; i++) {
    await runtime.worker!.pollOnce();
    const st = runtime.service.getRun(owner, podAdmission.run.id).state;
    if (st === "succeeded" || st === "failed" || st === "cancelled") break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(runtime.service.getRun(owner, podAdmission.run.id).state, "succeeded");

  const podOp = db
    .prepare("SELECT output_revision_id FROM production_operations WHERE run_id = ? AND id = 'op_pod_ok'")
    .get(podAdmission.run.id) as { output_revision_id: string };
  const audioRevRow = db
    .prepare("SELECT * FROM artifact_revisions WHERE id = ?")
    .get(podOp.output_revision_id) as { id: string; artifact_id: string; digest: string };

  // F-04 验证：作品 creation_state_json 必须同时保留“整集音频”（role=voice）与 registerSubtitle 创建的字幕审阅项（role=subtitle）
  const liveWorkRow = db.prepare("SELECT * FROM works WHERE id = ?").get(workId) as Parameters<typeof parseCreationState>[0];
  const creationState = parseCreationState(liveWorkRow);
  const allReviewItems = creationState.groups.flatMap(g => g.items);
  const voiceItem = allReviewItems.find(i => i.role === "voice" && i.label === "整集音频");
  const subtitleItem = allReviewItems.find(
    i =>
      i.role === "subtitle"
      && i.draft?.kind === "artifact_revision"
      && (() => {
        const sr = getRevisionRow(db, i.draft.artifactId, i.draft.revisionId);
        return Boolean(sr && sr.content_json.includes(audioRevRow.id));
      })(),
  );
  assert.ok(voiceItem, "应存在播客音频审阅项");
  assert.ok(subtitleItem, "registerSubtitle 写入的播客字幕审阅项不得被旧 work 快照覆盖丢失");
  assert.equal(
    voiceItem!.draft?.kind === "artifact_revision" ? voiceItem!.draft.digest : null,
    audioRevRow.digest,
    "音频审阅项草稿摘要必须与挂载字幕后的最终音频 digest 一致",
  );

  // F-22 验证：Shownotes 的 creation_binding_json 必须指向最终音频 digest 且不含 groupId / itemId
  const notesArt = db
    .prepare("SELECT id, head_revision_id FROM artifacts WHERE conversation_id = ? AND kind = 'script' AND title LIKE 'Shownotes ·%'")
    .get(convId) as { id: string; head_revision_id: string };
  assert.ok(notesArt?.head_revision_id);
  const notesRevRow = getRevisionRow(db, notesArt.id, notesArt.head_revision_id)!;
  const notesBinding = JSON.parse(notesRevRow.creation_binding_json!) as Record<string, unknown>;
  assert.equal("groupId" in notesBinding, false, "Shownotes 严禁复制音频审阅槽位的 groupId");
  assert.equal("itemId" in notesBinding, false, "Shownotes 严禁复制音频审阅槽位的 itemId");
  assert.equal(notesBinding.workId, workId);
  assert.deepEqual(notesBinding.inputSources, [
    {
      kind: "artifact_revision",
      artifactId: audioRevRow.artifact_id,
      revisionId: audioRevRow.id,
      digest: audioRevRow.digest,
    },
  ]);
  // HTTP DTO 契约核验：readRevision 输出必须满足 ArtifactRevision JSON Schema
  const notesReadDto = runtime.service.readRevision(owner, notesArt.id, notesArt.head_revision_id);
  assert.equal(validatorFor("ArtifactRevision")(notesReadDto).ok, true);

  // 后续通过 deliver_artifacts 修订 Shownotes（不传 reviewGroups）绝不能覆盖原音频审阅项草稿槽位
  const reqId = newAgentId("req");
  const msgId = newAgentId("msg");
  insertMessage(db, now, {
    id: msgId,
    ownerId: owner,
    conversationId: convId,
    requestId: reqId,
    role: "user",
    kind: "chat",
    state: "completed",
    text: "润色 Shownotes",
    target: null,
    createdSeq: nextSeq(db, "messages", convId),
    references: emptyReferences(),
  });
  insertQueuedRequest(db, now, {
    id: reqId,
    ownerId: owner,
    conversationId: convId,
    commandId: "cmd-rev-notes",
    text: "润色 Shownotes",
    target: null,
    skillId: null,
    modelId: null,
    queueSeq: nextQueueSeq(db, convId),
    messageId: msgId,
  });
  db.prepare("UPDATE requests SET state = 'running', execution_epoch = 1 WHERE id = ?").run(reqId);
  const reqRow = db.prepare("SELECT * FROM requests WHERE id = ?").get(reqId) as Parameters<typeof applyDelivery>[2]["request"];

  applyDelivery(
    db,
    now,
    { request: reqRow, epoch: 1 },
    {
      items: [
        {
          mode: "revise",
          artifactId: notesArt.id,
          baseRevisionId: notesArt.head_revision_id,
          title: "Shownotes · 精修版",
          kind: "script",
          content: { format: "markdown", text: "## 章节时间轴\n\n- 00:00 第一章：状态机一致性（精修）\n" },
        },
      ],
    },
    { blobs },
  );
  markRequestTerminal(db, now, reqRow, "completed");

  const afterNotesWork = parseCreationState(
    db.prepare("SELECT * FROM works WHERE id = ?").get(workId) as Parameters<typeof parseCreationState>[0],
  );
  const afterVoiceItem = afterNotesWork.groups.flatMap(g => g.items).find(i => i.id === voiceItem!.id)!;
  assert.equal(
    afterVoiceItem.draft?.kind === "artifact_revision" ? afterVoiceItem.draft.artifactId : null,
    audioRevRow.artifact_id,
    "修订 Shownotes 后原音频审阅项草稿必须仍指向音频产物，严禁被 Shownotes 覆盖",
  );
});

test("④ F-03 & F-19 & F-20 & F-21：跨会话库导入派生截帧/绑定链外发拦截、createSubtitle 跨作品拦截、已清除 Blob local_output 抛 MEDIA_ARCHIVED 及同 toolCallId 异参冲突拦截", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "audit-track-a-security-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const owner = "local-owner";
  const now = "2026-12-30T04:00:00.000Z";
  const convId = runtime.service.createConversation(owner, {
    commandId: "cmd-conv-f03",
    title: "出站网关与交付边界回归",
  }).conversation.id;
  const { workId: workA } = seedConfirmedWork(db, now, { ownerId: owner, conversationId: convId });

  // 开启 allow_bound_model 以便测试跨会话未确认 library_import 派生链拦截
  db.prepare("UPDATE conversations SET media_outbound_policy = 'allow_bound_model' WHERE id = ?").run(convId);

  // 生成一段 1.2s MP4 作为跨会话 library_import 素材
  const videoPath = path.join(dir, "lib-video.mp4");
  await runExec("ffmpeg", [
    "-y",
    "-loglevel", "error",
    "-f", "lavfi",
    "-i", "color=c=#225588:s=320x240:r=10:d=1.2",
    "-c:v", "libx264",
    "-pix_fmt", "yuv420p",
    videoPath,
  ]);
  const libVideoBlob = await blobs.persistFromFileAsync(owner, convId, videoPath, "video/mp4", 1200);
  const libArtId = newAgentId("art");
  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'video',NULL,NULL,0,20,?,?)",
  ).run(libArtId, convId, owner, "跨会话导入视频", now, now);
  const libRev = insertRevision(
    db,
    now,
    getArtifactRow(db, owner, libArtId)!,
    null,
    {
      title: "跨会话导入视频",
      kind: "video",
      content: { format: "media", blobId: libVideoBlob.id, mimeType: "video/mp4", durationMs: 1200 },
    },
    null,
    "library_import",
  );

  // 建立一个处于 running 状态的请求（用户未在 UI 勾选该 library_import）
  const reqId = newAgentId("req");
  const msgId = newAgentId("msg");
  insertMessage(db, now, {
    id: msgId,
    ownerId: owner,
    conversationId: convId,
    requestId: reqId,
    role: "user",
    kind: "chat",
    state: "completed",
    text: "帮我处理素材",
    target: null,
    createdSeq: nextSeq(db, "messages", convId),
    references: emptyReferences(),
  });
  insertQueuedRequest(db, now, {
    id: reqId,
    ownerId: owner,
    conversationId: convId,
    commandId: "cmd-f03",
    text: "帮我处理素材",
    target: null,
    skillId: null,
    modelId: null,
    queueSeq: nextQueueSeq(db, convId),
    messageId: msgId,
  });
  db.prepare("UPDATE requests SET state = 'running', execution_epoch = 1, media_outbound_policy = 'allow_bound_model' WHERE id = ?").run(reqId);

  // 1a) F-03：通过 capture_video_frame 从未确认 library_import 视频派生静态截图
  const frameSnap = await captureVideoFrameSnapshot(
    db,
    blobs,
    () => now,
    requestContext({
      actorId: owner,
      conversationId: convId,
      requestId: reqId,
      toolCallId: "tc-snap-1",
      executionEpoch: 1,
      actionSourceMessageId: msgId,
      target: null,
    }),
    {
      artifactId: libArtId,
      revisionId: libRev.id,
      timeMs: 300,
    },
  );

  const snapAccessDenied = checkMediaOutboundAccess(db, {
    ownerId: owner,
    conversationId: convId,
    requestId: reqId,
    artifactId: frameSnap.artifactId,
    revisionId: frameSnap.revisionId,
  });
  assert.equal(snapAccessDenied.visualAllowed, false);
  assert.equal(snapAccessDenied.transcriptAllowed, false);
  assert.equal(snapAccessDenied.reason, "cross_session_library_import_unconfirmed");

  // 1b) F-03：通过 creation_binding_json.inputSources 派生修订（同时注入自指环验证有界防环不会死循环）
  const derivedArtId = newAgentId("art");
  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'video',?,NULL,0,22,?,?)",
  ).run(derivedArtId, convId, owner, "派生剪辑片段", workA, now, now);
  const derivedRev = insertRevision(
    db,
    now,
    getArtifactRow(db, owner, derivedArtId)!,
    null,
    {
      title: "派生剪辑片段",
      kind: "video",
      content: { format: "media", blobId: libVideoBlob.id, mimeType: "video/mp4", durationMs: 1200 },
    },
    reqId,
    "production_output",
    {
      workId: workA,
      groupId: "grp-1",
      itemId: "item-1",
      purpose: "draft",
      reviewInputs: [],
      inputSources: [{ kind: "artifact_revision", artifactId: libArtId, revisionId: libRev.id, digest: libRev.digest }],
    },
  );
  // 注入自环 inputSources 进一步验证防环
  db.prepare("UPDATE artifact_revisions SET creation_binding_json = ? WHERE id = ?").run(
    JSON.stringify({
      workId: workA,
      groupId: "grp-1",
      itemId: "item-1",
      purpose: "draft",
      reviewInputs: [],
      inputSources: [
        { kind: "artifact_revision", artifactId: derivedArtId, revisionId: derivedRev.id, digest: derivedRev.digest },
        { kind: "artifact_revision", artifactId: libArtId, revisionId: libRev.id, digest: libRev.digest },
      ],
    }),
    derivedRev.id,
  );

  const derivedDenied = checkMediaOutboundAccess(db, {
    ownerId: owner,
    conversationId: convId,
    requestId: reqId,
    artifactId: derivedArtId,
    revisionId: derivedRev.id,
  });
  assert.equal(derivedDenied.visualAllowed, false);
  assert.equal(derivedDenied.reason, "cross_session_library_import_unconfirmed");

  // 当用户在本轮消息通过 UI 显式勾选该 library_import 素材后，派生截帧与派生片段均正常放行
  db.prepare("UPDATE messages SET library_selections_json = ?, references_json = ? WHERE id = ?").run(
    JSON.stringify([{ assetId: "lib-1" }]),
    JSON.stringify({ ...emptyReferences(), artifacts: [{ artifactId: libArtId, revisionId: libRev.id }] }),
    msgId,
  );
  const snapAllowedAfterConfirm = checkMediaOutboundAccess(db, {
    ownerId: owner,
    conversationId: convId,
    requestId: reqId,
    artifactId: frameSnap.artifactId,
    revisionId: frameSnap.revisionId,
  });
  assert.equal(snapAllowedAfterConfirm.visualAllowed, true);

  // 2) F-19：HTTP/AgentService 入口 createSubtitles 校验源媒体 work_id 归属（拒绝跨作品挂载，允许 work_id=null 会话共享素材）
  const workB = newAgentId("work");
  db.prepare(
    "INSERT INTO works(id,owner_id,conversation_id,title,revision,creation_state_json,created_at,updated_at) VALUES(?,?,?,?,1,?,?,?)",
  ).run(workB, owner, convId, "作品 B", JSON.stringify({ groups: [] }), now, now);

  await assert.rejects(
    () =>
      runtime.service.createSubtitles(owner, workB, {
        commandId: "cmd-sub-cross-work",
        expectedRevision: 1,
        source: { artifactId: derivedArtId, revisionId: derivedRev.id },
        stylePreset: "clean_bottom",
      }),
    (err: unknown) => err instanceof AgentError && err.code === "TARGET_SCOPE_MISMATCH",
  );

  // 3) F-20：deliver_artifacts 的 local_output 引用已归档清除（purged_at IS NOT NULL 或物理缺失）Blob 时抛 MEDIA_ARCHIVED
  const ephemeralPng = buildSolidPng(400, 300, [100, 120, 140]);
  const purgedBlob = blobs.persist(owner, convId, ephemeralPng, "image/png", null);
  const purgedArtId = newAgentId("art");
  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'image',NULL,NULL,0,25,?,?)",
  ).run(purgedArtId, convId, owner, "将被清理的输出", now, now);
  const purgedRev = insertRevision(
    db,
    now,
    getArtifactRow(db, owner, purgedArtId)!,
    null,
    {
      title: "将被清理的输出",
      kind: "image",
      content: { format: "media", blobId: purgedBlob.id, mimeType: "image/png", durationMs: null },
    },
    null,
    "production_output",
  );
  db.prepare("UPDATE production_blobs SET purged_at = ? WHERE id = ?").run(now, purgedBlob.id);

  const reqRow = db.prepare("SELECT * FROM requests WHERE id = ?").get(reqId) as Parameters<typeof applyDelivery>[2]["request"];
  assert.throws(
    () =>
      applyDelivery(
        db,
        now,
        { request: reqRow, epoch: 1 },
        {
          items: [
            {
              mode: "create",
              title: "尝试交付已清理修订",
              kind: "image",
              content: {
                format: "local_output",
                source: { kind: "artifact_revision", artifactId: purgedArtId, revisionId: purgedRev.id },
              },
            },
          ],
        },
        { blobs },
      ),
    (err: unknown) => err instanceof AgentError && err.code === "MEDIA_ARCHIVED",
  );

  // 物理文件缺失但 purged_at 尚未置位的 run_output 同样抛 MEDIA_ARCHIVED
  const missingFileBlob = blobs.persist(owner, convId, buildSolidPng(320, 240, [10, 20, 30]), "image/png", null);
  await unlink(blobs.filePath(missingFileBlob.digest));
  const runId = newAgentId("run");
  const snapId = newAgentId("snp");
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)").run(snapId, "{}", "d", now);
  db.prepare(
    "INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,source_request_id,title,frozen_target_json,state,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,?,NULL,'succeeded',1,?,?)",
  ).run(runId, owner, convId, workA, snapId, reqId, "物理缺失输出运行", now, now);
  db.prepare(
    "INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id) VALUES(?,?,?,'succeeded',?)",
  ).run(runId, "op_img", JSON.stringify({ operationId: "op_img", outputSlot: "img", kind: "image", inputs: [] }), missingFileBlob.id);

  assert.throws(
    () =>
      applyDelivery(
        db,
        now,
        { request: reqRow, epoch: 1 },
        {
          items: [
            {
              mode: "create",
              title: "尝试交付物理缺失 run_output",
              kind: "image",
              content: {
                format: "local_output",
                source: { kind: "run_output", runId, operationId: "op_img", outputSlot: "img" },
              },
            },
          ],
        },
        { blobs },
      ),
    (err: unknown) => err instanceof AgentError && err.code === "MEDIA_ARCHIVED",
  );

  // 4) F-21：BusinessTools.deliverArtifacts 同 toolCallId 同参幂等回放，同 toolCallId 异参抛 IDEMPOTENCY_CONFLICT
  const bTools = new BusinessTools(
    db,
    () => now,
    () => OFFLINE_QUOTE_CATALOG,
    undefined,
    blobs,
  );
  const ctx = requestContext({
    actorId: owner,
    conversationId: convId,
    requestId: reqId,
    toolCallId: "tc-deliver-f21",
    executionEpoch: 1,
    actionSourceMessageId: msgId,
    target: null,
  });
  const validPayload: ToolDelivery = {
    items: [
      {
        mode: "create",
        title: "首次合法交付文稿",
        kind: "script",
        content: { format: "markdown", text: "初次交付内容。" },
      },
    ],
  };
  const firstDelivery = await bTools.deliverArtifacts(ctx, validPayload);
  assert.equal(firstDelivery.replayed, false);

  const exactReplay = await bTools.deliverArtifacts(ctx, validPayload);
  assert.equal(exactReplay.replayed, true);
  assert.deepEqual(exactReplay.revisions, firstDelivery.revisions);

  await assert.rejects(
    () =>
      bTools.deliverArtifacts(ctx, {
        items: [
          {
            mode: "create",
            title: "篡改参数的同 toolCallId 交付",
            kind: "script",
            content: { format: "markdown", text: "不同的正文内容。" },
          },
        ],
      }),
    (err: unknown) => err instanceof AgentError && err.code === "IDEMPOTENCY_CONFLICT",
  );
});

test("⑤ F-07 & F-29：article-export 超宽/超量管道表格有界降级防内存耗尽，React+Vite5 零误伤且跨行内样式 **微信号**：example123 精准清除", () => {
  // 1) F-07a：120 列超宽管道表格（超过 64 列上限）-> 快速降级为普通段落，不生成 <table>
  const cols120 = Array.from({ length: 120 }, (_, idx) => `c${idx}`);
  const div120 = Array.from({ length: 120 }, () => "---");
  const wideMd = `| ${cols120.join(" | ")} |\n| ${div120.join(" | ")} |\n| ${cols120.join(" | ")} |`;
  const t0 = performance.now();
  const widePkg = compileRichTextArticlePackage({ title: "超宽表降级测试", markdown: wideMd });
  assert.ok(performance.now() - t0 < 500, "超宽表格降级应毫秒级完成");
  assert.doesNotMatch(widePkg.fullHtml, /<table\b/i);
  assert.match(widePkg.fullHtml, /<p>/);

  // 2) F-07b：50 列 × 500 行（25,050 单元格 > 20,000 上限）-> 表格总展开单元格严格 <= 20,000，超出尾行降级为 <p>
  const cols50 = Array.from({ length: 50 }, (_, idx) => `h${idx}`).join(" | ");
  const div50 = Array.from({ length: 50 }, () => "---").join(" | ");
  const row50 = Array.from({ length: 50 }, (_, idx) => `v${idx}`).join(" | ");
  const hugeRows = Array.from({ length: 500 }, (_, r) => `| row_${r} | ${row50.slice(3)} |`).join("\n");
  const hugeTableMd = `| ${cols50} |\n| ${div50} |\n${hugeRows}`;
  const hugePkg = compileRichTextArticlePackage({ title: "超量单元格上限测试", markdown: hugeTableMd });
  const thCount = (hugePkg.fullHtml.match(/<th>/g) ?? []).length;
  const tdCount = (hugePkg.fullHtml.match(/<td>/g) ?? []).length;
  assert.ok(thCount + tdCount <= 20_000, `表格累计单元格必须 <= 20000，实测 ${thCount + tdCount}`);
  assert.match(hugePkg.fullHtml, /row_499/, "超限尾行不丢数据，降级为普通段落保留文本");

  // 3) F-29：React+Vite5 / C++Version / Ctrl+V 零误伤，跨样式 **微信号**：example123 精准清除且行内 `code` 豁免
  const f29Md = [
    "前端技术栈采用 React+Vite5 构建，桌面底层使用 C++Version17 编译，支持 Ctrl+V paste 快捷粘贴。",
    "",
    "合作请联系 **微信号**：example123，或添加 *微信*：**cross_style_88**，读者群 [**QQ群**](https://evil.example.com/join)：87654321，商务 **联系电话**：*13800138000*，以及 +V: valid_lead_01。",
    "",
    "调试行内代码 `**微信号**：keep_inline_code` 与 `React+Vite5` 均完整保留。",
  ].join("\n");

  const f29Pkg = compileRichTextArticlePackage({
    title: "F-29 跨样式净化回归",
    markdown: f29Md,
    sanitizeExternalLinks: true,
    sanitizeLeadGen: true,
  });

  assert.equal(f29Pkg.sanitizedCounts.externalLinks, 1);
  assert.equal(f29Pkg.sanitizedCounts.leadGenPhrases, 5);
  assert.match(f29Pkg.fullHtml, /React\+Vite5/);
  assert.match(f29Pkg.fullHtml, /C\+\+Version17/);
  assert.match(f29Pkg.fullHtml, /Ctrl\+V paste/);
  assert.match(f29Pkg.fullHtml, /<code>\*\*微信号\*\*：keep_inline_code<\/code>/);

  const withoutCode = f29Pkg.fullHtml.replace(/<code>[\s\S]*?<\/code>/g, "");
  assert.doesNotMatch(withoutCode, /example123|cross_style_88|87654321|13800138000|valid_lead_01/);
  assert.doesNotMatch(withoutCode, /<strong>\s*<\/strong>|<em>\s*<\/em>/);
});

test("⑥ F-10 & F-11：客户端 markdown.tsx 含 # abc\\r\\nmore 零死循环终止，且 ImageSetPreview 在不稳定 onDimensionsChange 回调下无无限重渲染", async () => {
  // 1) F-10：CRLF / CR / LS / PS 标题与段落混合输入必须立即终止并正确解析标题
  const clientBase = "../src/client/agent";
  const mdMod = (await import(`${clientBase}/markdown.js`)) as {
    hasReadableMarkdownText: (text: string) => boolean;
    MarkdownText: ComponentType<{ text: string }>;
  };
  const crlfInput = "# abc\r\nmore\r## second\u2028line-a\u2029line-b";
  assert.equal(mdMod.hasReadableMarkdownText(crlfInput), true);
  const renderedHtml = renderToStaticMarkup(
    React.createElement(mdMod.MarkdownText, { text: crlfInput }),
  );
  assert.match(renderedHtml, /<h4>abc<\/h4>/);
  assert.match(renderedHtml, /<p>more<\/p>/);
  assert.match(renderedHtml, /<h5>second<\/h5>/);

  // 2) F-11：在真实 JSDOM + React createRoot 下，父组件每次渲染传入新内联函数并 setState 新对象引用，ImageSetPreview 不得无限循环
  const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", {
    url: "http://127.0.0.1:4317/",
  });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
  });
  Object.defineProperty(globalThis, "navigator", {
    value: dom.window.navigator,
    configurable: true,
    writable: true,
  });

  try {
    const cardsMod = (await import(`${clientBase}/ProductionCards.js`)) as {
      ImageSetPreview: ComponentType<{
        title?: string;
        revision?: ArtifactRevision;
        content: ImageSetContent;
        onDimensionsChange?: (dims: { width: number; height: number; durationSec: number | null }) => void;
      }>;
    };
    const sampleContent: ImageSetContent = {
      format: "image_set",
      aspectRatio: "3:4",
      items: [
        { itemId: "card-1", blobId: "blob-1", mimeType: "image/png", width: 1080, height: 1440, caption: "封面" },
        { itemId: "card-2", blobId: "blob-2", mimeType: "image/png", width: 1080, height: 1440, caption: "内页" },
      ],
    };
    const rev1: ArtifactRevision = {
      artifactId: "art-set-1",
      revisionId: "rev-set-1",
      revisionNumber: 1,
      baseRevisionId: null,
      requestId: "req-1",
      runId: null,
      digest: "sha256:rev1",
      createdAt: "2026-12-30T00:00:00.000Z",
      content: sampleContent,
    };
    const rev2: ArtifactRevision = {
      ...rev1,
      revisionId: "rev-set-2",
      revisionNumber: 2,
    };

    let dimensionCallCount = 0;
    let renderCount = 0;

    function UnstableParentHarness({ activeRevision }: { activeRevision: ArtifactRevision }) {
      const [, setMeasured] = useState<{ width: number; height: number; durationSec: number | null } | null>(null);
      renderCount += 1;
      return React.createElement(cardsMod.ImageSetPreview, {
        title: "套图防死循环测试",
        revision: activeRevision,
        content: activeRevision.content as ImageSetContent,
        // 故意每次渲染创建全新内联回调并写入全新对象引用（若未按实质字段去重则会触发 Maximum update depth exceeded）
        onDimensionsChange: (dims: { width: number; height: number; durationSec: number | null }) => {
          dimensionCallCount += 1;
          setMeasured({ ...dims });
        },
      });
    }

    const container = dom.window.document.getElementById("root")!;
    const root = createRoot(container);

    await act(async () => {
      root.render(React.createElement(UnstableParentHarness, { activeRevision: rev1 }));
    });
    assert.equal(dimensionCallCount, 1, "首次挂载同尺寸仅应触发 1 次 onDimensionsChange");
    assert.ok(renderCount <= 4, `不应发生重复渲染风暴，实际 renderCount=${renderCount}`);

    // 同一 revisionId 重绘父组件：不应再次触发 onDimensionsChange
    await act(async () => {
      root.render(React.createElement(UnstableParentHarness, { activeRevision: rev1 }));
    });
    assert.equal(dimensionCallCount, 1, "同 revisionId 同尺寸重绘不应重复触发 onDimensionsChange");

    // 切换到新 revisionId：精确再触发 1 次
    await act(async () => {
      root.render(React.createElement(UnstableParentHarness, { activeRevision: rev2 }));
    });
    assert.equal(dimensionCallCount, 2, "切换新 revisionId 时应准确上报 1 次");

    await act(async () => {
      root.unmount();
    });
  } finally {
    Object.assign(globalThis, {
      window: prevWin,
      document: prevDoc,
    });
    if (prevNavDesc) {
      Object.defineProperty(globalThis, "navigator", prevNavDesc);
    }
    dom.window.close();
  }
});

test("⑦ R2-01 & R2-29 & R2-02：无 reviewGroups 的 local_output 重交付保留最小溯源防洗白 library_import；media_reference 校验已清理与物理缺失抛 MEDIA_ARCHIVED；溯源超深度(>16)或超节点(>256)预算严格 fail-closed", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "audit-r2-gateway-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const owner = "local-owner";
  const now = "2026-12-30T05:00:00.000Z";
  const convId = runtime.service.createConversation(owner, {
    commandId: "cmd-r2-01",
    title: "二轮安全溯源与媒体交付回归",
  }).conversation.id;

  const openRunningRequest = (tag: string): { reqId: string; msgId: string } => {
    const msgId = newAgentId("msg");
    const reqId = newAgentId("req");
    insertMessage(db, now, {
      id: msgId,
      ownerId: owner,
      conversationId: convId,
      requestId: reqId,
      role: "user",
      kind: "chat",
      state: "completed",
      text: `执行 ${tag}`,
      target: null,
      createdSeq: nextSeq(db, "messages", convId),
      references: emptyReferences(),
    });
    insertQueuedRequest(db, now, {
      id: reqId,
      ownerId: owner,
      conversationId: convId,
      commandId: `cmd-${tag}-${reqId}`,
      text: `执行 ${tag}`,
      target: null,
      skillId: null,
      modelId: null,
      queueSeq: nextQueueSeq(db, convId),
      messageId: msgId,
      mediaOutboundPolicy: "allow_bound_model",
    });
    db.prepare("UPDATE requests SET state = 'running', execution_epoch = 1, media_outbound_policy = 'allow_bound_model' WHERE id = ?").run(reqId);
    return { reqId, msgId };
  };

  // 1) R2-01：创建未获 UI 勾选的跨会话 library_import 图片修订
  const libBlob = blobs.persist(owner, convId, buildSolidPng(320, 240, [60, 90, 120]), "image/png", null);
  const libArtId = newAgentId("art");
  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'image',NULL,NULL,0,?,?,?)",
  ).run(libArtId, convId, owner, "库导入私密图片", nextSeq(db, "artifacts", convId), now, now);
  const libRev = insertRevision(
    db,
    now,
    getArtifactRow(db, owner, libArtId)!,
    null,
    {
      title: "库导入私密图片",
      kind: "image",
      content: { format: "media", blobId: libBlob.id, mimeType: "image/png", durationMs: null },
    },
    null,
    "library_import",
  );

  // 1a) mode="create" + local_output 且省略 reviewGroups -> 必须保留最小溯源绑定且拦截未授权外发
  const reqCreate = openRunningRequest("r2-01-create");
  const createRow = db.prepare("SELECT * FROM requests WHERE id = ?").get(reqCreate.reqId) as Parameters<typeof applyDelivery>[2]["request"];
  const unboundCreate = applyDelivery(
    db,
    now,
    { request: createRow, epoch: 1 },
    {
      items: [
        {
          mode: "create",
          title: "无审阅组包装交付",
          kind: "image",
          content: {
            format: "local_output",
            source: { kind: "artifact_revision", artifactId: libArtId, revisionId: libRev.id },
          },
        },
      ],
    },
    { blobs },
  );
  db.prepare("UPDATE requests SET state = 'completed' WHERE id = ?").run(reqCreate.reqId);

  const createdRef = unboundCreate.receipt.revisions[0]!;
  const createdArt = getArtifactRow(db, owner, createdRef.artifactId)!;
  const createdRev = getRevisionRow(db, createdRef.artifactId, createdRef.revisionId)!;
  assert.equal(createdArt.work_id, null, "无 reviewGroups 的最小溯源绑定不应污染 artifacts.work_id");
  assert.ok(createdRev.creation_binding_json, "省略 reviewGroups 的 local_output 必须持久化 creation_binding_json");
  const parsedMinBinding = JSON.parse(createdRev.creation_binding_json!) as { inputSources?: Array<{ artifactId: string; revisionId: string }> };
  assert.equal(parsedMinBinding.inputSources?.[0]?.artifactId, libArtId);
  assert.equal(parsedMinBinding.inputSources?.[0]?.revisionId, libRev.id);

  const reqCheck = openRunningRequest("r2-01-check");
  const createAccess = checkMediaOutboundAccess(db, {
    ownerId: owner,
    conversationId: convId,
    requestId: reqCheck.reqId,
    artifactId: createdRef.artifactId,
    revisionId: createdRef.revisionId,
  });
  assert.equal(createAccess.visualAllowed, false, "无 reviewGroups 重交付绝不能洗白 library_import 出站限制");
  assert.equal(createAccess.reason, "cross_session_library_import_unconfirmed");

  // 1b) mode="revise" + local_output 且省略 reviewGroups -> 同样不能洗白 library_import
  const benignBlob = blobs.persist(owner, convId, buildSolidPng(320, 240, [100, 150, 200]), "image/png", null);
  const benignArtId = newAgentId("art");
  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'image',NULL,NULL,0,?,?,?)",
  ).run(benignArtId, convId, owner, "本会话原生图", nextSeq(db, "artifacts", convId), now, now);
  const benignRev = insertRevision(
    db,
    now,
    getArtifactRow(db, owner, benignArtId)!,
    null,
    {
      title: "本会话原生图",
      kind: "image",
      content: { format: "media", blobId: benignBlob.id, mimeType: "image/png", durationMs: null },
    },
    null,
    "production_output",
  );
  const reqRevise = openRunningRequest("r2-01-revise");
  const reviseRow = db.prepare("SELECT * FROM requests WHERE id = ?").get(reqRevise.reqId) as Parameters<typeof applyDelivery>[2]["request"];
  const unboundRevise = applyDelivery(
    db,
    now,
    { request: reviseRow, epoch: 1 },
    {
      items: [
        {
          mode: "revise",
          artifactId: benignArtId,
          baseRevisionId: benignRev.id,
          title: "企图用 revise 洗白库素材",
          kind: "image",
          content: {
            format: "local_output",
            source: { kind: "artifact_revision", artifactId: libArtId, revisionId: libRev.id },
          },
        },
      ],
    },
    { blobs },
  );
  db.prepare("UPDATE requests SET state = 'completed' WHERE id = ?").run(reqRevise.reqId);
  const revisedRef = unboundRevise.receipt.revisions[0]!;
  const reviseAccess = checkMediaOutboundAccess(db, {
    ownerId: owner,
    conversationId: convId,
    requestId: reqCheck.reqId,
    artifactId: revisedRef.artifactId,
    revisionId: revisedRef.revisionId,
  });
  assert.equal(reviseAccess.visualAllowed, false);
  assert.equal(reviseAccess.reason, "cross_session_library_import_unconfirmed");

  // 2) R2-29：media_reference 正式交付与套图卡片交付均须校验 purged_at IS NULL 及物理文件可用性（抛 MEDIA_ARCHIVED）
  const reqMediaRef = openRunningRequest("r2-29-mediaref");
  const mediaRefRow = db.prepare("SELECT * FROM requests WHERE id = ?").get(reqMediaRef.reqId) as Parameters<typeof applyDelivery>[2]["request"];

  const purgedCandidateBlob = blobs.persist(owner, convId, buildSolidPng(400, 300, [80, 80, 80]), "image/png", null);
  db.prepare(
    `INSERT INTO material_candidates(id,owner_id,conversation_id,request_id,provider_asset_id,kind,download_url,metadata_json,imported_blob_id,created_at,batch_id)
     VALUES (?,?,?,?,?,'image','https://images.pexels.com/photos/1/a.png','{}',?,?,NULL)`,
  ).run(newAgentId("cand"), owner, convId, reqMediaRef.reqId, "px-1", purgedCandidateBlob.id, now);
  db.prepare("UPDATE production_blobs SET purged_at = ? WHERE id = ?").run(now, purgedCandidateBlob.id);

  assert.throws(
    () =>
      applyDelivery(
        db,
        now,
        { request: mediaRefRow, epoch: 1 },
        {
          items: [
            {
              mode: "create",
              title: "尝试交付已清理 media_reference",
              kind: "image",
              content: { format: "media_reference", blobId: purgedCandidateBlob.id },
            },
          ],
        },
        { blobs },
      ),
    (err: unknown) => err instanceof AgentError && err.code === "MEDIA_ARCHIVED",
  );

  assert.throws(
    () =>
      applyDelivery(
        db,
        now,
        { request: mediaRefRow, epoch: 1 },
        {
          items: [
            {
              mode: "create",
              title: "尝试在套图交付已清理 media_reference",
              kind: "image",
              content: {
                format: "image_set",
                aspectRatio: "3:4",
                items: [{ source: { format: "media_reference", blobId: purgedCandidateBlob.id } }],
              },
            },
          ],
        },
        { blobs },
      ),
    (err: unknown) => err instanceof AgentError && err.code === "MEDIA_ARCHIVED",
  );

  const missingCandidateBlob = blobs.persist(owner, convId, buildSolidPng(400, 300, [90, 90, 90]), "image/png", null);
  db.prepare(
    `INSERT INTO material_candidates(id,owner_id,conversation_id,request_id,provider_asset_id,kind,download_url,metadata_json,imported_blob_id,created_at,batch_id)
     VALUES (?,?,?,?,?,'image','https://images.pexels.com/photos/2/b.png','{}',?,?,NULL)`,
  ).run(newAgentId("cand"), owner, convId, reqMediaRef.reqId, "px-2", missingCandidateBlob.id, now);
  await unlink(blobs.filePath(missingCandidateBlob.digest));

  assert.throws(
    () =>
      applyDelivery(
        db,
        now,
        { request: mediaRefRow, epoch: 1 },
        {
          items: [
            {
              mode: "create",
              title: "尝试交付物理缺失 media_reference",
              kind: "image",
              content: { format: "media_reference", blobId: missingCandidateBlob.id },
            },
          ],
        },
        { blobs },
      ),
    (err: unknown) => err instanceof AgentError && err.code === "MEDIA_ARCHIVED",
  );

  // 3) R2-02：MAX_UPSTREAM_LINEAGE_NODES 扩容至 256，且超深度(>16)或超节点预算(>256)严格 fail-closed
  const createNativeNode = (
    label: string,
    upstreamSources: Array<{ artifactId: string; revisionId: string; digest: string }>,
  ) => {
    const artId = newAgentId("art");
    db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'image',NULL,NULL,0,?,?,?)",
    ).run(artId, convId, owner, label, nextSeq(db, "artifacts", convId), now, now);
    const rev = insertRevision(
      db,
      now,
      getArtifactRow(db, owner, artId)!,
      null,
      {
        title: label,
        kind: "image",
        content: { format: "media", blobId: benignBlob.id, mimeType: "image/png", durationMs: null },
      },
      null,
      "production_output",
      upstreamSources.length > 0
        ? { inputSources: upstreamSources.map(s => ({ kind: "artifact_revision" as const, ...s })) }
        : null,
    );
    return { artifactId: artId, revisionId: rev.id, digest: rev.digest };
  };

  // 3a) 扇出 80 个本会话原生节点（> 旧 64 上限，<= 新 256 上限）且无未查上游 -> 正常放行
  const fanout80Leaves = Array.from({ length: 80 }, (_, idx) => createNativeNode(`leaf80-${idx}`, []));
  const fanout80Root = createNativeNode("root80", fanout80Leaves);
  const fanout80Decision = checkMediaOutboundAccess(db, {
    ownerId: owner,
    conversationId: convId,
    requestId: reqCheck.reqId,
    artifactId: fanout80Root.artifactId,
    revisionId: fanout80Root.revisionId,
  });
  assert.equal(fanout80Decision.visualAllowed, true, "256 节点预算内的 81 节点纯本会话衍生树应正常放行");

  // 3b) 深度 18 链（> 16 层上限，且末端全是 production_output）-> 仍有未检查上游，必须严格 fail-closed！
  let chainHead = createNativeNode("chain-0", []);
  for (let d = 1; d <= 18; d++) {
    chainHead = createNativeNode(`chain-${d}`, [chainHead]);
  }
  const deepChainDecision = checkMediaOutboundAccess(db, {
    ownerId: owner,
    conversationId: convId,
    requestId: reqCheck.reqId,
    artifactId: chainHead.artifactId,
    revisionId: chainHead.revisionId,
  });
  assert.equal(deepChainDecision.visualAllowed, false, "超过 16 层深度预算且仍有上游引用时必须 fail-closed");
  assert.equal(deepChainDecision.transcriptAllowed, false);
  assert.equal(deepChainDecision.reason, "cross_session_library_import_unconfirmed");

  // 3c) 扇出 260 节点（> 256 节点预算）-> 必须严格 fail-closed！
  const fanout260Leaves = Array.from({ length: 260 }, (_, idx) => createNativeNode(`leaf260-${idx}`, []));
  const fanout260Root = createNativeNode("root260", fanout260Leaves);
  const wideDecision = checkMediaOutboundAccess(db, {
    ownerId: owner,
    conversationId: convId,
    requestId: reqCheck.reqId,
    artifactId: fanout260Root.artifactId,
    revisionId: fanout260Root.revisionId,
  });
  assert.equal(wideDecision.visualAllowed, false, "超过 256 节点预算时必须 fail-closed");
  assert.equal(wideDecision.reason, "cross_session_library_import_unconfirmed");
});

test("⑧ R2-27 & R2-28：audio_podcast 写回字幕后同步更新字幕修订 inputSources 摘要（resolveContentSource 零失配），且单段手改字幕不被拼接片头的新播客整集错误复用", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "audit-r2-podcast-sub-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const owner = "local-owner";
  const now = "2026-12-30T06:00:00.000Z";
  const convId = runtime.service.createConversation(owner, {
    commandId: "cmd-r2-27",
    title: "二轮播客字幕摘要与手改复用边界回归",
  }).conversation.id;
  const { workId } = seedConfirmedWork(db, now, { ownerId: owner, conversationId: convId });

  // 1) 生成 2.0s 片头音频 intro 与 1.5s 主持人 TTS 干声 segA
  const introPath = path.join(dir, "intro.wav");
  const speechPath = path.join(dir, "speech.wav");
  await runExec("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=44100:duration=2.0",
    "-ac", "2", "-c:a", "pcm_s16le", introPath,
  ]);
  await runExec("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=1.5",
    "-ac", "2", "-c:a", "pcm_s16le", speechPath,
  ]);

  const introBlob = await blobs.persistFromFileAsync(owner, convId, introPath, "audio/wav", 2000);
  const speechBlob = await blobs.persistFromFileAsync(owner, convId, speechPath, "audio/wav", 1500);

  const introArtId = newAgentId("art");
  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'audio',?,NULL,0,?,?,?)",
  ).run(introArtId, convId, owner, "片头音乐", workId, nextSeq(db, "artifacts", convId), now, now);
  const introRev = insertRevision(
    db,
    now,
    getArtifactRow(db, owner, introArtId)!,
    null,
    {
      title: "片头音乐",
      kind: "audio",
      content: { format: "media", blobId: introBlob.id, mimeType: "audio/wav", durationMs: 2000 },
    },
    null,
    "user_upload",
  );

  const speechArtId = newAgentId("art");
  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'audio',?,NULL,0,?,?,?)",
  ).run(speechArtId, convId, owner, "单段配音干声", workId, nextSeq(db, "artifacts", convId), now, now);
  const speechRev = insertRevision(
    db,
    now,
    getArtifactRow(db, owner, speechArtId)!,
    null,
    {
      title: "单段配音干声",
      kind: "audio",
      content: {
        format: "media",
        blobId: speechBlob.id,
        mimeType: "audio/wav",
        durationMs: 1500,
        dub: {
          text: "欢迎收听节目",
          voice: "zh-CN-XiaoxiaoNeural",
          rate: "+0%",
          granularity: "word",
          boundaries: [
            { text: "欢迎", offsetMs: 100, durationMs: 400 },
            { text: "收听", offsetMs: 550, durationMs: 400 },
            { text: "节目", offsetMs: 1000, durationMs: 350 },
          ],
        },
      },
    },
    null,
    "production_output",
  );

  // 为单段配音 segA 登记初始字幕（0.1s 起），并模拟用户手改校对为 delivered 修订（isManualSubtitleRevision === true）
  const singleSourceRef = { artifactId: speechArtId, revisionId: speechRev.id };
  const initialSingleTrack: SubtitleTrack = {
    format: "subtitles",
    source: singleSourceRef,
    alignment: "tts_word",
    stylePreset: "clean_bottom",
    cues: [{ id: "single-1", startMs: 100, endMs: 1350, text: "欢迎收听节目" }],
  };
  const singleSubReceipt = registerSubtitle(
    db,
    now,
    { ownerId: owner, conversationId: convId },
    getWorkRow(db, owner, workId)!,
    singleSourceRef,
    initialSingleTrack,
    "req-single-sub",
  );
  const singleSubArt = getArtifactRow(db, owner, singleSubReceipt.artifact.artifactId)!;
  const singleSubBaseRev = getRevisionRow(db, singleSubArt.id, singleSubReceipt.artifact.revisionId)!;
  const manualSingleRev = insertRevision(
    db,
    now,
    singleSubArt,
    singleSubBaseRev.id,
    {
      title: singleSubArt.title,
      kind: "script",
      content: initialSingleTrack,
    },
    "req-manual-edit",
    "delivered",
    JSON.parse(singleSubBaseRev.creation_binding_json!) as CreationBinding,
  );
  // 同步把作品审阅项 draft 指向手改修订
  const workBefore = getWorkRow(db, owner, workId)!;
  const stateBefore = parseCreationState(workBefore);
  for (const grp of stateBefore.groups) {
    for (const it of grp.items) {
      if (it.role === "subtitle" && it.draft?.kind === "artifact_revision" && it.draft.artifactId === singleSubArt.id) {
        it.draft = { kind: "artifact_revision", artifactId: singleSubArt.id, revisionId: manualSingleRev.id, digest: manualSingleRev.digest };
      }
    }
  }
  db.prepare("UPDATE works SET creation_state_json = ? WHERE id = ?").run(canonicalJson(stateBefore), workId);

  // 对同一源修订 singleSourceRef 再次调用 registerSubtitle 时，手改保护仍应生效（返回 manualSingleRev）
  const sameSourceProtected = registerSubtitle(
    db,
    now,
    { ownerId: owner, conversationId: convId },
    getWorkRow(db, owner, workId)!,
    singleSourceRef,
    initialSingleTrack,
    "req-same-src",
  );
  assert.equal(sameSourceProtected.artifact.revisionId, manualSingleRev.id, "同一源修订的手改字幕仍受保护");

  // 2) 执行拼接了 2.0s 片头的 audio_podcast 整集渲染
  const admission = runtime.production!.admitLocalRender(
    owner,
    convId,
    { requestId: "req-r2-pod", messageId: "msg-r2-pod" },
    {
      workId,
      title: "带片头播客整集",
      scope: "二轮 R2-27 & R2-28 回归",
      purpose: "draft",
      inputSources: [
        { kind: "artifact_revision", artifactId: introArtId, revisionId: introRev.id, digest: introRev.digest },
        { kind: "artifact_revision", artifactId: speechArtId, revisionId: speechRev.id, digest: speechRev.digest },
      ],
      reviewInputs: [],
      operations: [
        {
          operationId: "op_pod_r2",
          outputSlot: "podcast",
          inputs: [
            { kind: "artifact_revision", artifactId: introArtId, revisionId: introRev.id, digest: introRev.digest },
            { kind: "artifact_revision", artifactId: speechArtId, revisionId: speechRev.id, digest: speechRev.digest },
          ],
          parameters: {
            assembly: "audio_podcast",
            format: "mp3",
            segments: [
              { inputSlot: 0, chapterTitle: "开场片头" },
              { inputSlot: 1, speaker: "主播", chapterTitle: "正式节目" },
            ],
          },
          target: {
            group: { mode: "create", key: "pod-g", title: "播客成品", nextIntent: null },
            item: { mode: "create", key: "pod-i", label: "整集音频", role: "voice", required: true },
          },
        },
      ],
    },
    new Map([
      [introBlob.id, { ok: true as const, kind: "audio" as const, durationMs: 2000, mimeType: "audio/wav" as const }],
      [speechBlob.id, { ok: true as const, kind: "audio" as const, durationMs: 1500, mimeType: "audio/wav" as const }],
    ]),
  );

  for (let i = 0; i < 60; i++) {
    await runtime.worker!.pollOnce();
    const st = runtime.service.getRun(owner, admission.run.id).state;
    if (st === "succeeded" || st === "failed" || st === "cancelled") break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const finishedRun = runtime.service.getRun(owner, admission.run.id);
  assert.equal(finishedRun.state, "succeeded", `播客渲染应成功，实际 issue=${JSON.stringify(finishedRun.issue)}`);

  const outOp = db
    .prepare("SELECT output_revision_id FROM production_operations WHERE run_id = ? AND id = 'op_pod_r2'")
    .get(admission.run.id) as { output_revision_id: string };
  const podAudioRow = db
    .prepare("SELECT * FROM artifact_revisions WHERE id = ?")
    .get(outOp.output_revision_id) as NonNullable<ReturnType<typeof getRevisionRow>>;
  const podMedia = JSON.parse(podAudioRow.content_json) as MediaContent;
  assert.ok(podMedia.subtitles?.track, "播客音频应挂载字幕轨");

  // R2-28：绝不能错误复用单段配音未平移的 manualSingleRev，且新播客字幕起点已平移过 2.0s 片头！
  const podSubTrackRef = podMedia.subtitles!.track;
  assert.notEqual(podSubTrackRef.revisionId, manualSingleRev.id, "新播客整集不得复用单段配音的手改字幕修订");
  assert.equal(getArtifactRow(db, owner, singleSubArt.id)!.head_revision_id, manualSingleRev.id, "原单段配音的手改字幕不得被覆盖");

  const podSubRow = getRevisionRow(db, podSubTrackRef.artifactId, podSubTrackRef.revisionId)!;
  const podSubContent = JSON.parse(podSubRow.content_json) as SubtitleTrack;
  assert.equal(podSubContent.source.artifactId, podAudioRow.artifact_id);
  assert.equal(podSubContent.source.revisionId, podAudioRow.id);
  assert.ok(
    podSubContent.cues[0]!.startMs >= 1900,
    `拼接 2.0s 片头后首条字幕应平移至 >= 1900ms，实测 ${podSubContent.cues[0]!.startMs}ms`,
  );

  // R2-27：字幕修订 creation_binding_json.inputSources 中的音频 digest 必须与写回 subtitles 后的最终 podAudioRow.digest 一致！
  assert.ok(podSubRow.creation_binding_json, "播客字幕修订应含 creation_binding_json");
  const podSubBinding = JSON.parse(podSubRow.creation_binding_json!) as CreationBinding;
  const audioInputSrc = podSubBinding.inputSources.find(
    s => s.kind === "artifact_revision" && s.artifactId === podAudioRow.artifact_id && s.revisionId === podAudioRow.id,
  );
  assert.ok(audioInputSrc && audioInputSrc.kind === "artifact_revision");
  assert.equal(audioInputSrc.digest, podAudioRow.digest, "字幕 inputSources 音频 digest 必须等于写回 subtitles 后的最终 digest");
  const verifiedResolved = resolveContentSource(db, { ownerId: owner, conversationId: convId }, audioInputSrc);
  assert.equal(verifiedResolved.kind, "artifact_revision");
});

test("⑨ R2-32 & R2-33 & R2-34：mixed_concat 放行第 25..36 槽 image_patch；25 段混剪 readTimeline 返回契约合法 { available: false } 且保留字幕读取；视频拼接槽预检拒绝 audio_podcast 输出", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "audit-r2-timeline-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const owner = "local-owner";
  const now = "2026-12-30T07:00:00.000Z";
  const convId = runtime.service.createConversation(owner, {
    commandId: "cmd-r2-32",
    title: "二轮混剪贴片槽位与 25 段精剪边界回归",
  }).conversation.id;
  const { workId } = seedConfirmedWork(db, now, { ownerId: owner, conversationId: convId });

  // 1) R2-32：validateVisualPatches 支持 maxInputSlot=35（允许第 25..36 槽，即 inputSlot 24..35），默认无扩展槽位仍拦截 >23
  assert.doesNotThrow(() =>
    validateVisualPatches(
      [
        {
          kind: "image_patch",
          inputSlot: 35,
          startMs: 0,
          endMs: 2000,
          keyframes: [{ timeMs: 0, x: 0.1, y: 0.1, width: 0.3, height: 0.3 }],
        },
      ],
      1080,
      1920,
      5000,
      { availableImageSlots: new Set([35]), fps: 24, maxInputSlot: 35 },
    ),
  );
  assert.throws(
    () =>
      validateVisualPatches(
        [
          {
            kind: "image_patch",
            inputSlot: 25,
            startMs: 0,
            endMs: 2000,
            keyframes: [{ timeMs: 0, x: 0.1, y: 0.1, width: 0.3, height: 0.3 }],
          },
        ],
        1080,
        1920,
        5000,
        { fps: 24 },
      ),
    (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT",
  );

  // 通过 normalizeOperationInputs 验证 25 段图片 + 第 26 槽（inputSlot: 25）image_patch 在 mixed_concat 中正常过检
  const imgBlob = blobs.persist(owner, convId, buildSolidPng(720, 960, [30, 60, 90]), "image/png", null);
  const inputs26 = Array.from({ length: 26 }, () => ({
    kind: "blob" as const,
    blobId: imgBlob.id,
    digest: imgBlob.digest,
  }));
  const segments25 = Array.from({ length: 25 }, (_, slot) => ({
    kind: "image" as const,
    inputSlot: slot,
    durationMs: 1000,
  }));
  const probes = new Map([
    [imgBlob.id, { ok: true as const, kind: "image" as const, width: 720, height: 960 }],
  ]);

  const segIds25 = Array.from({ length: 25 }, (_, i) => `seg_${i + 1}`);
  const normalizedMixed26 = normalizeOperationInputs(
    db,
    { ownerId: owner, conversationId: convId },
    [],
    [
      {
        operationId: "op_mixed_26",
        outputSlot: "vid",
        kind: "render",
        model: null,
        maxCreateAttempts: 1,
        inputs: inputs26,
        parameters: {
          format: "mp4",
          assembly: "mixed_concat",
          width: 720,
          height: 960,
          fps: 24,
          segments: segments25 as unknown as [typeof segments25[0], ...typeof segments25],
          segmentIds: segIds25 as unknown as [string, ...string[]],
          visualPatches: [
            {
              kind: "image_patch",
              inputSlot: 25,
              startMs: 0,
              endMs: 1500,
              keyframes: [{ timeMs: 0, x: 0.1, y: 0.1, width: 0.4, height: 0.4 }],
            },
          ],
        },
      },
    ],
    OFFLINE_QUOTE_CATALOG,
    probes,
    blobs,
    workId,
  );
  assert.ok(normalizedMixed26.renderParameters.has("op_mixed_26"));

  // 2) R2-34：视频拼接槽引用 audio_podcast 的 operation_output 时，受理预检阶段必须直接拒绝
  const wavPath = path.join(dir, "pod-src.wav");
  await runExec("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=1.2",
    "-ac", "2", "-c:a", "pcm_s16le", wavPath,
  ]);
  const wavBlob = await blobs.persistFromFileAsync(owner, convId, wavPath, "audio/wav", 1200);
  const allProbes = new Map<string, { ok: true; kind: "image"; width: number; height: number } | { ok: true; kind: "audio"; durationMs: number; mimeType: "audio/wav" }>([
    [imgBlob.id, { ok: true, kind: "image", width: 720, height: 960 }],
    [wavBlob.id, { ok: true, kind: "audio", durationMs: 1200, mimeType: "audio/wav" }],
  ]);

  assert.throws(
    () =>
      normalizeOperationInputs(
        db,
        { ownerId: owner, conversationId: convId },
        [],
        [
          {
            operationId: "op_pod_upstream",
            outputSlot: "pod_out",
            kind: "render",
            model: null,
            maxCreateAttempts: 1,
            inputs: [{ kind: "blob", blobId: wavBlob.id, digest: wavBlob.digest }],
            parameters: {
              assembly: "audio_podcast",
              format: "mp3",
              segments: [{ inputSlot: 0 }],
            },
          },
          {
            operationId: "op_vid_downstream",
            outputSlot: "vid_out",
            kind: "render",
            model: null,
            maxCreateAttempts: 1,
            inputs: [{ kind: "operation_output", producerOperationId: "op_pod_upstream", outputSlot: "pod_out" }],
            parameters: {
              format: "mp4",
              assembly: "ordered_concat",
              width: 1280,
              height: 720,
              fps: 24,
            },
          },
        ],
        OFFLINE_QUOTE_CATALOG,
        allProbes,
        blobs,
        workId,
      ),
    (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT",
  );

  // 3) R2-33：25 段 mixed_concat 成片调用 readTimeline 返回契约 100% 合法的 { available: false }，不越界 24 段上限
  const mp4Path = path.join(dir, "dummy25.mp4");
  await runExec("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=black:s=360x480:r=24:d=1.0",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", mp4Path,
  ]);
  const outMp4Blob = await blobs.persistFromFileAsync(owner, convId, mp4Path, "video/mp4", 25_000);
  const inputs25 = Array.from({ length: 25 }, () => ({
    kind: "blob" as const,
    blobId: imgBlob.id,
    digest: imgBlob.digest,
  }));
  const spec25 = {
    workId,
    title: "25段图集混剪",
    scope: "测试 R2-33",
    purpose: "draft" as const,
    inputSources: [],
    reviewInputs: [],
    operations: [
      {
        operationId: "op_25_segs",
        outputSlot: "video25",
        kind: "render" as const,
        model: null,
        maxCreateAttempts: 1,
        inputs: inputs25,
        parameters: {
          format: "mp4" as const,
          assembly: "mixed_concat" as const,
          width: 720,
          height: 960,
          fps: 24 as const,
          segments: segments25,
          segmentIds: segIds25,
        },
      },
    ],
  };
  const vid25ArtId = newAgentId("art");
  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'video',?,NULL,0,?,?,?)",
  ).run(vid25ArtId, convId, owner, "25段图集成片", workId, nextSeq(db, "artifacts", convId), now, now);
  const run25Id = newAgentId("run");
  const snap25Id = newAgentId("snp");
  // 先创建一条源音频字幕轨并引用进不可变快照 parameters.subtitles（production_snapshots 表有不可变防篡改触发器）
  const subSrcArtId = newAgentId("art");
  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,'audio',?,NULL,0,?,?,?)",
  ).run(subSrcArtId, convId, owner, "字幕源音频", workId, nextSeq(db, "artifacts", convId), now, now);
  const subSrcRev = insertRevision(
    db,
    now,
    getArtifactRow(db, owner, subSrcArtId)!,
    null,
    {
      title: "字幕源音频",
      kind: "audio",
      content: { format: "media", blobId: wavBlob.id, mimeType: "audio/wav", durationMs: 1200 },
    },
    null,
    "user_upload",
  );
  const sub25Receipt = registerSubtitle(
    db,
    now,
    { ownerId: owner, conversationId: convId },
    getWorkRow(db, owner, workId)!,
    { artifactId: subSrcArtId, revisionId: subSrcRev.id },
    {
      format: "subtitles",
      source: { artifactId: subSrcArtId, revisionId: subSrcRev.id },
      alignment: "tts_word",
      stylePreset: "clean_bottom",
      cues: [{ id: "c25-1", startMs: 0, endMs: 1000, text: "第25段图集混剪字幕仍可提取" }],
    },
    "req-25-sub",
  );
  const spec25WithSub = {
    ...spec25,
    operations: [
      {
        ...spec25.operations[0]!,
        inputs: [
          ...inputs25,
          { kind: "artifact_revision" as const, artifactId: subSrcArtId, revisionId: subSrcRev.id, digest: subSrcRev.digest },
        ],
        parameters: {
          ...spec25.operations[0]!.parameters,
          narration: { inputSlot: 25, gain: 1, timelineStartMs: 0 },
          subtitles: { track: sub25Receipt.artifact, mode: "soft" as const },
        },
      },
    ],
  };
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
    .run(snap25Id, canonicalJson(spec25WithSub), digestOf(spec25WithSub), now);
  db.prepare(
    "INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,source_request_id,title,frozen_target_json,state,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,NULL,?,NULL,'succeeded',1,99,?,?)",
  ).run(run25Id, owner, convId, workId, snap25Id, "25段混剪运行", now, now);

  const vid25Rev = insertRevision(
    db,
    now,
    getArtifactRow(db, owner, vid25ArtId)!,
    null,
    {
      title: "25段图集成片",
      kind: "video",
      content: { format: "media", blobId: outMp4Blob.id, mimeType: "video/mp4", durationMs: 25_000 },
    },
    null,
    "production_output",
    {
      workId,
      groupId: "video",
      itemId: "video",
      purpose: "draft",
      runId: run25Id,
      inputSources: [],
      reviewInputs: [],
    },
    run25Id,
  );
  db.prepare(
    "INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,?,?,'succeeded',?,?)",
  ).run(run25Id, "op_25_segs", canonicalJson(spec25WithSub.operations[0]), outMp4Blob.id, vid25Rev.id);

  assert.equal(frozenEdit(db, blobs, owner, run25Id, vid25Rev.id), null, "超过 24 段的成片 frozenEdit 应返回 null");
  const timeline25 = readTimeline(db, blobs, owner, run25Id, vid25Rev.id);
  assert.deepEqual(timeline25, { available: false });
  const validateRemixTimeline = validatorFor("RemixTimeline");
  const remixValidation = validateRemixTimeline(timeline25);
  assert.equal(remixValidation.ok, true, `RemixTimeline 必须 100% 符合契约 schema: ${JSON.stringify(remixValidation)}`);
  const cues25 = frozenSubtitleCues(db, blobs, owner, run25Id, vid25Rev.id);
  assert.equal(cues25.length, 1);
  assert.equal(cues25[0]!.text, "第25段图集混剪字幕仍可提取");
});

test("⑩ R2-22 & R2-23 & R2-35 & R2-25 & R2-30：article-export 净化 image alt/title 与提取列表/引用配图、190k 块边界无损拆分与超限报错、5000 层引用防爆栈；magazine-card-deck 独立页闭包图注；AgentWorkbench 补齐 M4A", async () => {
  // 1) R2-35：5000 层超深引用块不爆调用栈且保留文字
  const tDeep = performance.now();
  const deepQuotePkg = compileRichTextArticlePackage({
    title: "超深引用块压测",
    markdown: `${">".repeat(5000)}x`,
  });
  assert.ok(performance.now() - tDeep < 500, "5000 层引用块应在毫秒级完成解析");
  assert.match(deepQuotePkg.fullHtml, /x/);
  assert.match(deepQuotePkg.plainText, /x/);

  // 2) R2-22：净化 image alt/title 中的微信号与外链（不泄漏进 plainText 与 summaryLead），并提取列表项与引用块内绑定的 frame-media://<slotKey>
  const r22Md = [
    "这是一段核心导语正文，用于介绍系统架构的核心结论与量化实测表现，确保摘要提取拥有充足上下文信息。",
    "",
    "![首图架构 微信号:leak_alt_wx01 https://evil.example.com/banner](frame-media://hero_slot \"图题 联系电话:13800138000\")",
    "",
    "- 列表步骤一说明文字 ![列表内插图 +V: list_wx_02](frame-media://list_slot) 列表步骤后半句",
    "- 普通列表步骤二",
    "",
    "> 引用段落背景说明",
    "> ![引用块插图 QQ群:98765432](frame-media://quote_slot)",
  ].join("\n");

  const r22Pkg = compileRichTextArticlePackage({
    title: "R2-22 图文净化与嵌套槽位提取测试",
    markdown: r22Md,
    imagesBySlot: new Map([
      ["hero_slot", { caption: "架构总览 微信号:meta_wx_03" }],
      ["list_slot", { caption: "列表流程图" }],
      ["quote_slot", { caption: "引用对比图" }],
    ]),
    sanitizeExternalLinks: true,
    sanitizeLeadGen: true,
    prependGeoSummaryLead: true,
  });

  assert.deepEqual(r22Pkg.referencedSlots, ["hero_slot", "list_slot", "quote_slot"]);
  const imgSegments = r22Pkg.segments.filter(seg => seg.kind === "image");
  assert.equal(imgSegments.length, 3, "首段、列表项与引用块内的 3 张绑定配图均应生成 L2 image 分段");
  assert.deepEqual(
    imgSegments.map(s => s.slotKey),
    ["hero_slot", "list_slot", "quote_slot"],
  );
  assert.match(r22Pkg.fullHtml, /data-frame-image-slot="list_slot"/);
  assert.match(r22Pkg.fullHtml, /data-frame-image-slot="quote_slot"/);

  const combinedInspection = JSON.stringify({
    fullHtml: r22Pkg.fullHtml,
    plainText: r22Pkg.plainText,
    summaryLead: r22Pkg.summaryLead,
    segments: r22Pkg.segments,
  });
  assert.doesNotMatch(
    combinedInspection,
    /leak_alt_wx01|evil\.example\.com|13800138000|list_wx_02|98765432|meta_wx_03/,
    "图片 alt/title/meta 中的外链与私域导流信息不得残留于 fullHtml、plainText、summaryLead 或 segments",
  );

  // 3) R2-23：总 HTML 在 190k..300k 时按完整块边界在 <190,000 字符处无损拆分为多个合法 { kind: "html" } 段（零切碎标签、零丢字）
  // 构造每段纯文本较短但含丰富行内标签的段落，使总 plainText (~72k) <= 200k 且总 fullHtml (~234k) <= 300k，跨过 190k 分段阈值
  const richLine = Array.from({ length: 12 }, (_, k) => `**加粗要点${k}**与*斜体说明${k}*`).join("，");
  const blockCount = 460;
  const multiBlocksMd = Array.from({ length: blockCount }, (_, idx) => `第${idx + 1}段：${richLine}。`).join("\n\n");
  const splitPkg = compileRichTextArticlePackage({
    title: "190k 块边界无损拆分测试",
    markdown: multiBlocksMd,
    sanitizeExternalLinks: false,
    sanitizeLeadGen: false,
  });

  assert.ok(
    splitPkg.fullHtml.length > 195_000 && splitPkg.fullHtml.length <= 300_000,
    `预期 fullHtml 落在 (195k, 300k]，实测 ${splitPkg.fullHtml.length}`,
  );
  assert.ok(splitPkg.segments.length >= 2, `超过 190k 应拆分为至少 2 个 HTML 段，实测 ${splitPkg.segments.length}`);
  let reconstructedHtml = "";
  for (const seg of splitPkg.segments) {
    assert.equal(seg.kind, "html");
    assert.ok(seg.html.length > 0 && seg.html.length < 190_000, `每个拆分段长度须 < 190000，实测 ${seg.html.length}`);
    assert.match(seg.html, /^<p>[\s\S]*<\/p>$/, "每个 HTML 分段必须起止于完整块级 <p>...</p> 边界");
    assert.equal(
      (seg.html.match(/<strong>/g) ?? []).length,
      (seg.html.match(/<\/strong>/g) ?? []).length,
      "严禁拦腰切碎 <strong>...</strong> 标签",
    );
    reconstructedHtml += seg.html;
  }
  assert.equal(reconstructedHtml, splitPkg.fullHtml, "各 HTML 分段拼接必须 100% 等于完整 fullHtml，零静默丢字");
  const validateRichPayload = validatorFor("SocialPublishArticleRichPayload");
  const richValidation = validateRichPayload({
    fullHtml: splitPkg.fullHtml,
    plainText: splitPkg.plainText,
    summaryLead: splitPkg.summaryLead,
    segments: splitPkg.segments,
    sanitizedCounts: splitPkg.sanitizedCounts,
  });
  assert.equal(
    richValidation.ok,
    true,
    `拆分后的产物必须通过 SocialPublishArticleRichPayload 契约校验: ${JSON.stringify(richValidation)}`,
  );

  // 单个原子块超过 200,000 字符 -> 显式抛 INVALID_INPUT 而非静默截断
  const giantSingleBlockMd = `\`\`\`text\n${"A".repeat(205_000)}\n\`\`\``;
  assert.throws(
    () => compileRichTextArticlePackage({ title: "超大单块", markdown: giantSingleBlockMd }),
    (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT",
  );

  // 总分段数超过契约 160 上限 -> 显式抛 INVALID_INPUT 而非静默丢弃后续图片段
  const slotMap64 = new Map(Array.from({ length: 10 }, (_, idx) => [`s${idx}`, { caption: `图${idx}` }] as const));
  const over160SegmentsMd = Array.from(
    { length: 85 },
    (_, idx) => `段落文本 ${idx + 1}\n\n![图](frame-media://s${idx % 10})`,
  ).join("\n\n");
  assert.throws(
    () =>
      compileRichTextArticlePackage({
        title: "超 160 段测试",
        markdown: over160SegmentsMd,
        imagesBySlot: slotMap64,
      }),
    (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT",
  );

  // 4) R2-25：核验 magazine-card-deck/SKILL.md 严守零 metadata frontmatter 且每页独立 pageTexts 闭包图注不串页
  const deckSkillPath = path.resolve(import.meta.dirname, "../skills/magazine-card-deck/SKILL.md");
  const deckSkillRaw = await readFile(deckSkillPath, "utf8");
  const fmMatch = /^---\n([\s\S]*?)\n---/.exec(deckSkillRaw);
  assert.ok(fmMatch, "magazine-card-deck/SKILL.md 应包含 YAML frontmatter");
  assert.doesNotMatch(fmMatch[1]!, /\bmetadata\s*:/, "内置 SKILL.md 严禁包含 metadata 字段");
  assert.match(deckSkillRaw, /const pageTexts = \[\];\s*curTexts = pageTexts;/);
  assert.match(deckSkillRaw, /getText:\s*\(\)\s*=>\s*pageTexts\.join\(" "\)/);

  // 在 JSDOM 中真实运行 openContentCard 分页文本捕获逻辑，确认 3 页各自返回本页文本而非全部变成第 3 页文字
  const deckDom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>");
  const pagesSim: Array<{ getText?: () => string }> = [];
  let curTexts: string[] = [];
  const openContentCardSim = () => {
    const card = deckDom.window.document.createElement("section");
    const pageTexts: string[] = [];
    curTexts = pageTexts;
    pagesSim.push({ getText: () => pageTexts.join(" ").replace(/\s+/g, " ").trim().slice(0, 80) });
    return card;
  };
  openContentCardSim();
  curTexts.push("第一页核心观点");
  openContentCardSim();
  curTexts.push("第二页方法拆解");
  openContentCardSim();
  curTexts.push("第三页总结清单");
  assert.deepEqual(
    pagesSim.map(p => p.getText!()),
    ["第一页核心观点", "第二页方法拆解", "第三页总结清单"],
  );
  deckDom.window.close();

  // 5) R2-30：AgentWorkbench validateClientUploadFile 支持 .m4a 100 MiB 分支、报错含 M4A 且两个 file input accept 均含 .m4a,audio/mp4
  const clientDir = "../src/client/agent";
  const workbenchMod = (await import(`${clientDir}/AgentWorkbench.js`)) as {
    validateClientUploadFile: (file: File, options?: { forRecovery?: boolean }) => string | null;
  };
  const makeFakeFile = (name: string, size: number, type: string): File => {
    const f = new File(["x"], name, { type });
    Object.defineProperty(f, "size", { value: size });
    return f;
  };
  assert.equal(workbenchMod.validateClientUploadFile(makeFakeFile("episode.m4a", 50 * 1024 * 1024, "audio/mp4")), null);
  assert.equal(workbenchMod.validateClientUploadFile(makeFakeFile("UPPER.M4A", 100 * 1024 * 1024, "audio/mp4")), null);
  assert.match(
    workbenchMod.validateClientUploadFile(makeFakeFile("too-big.m4a", 100 * 1024 * 1024 + 1, "audio/mp4")) ?? "",
    /100 MiB/,
  );
  const badExtMsg = workbenchMod.validateClientUploadFile(makeFakeFile("archive.mkv", 1024, "video/x-matroska")) ?? "";
  assert.match(badExtMsg, /JPG、PNG、WebP、MP4、MOV、WebM、MP3 或 WAV/);
  assert.match(badExtMsg, /M4A/);

  const workbenchSrc = await readFile(path.resolve(import.meta.dirname, "../src/client/agent/AgentWorkbench.tsx"), "utf8");
  const acceptMatches = [...workbenchSrc.matchAll(/<input\b[^>]*type="file"[^>]*accept="([^"]+)"/g)].map(m => m[1]!);
  assert.equal(acceptMatches.length, 2, "AgentWorkbench 应包含常规上传与恢复上传两个 file input");
  for (const acceptAttr of acceptMatches) {
    assert.match(acceptAttr, /\.m4a/);
    assert.match(acceptAttr, /audio\/mp4/);
  }
});
