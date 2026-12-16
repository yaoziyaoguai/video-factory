// FIPS 180-4 流式 SHA-256：不依赖仅安全上下文（HTTPS/localhost）可用的 crypto.subtle，
// 保证局域网 HTTP 与大文件（<= 1 MiB 切片峰值内存）下均能稳定计算内容摘要。

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const DEFAULT_SLICE_BYTES = 1024 * 1024;
const HASH_YIELD_STEP_BYTES = 256 * 1024;
const HASH_YIELD_BUDGET_MS = 8;

function monotonicNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

interface MainThreadYielder {
  yieldNow: (signal?: AbortSignal) => Promise<void>;
  close: () => void;
}

/** 协作式让出主线程：优先使用 scheduler.yield，其次复用单条 MessageChannel 宏任务，避免大文件哈希阻塞渲染或被 fake timers 挂起。 */
function createMainThreadYielder(): MainThreadYielder {
  const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (typeof scheduler?.yield === "function") {
    const yieldFn = scheduler.yield.bind(scheduler);
    return {
      yieldNow: async (signal?: AbortSignal) => {
        signal?.throwIfAborted();
        await yieldFn();
        signal?.throwIfAborted();
      },
      close: () => {},
    };
  }
  if (typeof MessageChannel === "function") {
    const channel = new MessageChannel();
    return {
      yieldNow: (signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
        if (signal?.aborted) { reject(signal.reason ?? new DOMException("Aborted", "AbortError")); return; }
        const onAbort = () => {
          channel.port1.onmessage = null;
          reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
        };
        channel.port1.onmessage = () => {
          channel.port1.onmessage = null;
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        channel.port2.postMessage(null);
      }),
      close: () => {
        channel.port1.onmessage = null;
        channel.port1.close();
        channel.port2.close();
      },
    };
  }
  return {
    yieldNow: async (signal?: AbortSignal) => {
      signal?.throwIfAborted();
      await Promise.resolve();
      signal?.throwIfAborted();
    },
    close: () => {},
  };
}

export class Sha256 {
  private h0 = 0x6a09e667;
  private h1 = 0xbb67ae85;
  private h2 = 0x3c6ef372;
  private h3 = 0xa54ff53a;
  private h4 = 0x510e527f;
  private h5 = 0x9b05688c;
  private h6 = 0x1f83d9ab;
  private h7 = 0x5be0cd19;

  private readonly buffer = new Uint8Array(64);
  private readonly schedule = new Uint32Array(64);
  private buffered = 0;
  private totalBytes = 0;
  private finalized = false;

  update(chunk: Uint8Array): this {
    if (this.finalized) {
      throw new Error("SHA-256 instance already finalized");
    }
    const len = chunk.byteLength;
    if (len === 0) return this;
    this.totalBytes += len;

    let offset = 0;
    if (this.buffered > 0) {
      const needed = 64 - this.buffered;
      if (len < needed) {
        this.buffer.set(chunk, this.buffered);
        this.buffered += len;
        return this;
      }
      this.buffer.set(chunk.subarray(0, needed), this.buffered);
      this.processBlock(this.buffer, 0);
      this.buffered = 0;
      offset = needed;
    }

    while (offset + 64 <= len) {
      this.processBlock(chunk, offset);
      offset += 64;
    }

    if (offset < len) {
      const rem = len - offset;
      this.buffer.set(chunk.subarray(offset, len), 0);
      this.buffered = rem;
    }
    return this;
  }

