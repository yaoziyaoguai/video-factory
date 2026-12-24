import assert from "node:assert/strict";
import { test } from "node:test";
import { collectLipSpeakerSlots } from "../src/server/agent/local-render.js";
import type { MixedConcatSegments } from "../src/shared/agent/generated/contracts.js";

test("口型身份候选只取授权目标原画，保留同槽时间偏移并排除异槽换源", () => {
  const video = { kind: "video", inputSlot: 0, startMs: 0, durationMs: 500, originalGain: 0 } as const;
  const segments: MixedConcatSegments = [
    video,
    { ...video, startMs: 500, pictureSource: { inputSlot: 0, startMs: 250 } },
    { ...video, inputSlot: 1 },
    { ...video, inputSlot: 2, pictureSource: { inputSlot: 3, startMs: 0 } },
    { ...video, inputSlot: 4, originalGain: 1 },
    { kind: "image", inputSlot: 5, durationMs: 500 },
  ];
  const targets = (segmentIndices: number[]) => collectLipSpeakerSlots(segments, { authorized: true, segmentIndices });
  assert.deepEqual(targets([0]), new Set([0]));
  assert.deepEqual(targets([1]), new Set([0]));
  assert.deepEqual(targets([0, 1]), new Set([0]));
  assert.deepEqual(targets([3, 4, 5]), new Set());
  assert.deepEqual(targets([]), new Set());
  assert.deepEqual(collectLipSpeakerSlots(segments, { authorized: true }), new Set([0, 1]));
  assert.deepEqual(collectLipSpeakerSlots(segments, { authorized: false }), new Set());
});
