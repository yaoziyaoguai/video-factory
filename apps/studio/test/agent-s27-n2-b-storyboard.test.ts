import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { renderStoryboardContactSheets } from "../src/server/agent/director/storyboard-sheet.js";

test("父子版同窗裁区按真实 VFR 时间标图，保留半开边界并披露截断", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "s27-b-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const videoPath = path.join(dir, "vfr.mp4");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=red:s=320x180:r=20:d=1",
    "-vf", "drawbox=x=160:y=0:w=160:h=180:color=blue:t=fill,select='not(eq(n,4))'",
    "-fps_mode", "vfr", "-c:v", "libx264", videoPath]);
  const base = { videoPath, videoDurationMs: 1000 };
  const sequence = { startMs: 101, endMs: 350, crop: { x: 160, y: 0, width: 160, height: 180 } };
  const read = (revisionId: string) => renderStoryboardContactSheets({ ...base, revisionId, sequence });
  const parent = await read("rev_parent");
  const child = await read("rev_child");
  for (const sheet of [parent, child]) {
    assert.deepEqual(sheet.pages[0]!.coveredShots.map(s => s.sampleTimeMs), [150, 250, 300]);
    assert.match(sheet.summaryText, /C 160:0:160:180/);
  }
  assert.match(parent.summaryText, /V[0-9A-F]{10}=revisionId rev_parent/);
  assert.notDeepEqual(parent.pages[0]!.bytes, child.pages[0]!.bytes);
  const pixel = execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-vf", "format=rgb24,crop=1:1:212:220",
    "-f", "rawvideo", "pipe:1"], { input: child.pages[0]!.bytes });
  assert.ok(pixel[0]! < 30 && pixel[2]! > 220);
  const more = await renderStoryboardContactSheets({ ...base, sequence: { startMs: 0, endMs: 1000 } });
  assert.equal(more.coveredShotCount, 9);
  assert.match(more.summaryText, /下帧 500ms/);
  await assert.rejects(renderStoryboardContactSheets({ ...base, sequence: { startMs: 200, endMs: 250 } }), /无可用帧/);
  await assert.rejects(renderStoryboardContactSheets({ ...base, sequence: { ...sequence, crop: { ...sequence.crop, x: 161 } } }), /裁区/);
});
