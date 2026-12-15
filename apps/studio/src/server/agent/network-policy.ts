import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Agent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from "undici";
import { AgentError } from "./errors.js";

// 对外 HTTP 出网的私网边界：
// 保存配置时同步拦截 IP 字面量，发起请求前异步核对 DNS 解析结果并固定已核验 IP，
// 防止 Web 进程被配置成探针去访问内网服务或云元数据端点（如 169.254.169.254、100.100.100.200）。
// STUDIO_DEV=1 为本机开发全局放行；NEWSNOW_ALLOW_PRIVATE_NETWORK=1 仅放行 NewsNow 榜单实例，不得外溢到其他出网路径。
// 同网部署（Docker 网络内的 http://vf-newsnow:4444）按 origin 精确放行，见 newsNowOriginAllowed。

export function devPrivateNetworkAllowed(environment: NodeJS.ProcessEnv = process.env): boolean {
  return environment.STUDIO_DEV === "1";
}

export function privateNetworkAllowed(environment: NodeJS.ProcessEnv = process.env): boolean {
  return devPrivateNetworkAllowed(environment) || environment.NEWSNOW_ALLOW_PRIVATE_NETWORK === "1";
}

/**
 * C1 同网部署兼容：NEWSNOW_ALLOWED_ORIGINS 是运维显式授权的实例 origin 列表（逗号分隔），
 * 命中时保存与请求放行同一授权目标；未列出的地址维持私网限制。
 * 条目必须是纯 http(s) origin（不带路径、查询、锚点或凭据），配置错误直接报错而非静默忽略。
 */
export function newsNowOriginAllowed(endpoint: URL, environment: NodeJS.ProcessEnv = process.env): boolean {
  const raw = environment.NEWSNOW_ALLOWED_ORIGINS?.trim();
  if (!raw) return false;
  for (const item of raw.split(",")) {
    const entry = item.trim();
    if (!entry) continue;
    let parsed: URL;
    try { parsed = new URL(entry); } catch { throw invalidAllowedOrigin(entry); }
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password
      || parsed.search || parsed.hash || parsed.pathname !== "/") throw invalidAllowedOrigin(entry);
    if (parsed.origin === endpoint.origin) return true;
  }
  return false;
}

function invalidAllowedOrigin(entry: string): AgentError {
  return new AgentError("TEMPORARILY_UNAVAILABLE",
    `NEWSNOW_ALLOWED_ORIGINS 条目「${entry}」无效：只能是 http(s) origin，不带路径、查询、锚点或凭据。`);
}

function ipv4ToBytes(host: string): Uint8Array | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const bytes = new Uint8Array(4);
  for (let index = 0; index < 4; index += 1) {
    const part = parts[index]!;
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return null;
    bytes[index] = Number(part);
  }
  return bytes;
}

function ipv6PartToBytes(part: string): Uint8Array | null {
  if (!part) return new Uint8Array(0);
  const bytes: number[] = [];
  for (const piece of part.split(":")) {
    if (piece.includes(".")) {
      const v4 = ipv4ToBytes(piece);
      if (!v4) return null;
      bytes.push(v4[0]!, v4[1]!, v4[2]!, v4[3]!);
    } else {
      if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return null;
      const value = Number.parseInt(piece, 16);
      bytes.push(value >> 8, value & 0xff);
    }
  }
  return Uint8Array.from(bytes);
}

function ipv6ToBytes(host: string): Uint8Array | null {
  const bare = host.replace(/%.*$/, ""); // 去掉 zone id（fe80::1%eth0）
  const halves = bare.split("::");
  if (halves.length > 2) return null;
  const head = ipv6PartToBytes(halves[0]!);
  const tail = halves.length === 2 ? ipv6PartToBytes(halves[1]!) : null;
  if (!head || (halves.length === 2 && !tail)) return null;
  if (halves.length === 1) return head.length === 16 ? head : null;
  const missing = 16 - head.length - tail!.length;
  if (missing < 0) return null;
  return Uint8Array.from([...head, ...new Array<number>(missing).fill(0), ...tail!]);
}

