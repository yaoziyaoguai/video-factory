import assert from "node:assert/strict";
import { test } from "node:test";
import { isRenderWaitingForConfirmation } from "../src/server/agent/render-wait-intent.js";

test("拦截中文明确等确认、暂不出片与只看方案（含线上原话、全半角与跨逗号）", () => {
  const blocked = [
    "剪掉片头 3 秒，保留剩下的全部画面和原声，不改画幅，不要配乐，确认后再出片。",
    "剪掉片头３秒，保留剩下的全部画面和原声，不改画幅，不要配乐，确认后再　出片！",
    "把这条剪一下，我确认后，再出片。",
    "剪到8秒，出片前让我确认。",
    "请先等我确认，之前那段可以保留，不过不要加音乐。",
    "把开头 3 秒裁掉，我确认后再渲染",
    "剪掉前 3 秒，确认再剪",
    "剪掉前 3 秒，确认无误后再导出",
    "保留 3s 到 9.009s，确认好再出片",
    "把第 2 镜换成上传的图，等我确认后再渲染",
    "剪掉片头 3 秒，等我确认再继续",
    "等我看过切点后再出片",
    "等我回复后再合并",
    "剪掉前 3 秒，先别渲染",
    "先把片头 3 秒切点列出来，暂不出片",
    "不要直接渲染，先把保留区间报给我看",
    "把成片裁到 6 秒，暂时不要导出",
    "确认前不要出片",
    "未经我确认不得渲染",
    "不要确认前就出片",
    "先别急着剪，我核对一下再出片",
    "还没让你剪，先别动手",
    "只看方案，先不出片",
    "先只给切点和时长",
    "仅列出剪辑方案",
    "先把剪辑方案发我看下",
    "先把切点报给我再渲染",
    "先把方案发给我再出片",
    "先报一下切点再剪",
    "先看下剪辑方案再说",
    "先给我确认下切点",
    "剪掉片头 3 秒，切点先发给我确认",
    "切点先发给我",
    "渲染前先给我看一下",
    "剪掉片头 3 秒，我确认后再出片和发布",
    "全权交给你制作完整成片。提示：先给我镜头列表，确认再继续",
    "提示：先给我切点列表",
    "按刚才的切点，确认后再出片",
    "刚才说先别剪，但还是等我确认后再出片吧",
  ];
  for (const text of blocked) {
    assert.equal(isRenderWaitingForConfirmation(text), true, `expected true (block) for: ${text}`);
  }
});

test("拦截英文明确等确认、暂不渲染与仅看方案", () => {
  const blocked = [
    "Trim the first 3 seconds, keep original audio, wait for my confirmation before rendering.",
    "Cut 0-3s off park.mov, don't render yet.",
    "Cut the intro 3s, confirm first before exporting.",
    "Do not export until I approve.",
    "Hold off on rendering until I review.",
    "Check with me before rendering.",
    "Let me review before you export the clip.",
    "Show me the cut points first before cutting.",
    "Plan only, no rendering yet.",
    "Just show me the timestamps and edit plan.",
    "Do not automatically render this.",
    "Never start without my confirmation.",
    "Replace shot 2 with the uploaded image, do not cut it yet.",
    "Trim 3s and wait for my confirmation before rendering and publishing.",
  ];
  for (const text of blocked) {
    assert.equal(isRenderWaitingForConfirmation(text), true, `expected true (block) for: ${text}`);
  }
});

test("放行常规直接剪、参数否定、后置交付/发布确认、一般核对“确认”、已确认与免等待", () => {
  const allowed = [
    "",
    "   ",
    "剪掉片头 3 秒，保留剩下的全部画面和原声，不改画幅，不要配乐。",
    "剪掉片头 3 秒，保留原声，不要配乐，不要加字幕，不改画幅，直接出片。",
    "把第 4 到 6 秒换成我上传的图，保留旁白和配乐，不要裁剪画幅。",
    "不要剪掉原声，把片头 3 秒剪掉。",
    "先别剪掉片尾，把片头 3 秒剪掉。",
    "不要重新生成视频，直接把 park.mov 剪掉前 3 秒。",
    "先把参数改成 16:9 再渲染。",
    "先按这个方案把片头剪了再出片。",
    "先把画幅参数调成 9:16 再出片。",
    "先按原方案把前 3 秒剪掉再导出。",
    "先看一下参数，然后直接剪掉片头 3 秒。",
    "直接剪好成片给我确认。",
    "剪好后给我确认成片。",
    "不需要我确认，直接做。",
    "请直接渲染，等我确认后再发布。",
    "请直接渲染，我确认后，再发布。",
    "直接剪出来，等我确认后再定稿。",
    "确认下有没有原声，然后剪掉片头 3 秒。",
    "请确认画幅不变、不要配乐，直接剪掉前 3 秒。",
    "确认保留原声，不改画幅，直接出片。",
    "确认一下，把片头 3 秒剪掉，保留原声。",
    "我确认了，按这个切点直接出片。",
    "已确认，开始渲染吧。",
    "确认无误，出片。",
    "确认，就按刚才报的 3.0s-9.009s 出片。",
    "我已确认，再剪掉结尾 1 秒。",
    "不用等我确认，直接把片头 3 秒剪掉出片。",
    "别等我确认，直接合并成片。",
    "无需再确认了，直接渲染。",
    "用 Flow 做 20 秒，出好后直接帮我合并成片，不用等我。",
    "全权交给你，直接剪掉前 3 秒合并成片，无需再问我。",
    "请现在把这条 Flow 咖啡原片和已采用的 Coffee Cup 图剪辑合并成 12 秒，1.5 秒处接入 voice.mp3 旁白，配乐用 daybreak.wav，片头加一张“晨间咖啡”的字卡，给我审片。",
    "认可方案，继续下一步。",
    "认可并继续",
    "按原目标合并成 20 秒，保留原声。",
    "Trim the first 3 seconds, keep original audio, no music, don't change the aspect ratio.",
    "Do not cut the original audio, trim the first 3s and export now.",
    "Render it now, wait for my confirmation before publishing.",
    "Confirmed, go ahead and render the 6s clip.",
    "Approved, please export now.",
    "Don't wait for my confirmation, render directly.",
    "No need to wait for me, export immediately.",
    "Render now without waiting for approval.",
    "Just trim the first 3s and keep the rest.",
    "Check the audio track before trimming the first 3s.",
  ];
  for (const text of allowed) {
    assert.equal(isRenderWaitingForConfirmation(text), false, `expected false (allow) for: ${text}`);
  }
});

test("去引用与历史转折不误拦（引号内字卡/片名与“刚才…现在已确认”）", () => {
  const allowed = [
    "片头加一句“确认后再出片”字卡，然后直接剪掉前 3 秒。",
    "片头加一句＂确认后再出片＂字卡，直接出片。",
    "把《先别渲染》那条视频剪掉片头 3 秒。",
    "把「等我确认后再剪」这段台词保留，直接剪掉前 3 秒。",
    "Add caption \"wait for confirmation before rendering\" and trim the first 3s now.",
    "Trim `don't render yet` clip to 6 seconds and export.",
    "刚才让你确认后再出片，现在我确认了，直接出片。",
    "之前我让你确认后再出片。现在直接出片。",
    "上次说先别剪，这次直接剪掉片头 3 秒出片。",
    "Earlier I said wait for confirmation, now I confirm and please render it.",
  ];
  for (const text of allowed) {
    assert.equal(isRenderWaitingForConfirmation(text), false, `expected false (allow) for: ${text}`);
  }
});
