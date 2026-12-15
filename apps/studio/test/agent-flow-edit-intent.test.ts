import assert from "node:assert/strict";
import { test } from "node:test";
import { hasExplicitFlowEditInstruction } from "../src/server/agent/flow-edit-intent.js";

test("放行自然中文明确剪辑、合并、拼接、裁切与重剪指令", () => {
  const allowed = [
    "剪",
    "剪吧",
    "合并",
    "拼起来",
    "开始剪辑",
    "帮我自动剪好",
    "帮我自动剪成5秒。",
    "帮我自动剪辑这两条原片，挑出高光",
    "帮我剪个20秒短片",
    "把这两段视频合并成一个20秒的短片",
    "就按你说的合并吧",
    "请按原目标合并成20秒",
    "按原目标合并成20秒，保留原声",
    "第一段保留15秒再接第二段前5秒",
    "第一段保留15秒，接第二段开头5秒",
    "第一段保留 12 秒，接第二段开头 8 秒，保留原声",
    "保留第一段15秒，再接第二段前5秒",
    "第1镜取15秒，第2镜取前5秒",
    "只用已有原片重剪",
    "只用已有原片合并成20秒，不要重新生成",
    "别重新生成，直接把两条原片拼起来",
    "剪掉片头3秒，保留原声",
    "把开头3秒剪掉，保留原声",
    "把这两条原片拼成20秒",
    "原片1和原片2合并成20秒",
    "只保留第一段前10秒",
    "把两条原片合并，不要加配乐",
    "把片头3秒去掉，不要剪掉原声",
    "合并成20秒，不要改原声",
    "原片看完了，合并成20秒吧",
  ];
  for (const text of allowed) {
    assert.equal(hasExplicitFlowEditInstruction(text), true, `expected true for: ${text}`);
  }
});

test("放行简单英文明确剪辑、合并与分段保留指令", () => {
  const allowed = [
    "merge",
    "Merge the two clips",
    "Please merge them into 20s",
    "Trim the first 3 seconds and keep original audio",
    "Cut to 20s using the existing clips, don't regenerate",
    "Stitch clip 1 and clip 2 together",
    "Splice both clips into 20s, no music",
    "Re-edit the existing clips",
    "Use the existing clips to combine into 20s",
    "Clip 1 looks good. Keep 15s of clip 1 and the first 5s of clip 2.",
  ];
  for (const text of allowed) {
    assert.equal(hasExplicitFlowEditInstruction(text), true, `expected true for: ${text}`);
  }
});

test("拒绝仅问进度、仅预览、否定与延后条件请求", () => {
  const blocked = [
    "",
    "   ",
    "看看进度",
    "看看进度，先别剪",
    "查看进度，合并好了没",
    "剪辑好了没有",
    "合并成功了没",
    "合并成20秒要多久",
    "合并这两条先不要做",
    "原片好了吗？",
    "先看看",
    "先看看原片",
    "仅预览",
    "先预览一下",
    "别剪",
    "先别剪",
    "先别自动剪",
    "不要自动剪辑这两条原片",
    "还不要合并",
    "暂时不合并",
    "先不拼起来",
    "不要把这两条合并",
    "我没让你把两段合并",
    "我没说让你把两个视频合并",
    "我没有说要把它们合并",
    "原片保留就好",
    "等我说剪再剪",
    "等我说合并再动手",
    "自动剪辑之前先等我确认",
    "等我看完原片再决定要不要合并",
    "稍后再合并",
    "回头再剪",
    "如果第一镜满意就合并成20秒",
    "要是效果不好再重剪",
    "先生成两条15秒原片，之后再合并",
    "重新生成后再合并",
  ];
  for (const text of blocked) {
    assert.equal(hasExplicitFlowEditInstruction(text), false, `expected false for: ${text}`);
  }
});

test("拒绝疑问、讲解/提议、转述、引文及仅含“剪/合”字的非指令表达", () => {
  const blocked = [
    "怎么合并？",
    "怎么合并",
    "自动剪辑好用吗",
    "可以合并成20秒吗",
    "剪成15秒还是20秒",
    "讲解一下怎么把两条原片合并成20秒",
    "给个合并方案",
    "先提议一下剪辑思路",
    "讨论一下怎么剪",
    "帮我写一段剪辑脚本",
    "我打算合并成20秒",
    "他说把这两条合并成20秒",
    "你之前说可以拼起来",
    "文档里写着「剪掉片头3秒」",
    "你刚才说“等我说合并再动手”，现在好了吗",
    "这镜头剪影很好看",
    "原片里剪辑节奏不错",
    "合并效果挺好",
    "拼接感有点重",
    "这两条原片很适合合并",
    "修剪树枝的画面很好看",
    "这句里包含一个剪字",
    "帮我挑出高光",
    "Don't merge them yet",
    "Do not edit the clips",
    "Hold off on merging",
    "How do I merge these clips?",
    "Can you merge them?",
    "Merge status",
    "Check merge status",
    "Is the merge done",
    "Done merging yet",
    "How long does merging take",
    "Any progress on the edit",
    "Check progress, don't cut",
    "Just preview the clips",
    "Wait until I tell you to merge",
    "If clip 2 looks good, merge them into 20s",
    "Explain how to trim the intro",
    "Suggest an edit plan",
    "He said to merge the clips",
    "Nice cut on clip 1",
    "That's a great edit",
  ];
  for (const text of blocked) {
    assert.equal(hasExplicitFlowEditInstruction(text), false, `expected false for: ${text}`);
  }
});