/** host 是 IP 字面量且属于环回、内网、链路本地、CGNAT/云元数据或未指定地址时为真；非 IP 字面量返回 false，交由 DNS 校验。 */
export function isPrivateIpAddress(host: string): boolean {
  const v4 = ipv4ToBytes(host);
  if (v4) {
    const [a, b, c] = [v4[0]!, v4[1]!, v4[2]!];
    return a === 0                    // 0.0.0.0/8 未指定
      || a === 10                     // 10/8 内网
      || a === 127                    // 环回
      || (a === 100 && b >= 64 && b <= 127) // 100.64/10 CGNAT 与云元数据（100.100.100.200）
      || (a === 169 && b === 254)     // 链路本地与云元数据（169.254.169.254）
      || (a === 172 && b >= 16 && b <= 31) // 172.16/12 内网
      || (a === 192 && b === 0 && c === 0) // 192.0.0.0/24 IETF 协议保留段
      || (a === 192 && b === 168)     // 192.168/16 内网
      || (a === 198 && (b === 18 || b === 19)) // 198.18.0.0/15 基准测试保留段
      || a >= 224;                    // 224.0.0.0/4 组播与 240.0.0.0/4（含 255/8）保留段
  }
  const v6 = ipv6ToBytes(host);
  if (!v6) return false;
  if (v6.slice(0, 12).every(byte => byte === 0)) return true; // ::/96 含 :: 未指定、::1 环回及已弃用 IPv4 兼容段
  if (v6.slice(0, 10).every(byte => byte === 0) && v6[10] === 0xff && v6[11] === 0xff) {
    return isPrivateIpAddress(`${v6[12]}.${v6[13]}.${v6[14]}.${v6[15]}`); // ::ffff:v4 映射
  }
  if (v6[0] === 0x00 && v6[1] === 0x64 && v6[2] === 0xff && v6[3] === 0x9b && v6.slice(4, 12).every(byte => byte === 0)) {
    return isPrivateIpAddress(`${v6[12]}.${v6[13]}.${v6[14]}.${v6[15]}`); // 64:ff9b::/96 NAT64 内嵌 IPv4
  }
  if (v6[0] === 0x20 && v6[1] === 0x02) {
    return isPrivateIpAddress(`${v6[2]}.${v6[3]}.${v6[4]}.${v6[5]}`); // 2002::/16 6to4 内嵌 IPv4
  }
  if (v6[0] === 0xff) return true; // ff00::/8 组播
  if ((v6[0]! & 0xfe) === 0xfc) return true; // fc00::/7 ULA
  if (v6[0] === 0xfe && (v6[1]! & 0xc0) === 0xc0) return true; // fec0::/10 已弃用站点本地
  return v6[0] === 0xfe && (v6[1]! & 0xc0) === 0x80; // fe80::/10 链路本地
}

/** 保存 NewsNow 地址时同步校验：host 部分是私网 IP 字面量则拒绝；域名留待请求前的 DNS 核对。 */
export function assertPublicEndpointLiteral(host: string): void {
  if (privateNetworkAllowed()) return;
  if (isPrivateIpAddress(host.replace(/^\[|\]$/g, ""))) {
    throw new AgentError("INVALID_INPUT", "NewsNow 服务地址不能是环回、内网、链路本地或云元数据 IP。");
  }
}

export type HostResolver = (host: string) => Promise<{ address: string; family?: number }[]>;
export interface PinnedAddress { address: string; family: number }

const defaultResolveHost: HostResolver = host => lookup(host, { all: true, verbatim: true });

/** 请求前解析目标主机并核对全部记录；任一记录落在私网即拒绝，并返回已核验的地址列表供连接固定使用。 */
export async function resolvePublicHost(
  host: string,
  resolveHost: HostResolver = defaultResolveHost,
  allowPrivate = devPrivateNetworkAllowed(),
): Promise<PinnedAddress[] | null> {
  if (allowPrivate) return null;
  const bare = host.replace(/^\[|\]$/g, "");
  if (isPrivateIpAddress(bare)) throw new AgentError("FORBIDDEN", "请求目标属于内网地址，已拒绝。");
  const literalFamily = isIP(bare);
  if (literalFamily !== 0) return [{ address: bare, family: literalFamily }];
  const records = await resolveHost(bare);
  const pinned: PinnedAddress[] = [];
  for (const record of records) {
    if (isPrivateIpAddress(record.address)) {
      throw new AgentError("FORBIDDEN", `目标地址解析到内网 IP（${record.address}），已拒绝请求。`);
    }
    const family = record.family ?? (record.address.includes(":") ? 6 : 4);
    pinned.push({ address: record.address, family });
  }
  return pinned;
}

