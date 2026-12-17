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

test("放行明确「(完成)剪辑/合并/重剪(并交付/导出/输出/渲染具体成片)」与「精修这一镜」后续返修祈使句", () => {
  const allowed = [
    // 等价通用长返修场景：含局部问题说明、引文、保留其他镜头、局部精修与直接完成剪辑并交付高清成片
    "这一版脸已经对了，刚才换的展台这一个镜头还有穿帮。领夹麦跑到了画面左边，胸牌突然多了照片，人物也比前后小。请把这一镜的麦克风方向、胸牌样式、人物大小和前后出镜统一，胸牌要随人移动，别出现反字或多余小字。字幕和右上角提示的内容、位置、颜色、大小、节奏都要跟原片一致，特别是“传统工艺介绍”这句和嘴型。可以使用本片前后出镜、这一镜和此前选定备选的必要画面与对白片段给当前模型比对。沿用刚才选对的人物和素材，只精修这一镜，原来其他镜头、配音、音乐不变。请直接完成剪辑并交付新的高清成片，保留旧版，不重新生成素材。",
    "请直接完成剪辑并交付新的高清成片，保留旧版，不重新生成素材。",
    "沿用刚才选对的人物和素材，只精修这一镜，原来其他镜头、配音、音乐不变。",
    "完成剪辑",
    "请直接完成剪辑",
    "完成合并",
    "完成重剪",
    "剪辑并交付新的高清成片",
    "合并并导出完整视频",
    "重剪并输出新版本",
    "混剪并渲染出最终成片",
    "完成合并这两条原片并交付一条完整的高清成片",
    "完成剪辑后直接交付1080p高清成片",
    "只精修这一镜",
    "仅精修这一镜",
    "请精修这个镜头",
    "局部精修第2镜",
    "只返修这一段",
    "精修33到37秒的镜头",
    "精修这一镜即可",
  ];
  for (const text of allowed) {
    assert.equal(hasExplicitFlowEditInstruction(text), true, `expected true for: ${text}`);
  }
});

test("严拦单独交付成片、方案/通配交付后缀、无目标精修及否定/疑问/转述/延后/只看变体", () => {
  const blocked = [
    // 单独“交付成片”无剪辑/合并/精修授权
    "交付成片",
    "直接交付新的高清成片",
    "请交付新的高清成片，保留旧版",
    "完成交付成片",
    "导出新的高清成片",
    "沿用刚才选对的人物和素材，原来其他镜头不变，直接交付新的高清成片，保留旧版，不重新生成素材。",
    // 方案/草稿/预览/任意文字后缀绝不放行
    "完成剪辑方案",
    "请完成剪辑方案",
    "完成剪辑并交付方案",
    "完成剪辑并交付剪辑方案",
    "完成剪辑并交付草稿",
    "完成剪辑并交付预览",
    "完成剪辑并交付说明",
    "完成剪辑并交付任意附言成片",
    "完成剪辑并交付待确认的成片",
    // 无具体局改对象或非视频镜头精修
    "精修",
    "只精修",
    "精修方案",
    "精修脚本",
    "精修文案",
    "精修字幕",
    "精修配音",
    "精修人像",
    "精修这一镜方案",
    "精修这一镜的方案",
    // 否定、组合否定、疑问、条件/延后、转述/引文、只看与过去时陈述
    "不要完成剪辑并交付新的高清成片",
    "先别完成剪辑",
    "不要精修这一镜",
    "先别精修这一镜",
    "只精修这一镜，不要完成剪辑",
    "请完成剪辑并交付新的高清成片，但先别精修这一镜",
    "我没让你精修这一镜",
    "能不能直接完成剪辑并交付新的高清成片",
    "完成剪辑并交付新的高清成片可以吗",
    "完成剪辑了吗",
    "要不要只精修这一镜",
    "等我确认后再完成剪辑并交付新的高清成片",
    "如果穿帮明显就精修这一镜",
    "他说请直接完成剪辑并交付新的高清成片",
    "同事之前说只精修这一镜",
    "文档里写着「完成剪辑并交付新的高清成片」",
    "先只看这一镜的问题，别动手",
    "仅核对这一镜和前后出镜，先不要改",
    "我已经完成剪辑并交付成片了",
  ];
  for (const text of blocked) {
    assert.equal(hasExplicitFlowEditInstruction(text), false, `expected false for: ${text}`);
  }
});
