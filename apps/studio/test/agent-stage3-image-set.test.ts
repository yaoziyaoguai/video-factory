import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import React, { type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  applyDelivery,
  getArtifactRow,
  getRevisionRow,
  insertRevision,
  rowToArtifactRevision,
  validateCodeProjectExecution,
} from "../src/server/agent/artifact-store.js";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import {
  emptyReferences,
  finalizeRequestMessages,
  getRequestRow,
  insertMessage,
  insertQueuedRequest,
  markRequestTerminal,
  nextQueueSeq,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import { CreativeRunner } from "../src/server/agent/creative-runner.js";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { AgentError } from "../src/server/agent/errors.js";
import { parseAttemptAdditionalOutputs } from "../src/server/agent/flow-browser-media.js";
import { ImageGenerationPort } from "../src/server/agent/image-generation.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import {
  DEFAULT_ARK_VIDEO_PROFILE,
  defaultImageResolutionForProvider,
  IMAGE_ASPECT_RATIOS,
  imageBinding,
  imageCatalogEntry,
  imageModelView,
  openaiImageProfile,
  seedreamImageProfile,
} from "../src/server/agent/media-config.js";
import { probeImageFile } from "../src/server/agent/media-probe.js";
import { MediaRetention } from "../src/server/agent/media-retention.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { attemptOutput } from "../src/server/agent/production-store.js";
import { SkillPackages } from "../src/server/agent/skill-packages.js";
import { issueSubmitPermit } from "../src/server/agent/submit-permit.js";
import { newAgentId, systemClock } from "../src/server/agent/util.js";
import { validatorFor } from "../src/server/agent/validate.js";
import type {
  ArtifactRevision,
  CreativeProjectContent,
  ExecutionInput,
  ImageSetContent,
  ModelBinding,
  ModelEntry,
  OperationSpec,
  RevisionRef,
  ToolDelivery,
} from "../src/shared/agent/generated/contracts.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const runExec = promisify(execFile);
(globalThis as { React?: typeof React }).React = React;

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export {};" };
    }
    return nextLoad(url, context);
  },
});

/** 纯内存生成指定宽高无损 PNG 字节。 */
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

