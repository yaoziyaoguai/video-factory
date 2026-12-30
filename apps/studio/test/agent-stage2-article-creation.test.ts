import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import React, { type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildArticleDocx,
  renderCleanArticleMarkdown,
  renderWechatInlineHtml,
  sniffImageDimensions,
} from "../src/server/agent/article-export.js";
import {
  applyDelivery,
  getArtifactRow,
  getRevisionRow,
  insertRevision,
  rowToArtifactRevision,
} from "../src/server/agent/artifact-store.js";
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
import { AgentError } from "../src/server/agent/errors.js";
import { MediaRetention } from "../src/server/agent/media-retention.js";
import { defaultSkillsRoot } from "../src/server/agent/offline.js";
import { buildAgentTools, BusinessTools } from "../src/server/agent/pi-tools.js";
import { SkillPackages } from "../src/server/agent/skill-packages.js";
import { newAgentId } from "../src/server/agent/util.js";
import { validatorFor } from "../src/server/agent/validate.js";
import type {
  ArtifactRevision,
  MarkdownContent,
  RevisionRef,
  ToolDelivery,
} from "../src/shared/agent/generated/contracts.js";
import { projectFileMime, projectMimeForExtension } from "../src/shared/agent/project-files.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";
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

test("① article-export.ts：PNG/JPEG/WEBP 宽高嗅探、微信内联 HTML 外链剥离、OpenXML .docx ZIP CRC32/XML/EMU 等比缩放与干净 Markdown 导出", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "stage2-export-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // 1) PNG / JPEG / WEBP (VP8 / VP8L / VP8X) 宽高嗅探
  const pngBytes = buildSolidPng(1600, 900, [34, 68, 136]);
  const jpgPath = path.join(dir, "card.jpg");
  await runExec("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=#883322:s=1080x1440:d=0.1",
    "-frames:v", "1", jpgPath,
  ]);
  const { readFile } = await import("node:fs/promises");
  const jpgBytes = await readFile(jpgPath);

  const vp8 = Buffer.alloc(30);
  vp8.write("RIFF", 0, "ascii");
  vp8.writeUInt32LE(22, 4);
  vp8.write("WEBP", 8, "ascii");
  vp8.write("VP8 ", 12, "ascii");
  vp8.writeUInt32LE(10, 16);
  vp8[23] = 0x9d;
  vp8[24] = 0x01;
  vp8[25] = 0x2a;
  vp8.writeUInt16LE(800, 26);
  vp8.writeUInt16LE(600, 28);

  const vp8l = Buffer.alloc(25);
  vp8l.write("RIFF", 0, "ascii");
  vp8l.writeUInt32LE(17, 4);
  vp8l.write("WEBP", 8, "ascii");
  vp8l.write("VP8L", 12, "ascii");
  vp8l.writeUInt32LE(5, 16);
  vp8l[20] = 0x2f;
  vp8l.writeUInt32LE(((640 - 1) & 0x3fff) | (((480 - 1) & 0x3fff) << 14), 21);

  const vp8x = Buffer.alloc(30);
  vp8x.write("RIFF", 0, "ascii");
  vp8x.writeUInt32LE(22, 4);
  vp8x.write("WEBP", 8, "ascii");
  vp8x.write("VP8X", 12, "ascii");
  vp8x.writeUInt32LE(10, 16);
  vp8x.writeUIntLE(1920 - 1, 24, 3);
  vp8x.writeUIntLE(1080 - 1, 27, 3);

  assert.deepEqual(sniffImageDimensions(pngBytes), { width: 1600, height: 900 });
  assert.deepEqual(sniffImageDimensions(jpgBytes), { width: 1080, height: 1440 });
  assert.deepEqual(sniffImageDimensions(vp8), { width: 800, height: 600 });
  assert.deepEqual(sniffImageDimensions(vp8l), { width: 640, height: 480 });
  assert.deepEqual(sniffImageDimensions(vp8x), { width: 1920, height: 1080 });
  assert.equal(sniffImageDimensions(Buffer.from("corrupted")), null);

  // 工程文件扩展名 MIME 映射补充核验
  assert.equal(projectFileMime("report/article.docx"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  assert.equal(projectFileMime("report/whitepaper.pdf"), "application/pdf");
  assert.equal(projectMimeForExtension(".lrc"), "text/plain; charset=utf-8");

  // 2) 微信公众号内联白名单 HTML 与非微信外链剥离
  const markdown = [
    "# 多模态内容创作架构指南",
    "",
    "开篇导读：支持 **核心结论加粗**、*术语斜体*、~~废弃方案~~、行内 `frame_v2`、非法控制符\u0007，外链 [开源代码库](https://github.com/example/frame) 以及公众号内链 [历史文章](https://mp.weixin.qq.com/s/history_01)。",
    "",
    "![架构全景图](frame-media://fig_arch)",
    "",
    "> 个人创作者不需要静默群发，高确定性的预填与草稿直推才是破局关键。",
    "",
    "| 平台 | 推荐格式 | 通道模式 |",
    "| :--- | :---: | ---: |",
    "| 微信公众号 | 内联 HTML | 官方 API |",
    "| 知乎专栏 | OpenXML \\| .docx | 扩展预填 |",
    "",
    "- 零外部 npm 依赖",
    "  - 毫秒级确定性构建",
    "",
    "1. 会话内生成配图",
    "2. 绑定 embeddedMedia 交付",
    "",
    "```ts",
    "const sample = \"frame-media://ignore_in_code\";",
    "```",
    "",
    "---",
  ].join("\n");

  const sections = [
    {
      id: "sec_cards",
      title: "第二部分：竖版杂志卡片插图",
      text: "文内穿插 3:4 卡片：\n\n![卡片示意图](frame-media://fig_card)",
    },
  ];

  const wechat = renderWechatInlineHtml({
    title: "多模态内容创作架构指南",
    markdown,
    sections,
    imagesBySlot: new Map([
      ["fig_arch", { url: "https://mmbiz.qpic.cn/mmbiz_png/arch/0?wx_fmt=png", caption: "图 1：16:9 系统全景图" }],
      ["fig_card", { url: "https://mmbiz.qpic.cn/mmbiz_jpg/card/0?wx_fmt=jpeg", caption: "图 2：3:4 竖版卡片" }],
    ]),
  });

  assert.deepEqual(wechat.referencedSlots, ["fig_arch", "fig_card"]);
  assert.equal(wechat.strippedLinkCount, 1);
  assert.ok(!wechat.html.includes("https://github.com/example/frame"));
  assert.ok(wechat.html.includes("开源代码库"));
  assert.ok(wechat.html.includes("https://mp.weixin.qq.com/s/history_01"));
  assert.ok(!/<(script|style|iframe)\b/i.test(wechat.html));
  assert.ok(!wechat.html.includes("\u0007"));
  assert.ok(wechat.charCount > 100 && wechat.charCount < 20_000);
  assert.equal(wechat.byteLength, Buffer.byteLength(wechat.html, "utf8"));

  // 未绑定的 frame-media:// 槽位绝不静默输出残缺 HTML
  assert.throws(
    () =>
      renderWechatInlineHtml({
        title: "缺失图片测试",
        markdown: "![丢失图](frame-media://missing_slot)",
        imagesBySlot: new Map(),
      }),
    /missing_slot/,
  );

  // 3) OpenXML .docx 构建与 ZIP CRC32 / XML 命名空间 / 关系表 / EMU 等比尺寸校验
  const docxBuf = buildArticleDocx({
    title: "多模态内容创作架构指南",
    author: "Frame 工作室",
    summary: "深度图文一键导出标准 OpenXML 文档。",
    markdown,
    sections: [
      ...sections,
      { id: "sec_webp", title: "第三部分：WEBP 插图", text: "![WEBP 图](frame-media://fig_webp)" },
    ],
    imagesBySlot: new Map([
      ["fig_arch", { bytes: pngBytes, mimeType: "image/png", caption: "图 1：16:9 系统全景图" }],
      ["fig_card", { bytes: jpgBytes, mimeType: "image/jpeg", caption: "图 2：3:4 竖版卡片" }],
      ["fig_webp", { bytes: vp8, mimeType: "image/webp", caption: "图 3：WEBP 图" }],
    ]),
  });
  const docxPath = path.join(dir, "output.docx");
  await writeFile(docxPath, docxBuf);

  await runExec("python3", [
    "-c",
    `
import sys, zipfile, xml.etree.ElementTree as ET
with zipfile.ZipFile(sys.argv[1], "r") as zf:
    assert zf.testzip() is None
    names = set(zf.namelist())
    for req in ["[Content_Types].xml", "_rels/.rels", "word/document.xml", "word/_rels/document.xml.rels", "word/styles.xml", "word/media/image1.png", "word/media/image2.jpeg", "word/media/image3.webp"]:
        assert req in names, f"missing {req}"
    for n in names:
        if n.endswith(".xml") or n.endswith(".rels"):
            ET.fromstring(zf.read(n))
    rels = ET.fromstring(zf.read("word/_rels/document.xml.rels"))
    rel_targets = {el.attrib["Id"]: el.attrib["Target"] for el in rels}
    assert rel_targets["rIdImg1"] == "media/image1.png"
    assert rel_targets["rIdImg2"] == "media/image2.jpeg"
    assert rel_targets["rIdImg3"] == "media/image3.webp"
    doc = ET.fromstring(zf.read("word/document.xml"))
    ns = {"wp": "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"}
    extents = [(int(e.attrib["cx"]), int(e.attrib["cy"])) for e in doc.findall(".//wp:extent", ns)]
    assert len(extents) == 3
    for cx, cy in extents:
        assert 0 < cx <= 5303520 and 0 < cy <= 7132320
    assert abs((extents[0][0] / extents[0][1]) - (1600 / 900)) < 0.002
    assert abs((extents[1][0] / extents[1][1]) - (1080 / 1440)) < 0.002
`,
    docxPath,
  ]);

  // 4) 干净 Markdown 导出（保留代码围栏内的伪 frame-media:// 字符串，替换正文插图为引用图注）
  const cleanMd = renderCleanArticleMarkdown({
    title: "多模态内容创作架构指南",
    markdown,
    sections,
    includeTitleHeading: true,
    imagesBySlot: new Map([
      ["fig_arch", { caption: "图 1：16:9 系统全景图" }],
      ["fig_card", { caption: "图 2：3:4 竖版卡片" }],
    ]),
  });
  assert.match(cleanMd, /> \[配图：图 1：16:9 系统全景图\]/);
  assert.match(cleanMd, /> \[配图：图 2：3:4 竖版卡片\]/);
  assert.ok(cleanMd.includes('const sample = "frame-media://ignore_in_code";'));
  assert.equal((cleanMd.match(/^# 多模态内容创作架构指南$/gm) ?? []).length, 1);
});

test("② artifact-store & pi-tools：embeddedMedia 多图绑定、自动宽高嗅探、revision_blob_links 复合主键落库与跨账号/重复 slotKey/非图片拦截", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "stage2-store-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const now = "2026-12-29T09:00:00.000Z";
  const ownerA = "local-owner";
  const ownerB = "other-owner";

  const convA = runtime.service.createConversation(ownerA, { commandId: "cmd-conv-a", title: "长文会话 A" }).conversation.id;
  const convB = runtime.service.createConversation(ownerB, { commandId: "cmd-conv-b", title: "他人会话 B" }).conversation.id;
  const { workId } = seedConfirmedWork(db, now, { ownerId: ownerA, conversationId: convA });

  const seedAsset = async (
    ownerId: string,
    conversationId: string,
    id: string,
    bytes: Buffer,
    mimeType: "image/png" | "image/jpeg" | "audio/wav",
  ): Promise<RevisionRef & { blobId: string }> => {
    const tmpFile = path.join(dir, `${id}.bin`);
    await writeFile(tmpFile, bytes);
    const blob = await blobs.persistFromFileAsync(ownerId, conversationId, tmpFile, mimeType, mimeType === "audio/wav" ? 1000 : null);
    const kind = mimeType.startsWith("image/") ? "image" : "audio";
    db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,0,?,?,?)",
    ).run(id, conversationId, ownerId, id, kind, nextSeq(db, "artifacts", conversationId), now, now);
    const rev = insertRevision(
      db,
      now,
      getArtifactRow(db, ownerId, id)!,
      null,
      { title: id, kind, content: { format: "media", mimeType, blobId: blob.id, durationMs: mimeType === "audio/wav" ? 1000 : null } },
      null,
      "user_upload",
    );
    return { artifactId: id, revisionId: rev.id, blobId: blob.id };
  };

  const img1 = await seedAsset(ownerA, convA, "art_img_1", buildSolidPng(1600, 900, [20, 40, 80]), "image/png");
  const jpgFile = path.join(dir, "img2.jpg");
  await runExec("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=#336655:s=1080x1440:d=0.1", "-frames:v", "1", jpgFile]);
  const { readFile } = await import("node:fs/promises");
  const img2 = await seedAsset(ownerA, convA, "art_img_2", await readFile(jpgFile), "image/jpeg");
  const img3 = await seedAsset(ownerA, convA, "art_img_3", buildSolidPng(1200, 1200, [90, 60, 30]), "image/png");
  const audioAsset = await seedAsset(ownerA, convA, "art_audio_1", Buffer.alloc(128, 1), "audio/wav");
  const foreignImg = await seedAsset(ownerB, convB, "art_foreign_img", buildSolidPng(800, 600, [99, 11, 22]), "image/png");

  const runDeliveryInNewRequest = (delivery: ToolDelivery) => {
    const requestId = newAgentId("req");
    const messageId = newAgentId("msg");
    insertMessage(db, now, {
      id: messageId,
      conversationId: convA,
      ownerId: ownerA,
      requestId,
      role: "user",
      kind: "chat",
      state: "running",
      text: "请交付图文深度长文",
      target: null,
      createdSeq: nextSeq(db, "messages", convA),
      references: emptyReferences(),
    });
    insertQueuedRequest(db, now, {
      id: requestId,
      conversationId: convA,
      ownerId: ownerA,
      commandId: requestId,
      text: "请交付图文深度长文",
      target: null,
      skillId: null,
      modelId: null,
      queueSeq: nextQueueSeq(db, convA),
      messageId,
    });
    db.prepare("UPDATE requests SET state='running', execution_epoch=1 WHERE id=?").run(requestId);
    const reqRow = getRequestRow(db, ownerA, requestId)!;
    const out = applyDelivery(db, now, { request: reqRow, epoch: 1 }, delivery, { blobs });
    markRequestTerminal(db, now, reqRow, "completed");
    finalizeRequestMessages(db, now, reqRow, "completed");
    return out;
  };

  // 1) 验证 deliver_artifacts.prepareArguments 自动补齐同会话图片 blobId/mimeType 并通过 ToolDelivery 契约校验
  const bizTools = new BusinessTools(db, () => now, () => ({}), undefined, blobs, undefined, runtime.production);
  const holder = {
    current: {
      actorId: ownerA,
      conversationId: convA,
      requestId: "req_prep",
      executionEpoch: 1,
      actionSourceMessageId: "msg_prep",
      target: null,
    },
  };
  const deliverTool = buildAgentTools(holder, bizTools).find(d => d.name === "deliver_artifacts")!;
  const rawMinimalDelivery = {
    items: [
      {
        mode: "create",
        title: "深度图文主稿",
        kind: "script",
        content: {
          format: "markdown",
          text: "## 第一章\n\n![全景架构](frame-media://fig_1)\n\n## 第二章\n\n![竖版卡片](frame-media://fig_2)",
          embeddedMedia: [
            { slotKey: "fig_1", artifactId: img1.artifactId, revisionId: img1.revisionId, caption: "图 1：全景架构" },
            { slotKey: "fig_2", artifactId: img2.artifactId, revisionId: img2.revisionId, caption: "图 2：竖版卡片" },
          ],
        },
      },
    ],
    reviewGroups: [
      {
        workId,
        group: { mode: "create", key: "article_group", title: "图文主稿审阅", nextIntent: null },
        items: [
          {
            item: { mode: "create", key: "article_main", label: "深度长文", role: "content", required: true },
            itemIndex: 0,
            inputSources: [],
            reviewInputs: [],
            purpose: "production",
          },
        ],
      },
    ],
  };
  const preparedDelivery = deliverTool.prepareArguments!(rawMinimalDelivery) as ToolDelivery;
  assert.equal(validatorFor("ToolDelivery")(preparedDelivery).ok, true, "prepareArguments 补齐后应通过 ToolDelivery Schema");

  // 2) 落库核验：自动嗅探补齐真实宽高 (1600×900, 1080×1440) + revision_blob_links 写入 2 条记录（v50 复合主键）
  const created = runDeliveryInNewRequest(preparedDelivery);
  const articleRef = created.receipt.revisions[0]!;
  const revRow1 = getRevisionRow(db, articleRef.artifactId, articleRef.revisionId)!;
  const rev1 = rowToArtifactRevision(revRow1);
  assert.equal(rev1.content.format, "markdown");
  assert.equal(rev1.content.embeddedMedia?.length, 2);
  assert.equal(rev1.content.embeddedMedia?.[0]?.width, 1600);
  assert.equal(rev1.content.embeddedMedia?.[0]?.height, 900);
  assert.equal(rev1.content.embeddedMedia?.[0]?.mimeType, "image/png");
  assert.equal(rev1.content.embeddedMedia?.[1]?.width, 1080);
  assert.equal(rev1.content.embeddedMedia?.[1]?.height, 1440);
  assert.equal(rev1.content.embeddedMedia?.[1]?.mimeType, "image/jpeg");

  const links1 = db
    .prepare("SELECT blob_id FROM revision_blob_links WHERE revision_id = ? ORDER BY blob_id")
    .all(articleRef.revisionId) as Array<{ blob_id: string }>;
  assert.deepEqual(
    links1.map(r => r.blob_id).sort(),
    [img1.blobId, img2.blobId].sort(),
    "单篇 Markdown 修订应在 revision_blob_links 关联全部 2 张内嵌图片 blob",
  );

  // 3) 修订（mode: "revise"）追加第 3 张图片：revision_blob_links 关联 3 条记录
  const revised = runDeliveryInNewRequest({
    items: [
      {
        mode: "revise",
        artifactId: articleRef.artifactId,
        baseRevisionId: articleRef.revisionId,
        title: "深度图文主稿（增补配图版）",
        kind: "script",
        content: {
          format: "markdown",
          text: `${rev1.content.text}\n\n![方图补充](frame-media://fig_3)`,
          embeddedMedia: [
            ...rev1.content.embeddedMedia!,
            {
              slotKey: "fig_3",
              artifactId: img3.artifactId,
              revisionId: img3.revisionId,
              blobId: img3.blobId,
              mimeType: "image/png",
              caption: "图 3：方图补充",
            },
          ],
        },
      },
    ],
  });
  const rev2Id = revised.receipt.revisions[0]!.revisionId;
  const links2 = db
    .prepare("SELECT blob_id FROM revision_blob_links WHERE revision_id = ?")
    .all(rev2Id) as Array<{ blob_id: string }>;
  assert.equal(links2.length, 3);

  // 4) 红队安全反例：重复 slotKey、跨用户图片、伪造错配他人 blobId、绑定音频非图片均严格拒绝
  assert.throws(
    () =>
      runDeliveryInNewRequest({
        items: [
          {
            mode: "create",
            title: "重复槽位",
            kind: "script",
            content: {
              format: "markdown",
              text: "重复测试",
              embeddedMedia: [
                { slotKey: "dup", artifactId: img1.artifactId, revisionId: img1.revisionId, blobId: img1.blobId, mimeType: "image/png" },
                { slotKey: "dup", artifactId: img2.artifactId, revisionId: img2.revisionId, blobId: img2.blobId, mimeType: "image/jpeg" },
              ],
            },
          },
        ],
      }),
    (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT",
  );

  assert.throws(
    () =>
      runDeliveryInNewRequest({
        items: [
          {
            mode: "create",
            title: "跨用户越权引用",
            kind: "script",
            content: {
              format: "markdown",
              text: "越权测试",
              embeddedMedia: [
                {
                  slotKey: "stolen",
                  artifactId: foreignImg.artifactId,
                  revisionId: foreignImg.revisionId,
                  blobId: foreignImg.blobId,
                  mimeType: "image/png",
                },
              ],
            },
          },
        ],
      }),
    (err: unknown) => err instanceof AgentError && err.code === "TARGET_SCOPE_MISMATCH",
  );

  assert.throws(
    () =>
      runDeliveryInNewRequest({
        items: [
          {
            mode: "create",
            title: "自身修订偷绑他人 blobId",
            kind: "script",
            content: {
              format: "markdown",
              text: "偷换 blobId 测试",
              embeddedMedia: [
                {
                  slotKey: "spoof_blob",
                  artifactId: img1.artifactId,
                  revisionId: img1.revisionId,
                  blobId: foreignImg.blobId,
                  mimeType: "image/png",
                },
              ],
            },
          },
        ],
      }),
    (err: unknown) => err instanceof AgentError && err.code === "TARGET_SCOPE_MISMATCH",
  );

  assert.throws(
    () =>
      runDeliveryInNewRequest({
        items: [
          {
            mode: "create",
            title: "绑定非图片媒体",
            kind: "script",
            content: {
              format: "markdown",
              text: "音频误绑测试",
              embeddedMedia: [
                {
                  slotKey: "bad_audio",
                  artifactId: audioAsset.artifactId,
                  revisionId: audioAsset.revisionId,
                  blobId: audioAsset.blobId,
                  mimeType: "image/png",
                },
              ],
            },
          },
        ],
      }),
    (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT",
  );
});

test("③ media-retention：script 主稿（含独立无 workId 主稿）绑定的 embeddedMedia 图片受留存保护不被超龄草稿清理误删", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "stage2-retention-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const ownerId = "local-owner";
  const oldTime = "2026-01-01T00:00:00.000Z";
  const nowTime = "2026-12-29T10:00:00.000Z";
  const convId = runtime.service.createConversation(ownerId, { commandId: "cmd-ret-conv", title: "留存保护会话" }).conversation.id;

  // 造两张早于 30 天保留窗口的非 L1 图片 blob（不同色彩 -> 不同 digest）：一张被当前独立 script 主稿 embeddedMedia 引用，一张无引用孤儿
  const pinnedFile = path.join(dir, "pinned.png");
  const orphanFile = path.join(dir, "orphan.png");
  await writeFile(pinnedFile, buildSolidPng(320, 240, [10, 120, 200]));
  await writeFile(orphanFile, buildSolidPng(320, 240, [200, 50, 30]));
  const pinnedBlob = await blobs.persistFromFileAsync(ownerId, convId, pinnedFile, "image/png", null);
  const orphanBlob = await blobs.persistFromFileAsync(ownerId, convId, orphanFile, "image/png", null);
  db.prepare("UPDATE production_blobs SET created_at = ? WHERE id IN (?, ?)").run(oldTime, pinnedBlob.id, orphanBlob.id);

  // 登记 pinned 图片修订（origin_kind = 'delivered' 非 user_upload L1，并让该图片自身也处于超龄状态，纯粹检验 script embeddedMedia 的 pin 传导！）
  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES('art_old_img',?,?, '旧插图','image','work_dummy',0,1,?,?)",
  ).run(convId, ownerId, oldTime, oldTime);
  const oldImgRev = insertRevision(
    db,
    oldTime,
    getArtifactRow(db, ownerId, "art_old_img")!,
    null,
    { title: "旧插图", kind: "image", content: { format: "media", mimeType: "image/png", blobId: pinnedBlob.id, durationMs: null } },
    null,
    "delivered",
  );

  // 登记当前活跃独立长文主稿（work_id IS NULL，created_at 亦早于 cutoff，模拟一个月前写好的独立长文头版）引用该插图
  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES('art_standalone_article',?,?, '独立深度长文','script',NULL,0,2,?,?)",
  ).run(convId, ownerId, oldTime, oldTime);
  insertRevision(
    db,
    oldTime,
    getArtifactRow(db, ownerId, "art_standalone_article")!,
    null,
    {
      title: "独立深度长文",
      kind: "script",
      content: {
        format: "markdown",
        text: "正文引用旧插图：\n\n![核心配图](frame-media://hero)",
        embeddedMedia: [
          {
            slotKey: "hero",
            artifactId: "art_old_img",
            revisionId: oldImgRev.id,
            blobId: pinnedBlob.id,
            mimeType: "image/png",
            caption: "核心配图",
          },
        ],
      },
    },
    null,
    "delivered",
  );

  const retention = new MediaRetention(db, blobs, () => nowTime, 30);
  const sweep = retention.sweepUnpinnedDraftBlobs(ownerId);
  assert.equal(sweep.freedFiles, 1, "仅孤儿超龄图片应被清理");

  const pinnedState = db.prepare("SELECT purged_at FROM production_blobs WHERE id = ?").get(pinnedBlob.id) as { purged_at: string | null };
  const orphanState = db.prepare("SELECT purged_at FROM production_blobs WHERE id = ?").get(orphanBlob.id) as { purged_at: string | null };
  assert.equal(pinnedState.purged_at, null, "被 script.embeddedMedia 引用的图片 blob 绝不可被误清理");
  assert.notEqual(orphanState.purged_at, null, "未引用的超龄孤儿图片应正常回收");
});