/** 请求前解析目标主机并核对全部记录；默认仅 STUDIO_DEV=1 放行私网（NewsNow 需显式传入 privateNetworkAllowed()）。 */
export async function assertPublicResolvedHost(
  host: string,
  resolveHost: HostResolver = defaultResolveHost,
  allowPrivate = devPrivateNetworkAllowed(),
): Promise<void> {
  await resolvePublicHost(host, resolveHost, allowPrivate);
}

function envProxyApplies(url: URL, environment: NodeJS.ProcessEnv = process.env): boolean {
  const proxy = url.protocol === "https:"
    ? (environment.HTTPS_PROXY ?? environment.https_proxy ?? environment.HTTP_PROXY ?? environment.http_proxy)
    : (environment.HTTP_PROXY ?? environment.http_proxy);
  if (!proxy) return false;
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const rawNoProxy = environment.NO_PROXY ?? environment.no_proxy ?? "";
  if (!rawNoProxy.trim()) return true;
  return !rawNoProxy
    .split(",")
    .map(entry => entry.trim().toLowerCase())
    .filter(Boolean)
    .some(entry => {
      if (entry === "*") return true;
      const bareEntry = entry.replace(/:\d+$/, "");
      return hostname === bareEntry || hostname.endsWith(bareEntry.startsWith(".") ? bareEntry : `.${bareEntry}`);
    });
}

export interface PinnedPublicTransport {
  /** 与当前 dispatcher 同模块配对的请求函数；注入测试替身时保持调用原替身且不塞入跨模块 dispatcher。 */
  request: (input: string | URL, init?: RequestInit) => Promise<Response>;
  dispatcher?: Agent;
  close: () => Promise<void>;
}

/**
 * 核验目标地址不落入私网，并在直连真实生产请求时使用同模块 `undici.fetch` + `undici.Agent` 固定已核验的 DNS 解析结果，
 * 既消除校验与连接之间的 DNS Rebinding 窗口，又避免 Node 内置 `globalThis.fetch` 与项目 `undici` 跨大版本混配失败。
 * 若运维配置了出网代理（HTTP(S)_PROXY）且目标未命中 NO_PROXY，则沿用同模块全局代理分发器，不绕开代理。
 */
export async function openPinnedPublicDispatcher(
  url: URL,
  fetchImpl: typeof fetch = fetch,
  options: { resolveHost?: HostResolver | undefined; allowPrivate?: boolean | undefined } = {},
): Promise<PinnedPublicTransport> {
  const isProductionFetch = fetchImpl === fetch || (fetchImpl as unknown) === undiciFetch;
  const allowPrivate = options.allowPrivate ?? devPrivateNetworkAllowed();
  const makeRequest = (dispatcher?: Agent) => async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const requestUrl = input instanceof URL ? input : new URL(input);
    if (requestUrl.origin !== url.origin) {
      throw new AgentError("FORBIDDEN", "固定连接只允许访问已核验的目标源。");
    }
    if (!isProductionFetch) {
      return fetchImpl(input, init);
    }
    const target = input instanceof URL ? input.href : input;
    return undiciFetch(
      target,
      (dispatcher ? { ...init, dispatcher } : init) as unknown as UndiciRequestInit,
    ) as unknown as Promise<Response>;
  };

  if (allowPrivate) return { request: makeRequest(), close: async () => {} };
  const bare = url.hostname.replace(/^\[|\]$/g, "");
  if (isProductionFetch || options.resolveHost) {
    const addresses = await resolvePublicHost(url.hostname, options.resolveHost, false);
    if (isProductionFetch && addresses && addresses.length > 0 && !envProxyApplies(url)) {
      const dispatcher = new Agent({
        connect: {
          lookup(_hostname, lookupOptions, callback) {
            if (lookupOptions.all) callback(null, addresses);
            else callback(null, addresses[0]!.address, addresses[0]!.family);
          },
        },
      });
      return { dispatcher, request: makeRequest(dispatcher), close: () => dispatcher.destroy() };
    }
    return { request: makeRequest(), close: async () => {} };
  }
  if (isPrivateIpAddress(bare)) {
    throw new AgentError("FORBIDDEN", "请求目标属于内网地址，已拒绝。");
  }
  return { request: makeRequest(), close: async () => {} };
}