function startRunningRequest(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  now: string,
): ReturnType<typeof getRequestRow> & {} {
  const messageId = newAgentId("msg");
  const requestId = newAgentId("req");
  insertMessage(db, now, {
    id: messageId,
    conversationId,
    ownerId,
    requestId,
    role: "user",
    kind: "chat",
    state: "running",
    text: "请组装或修改套图卡片",
    target: null,
    createdSeq: nextSeq(db, "messages", conversationId),
    references: emptyReferences(),
  });
  insertQueuedRequest(db, now, {
    id: requestId,
    conversationId,
    ownerId,
    commandId: requestId,
    text: "请组装或修改套图卡片",
    target: null,
    skillId: null,
    modelId: null,
    queueSeq: nextQueueSeq(db, conversationId),
    messageId,
  });
  db.prepare("UPDATE requests SET state = 'running', execution_epoch = 1, updated_at = ? WHERE id = ?").run(now, requestId);
  return getRequestRow(db, ownerId, requestId)!;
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

test("① AI 生图多画幅开放：Seedream / OpenAI 校验 3:4、1:1、4:3、9:16、16:9 尺寸白名单，拒绝非法尺寸并在执行端透传 3:4 请求尺寸", async (t) => {
  const arkProfile = seedreamImageProfile("doubao-seedream-5-0-flash-260915", DEFAULT_ARK_VIDEO_PROFILE.baseUrl);
  assert.ok(arkProfile);
  const arkBind = imageBinding(arkProfile, "conn-ark");
  const arkEntry = imageCatalogEntry(arkProfile, arkBind);
  const arkView = imageModelView(arkProfile, arkBind, "Seedream 5.0 Flash");

  const oaiProfile = openaiImageProfile("gpt-image-2.5-flare", "https://api.openai.com/v1");
  const oaiBind = imageBinding(oaiProfile, "conn-oai");
  const oaiEntry = imageCatalogEntry(oaiProfile, oaiBind);
  const oaiView = imageModelView(oaiProfile, oaiBind, "GPT Image");

  assert.deepEqual(arkView.capabilitySummary?.aspectRatios, [...IMAGE_ASPECT_RATIOS]);
  assert.ok(arkView.capabilitySummary?.resolutions?.includes("1728x2304"));
  assert.deepEqual(oaiView.capabilitySummary?.aspectRatios, [...IMAGE_ASPECT_RATIOS]);
  assert.ok(oaiView.capabilitySummary?.resolutions?.includes("1024x1536"));

  // Seedream 全部 5 画幅白名单放行
  const validArkCombos = [
    ["16:9", "2560x1440"],
    ["9:16", "1440x2560"],
    ["1:1", "2048x2048"],
    ["3:4", "1728x2304"],
    ["4:3", "2304x1728"],
  ] as const;
  for (const [aspectRatio, resolution] of validArkCombos) {
    assert.doesNotThrow(() =>
      arkEntry.validate!(
        {
          kind: "image",
          operationId: "img-1",
          outputSlot: "img",
          model: arkBind,
          maxCreateAttempts: 1,
          inputs: [{ kind: "text", text: "杂志风插画" }],
          parameters: { aspectRatio, resolution },
        },
        [{ kind: "text" }],
      ),
    );
  }

  // OpenAI 全部 5 画幅（含 16:9 两种尺寸与 3:4 1024x1536）白名单放行
  const validOpenAICombos = [
    ["16:9", "1536x864"],
    ["16:9", "1536x1024"],
    ["9:16", "1024x1536"],
    ["1:1", "1024x1024"],
    ["3:4", "1024x1536"],
    ["4:3", "1536x1024"],
  ] as const;
  for (const [aspectRatio, resolution] of validOpenAICombos) {
    assert.doesNotThrow(() =>
      oaiEntry.validate!(
        {
          kind: "image",
          operationId: "img-1",
          outputSlot: "img",
          model: oaiBind,
          maxCreateAttempts: 1,
          inputs: [{ kind: "text", text: "杂志风插画" }],
          parameters: { aspectRatio, resolution },
        },
        [{ kind: "text" }],
      ),
    );
  }

  // 错配或非法分辨率被 CAPABILITY_UNAVAILABLE 拦截
  for (const [entry, bind, aspectRatio, badResolution] of [
    [arkEntry, arkBind, "3:4", "1024x1536"],
    [oaiEntry, oaiBind, "3:4", "1728x2304"],
    [arkEntry, arkBind, "1:1", "1080x1440"],
    [oaiEntry, oaiBind, "4:3", "999x999"],
  ] as const) {
    assert.throws(
      () =>
        entry.validate!(
          {
            kind: "image",
            operationId: "img-bad",
            outputSlot: "img",
            model: bind,
            maxCreateAttempts: 1,
            inputs: [{ kind: "text", text: "测试非法尺寸" }],
            parameters: { aspectRatio, resolution: badResolution },
          },
          [{ kind: "text" }],
        ),
      (err: unknown) => err instanceof AgentError && err.code === "CAPABILITY_UNAVAILABLE",
    );
  }

  // 模型池跨厂商切换自动对齐同画幅默认分辨率
  assert.equal(defaultImageResolutionForProvider("ark", "3:4", "1024x1536"), "1728x2304");
  assert.equal(defaultImageResolutionForProvider("openai", "3:4", "1728x2304"), "1024x1536");
  assert.equal(defaultImageResolutionForProvider("ark", "1:1", "1024x1024"), "2048x2048");
  assert.equal(defaultImageResolutionForProvider("openai", "4:3", "2304x1728"), "1536x1024");

  // ImageGenerationPort 真实执行透传 3:4 (1024x1536) 请求尺寸并校验返回像素宽高
  const prevStudioDev = process.env.STUDIO_DEV;
  process.env.STUDIO_DEV = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "stage3-img-port-"));
  const portraitPng = buildSolidPng(1024, 1536, [44, 66, 99]);
  const wrongLandscapePng = buildSolidPng(1536, 864, [99, 44, 66]);
  let returnWrongSize = false;
  const recordedBodies: Array<Record<string, unknown>> = [];

  const stubServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      recordedBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>);
      const payload = returnWrongSize ? wrongLandscapePng : portraitPng;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ b64_json: payload.toString("base64") }] }));
    });
  });
  await new Promise<void>(resolve => stubServer.listen(0, "127.0.0.1", resolve));

  t.after(async () => {
    stubServer.closeAllConnections?.();
    await new Promise<void>(resolve => stubServer.close(() => resolve()));
    if (prevStudioDev === undefined) delete process.env.STUDIO_DEV;
    else process.env.STUDIO_DEV = prevStudioDev;
    await rm(dir, { recursive: true, force: true });
  });

  const baseUrl = `http://127.0.0.1:${(stubServer.address() as import("node:net").AddressInfo).port}/v1`;
  const stubProfile = openaiImageProfile("gpt-image-2.5-flare", baseUrl);
  const stubBinding = imageBinding(stubProfile, "conn-34");
  const db = openAgentDatabase(dir);
  t.after(() => db.close());
  const clock = () => "2026-12-29T10:00:00.000Z";
  const blobs = new ProductionBlobs(db, dir, clock);
  const port = new ImageGenerationPort(db, blobs, clock, {
    resolve: () => ({ profile: stubProfile, apiKey: "sk-test-34" }),
    workRoot: path.join(dir, "work"),
  });

  const op34: Extract<OperationSpec, { kind: "image" }> = {
    operationId: "op-img-34",
    outputSlot: "card",
    inputs: [{ kind: "text", text: "3:4 竖版封面" }],
    maxCreateAttempts: 1,
    quotePerAttempt: { currency: "CNY", amountMinor: 13 },
    priceKind: "estimate",
    kind: "image",
    model: stubBinding,
    parameters: { aspectRatio: "3:4", resolution: "1024x1536" },
  };
  const now = clock();
  db.transaction(() => {
    db.prepare("INSERT INTO conversations(id,owner_id,title,created_seq,pi_session_id,created_at,updated_at) VALUES('c1','owner1','3:4生图',1,'s1',?,?)").run(now, now);
    db.prepare("INSERT INTO works(id,owner_id,conversation_id) VALUES('w1','owner1','c1')").run();
    db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES('snap1','{}','d-snap1',?)").run(now);
    db.prepare("INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,created_seq,created_at,updated_at) VALUES('prop1','c1','owner1','d-prop1','{}','ready','公开',?,1,?,?)").run(now, now, now);
    db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,created_seq,created_at,updated_at) VALUES('run1','owner1','c1','w1','snap1','prop1','3:4测试','running',1,?,?)").run(now, now);
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state) VALUES('run1',?,?,'pending')").run(op34.operationId, JSON.stringify(op34));
    db.prepare("INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor) VALUES('att1','run1',?,1,'req-id-1','submit_started','running',0)").run(op34.operationId);
    db.prepare("INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor) VALUES('att2','run1',?,2,'req-id-2','submit_started','running',0)").run(op34.operationId);
  })();

  const execInput1: ExecutionInput = {
    runId: "run1",
    snapshotId: "snap1",
    operationId: op34.operationId,
    attemptId: "att1",
    requestIdentity: "req-id-1",
    operation: op34,
    resolvedInputs: [],
  };
  const obs1 = await port.submit(execInput1, issueSubmitPermit("att1", 1));
  assert.equal(obs1.state, "succeeded");
  assert.equal(recordedBodies[0]?.size, "1024x1536", "请求体必须发送冻结的 3:4 尺寸 1024x1536 而非默认 16:9 尺寸");
  assert.ok(obs1.blob);
  const savedFacts = await probeImageFile(blobs.filePath(obs1.blob.digest));
  assert.equal(savedFacts.width, 1024);
  assert.equal(savedFacts.height, 1536);

  // 返回 1536x864 横图时应被严格拦截为 failed
  returnWrongSize = true;
  const execInput2: ExecutionInput = {
    ...execInput1,
    attemptId: "att2",
    requestIdentity: "req-id-2",
  };
  const obs2 = await port.submit(execInput2, issueSubmitPermit("att2", 1));
  assert.equal(obs2.state, "failed");
  assert.match(obs2.message ?? "", /1024x1536/);
});