test("④ markdown.tsx & RevisionExports.tsx：frame-media:// 安全同源渲染、恶意/未知协议剥离与长文导出/国内分发栏", async (t) => {
  // 通过动态路径加载客户端 TSX 组件，既在 node:test 真实执行 SSR 断言，又避免 tsconfig.server.json 跨拉 DOM JSX 编译单元
  const clientBase = "../src/client/agent";
  const { MarkdownBody, hasReadableMarkdownText } = (await import(`${clientBase}/markdown.js`)) as {
    MarkdownBody: ComponentType<{ content: MarkdownContent }>;
    hasReadableMarkdownText: (text: string) => boolean;
  };
  const { RevisionExports } = (await import(`${clientBase}/RevisionExports.js`)) as {
    RevisionExports: ComponentType<{ title?: string; revision: ArtifactRevision; hideDirectDownload?: boolean }>;
  };
  const { RevisionBody } = (await import(`${clientBase}/ProductionCards.js`)) as {
    RevisionBody: ComponentType<{ title?: string; revision: ArtifactRevision; simulated: boolean }>;
  };

  const markdownContent: MarkdownContent = {
    format: "markdown",
    text: [
      "## 架构章节",
      "",
      "![系统架构图](frame-media://fig_arch)",
      "",
      "未知槽位：![未绑定槽位说明](frame-media://unknown_slot)",
      "",
      "恶意图片：![危险图片](javascript:alert(1)) 与恶意链接 [点此](javascript:evil())",
      "",
      "<script>window.hacked=1</script>",
    ].join("\n"),
    sections: [
      {
        id: "sec_1",
        title: "子章节",
        text: "![章节插图](frame-media://fig_sec)",
      },
    ],
    embeddedMedia: [
      {
        slotKey: "fig_arch",
        artifactId: "art_1",
        revisionId: "rev_1",
        blobId: "blob_arch_01",
        mimeType: "image/png",
        width: 1600,
        height: 900,
        caption: "图 1：系统架构详图",
      },
      {
        slotKey: "fig_sec",
        artifactId: "art_2",
        revisionId: "rev_2",
        blobId: "blob_sec_02",
        mimeType: "image/jpeg",
        width: 1080,
        height: 1440,
        caption: null,
      },
    ],
  };

  const bodyHtml = renderToStaticMarkup(React.createElement(MarkdownBody, { content: markdownContent }));
  assert.ok(bodyHtml.includes('src="/api/agent/v1/blobs/blob_arch_01/content"'), "命中 embeddedMedia 应渲染同源 blob 图片流");
  assert.ok(bodyHtml.includes('src="/api/agent/v1/blobs/blob_sec_02/content"'), "sections 分段内同样应命中渲染 embeddedMedia");
  assert.ok(bodyHtml.includes("图 1：系统架构详图"), "带 caption 时应展示图注");
  assert.ok(!bodyHtml.includes("unknown_slot"), "未命中 frame-media:// 不得暴露原始协议地址");
  assert.ok(bodyHtml.includes("未绑定槽位说明"), "未命中 frame-media:// 应退化为纯文本 alt");
  assert.ok(!bodyHtml.includes("javascript:"), "javascript: 伪协议必须 100% 剥离");
  assert.ok(!bodyHtml.includes("<script>"), "原始 HTML <script> 必须被转义为纯文本节点");

  // hasReadableMarkdownText 既有语义零回归
  assert.equal(hasReadableMarkdownText("这是一段可读正文。"), true);
  assert.equal(hasReadableMarkdownText("---"), false);
  assert.equal(hasReadableMarkdownText("![](https://example.com/only-img.png)"), false);

  // RevisionExports & RevisionBody 对 markdown 修订提供三格式下载与「国内分发」按钮（已归档修订隐藏分发）
  const activeArticleRev: ArtifactRevision = {
    artifactId: "art_doc_1",
    revisionId: "rev_doc_1",
    revisionNumber: 1,
    baseRevisionId: null,
    requestId: "req_1",
    runId: null,
    digest: "e".repeat(64),
    content: markdownContent,
    createdAt: "2026-12-29T10:00:00.000Z",
  };
  const exportsHtml = renderToStaticMarkup(React.createElement(RevisionExports, { title: "架构指南", revision: activeArticleRev }));
  assert.ok(exportsHtml.includes("国内分发"));
  assert.ok(exportsHtml.includes('/api/agent/v1/artifacts/art_doc_1/revisions/rev_doc_1/document?format=docx'));
  assert.ok(exportsHtml.includes("下载 Word (.docx)"));
  assert.ok(exportsHtml.includes('/api/agent/v1/artifacts/art_doc_1/revisions/rev_doc_1/document?format=wechat_html'));
  assert.ok(exportsHtml.includes("下载公众号 HTML"));
  assert.ok(exportsHtml.includes('/api/agent/v1/artifacts/art_doc_1/revisions/rev_doc_1/document?format=md'));
  assert.ok(exportsHtml.includes("下载 Markdown (.md)"));

  const revBodyHtml = renderToStaticMarkup(
    React.createElement(RevisionBody, { title: "架构指南", revision: activeArticleRev, simulated: false }),
  );
  assert.ok(revBodyHtml.includes("国内分发") && revBodyHtml.includes("下载 Word (.docx)"), "RevisionBody 查看文稿时应挂载导出与国内分发栏");

  const archivedExportsHtml = renderToStaticMarkup(
    React.createElement(RevisionExports, {
      title: "已归档文稿",
      revision: { ...activeArticleRev, archivedAt: "2026-12-29T11:00:00.000Z" },
    }),
  );
  assert.ok(!archivedExportsHtml.includes("国内分发"), "已归档文稿不应展示国内分发按钮");

  // 内置技能 illustrated-article 加载复核
  const skillDir = await mkdtemp(path.join(tmpdir(), "stage2-skill-check-"));
  t.after(async () => {
    await rm(skillDir, { recursive: true, force: true });
  });
  const packages = new SkillPackages(path.join(skillDir, "settings"), defaultSkillsRoot);
  await packages.initialize();
  const view = await packages.refresh();
  const pkg = view.packages.find(p => p.origin === "builtin" && p.skillIds.includes("illustrated-article"));
  assert.equal(pkg?.status, "ready");
  assert.deepEqual(pkg?.diagnostics, []);
});
