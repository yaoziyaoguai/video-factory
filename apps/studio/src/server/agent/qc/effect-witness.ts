import { spawn } from "node:child_process";
import { open, rm } from "node:fs/promises";
import path from "node:path";
import type { RenderParameters } from "../../../shared/agent/generated/contracts.js";
import { LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS, LOCAL_AV_MEDIA_FORMATS, runInMediaLane } from "../local-media-scheduler.js";

export interface WitnessInput {
  parameters: Extract<RenderParameters, { assembly: "mixed_concat" }>;
  totalFrames: number;
  attemptDir: string;
}

export interface Decoder {
  ffmpegPath?: string;
  signal?: AbortSignal;
}

// 奇数步长的每格只取正中心的一个原像素。面积缩放会把相邻透明区的变化混入有效区。
export function witnessGrid({ parameters: { width, height }, totalFrames }: WitnessInput) {
  const maxSamples = Math.floor(256 * 1024 ** 2 / (3 * totalFrames));
  let step = 1;
  while (step <= Math.max(width, height)) {
    const w = Math.ceil(width / step), h = Math.ceil(height / step);
    if (Math.max(w, h) <= 512 && w * h <= maxSamples) {
      const center = (step - 1) / 2;
      return { step, center, width: w, height: h, at: (x: number) => Math.ceil((x - center) / step) };
    }
    step += 2;
  }
  return { step, center: 0, width: 0, height: 0, at: () => 0 };
}

function witness(input: WitnessInput) {
  const { width, height, step } = witnessGrid(input);
  return {
    file: path.join(input.attemptDir, "effect-witness.gray"),
    width, height,
    sample: step === 1 ? "extractplanes=y"
      : `extractplanes=y,pad=${width * step}:${height * step}:0:0,scale=${width}:${height}:flags=neighbor`,
  };
}

export function attachEffectWitness(args: string[], input: WitnessInput & { beforeLabel: string; afterLabel: string }): void {
  const at = args.indexOf("-filter_complex");
  const final = args[args.indexOf("-map", at) + 1];
  const { sample, file, width, height } = witness(input);
  if (at < 0 || !final?.startsWith("[") || width < 1 || height < 1) return;
  // 仅在生产者与消费者间分流。字卡或烧录字幕另取编码前的同帧，避免合法覆盖被算作污染。
  const labels = [...new Set([`[${input.beforeLabel}]`, `[${input.afterLabel}]`, final])];
  let graph = args[at + 1]!;
  const taps: string[] = [];
  for (const [i, label] of labels.entries()) {
    const pos = graph.indexOf(label);
    if (pos < 0 || ![";", ""].includes(graph.charAt(pos + label.length))) return;
    graph = graph.replace(label, `[qc_in${i}];[qc_in${i}]split=2${label}[qc_tap${i}]`);
    taps.push(`[qc_tap${i}]${sample}[qc_y${i}]`);
  }
  args[at + 1] = [graph, ...taps, labels.map((_, i) => `[qc_y${i}]`).join("") + `vstack=inputs=${labels.length}:shortest=1[qc_y]`].join(";");
  args.push("-map", "[qc_y]", "-fps_mode", "passthrough", "-c:v", "rawvideo", "-threads", "1", "-f", "rawvideo", file);
}

// 与成片解码共用限流、取消和帧数校验。禁止补帧，短读和非零退出都不能算作有效证据。
export async function decodePlanes(
  options: Decoder, file: string, filter: string, bytes: number, frames: number,
  inspect: (plane: Buffer, index: number) => void | Promise<void>,
) {
  return runInMediaLane("ffmpeg", async () => {
    options.signal?.throwIfAborted();
    const timeoutMs = Math.max(180_000, Math.min(600_000, Math.ceil((frames / 24) * 500)));
    const child = spawn(options.ffmpegPath ?? "ffmpeg", [
      "-nostdin", "-v", "error", "-xerror", ...LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS, ...LOCAL_AV_MEDIA_FORMATS, "-i", file,
      "-map", "0:v:0", "-vf", filter, "-fps_mode", "passthrough", "-pix_fmt", "gray", "-threads", "1",
      "-f", "rawvideo", "pipe:1",
    ], { stdio: ["ignore", "pipe", "ignore"], signal: options.signal, timeout: timeoutMs, killSignal: "SIGKILL" });
    const closed = new Promise<boolean>(resolve => {
      child.once("error", () => resolve(false));
      child.once("close", code => resolve(code === 0));
    });
    const plane = Buffer.allocUnsafe(bytes);
    let used = 0;
    let count = 0;
    try {
      for await (const chunk of child.stdout) {
        let at = 0;
        while (at < chunk.length) {
          const n = chunk.copy(plane, used, at);
          used += n;
          at += n;
          if (used === bytes) {
            if (count === frames) throw new Error("解码帧过多");
            await inspect(plane, count++);
            used = 0;
          }
        }
      }
      if (!(await closed) || used || count !== frames) throw new Error("解码帧不完整");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
    }
  }, options.signal);
}

export interface FrameSamples {
  width: number;
  height: number;
  before: Buffer;
  after: Buffer;
  encodedInput: Buffer;
  decoded: Buffer;
}

export async function compareWitness(
  input: WitnessInput & Decoder & { file: string },
  inspect: (samples: FrameSamples, index: number) => void,
) {
  const { width, height, sample, file } = witness(input);
  const bytes = width * height;
  const handle = await open(file, "r");
  try {
    const planes = (await handle.stat()).size / (bytes * input.totalFrames);
    if (planes !== 2 && planes !== 3) throw new Error("旁路帧不完整");
    const buffer = Buffer.allocUnsafe(bytes * planes);
    const before = buffer.subarray(0, bytes);
    const after = buffer.subarray(bytes, bytes * 2);
    const encodedInput = buffer.subarray(-bytes);
    await decodePlanes(input, input.file, sample, bytes, input.totalFrames, async (decoded, index) => {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead !== buffer.length) throw new Error("旁路短读");
      inspect({ width, height, before, after, encodedInput, decoded }, index);
    });
  } finally {
    await handle.close();
  }
}

export async function discardWitness(input: WitnessInput) {
  await rm(witness(input).file, { force: true });
}