  digestHex(): string {
    if (this.finalized) {
      throw new Error("SHA-256 instance already finalized");
    }
    this.finalized = true;

    this.buffer[this.buffered++] = 0x80;
    if (this.buffered > 56) {
      this.buffer.fill(0, this.buffered, 64);
      this.processBlock(this.buffer, 0);
      this.buffered = 0;
    }
    this.buffer.fill(0, this.buffered, 56);

    // 512 MiB 文件总比特数达 2^32，须拆分 64 位大端比特长度避免 32 位移位溢出。
    const highBits = Math.floor(this.totalBytes / 0x20000000) >>> 0;
    const lowBits = (this.totalBytes << 3) >>> 0;
    this.buffer[56] = (highBits >>> 24) & 0xff;
    this.buffer[57] = (highBits >>> 16) & 0xff;
    this.buffer[58] = (highBits >>> 8) & 0xff;
    this.buffer[59] = highBits & 0xff;
    this.buffer[60] = (lowBits >>> 24) & 0xff;
    this.buffer[61] = (lowBits >>> 16) & 0xff;
    this.buffer[62] = (lowBits >>> 8) & 0xff;
    this.buffer[63] = lowBits & 0xff;
    this.processBlock(this.buffer, 0);

    return (
      toHex32(this.h0) +
      toHex32(this.h1) +
      toHex32(this.h2) +
      toHex32(this.h3) +
      toHex32(this.h4) +
      toHex32(this.h5) +
      toHex32(this.h6) +
      toHex32(this.h7)
    );
  }

  private processBlock(data: Uint8Array, offset: number): void {
    const w = this.schedule;
    for (let i = 0; i < 16; i++) {
      const base = offset + i * 4;
      w[i] =
        ((data[base]! << 24) |
          (data[base + 1]! << 16) |
          (data[base + 2]! << 8) |
          data[base + 3]!) >>>
        0;
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const w2 = w[i - 2]!;
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = this.h0;
    let b = this.h1;
    let c = this.h2;
    let d = this.h3;
    let e = this.h4;
    let f = this.h5;
    let g = this.h6;
    let h = this.h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i]! + w[i]!) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }

    this.h0 = (this.h0 + a) >>> 0;
    this.h1 = (this.h1 + b) >>> 0;
    this.h2 = (this.h2 + c) >>> 0;
    this.h3 = (this.h3 + d) >>> 0;
    this.h4 = (this.h4 + e) >>> 0;
    this.h5 = (this.h5 + f) >>> 0;
    this.h6 = (this.h6 + g) >>> 0;
    this.h7 = (this.h7 + h) >>> 0;
  }
}

function toHex32(word: number): string {
  return (word >>> 0).toString(16).padStart(8, "0");
}

export async function hashBlobSha256(
  blob: Blob,
  signal?: AbortSignal,
  sliceBytes = DEFAULT_SLICE_BYTES,
  onProgress?: (hashedBytes: number, totalBytes: number) => void,
): Promise<string> {
  if (!Number.isSafeInteger(sliceBytes) || sliceBytes <= 0) {
    throw new RangeError("sliceBytes must be a positive safe integer");
  }
  signal?.throwIfAborted();
  const hasher = new Sha256();
  const yielder = createMainThreadYielder();
  let lastYieldAt = monotonicNow();
  try {
    for (let offset = 0; offset < blob.size; offset += sliceBytes) {
      signal?.throwIfAborted();
      const end = Math.min(blob.size, offset + sliceBytes);
      const buffer = await blob.slice(offset, end).arrayBuffer();
      signal?.throwIfAborted();
      const bytes = new Uint8Array(buffer);
      for (let sub = 0; sub < bytes.byteLength; sub += HASH_YIELD_STEP_BYTES) {
        signal?.throwIfAborted();
        const subEnd = Math.min(bytes.byteLength, sub + HASH_YIELD_STEP_BYTES);
        hasher.update(bytes.subarray(sub, subEnd));
        const processed = offset + subEnd;
        onProgress?.(processed, blob.size);
        if (processed < blob.size && monotonicNow() - lastYieldAt >= HASH_YIELD_BUDGET_MS) {
          await yielder.yieldNow(signal);
          lastYieldAt = monotonicNow();
        }
      }
    }
    return hasher.digestHex();
  } finally {
    yielder.close();
  }
}