test("② deliver_artifacts 套图组装、跨用户反越权校验与 replaceItems 单张局部替换（零文件复制 + revision_blob_links 完整性）", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "stage3-deliver-set-"));
  const runtime = await buildLocalRuntime(dir);
  try {
    const db = runtime.database;
    const blobs = runtime.production!.blobs;
    const ownerA = "local-owner";
    const ownerB = "other-owner-stage3";
    const now = "2026-12-29T10:00:00.000Z";

    const convA = runtime.service.createConversation(ownerA, {
      commandId: newAgentId("cmd"),
      title: "12张杂志套图会话",
    }).conversation.id;
    const convB = runtime.service.createConversation(ownerB, {
      commandId: newAgentId("cmd"),
      title: "他人隔离会话",
    }).conversation.id;

    // 准备 12 张 1080x1440 (3:4) PNG：前 6 张登记为单图修订，后 6 张为本会话真实 blob
    const cardRevisions: RevisionRef[] = [];
    const cardBlobs: Array<{ id: string; digest: string }> = [];
    for (let i = 0; i < 12; i++) {
      const file = path.join(dir, `deck-card-${i + 1}.png`);
      await writeFile(file, buildSolidPng(1080, 1440, [(i * 19 + 20) % 255, (i * 31 + 40) % 255, (i * 47 + 80) % 255]));
      const blob = await blobs.persistFromFileAsync(ownerA, convA, file, "image/png", null);
      cardBlobs.push({ id: blob.id, digest: blob.digest });
      if (i < 6) {
        const artId = newAgentId("art");
        db.prepare(
          `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'image', NULL, NULL, 0, ?, ?, ?)`,
        ).run(artId, convA, ownerA, `单图素材 ${i + 1}`, i + 1, now, now);
        const artRow = getArtifactRow(db, ownerA, artId)!;
        const revRow = insertRevision(
          db,
          now,
          artRow,
          null,
          {
            title: `单图素材 ${i + 1}`,
            kind: "image",
            content: { format: "media", blobId: blob.id, mimeType: "image/png", durationMs: null },
          },
          null,
          "production_output",
        );
        cardRevisions.push({ artifactId: artId, revisionId: revRow.id });
      }
    }

    // 他人账号下的图片 blob（测试反越权拦截）
    const foreignFile = path.join(dir, "foreign-card.png");
    await writeFile(foreignFile, buildSolidPng(1080, 1440, [220, 10, 10]));
    const foreignBlob = await blobs.persistFromFileAsync(ownerB, convB, foreignFile, "image/png", null);

    // 1) 反越权：混入 ownerB 的 blobId 必须拒绝且零脏写
    const req1 = startRunningRequest(db, ownerA, convA, now);
    assert.throws(
      () =>
        applyDelivery(
          db,
          now,
          { request: req1, epoch: 1 },
          {
            items: [
              {
                mode: "create",
                title: "越权套图尝试",
                kind: "image",
                content: {
                  format: "image_set",
                  aspectRatio: "3:4",
                  items: [
                    { source: { kind: "artifact_revision", ...cardRevisions[0]! }, caption: "合法首图" },
                    { source: { kind: "blob", blobId: foreignBlob.id }, caption: "越权偷图" },
                  ],
                },
              },
            ],
          },
          { blobs },
        ),
      (err: unknown) => err instanceof AgentError && err.code === "TARGET_SCOPE_MISMATCH",
    );

    // 2) 合法组装 12 张 3:4 套图（v1）
    const createPayload: ToolDelivery = {
      items: [
        {
          mode: "create",
          title: "年度书单 12 张 3:4 杂志卡",
          kind: "image",
          content: {
            format: "image_set",
            aspectRatio: "3:4",
            items: Array.from({ length: 12 }, (_, idx) => ({
              itemId: `page-${String(idx + 1).padStart(2, "0")}`,
              caption: `第 ${idx + 1} 页原稿文案`,
              source:
                idx < 3
                  ? { kind: "artifact_revision" as const, ...cardRevisions[idx]! }
                  : idx < 6
                    ? { format: "local_output" as const, source: { kind: "artifact_revision" as const, ...cardRevisions[idx]! } }
                    : { kind: "blob" as const, blobId: cardBlobs[idx]!.id },
            })) as [
              ToolDelivery["items"][number] extends { content: { format: "image_set"; items: infer T } }
                ? T extends [infer E, ...unknown[]]
                  ? E
                  : never
                : never,
              ...never[],
            ],
          },
        },
      ],
    };
    const validateToolDelivery = validatorFor("ToolDelivery");
    assert.equal(validateToolDelivery(createPayload).ok, true, "12 张套图新建载荷必须通过契约 Schema");

    const { receipt: receiptV1 } = applyDelivery(db, now, { request: req1, epoch: 1 }, createPayload, { blobs });
    markRequestTerminal(db, now, req1, "completed");
    finalizeRequestMessages(db, now, req1, "completed");

    const deckArtifactId = receiptV1.revisions[0]!.artifactId;
    const deckV1Id = receiptV1.revisions[0]!.revisionId;
    const deckArt = getArtifactRow(db, ownerA, deckArtifactId)!;
    assert.equal(deckArt.kind, "image", "套图 ArtifactHead.kind 必须复用 image");
    const deckV1 = rowToArtifactRevision(getRevisionRow(db, deckArtifactId, deckV1Id)!);
    assert.equal(deckV1.content.format, "image_set");
    const v1Set = deckV1.content as ImageSetContent;
    assert.equal(v1Set.aspectRatio, "3:4");
    assert.equal(v1Set.items.length, 12);
    for (let idx = 0; idx < 12; idx++) {
      assert.equal(v1Set.items[idx]!.blobId, cardBlobs[idx]!.id);
      assert.equal(v1Set.items[idx]!.width, 1080);
      assert.equal(v1Set.items[idx]!.height, 1440);
      assert.equal(v1Set.items[idx]!.caption, `第 ${idx + 1} 页原稿文案`);
    }

    const v1LinkedBlobs = db
      .prepare("SELECT blob_id FROM revision_blob_links WHERE revision_id = ?")
      .pluck()
      .all(deckV1Id) as string[];
    assert.equal(v1LinkedBlobs.length, 12, "v1 revision_blob_links 必须完整记录 12 张不同卡片的关联");

    // 3) 局部替换第 0 张和第 4 张（replaceItems），其余 10 张零文件复制原样保留
    const replacement0File = path.join(dir, "replace-card-0.png");
    const replacement4File = path.join(dir, "replace-card-4.png");
    await writeFile(replacement0File, buildSolidPng(1080, 1440, [250, 248, 245]));
    await writeFile(replacement4File, buildSolidPng(1080, 1440, [18, 20, 24]));
    const repBlob0 = await blobs.persistFromFileAsync(ownerA, convA, replacement0File, "image/png", null);
    const repBlob4 = await blobs.persistFromFileAsync(ownerA, convA, replacement4File, "image/png", null);

    const blobCountBeforeRevise = (
      db.prepare("SELECT COUNT(*) AS n FROM production_blobs WHERE owner_id = ?").get(ownerA) as { n: number }
    ).n;

    const req2 = startRunningRequest(db, ownerA, convA, now);
    // 先校验越界 index 拒绝
    assert.throws(
      () =>
        applyDelivery(
          db,
          now,
          { request: req2, epoch: 1 },
          {
            items: [
              {
                mode: "revise",
                artifactId: deckArtifactId,
                baseRevisionId: deckV1Id,
                title: "越界替换测试",
                kind: "image",
                content: {
                  format: "image_set",
                  replaceItems: [{ index: 12, source: { kind: "blob", blobId: repBlob0.id } }],
                },
              },
            ],
          },
          { blobs },
        ),
      (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT",
    );

    const revisePayload: ToolDelivery = {
      items: [
        {
          mode: "revise",
          artifactId: deckArtifactId,
          baseRevisionId: deckV1Id,
          title: "年度书单 12 张 3:4 杂志卡（精修封面与第5页）",
          kind: "image",
          content: {
            format: "image_set",
            replaceItems: [
              {
                index: 0,
                source: { kind: "blob", blobId: repBlob0.id },
                caption: "全新极简白底封面卡",
              },
              {
                index: 4,
                source: { kind: "blob", blobId: repBlob4.id },
                caption: "第 5 页暗黑金句卡（重排）",
              },
            ],
          },
        },
      ],
    };
    assert.equal(validateToolDelivery(revisePayload).ok, true, "replaceItems 修订载荷必须通过契约 Schema");

    const { receipt: receiptV2 } = applyDelivery(db, now, { request: req2, epoch: 1 }, revisePayload, { blobs });
    markRequestTerminal(db, now, req2, "completed");
    finalizeRequestMessages(db, now, req2, "completed");

    const blobCountAfterRevise = (
      db.prepare("SELECT COUNT(*) AS n FROM production_blobs WHERE owner_id = ?").get(ownerA) as { n: number }
    ).n;
    assert.equal(blobCountAfterRevise, blobCountBeforeRevise, "replaceItems 修订必须零字节拷贝复用原 blob，不新增重复文件");

    const deckV2Id = receiptV2.revisions[0]!.revisionId;
    const deckV2 = rowToArtifactRevision(getRevisionRow(db, deckArtifactId, deckV2Id)!);
    assert.equal(deckV2.revisionNumber, 2);
    assert.equal(deckV2.baseRevisionId, deckV1Id);
    assert.equal(deckV2.content.format, "image_set");
    const v2Set = deckV2.content as ImageSetContent;
    assert.equal(v2Set.aspectRatio, "3:4");
    assert.equal(v2Set.items.length, 12);

    assert.equal(v2Set.items[0]!.blobId, repBlob0.id);
    assert.equal(v2Set.items[0]!.caption, "全新极简白底封面卡");
    assert.equal(v2Set.items[0]!.itemId, "page-01");
    assert.equal(v2Set.items[4]!.blobId, repBlob4.id);
    assert.equal(v2Set.items[4]!.caption, "第 5 页暗黑金句卡（重排）");
    assert.equal(v2Set.items[4]!.itemId, "page-05");

    for (let idx = 0; idx < 12; idx++) {
      if (idx === 0 || idx === 4) continue;
      assert.equal(v2Set.items[idx]!.blobId, v1Set.items[idx]!.blobId, `未替换的第 ${idx + 1} 张必须保留原 blobId`);
      assert.equal(v2Set.items[idx]!.itemId, v1Set.items[idx]!.itemId);
      assert.equal(v2Set.items[idx]!.caption, v1Set.items[idx]!.caption);
    }

    const v2LinkedBlobs = new Set(
      db.prepare("SELECT blob_id FROM revision_blob_links WHERE revision_id = ?").pluck().all(deckV2Id) as string[],
    );
    assert.equal(v2LinkedBlobs.size, 12, "v2 revision_blob_links 必须完整关联全部 12 张新旧卡片 blobId");
    assert.ok(v2LinkedBlobs.has(repBlob0.id));
    assert.ok(v2LinkedBlobs.has(repBlob4.id));
    assert.ok(!v2LinkedBlobs.has(cardBlobs[0]!.id));
    assert.ok(!v2LinkedBlobs.has(cardBlobs[4]!.id));
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("③ code_project expectedMediaKind='image_set'：沙盒批量产出 1080×1440 套图落库、省略 entrypoint 沿用冻结入口及错误像素尺寸拦截", async () => {
  // 静态校验：重复 outputPaths 与封存源码重名拒绝
  const frozenProject: CreativeProjectContent = {
    format: "project",
    runtimeImage: "local-test-host:node",
    entrypoint: { argv: ["node", "render-deck.cjs"] },
    files: [{ relativePath: "render-deck.cjs", blobId: "blob-src", digest: `sha256:${"a".repeat(64)}`, sizeBytes: 128, purpose: "source" }],
    dependencyLocks: [],
    timelineFiles: [],
    sourceRevisions: [],
  };
  assert.throws(
    () =>
      validateCodeProjectExecution(
        {
          assembly: "code_project",
          projectRevision: { artifactId: "art-p", revisionId: "rev-p" },
          expectedMediaKind: "image_set",
          outputPaths: ["cards/01.png", "cards/01.png"],
          format: "png",
          width: 1080,
          height: 1440,
        },
        frozenProject,
        [],
      ),
    (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT",
  );
  assert.throws(
    () =>
      validateCodeProjectExecution(
        {
          assembly: "code_project",
          projectRevision: { artifactId: "art-p", revisionId: "rev-p" },
          expectedMediaKind: "image_set",
          outputPaths: ["render-deck.cjs"],
          format: "png",
          width: 1080,
          height: 1440,
        },
        frozenProject,
        [],
      ),
    (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT",
  );

  // 端到端沙盒渲染闭环
  const directory = await mkdtemp(path.join(tmpdir(), "stage3-code-set-"));
  const host = await LocalCreativeHost.start(path.join(directory, "creative-host"));
  const runner = new CreativeRunner({ socketPath: host.socketPath });
  await mkdir(path.join(directory, "skills"), { recursive: true });
  const fauxModel: ModelEntry = {
    binding: {
      providerId: FAUX_PROVIDER,
      modelId: FAUX_TEXT_MODEL,
      connectionId: "local-fixture",
      configurationRevisionId: "stage3-local",
    },
    name: "Faux",
    kind: "text",
    features: ["chat", "tools"],
    availability: "configured",
    verificationNote: "测试",
    isDefault: true,
  };
  let cmdSeq = 0;
  const nextCmd = () => `s3-cmd-${++cmdSeq}`;
  const runtime: AgentRuntime = await createAgentRuntime({
    dataDir: path.join(directory, "app"),
    skillsRoot: path.join(directory, "skills"),
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [fauxModel],
    defaultModelId: FAUX_TEXT_MODEL,
    catalog: () => ({}),
    creative: { runner },
    media: {
      autoStart: false,
      factory: (db, blobs) => ({
        port: new LocalRenderPort(db, blobs, systemClock, { workRoot: path.join(directory, "media-work") }, runner),
        catalog: () => ({}),
        models: () => [],
      }),
    },
  });

  try {
    const owner = "stage3-owner";
    const conversationId = runtime.service.createConversation(owner, {
      commandId: nextCmd(),
      title: "代码切卡套图测试",
    }).conversation.id;

    const sendTurn = async (steps: ReturnType<typeof fauxAssistantMessage>[]) => {
      runtime.host.faux!.setResponses(steps);
      await runtime.service.sendMessage(owner, conversationId, {
        commandId: nextCmd(),
        text: "执行套图工程",
        target: null,
        skillId: null,
        proposalRef: null,
        mode: "new",
        steerRequestId: null,
      });
      for (let i = 0; i < 300 && runtime.service.snapshot(owner, conversationId).activeRequestId; i++) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal(runtime.service.snapshot(owner, conversationId).activeRequestId, null);
    };

    const driveRun = async (runId: string) => {
      for (let i = 0; i < 60; i++) {
        await runtime.worker!.pollOnce();
        const st = runtime.service.getRun(owner, runId).state;
        if (st === "succeeded" || st === "failed" || st === "cancelled") break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      return runtime.service.getRun(owner, runId);
    };

    // Node 纯标准库脚本产出 3 张指定尺寸 PNG
    const buildDeckScript = (secondWidth: number, secondHeight: number) => `
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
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
fs.writeFileSync("cards/card-01.png", makePng(1080, 1440, 248, 247, 244));
fs.writeFileSync("cards/card-02.png", makePng(${secondWidth}, ${secondHeight}, 30, 32, 36));
fs.writeFileSync("cards/card-03.png", makePng(1080, 1440, 240, 240, 236));
`;

    await sendTurn([
      fauxAssistantMessage([fauxToolCall("start_work", { title: "杂志风长文切图" })]),
      fauxAssistantMessage("作品已创建。"),
    ]);
    const workId = runtime.service.snapshot(owner, conversationId).works[0]!.id;

    // 1) 产出 3 张标准 1080x1440 (3:4) PNG（同时验证省略 entrypoint 参数时沿用冻结工程入口）
    await sendTurn([
      fauxAssistantMessage([fauxToolCall("write", { path: "render-deck.cjs", content: buildDeckScript(1080, 1440) })]),
      fauxAssistantMessage([
        fauxToolCall("publish_project", {
          workId,
          title: "杂志切卡工程 v1",
          files: ["render-deck.cjs"],
          entrypoint: { argv: ["node", "render-deck.cjs"] },
          dependencyLocks: [],
          timelineFiles: [],
          sourceRevisions: [],
        }),
      ]),
      fauxAssistantMessage("切卡工程已封存。"),
    ]);
    const proj1 = runtime.database
      .prepare(
        "SELECT r.artifact_id AS artifactId, r.id AS revisionId FROM artifact_revisions r JOIN artifacts a ON a.id = r.artifact_id WHERE a.kind = 'project' ORDER BY r.rowid DESC LIMIT 1",
      )
      .get() as { artifactId: string; revisionId: string };

    await sendTurn([
      fauxAssistantMessage([
        fauxToolCall("render_project", {
          workId,
          title: "渲染 3 张杂志套图",
          operations: [
            {
              inputs: [],
              parameters: {
                assembly: "code_project",
                projectRevision: proj1,
                expectedMediaKind: "image_set",
                aspectRatio: "3:4",
                outputPaths: ["cards/card-01.png", "cards/card-02.png", "cards/card-03.png"],
                format: "png",
                width: 1080,
                height: 1440,
                captions: ["01 · 封面导读", "02 · 核心论点", null],
              },
              target: {
                group: { mode: "create", key: "card-deck", title: "套图卡片", nextIntent: null },
                item: { mode: "create", key: "deck-main", label: "小红书 3:4 套图", role: "storyboard", required: true },
              },
            },
          ],
        }),
      ]),
      fauxAssistantMessage("套图渲染已提交。"),
    ]);

    const run1Id = (
      runtime.database.prepare("SELECT id FROM production_runs ORDER BY rowid DESC LIMIT 1").get() as { id: string }
    ).id;
    const run1 = await driveRun(run1Id);
    assert.equal(run1.state, "succeeded", `套图渲染应成功，实际 issue=${JSON.stringify(run1.issue)}`);
    assert.equal(run1.outputRevisions.length, 1);

    const outRef = run1.outputRevisions[0]!;
    const outArt = getArtifactRow(runtime.database, owner, outRef.artifactId)!;
    assert.equal(outArt.kind, "image");
    const outRev = runtime.service.readRevision(owner, outRef.artifactId, outRef.revisionId);
    assert.equal(outRev.content.format, "image_set");
    const outSet = outRev.content as ImageSetContent;
    assert.equal(outSet.aspectRatio, "3:4");
    assert.equal(outSet.items.length, 3);
    assert.equal(outSet.items[0]!.caption, "01 · 封面导读");
    assert.equal(outSet.items[1]!.caption, "02 · 核心论点");
    assert.equal(outSet.items[2]!.caption, undefined);

    const uniqueBlobs = new Set(outSet.items.map(it => it.blobId));
    assert.equal(uniqueBlobs.size, 3, "3 张不同颜色卡片应落为 3 个独立 blob");
    for (const item of outSet.items) {
      assert.equal(item.width, 1080);
      assert.equal(item.height, 1440);
      assert.equal(item.mimeType, "image/png");
      const blobRow = runtime.production!.blobs.get(owner, item.blobId);
      const probed = await probeImageFile(runtime.production!.blobs.filePath(blobRow.digest));
      assert.equal(probed.width, 1080);
      assert.equal(probed.height, 1440);
    }

    const linkedCount = (
      runtime.database
        .prepare("SELECT COUNT(*) AS n FROM revision_blob_links WHERE revision_id = ?")
        .get(outRef.revisionId) as { n: number }
    ).n;
    assert.equal(linkedCount, 3, "code_project 发布的套图修订必须在 revision_blob_links 中关联全部 3 张卡片");

    const attId = (
      runtime.database.prepare("SELECT id FROM production_attempts WHERE run_id = ? LIMIT 1").get(run1Id) as { id: string }
    ).id;
    const extras = parseAttemptAdditionalOutputs(attemptOutput(runtime.database, attId)?.detail);
    assert.equal(extras.length, 2, "attempt_outputs.detail.additionalOutputs 应记录第 2、3 张卡片");
    assert.equal(extras[0]!.blobId, outSet.items[1]!.blobId);
    assert.equal(extras[1]!.blobId, outSet.items[2]!.blobId);

    // 2) 第 2 张卡片尺寸不符（800x800 vs 声明 1080x1440）必须严格拦截为 failed
    await sendTurn([
      fauxAssistantMessage([fauxToolCall("write", { path: "render-deck.cjs", content: buildDeckScript(800, 800) })]),
      fauxAssistantMessage([
        fauxToolCall("publish_project", {
          workId,
          title: "杂志切卡工程（错误尺寸）",
          files: ["render-deck.cjs"],
          entrypoint: { argv: ["node", "render-deck.cjs"] },
          dependencyLocks: [],
          timelineFiles: [],
          sourceRevisions: [],
        }),
      ]),
      fauxAssistantMessage("已封存错误尺寸样例。"),
    ]);
    const projBad = runtime.database
      .prepare(
        "SELECT r.artifact_id AS artifactId, r.id AS revisionId FROM artifact_revisions r JOIN artifacts a ON a.id = r.artifact_id WHERE a.kind = 'project' ORDER BY r.rowid DESC LIMIT 1",
      )
      .get() as { artifactId: string; revisionId: string };

    await sendTurn([
      fauxAssistantMessage([
        fauxToolCall("render_project", {
          workId,
          title: "错误尺寸套图拦截验证",
          operations: [
            {
              inputs: [],
              parameters: {
                assembly: "code_project",
                projectRevision: projBad,
                expectedMediaKind: "image_set",
                outputPaths: ["cards/card-01.png", "cards/card-02.png", "cards/card-03.png"],
                format: "png",
                width: 1080,
                height: 1440,
              },
              target: {
                group: { mode: "create", key: "bad-deck", title: "异常套图", nextIntent: null },
                item: { mode: "create", key: "bad-item", label: "异常卡片", role: "storyboard", required: false },
              },
            },
          ],
        }),
      ]),
      fauxAssistantMessage("已提交。"),
    ]);

    const runBadId = (
      runtime.database.prepare("SELECT id FROM production_runs ORDER BY rowid DESC LIMIT 1").get() as { id: string }
    ).id;
    const runBad = await driveRun(runBadId);
    assert.equal(runBad.state, "failed");
    assert.match(runBad.issue?.message ?? "", /800x800/);
    assert.equal(runBad.outputRevisions.length, 0);
  } finally {
    await runtime.close();
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("④ media-retention 留存保护：活跃套图与 code_project 套图的全部卡片 blobId 超期免于被清理，无引用旧草稿正常回收", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "stage3-retention-set-"));
  const runtime = await buildLocalRuntime(dir);
  try {
    const db = runtime.database;
    const blobs = runtime.production!.blobs;
    const owner = "local-owner";
    const oldTime = "2026-01-01T00:00:00.000Z";
    const sweepTime = "2026-03-01T00:00:00.000Z";

    const convId = runtime.service.createConversation(owner, {
      commandId: newAgentId("cmd"),
      title: "套图留存保护测试",
    }).conversation.id;

    // 1) 独立交付的 4 张套图（所有 blob 与修订创建时间均在 60 天前，远超 30 天保留期）
    const deckBlobIds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const f = path.join(dir, `retain-deck-${i}.png`);
      await writeFile(f, buildSolidPng(1080, 1440, [10 + i * 20, 90, 140]));
      const b = await blobs.persistFromFileAsync(owner, convId, f, "image/png", null);
      db.prepare("UPDATE production_blobs SET created_at = ? WHERE id = ?").run(oldTime, b.id);
      deckBlobIds.push(b.id);
    }

    const req = startRunningRequest(db, owner, convId, oldTime);
    const { receipt } = applyDelivery(
      db,
      oldTime,
      { request: req, epoch: 1 },
      {
        items: [
          {
            mode: "create",
            title: "长期保留杂志套图",
            kind: "image",
            content: {
              format: "image_set",
              aspectRatio: "3:4",
              items: deckBlobIds.map((blobId, idx) => ({
                itemId: `retain-${idx + 1}`,
                source: { kind: "blob" as const, blobId },
              })) as [
                { itemId: string; source: { kind: "blob"; blobId: string } },
                ...Array<{ itemId: string; source: { kind: "blob"; blobId: string } }>,
              ],
            },
          },
        ],
      },
      { blobs },
    );
    markRequestTerminal(db, oldTime, req, "completed");
    finalizeRequestMessages(db, oldTime, req, "completed");
    db.prepare("UPDATE artifact_revisions SET created_at = ? WHERE id = ?").run(oldTime, receipt.revisions[0]!.revisionId);

    // 2) 绑定作品但已被其他事项取代的 code_project L1 套图修订（验证 l1RevisionRows 对 projectRevision 非空的 image_set 保护）
    const codeBlobIds: string[] = [];
    for (let i = 0; i < 2; i++) {
      const f = path.join(dir, `code-l1-${i}.png`);
      await writeFile(f, buildSolidPng(1080, 1440, [200, 100 + i * 30, 50]));
      const b = await blobs.persistFromFileAsync(owner, convId, f, "image/png", null);
      db.prepare("UPDATE production_blobs SET created_at = ? WHERE id = ?").run(oldTime, b.id);
      codeBlobIds.push(b.id);
    }
    const workId = newAgentId("work");
    db.prepare("INSERT INTO works(id, owner_id, conversation_id, title, revision, created_at, updated_at) VALUES (?, ?, ?, '测试作品', 1, ?, ?)")
      .run(workId, owner, convId, oldTime, oldTime);
    const codeArtId = newAgentId("art");
    db.prepare(
      `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, '代码切卡历史稿', 'image', ?, NULL, 0, 99, ?, ?)`,
    ).run(codeArtId, convId, owner, workId, oldTime, oldTime);
    const codeArtRow = getArtifactRow(db, owner, codeArtId)!;
    insertRevision(
      db,
      oldTime,
      codeArtRow,
      null,
      {
        title: "代码切卡历史稿",
        kind: "image",
        content: {
          format: "image_set",
          aspectRatio: "3:4",
          items: [
            { itemId: "c1", blobId: codeBlobIds[0]!, mimeType: "image/png", width: 1080, height: 1440 },
            { itemId: "c2", blobId: codeBlobIds[1]!, mimeType: "image/png", width: 1080, height: 1440 },
          ],
        },
      },
      null,
      "production_output",
      {
        workId,
        groupId: "grp-1",
        itemId: "item-1",
        inputSources: [],
        reviewInputs: [],
        purpose: "draft",
        projectRevision: { artifactId: "art-proj-l1", revisionId: "rev-proj-l1" },
      },
    );

    // 3) 无任何引用的超期孤立临时文件（应被正常回收）
    const orphanFile = path.join(dir, "orphan-old.png");
    await writeFile(orphanFile, buildSolidPng(640, 480, [123, 21, 77]));
    const orphanBlob = await blobs.persistFromFileAsync(owner, convId, orphanFile, "image/png", null);
    db.prepare("UPDATE production_blobs SET created_at = ? WHERE id = ?").run(oldTime, orphanBlob.id);

    const retention = new MediaRetention(db, blobs, () => sweepTime, 30);
    const sweepReceipt = retention.sweepUnpinnedDraftBlobs(owner);
    assert.ok(sweepReceipt.freedFiles >= 1, "超期孤立临时文件应被回收");

    const orphanRow = db.prepare("SELECT purged_at FROM production_blobs WHERE id = ?").get(orphanBlob.id) as {
      purged_at: string | null;
    };
    assert.notEqual(orphanRow.purged_at, null, "孤立超期 blob 应已标记 purged_at");

    for (const protectedId of [...deckBlobIds, ...codeBlobIds]) {
      const row = db.prepare("SELECT digest, purged_at FROM production_blobs WHERE id = ?").get(protectedId) as {
        digest: string;
        purged_at: string | null;
      };
      assert.equal(row.purged_at, null, `受保护套图卡片 ${protectedId} 不得被清理`);
      assert.equal(existsSync(blobs.filePath(row.digest)), true, `受保护套图卡片 ${protectedId} 物理文件必须完整存在`);
    }
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("⑤ 工作台审阅与导出：ImageSetPreview 翻页/网格视图、套图 ZIP 直链、单图与套图「国内分发」入口及 magazine-card-deck 技能发现", async (t) => {
  const skillDir = await mkdtemp(path.join(tmpdir(), "stage3-skill-check-"));
  t.after(async () => {
    await rm(skillDir, { recursive: true, force: true });
  });
  const packages = new SkillPackages(path.join(skillDir, "settings"), defaultSkillsRoot);
  await packages.initialize();
  const view = await packages.refresh();
  const deckSkill = view.packages.find(p => p.origin === "builtin" && p.skillIds.includes("magazine-card-deck"));
  assert.ok(deckSkill, "内置 magazine-card-deck 技能应可被发现");
  assert.equal(deckSkill.status, "ready");
  assert.deepEqual(deckSkill.diagnostics, []);

  const clientBase = "../src/client/agent";
  const cardsMod = (await import(`${clientBase}/ProductionCards.js`)) as {
    RevisionBody: ComponentType<{ title?: string; revision: ArtifactRevision; simulated: boolean; hideDirectDownload?: boolean }>;
  };
  const exportsMod = (await import(`${clientBase}/RevisionExports.js`)) as {
    RevisionExports: ComponentType<{ title?: string; revision: ArtifactRevision; hideDirectDownload?: boolean }>;
  };

  const imageSetRevision: ArtifactRevision = {
    artifactId: "art-deck-9",
    revisionId: "rev-deck-9",
    revisionNumber: 2,
    baseRevisionId: "rev-deck-1",
    requestId: "req-9",
    runId: null,
    digest: "sha256:deck9",
    createdAt: "2026-12-29T10:00:00.000Z",
    content: {
      format: "image_set",
      aspectRatio: "3:4",
      items: [
        {
          itemId: "card-1",
          blobId: "blob-c1",
          mimeType: "image/png",
          width: 1080,
          height: 1440,
          caption: "第一页：极简主义排版原则",
        },
        {
          itemId: "card-2",
          blobId: "blob-c2",
          mimeType: "image/png",
          width: 1080,
          height: 1440,
          caption: "第二页：留白与网格呼吸感",
        },
        {
          itemId: "card-3",
          blobId: "blob-c3",
          mimeType: "image/png",
          width: 1080,
          height: 1440,
        },
      ],
    },
  };

  const bodyHtml = renderToStaticMarkup(
    React.createElement(cardsMod.RevisionBody, {
      title: "排版指南套图",
      revision: imageSetRevision,
      simulated: false,
    }),
  );

  assert.match(bodyHtml, /套图 · 共 3 张 · 3:4 · 1080×1440/);
  assert.match(bodyHtml, /单张翻页/);
  assert.match(bodyHtml, /网格总览/);
  assert.match(bodyHtml, /01 \/ 03/);
  assert.match(bodyHtml, /第一页：极简主义排版原则/);
  assert.match(bodyHtml, /打包下载套图 \(\.zip\)/);
  assert.match(bodyHtml, /\/api\/agent\/v1\/artifacts\/art-deck-9\/revisions\/rev-deck-9\/images\.zip/);
  assert.match(bodyHtml, /国内分发/);

  // 单张 image/png 与音频 audio/mpeg 开放「国内分发」，已归档修订不展示「国内分发」
  const singleImageRevision: ArtifactRevision = {
    artifactId: "art-img-1",
    revisionId: "rev-img-1",
    revisionNumber: 1,
    baseRevisionId: null,
    requestId: "req-img",
    runId: null,
    digest: "sha256:img1",
    createdAt: "2026-12-29T10:00:00.000Z",
    content: {
      format: "media",
      blobId: "blob-single-img",
      mimeType: "image/png",
      durationMs: null,
    },
  };
  const singleImageExportsHtml = renderToStaticMarkup(
    React.createElement(exportsMod.RevisionExports, {
      title: "单张海报",
      revision: singleImageRevision,
    }),
  );
  assert.match(singleImageExportsHtml, /下载文件/);
  assert.match(singleImageExportsHtml, /国内分发/);

  const audioRevision: ArtifactRevision = {
    ...singleImageRevision,
    artifactId: "art-aud-1",
    revisionId: "rev-aud-1",
    content: {
      format: "media",
      blobId: "blob-aud-1",
      mimeType: "audio/mpeg",
      durationMs: 12_000,
    },
  };
  const audioExportsHtml = renderToStaticMarkup(
    React.createElement(exportsMod.RevisionExports, {
      title: "配音音频",
      revision: audioRevision,
    }),
  );
  assert.match(audioExportsHtml, /下载文件/);
  assert.match(audioExportsHtml, /国内分发/);

  const archivedRevision: ArtifactRevision = {
    ...singleImageRevision,
    artifactId: "art-img-archived",
    revisionId: "rev-img-archived",
    archivedAt: "2026-04-20T00:00:00.000Z",
  };
  const archivedExportsHtml = renderToStaticMarkup(
    React.createElement(exportsMod.RevisionExports, {
      title: "已归档海报",
      revision: archivedRevision,
    }),
  );
  assert.doesNotMatch(archivedExportsHtml, /国内分发/);
});
