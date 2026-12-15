import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ProviderConnection } from "../src/shared/agent/generated/contracts.js";
import { openAgentDatabase } from "../src/server/agent/db.js";
import { AgentError } from "../src/server/agent/errors.js";
import { ImageGenerationPort } from "../src/server/agent/image-generation.js";
import { imageBinding, openaiImageProfile } from "../src/server/agent/media-config.js";
import { downloadToFile } from "../src/server/agent/media-port-support.js";
import { NewsNowClient } from "../src/server/agent/newsnow-client.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { probeAccountModels, readProviderDirectory } from "../src/server/agent/provider-directory.js";
import { issueSubmitPermit } from "../src/server/agent/submit-permit.js";
import {
  assertPublicEndpointLiteral,
  assertPublicResolvedHost,
  isPrivateIpAddress,
  newsNowOriginAllowed,
  privateNetworkAllowed,
  type HostResolver,
} from "../src/server/agent/network-policy.js";

// P1 SSRF 边界（NewsNow 自托管实例）的判定单元：
// 保存时同步拦截私网 IP 字面量，请求前异步核对 DNS 全部记录；
// STUDIO_DEV=1 / NEWSNOW_ALLOW_PRIVATE_NETWORK=1 是显式联调逃生门。
// 这里只测判定本身；保存链路（INVALID_INPUT）与客户端链路（FORBIDDEN）在 agent-free-services 里集成覆盖。

test("isPrivateIpAddress：v4/v6 私网段判定与边界值", () => {
  const privateHosts = [
    "0.0.0.0", "0.1.2.3",                    // 0/8 未指定
    "10.0.0.1", "10.255.255.255",             // 10/8
    "100.64.0.1", "100.100.100.200", "100.127.255.255", // 100.64/10 CGNAT 与云元数据
    "127.0.0.1", "127.255.255.254",           // 环回
    "169.254.169.254", "169.254.0.1",         // 链路本地与云元数据
    "172.16.0.1", "172.31.255.255",           // 172.16/12
    "192.168.1.1", "192.168.0.0",             // 192.168/16
    "255.255.255.255",                        // 255/8 保留
    "192.0.0.1", "192.0.0.254",               // 192.0.0.0/24 IETF 协议保留段
    "198.18.0.1", "198.19.255.254",           // 198.18.0.0/15 基准测试保留段
    "224.0.0.1", "239.255.255.255",           // 224.0.0.0/4 组播
    "240.0.0.1", "254.255.255.254",           // 240.0.0.0/4 保留段
    "::", "::1",                              // v6 未指定与环回
    "::10.0.0.1", "::8.8.8.8",                // ::/96 已弃用 IPv4 兼容段
    "::ffff:10.0.0.1", "::ffff:127.0.0.1",    // v4 映射
    "::ffff:169.254.169.254",
    "64:ff9b::10.0.0.1", "64:ff9b::169.254.169.254", // 64:ff9b::/96 NAT64 内嵌私网
    "2002:0a00:0001::1", "2002:7f00:0001::1", "2002:a9fe:a9fe::1", // 2002::/16 6to4 内嵌私网
    "ff02::1", "ff00::1",                     // ff00::/8 组播
    "fec0::1", "feff::1",                     // fec0::/10 已弃用站点本地
    "fd00::1", "fd12:3456:789a:bcde:f012:3456:789a:bcde", // fc00::/7 ULA
    "fc00::", "fe80::1", "fe80::1%eth0", "febf:ffff::1",  // 链路本地（含 zone id）
  ];
  for (const host of privateHosts) assert.equal(isPrivateIpAddress(host), true, `应判定为私网：${host}`);

  const publicHosts = [
    "8.8.8.8", "1.1.1.1", "100.63.255.255", "100.128.0.1", // CGNAT 边界外侧
    "172.15.255.255", "172.32.0.1", "192.169.0.1", "126.255.255.255",
    "192.0.1.1", "192.0.3.1", "198.17.255.255", "198.20.0.1", "223.255.255.255",
    "::ffff:8.8.8.8", "64:ff9b::8.8.8.8", "2002:0808:0808::1", "2001:db8::1", "2606:4700::1111", "fb00::1",
  ];
  for (const host of publicHosts) assert.equal(isPrivateIpAddress(host), false, `应判定为公网：${host}`);

  // 非 IP 字面量交给 DNS 校验，不在这一层拦截
  for (const host of ["news.example.dev", "localhost", "not-an-ip"]) assert.equal(isPrivateIpAddress(host), false);
});

test("assertPublicEndpointLiteral：保存时拦截私网字面量（含方括号 v6），公网与域名放行", () => {
  for (const host of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "100.100.100.200", "[::1]", "[fd00::1]"]) {
    assert.throws(() => assertPublicEndpointLiteral(host), (error: unknown) =>
      error instanceof AgentError && error.code === "INVALID_INPUT", `应拒绝：${host}`);
  }
  for (const host of ["news.example.dev", "8.8.8.8", "[2001:db8::1]"]) assertPublicEndpointLiteral(host);
});

test("assertPublicResolvedHost：字面量直接判定；多值 DNS 任一私网即拒绝", async () => {
  await assert.rejects(assertPublicResolvedHost("192.168.1.10"), (error: unknown) =>
    error instanceof AgentError && error.code === "FORBIDDEN");
  await assert.rejects(assertPublicResolvedHost("[fe80::1]"), (error: unknown) =>
    error instanceof AgentError && error.code === "FORBIDDEN");

  const resolverCalls: string[] = [];
  const resolver: HostResolver = async host => {
    resolverCalls.push(host);
    return [{ address: "93.184.216.34" }];
  };
  await assertPublicResolvedHost("news.example.dev", resolver);
  assert.deepEqual(resolverCalls, ["news.example.dev"], "公网域名按解析结果放行");

  // rebinding / 多值记录：一条公网一条私网也要拒绝
  await assert.rejects(
    assertPublicResolvedHost("news.example.dev", async () => [{ address: "93.184.216.34" }, { address: "10.0.0.8" }]),
    (error: unknown) => error instanceof AgentError && error.code === "FORBIDDEN",
  );
});

test("逃生门：NEWSNOW_ALLOW_PRIVATE_NETWORK=1 仅作用于 NewsNow，默认 assertPublicResolvedHost 仅接受 STUDIO_DEV=1", async t => {
  assert.equal(privateNetworkAllowed({}), false);
  assert.equal(privateNetworkAllowed({ STUDIO_DEV: "1" }), true);
  assert.equal(privateNetworkAllowed({ NEWSNOW_ALLOW_PRIVATE_NETWORK: "1" }), true);
  assert.equal(privateNetworkAllowed({ NEWSNOW_ALLOW_PRIVATE_NETWORK: "0" }), false);

  const prevNewsNow = process.env.NEWSNOW_ALLOW_PRIVATE_NETWORK;
  const prevDev = process.env.STUDIO_DEV;
  process.env.NEWSNOW_ALLOW_PRIVATE_NETWORK = "1";
  delete process.env.STUDIO_DEV;
  t.after(() => {
    if (prevNewsNow === undefined) delete process.env.NEWSNOW_ALLOW_PRIVATE_NETWORK;
    else process.env.NEWSNOW_ALLOW_PRIVATE_NETWORK = prevNewsNow;
    if (prevDev === undefined) delete process.env.STUDIO_DEV;
    else process.env.STUDIO_DEV = prevDev;
  });
  const failIfResolved: HostResolver = async () => {
    throw new Error("放行时不应再解析");
  };
  // NewsNow 开关不得绕开通用私网校验（如媒体下载/供应商探测）。
  await assert.rejects(
    assertPublicResolvedHost("169.254.169.254", failIfResolved),
    (error: unknown) => error instanceof AgentError && error.code === "FORBIDDEN",
  );
  // NewsNow 自身入口显式传 privateNetworkAllowed() 才放行。
  await assertPublicResolvedHost("169.254.169.254", failIfResolved, privateNetworkAllowed());
  assertPublicEndpointLiteral("127.0.0.1");

  // STUDIO_DEV=1 放行通用本机联调。
  process.env.STUDIO_DEV = "1";
  await assertPublicResolvedHost("169.254.169.254", failIfResolved);
});

test("C1 newsNowOriginAllowed：origin 精确匹配，端口/协议/路径不一致都不放行，坏条目直接报错", () => {
  const environment = { NEWSNOW_ALLOWED_ORIGINS: "http://vf-newsnow:4444, https://board.example.dev" };
  assert.equal(newsNowOriginAllowed(new URL("http://vf-newsnow:4444/api/s"), environment), true, "同源放行（路径不影响 origin）");
  assert.equal(newsNowOriginAllowed(new URL("http://vf-newsnow:4444/"), environment), true, "末尾斜杠同源");
  assert.equal(newsNowOriginAllowed(new URL("https://board.example.dev"), environment), true);
  assert.equal(newsNowOriginAllowed(new URL("http://vf-newsnow:5555"), environment), false, "端口不同是另一个 origin");
  assert.equal(newsNowOriginAllowed(new URL("https://vf-newsnow:4444"), environment), false, "协议不同是另一个 origin");
  assert.equal(newsNowOriginAllowed(new URL("http://vf-newsnow"), environment), false, "缺端口是另一个 origin");
  assert.equal(newsNowOriginAllowed(new URL("http://10.0.0.5:4444"), environment), false, "未列出的私网地址不放行");
  assert.equal(newsNowOriginAllowed(new URL("http://vf-newsnow:4444"), {}), false, "未配置时一律不放行");
  assert.equal(newsNowOriginAllowed(new URL("http://vf-newsnow:4444"), { NEWSNOW_ALLOWED_ORIGINS: " , " }), false, "空白条目视为未配置");

  for (const bad of ["http//vf-newsnow:4444", "http://vf-newsnow:4444/api", "http://vf-newsnow:4444?x=1", "ftp://vf-newsnow"]) {
    assert.throws(() => newsNowOriginAllowed(new URL("http://vf-newsnow:4444"), { NEWSNOW_ALLOWED_ORIGINS: bad }),
      (error: unknown) => error instanceof AgentError && error.code === "TEMPORARILY_UNAVAILABLE", `应报配置错误：${bad}`);
  }
});

test("C1 验收：授权 origin 经隔离榜单服务取到已知数据，未列出的地址维持私网拒绝", async t => {
  // 与部署文档同构的隔离场景：榜单服务在私网回环上，默认策略拒绝；
  // 运维把该实例 origin 写入 NEWSNOW_ALLOWED_ORIGINS 后，真实 fetch 取回一条已知榜单数据。
  const updatedTime = Date.UTC(2026, 10, 21, 8, 0, 0);
  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1");
    if (url.pathname !== "/api/s") { response.statusCode = 404; response.end("{}"); return; }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({
      status: "success", id: url.searchParams.get("id"), updatedTime,
      items: [{ id: "k1", title: "已知榜单条目", url: "https://example.dev/k1", pubDate: "2026-11-21T07:00:00Z" }],
    }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const config = { enabled: true, endpoint: origin, sourceIds: ["known"], topics: [] };

  // 复现原冲突：默认策略下同网（私网解析）实例不可读。
  await assert.rejects(new NewsNowClient(config).readSources(["known"], 5),
    (error: unknown) => error instanceof AgentError && error.code === "FORBIDDEN", "默认策略拒绝私网实例");

  const previous = process.env.NEWSNOW_ALLOWED_ORIGINS;
  process.env.NEWSNOW_ALLOWED_ORIGINS = origin;
  t.after(() => {
    if (previous === undefined) delete process.env.NEWSNOW_ALLOWED_ORIGINS;
    else process.env.NEWSNOW_ALLOWED_ORIGINS = previous;
  });

  const snapshots = await new NewsNowClient(config).readSources(["known"], 5);
  assert.equal(snapshots.length, 1);
  assert.deepEqual(snapshots[0]!.items, [{ id: "k1", title: "已知榜单条目", url: "https://example.dev/k1", publishedAt: "2026-11-21T07:00:00.000Z", rank: 1 }]);

  // 白名单在身也不外溢：未列出的另一端口 origin 仍被拒。
  const other = { ...config, endpoint: `http://127.0.0.1:${(server.address() as { port: number }).port + 1}` };
  await assert.rejects(new NewsNowClient(other).readSources(["known"], 5),
    (error: unknown) => error instanceof AgentError && error.code === "FORBIDDEN", "未列出的地址维持私网拒绝");
});

// 1x1 合法 PNG（用于离线验证 ImageGenerationPort 真实 pinned dispatcher 请求后完整解码落盘）
const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

test("Node 22.23.1 同源 undici.fetch + undici.Agent 离线回归：目录、成片重定向下载、图片生成与 NewsNow 均真实固定 IP 连通 200", async t => {
  const prevDev = process.env.STUDIO_DEV;
  const prevNewsNow = process.env.NEWSNOW_ALLOW_PRIVATE_NETWORK;
  const prevOrigins = process.env.NEWSNOW_ALLOWED_ORIGINS;
  const prevHttpProxy = process.env.HTTP_PROXY;
  const prevHttpsProxy = process.env.HTTPS_PROXY;
  const prevLowerHttp = process.env.http_proxy;
  const prevLowerHttps = process.env.https_proxy;
  delete process.env.STUDIO_DEV;
  delete process.env.NEWSNOW_ALLOW_PRIVATE_NETWORK;
  delete process.env.NEWSNOW_ALLOWED_ORIGINS;
  delete process.env.HTTP_PROXY;
  delete process.env.HTTPS_PROXY;
  delete process.env.http_proxy;
  delete process.env.https_proxy;
  t.after(() => {
    const restore = (k: string, v: string | undefined) => {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    };
    restore("STUDIO_DEV", prevDev);
    restore("NEWSNOW_ALLOW_PRIVATE_NETWORK", prevNewsNow);
    restore("NEWSNOW_ALLOWED_ORIGINS", prevOrigins);
    restore("HTTP_PROXY", prevHttpProxy);
    restore("HTTPS_PROXY", prevHttpsProxy);
    restore("http_proxy", prevLowerHttp);
    restore("https_proxy", prevLowerHttps);
  });

  const mediaBytes = Buffer.from("offline-pinned-video-payload");
  const seenPaths: string[] = [];
  const server = createServer((req, res) => {
    const u = new URL(req.url!, "http://pinned.example.test");
    seenPaths.push(u.pathname);
    if (u.pathname === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "gpt-5.4" }] }));
      return;
    }
    if (u.pathname === "/cdn/start") {
      res.writeHead(302, { location: `http://edge.example.test:${(server.address() as { port: number }).port}/cdn/final.mp4` });
      res.end();
      return;
    }
    if (u.pathname === "/cdn/final.mp4") {
      res.writeHead(200, { "content-type": "video/mp4", "content-length": String(mediaBytes.length) });
      res.end(mediaBytes);
      return;
    }
    if (u.pathname === "/v1/images/generations") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }));
      return;
    }
    if (u.pathname === "/api/s") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        status: "success",
        id: u.searchParams.get("id"),
        updatedTime: Date.UTC(2026, 11, 15, 6, 0, 0),
        items: [{ id: "n1", title: "离线同源榜单验证", url: "https://example.test/n1", pubDate: "2026-12-15T06:00:00Z" }],
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const port = (server.address() as { port: number }).port;

  // 仅允许 *.example.test:<port>，亲自执行 opts.lookup 断言生产 Agent 固定的公网 IP，再改连 127.0.0.1；未知调用签名一律拒绝。
  const pinnedIp = "93.184.216.34";
  const connectedHosts: string[] = [];
  const origConnect = net.Socket.prototype.connect;
  t.mock.method(net.Socket.prototype, "connect", function (this: net.Socket, ...args: unknown[]) {
    const first = args[0];
    const isNormalizedTuple = Array.isArray(first) && typeof first[0] === "object" && first[0] !== null;
    if (!(isNormalizedTuple || (typeof first === "object" && first !== null && !Array.isArray(first)))) {
      throw new Error(`禁止测试外连未知签名：${JSON.stringify(args)}`);
    }
    const opts = (isNormalizedTuple ? first[0] : first) as net.TcpSocketConnectOpts;
    const cb = (isNormalizedTuple ? first[1] : args[1]) as (() => void) | undefined;
    if (typeof opts.host !== "string" || !opts.host.endsWith(".example.test") || Number(opts.port) !== port) {
      throw new Error(`禁止测试外连未授权目标：${String(opts.host)}:${String(opts.port)}`);
    }
    if (typeof opts.lookup !== "function") {
      throw new Error(`缺少固定 DNS lookup：${opts.host}:${opts.port}`);
    }
    let pinnedAddresses: { address: string; family: number }[] | null = null;
    let lookupErr: NodeJS.ErrnoException | null = null;
    opts.lookup(opts.host, { all: true }, (err, result) => {
      lookupErr = err;
      pinnedAddresses = Array.isArray(result)
        ? result
        : typeof result === "string"
          ? [{ address: result, family: 4 }]
          : null;
    });
    assert.equal(lookupErr, null);
    assert.deepEqual(pinnedAddresses, [{ address: pinnedIp, family: 4 }], "Agent.connect.lookup 必须固定返回已核验公网 IP");
    connectedHosts.push(`${opts.host}->${pinnedIp}:${port}`);
    const { lookup: _stripPinnedLookup, ...loopbackOpts } = opts;
    return (origConnect as unknown as (this: net.Socket, o: net.TcpSocketConnectOpts, l?: () => void) => net.Socket)
      .call(this, { ...loopbackOpts, host: "127.0.0.1", port }, cb);
  });

  const publicResolver: HostResolver = async () => [{ address: pinnedIp, family: 4 }];
  const dir = await mkdtemp(path.join(tmpdir(), "pinned-undici-node22-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1) 供应商 /models 目录与探活（使用默认生产 fetch，不传替身）
  const conn: ProviderConnection = {
    id: "conn-openai-pinned",
    name: "OpenAI",
    protocol: "openai",
    baseUrl: `http://api.example.test:${port}/v1`,
    apiKey: "sk-offline-fixture-key",
    credentialConfigured: true,
    enabled: true,
    models: [],
  };
  const directory = await readProviderDirectory(conn, fetch, publicResolver);
  assert.equal(directory.models.length, 1);
  assert.equal(directory.models[0]!.id, "gpt-5.4");
  const probed = await probeAccountModels(conn, fetch, publicResolver);
  assert.ok(Number.isFinite(Date.parse(probed.checkedAt)));

  // 2) 成片下载（含 302 跨域名跳转，两跳均走真实 undici.fetch + undici.Agent 固定公网 IP）
  const downloadedFile = path.join(dir, "video.mp4");
  await downloadToFile(
    fetch,
    new URL(`http://cdn.example.test:${port}/cdn/start`),
    path.join(dir, "attempt-dl"),
    downloadedFile,
    { resolveHost: publicResolver },
  );
  assert.deepEqual(await readFile(downloadedFile), mediaBytes);

  // 3) 图片生成端口（默认生产 fetch + 真实 pinned dispatcher；1x1 画幅不匹配冻结尺寸会落 nonCompliant，证明 HTTP 200 JSON 完整取回）
  const db = openAgentDatabase(dir);
  t.after(() => db.close());
  const blobs = new ProductionBlobs(db, dir, () => "2026-12-15T06:00:00.000Z");
  const imgProfile = openaiImageProfile("gpt-image-2.5-flare", `http://img.example.test:${port}/v1`);
  const binding = imageBinding(imgProfile, "conn-img-pinned");
  const op: Extract<import("../src/shared/agent/generated/contracts.js").OperationSpec, { kind: "image" }> = {
    operationId: "op-img-1",
    outputSlot: "img",
    kind: "image",
    model: binding,
    inputs: [{ kind: "text", text: "minimal dot" }],
    maxCreateAttempts: 1,
    quotePerAttempt: { currency: "CNY", amountMinor: 13 },
    priceKind: "estimate",
    parameters: { aspectRatio: "16:9", resolution: "1536x864" },
  };
  db.prepare("INSERT INTO conversations(id,owner_id,title,created_seq,pi_session_id,created_at,updated_at) VALUES('c1','o1','t',1,'pi1','2026-12-15T06:00:00.000Z','2026-12-15T06:00:00.000Z')").run();
  db.prepare("INSERT INTO works(id,owner_id,conversation_id) VALUES('w1','o1','c1')").run();
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES('s1','{}','d1','2026-12-15T06:00:00.000Z')").run();
  db.prepare("INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,created_seq,created_at,updated_at) VALUES('p1','c1','o1','d1','{}','accepted','p','2026-12-16T00:00:00.000Z',1,'2026-12-15T06:00:00.000Z','2026-12-15T06:00:00.000Z')").run();
  db.prepare("INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,created_seq,created_at,updated_at) VALUES('r1','o1','c1','w1','s1','p1','t','running',1,'2026-12-15T06:00:00.000Z','2026-12-15T06:00:00.000Z')").run();
  db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state) VALUES('r1','op-img-1',?,'running')").run(JSON.stringify(op));
  db.prepare("INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor) VALUES('att-img-1','r1','op-img-1',1,'req-id-1','submit_started','running',0)").run();

  const imgPort = new ImageGenerationPort(db, blobs, () => "2026-12-15T06:00:00.000Z", {
    resolve: () => ({ profile: imgProfile, apiKey: "sk-offline-fixture-key" }),
    workRoot: path.join(dir, "img-work"),
    resolveHost: publicResolver,
  });
  const imgObs = await imgPort.submit(
    { runId: "r1", snapshotId: "s1", operationId: "op-img-1", attemptId: "att-img-1", requestIdentity: "req-id-1", operation: op, resolvedInputs: [] },
    issueSubmitPermit("att-img-1", 1),
  );
  assert.equal(imgObs.state, "failed");
  assert.match(imgObs.message ?? "", /1x1 与冻结参数 1536x864 不符/, "应完整走通同模块 undici POST 200 并进入图像尺寸校验，而非连接前 UND_ERR_INVALID_ARG");

  // 4) NewsNow 榜单读取（默认生产 fetch + 真实 pinned dispatcher）
  const newsClient = new NewsNowClient(
    { enabled: true, endpoint: `http://news.example.test:${port}`, sourceIds: ["weibo"], topics: [] },
    fetch,
    publicResolver,
  );
  const [snap] = await newsClient.readSources(["weibo"], 5);
  assert.equal(snap!.status, "success");
  assert.equal(snap!.items[0]!.title, "离线同源榜单验证");

  assert.ok(connectedHosts.length >= 4, "四条链路均须经已核验固定 IP 建立连接");
  assert.ok(connectedHosts.every(h => h.endsWith(`->${pinnedIp}:${port}`)), `所有连接目标必须锁定已核验 IP：${connectedHosts.join(",")}`);
  assert.deepEqual(seenPaths, ["/v1/models", "/v1/models", "/cdn/start", "/cdn/final.mp4", "/v1/images/generations", "/api/s"]);
});

test("供应商目录错误分类：精确区分 401 密钥拒绝、403 权限、404 路径、5xx 服务、非 JSON、DNS、超时与传输异常，通用失败绝不提示 Key 失效", async () => {
  const conn: ProviderConnection = {
    id: "conn-err-classify",
    name: "OpenAI",
    protocol: "openai",
    baseUrl: "https://api.example.test/v1",
    apiKey: "sk-offline-test",
    credentialConfigured: true,
    enabled: true,
    models: [],
  };
  const pubHost: HostResolver = async () => [{ address: "93.184.216.34", family: 4 }];

  // 仅 HTTP 401 提示核对 API Key，且保持 TEMPORARILY_UNAVAILABLE（不发 401 以免把工作台会话登出）
  await assert.rejects(
    readProviderDirectory(conn, async () => new Response("unauthorized", { status: 401 }), pubHost),
    (err: unknown) => err instanceof AgentError
      && err.code === "TEMPORARILY_UNAVAILABLE"
      && err.retryAction === "none"
      && /HTTP 401/.test(err.message)
      && /API Key|密钥/.test(err.message),
  );

  // 403 / 404 / 429 / 503 / 非 JSON / DNS / 超时 / 网络传输异常：一律不归因 Key 失效
  const nonKeyCases: Array<[string, typeof fetch, RegExp]> = [
    ["403", async () => new Response("forbidden", { status: 403 }), /无权.*HTTP 403/],
    ["404", async () => new Response("not found", { status: 404 }), /未找到型号目录端点.*HTTP 404/],
    ["429", async () => new Response("rate limit", { status: 429 }), /限流.*HTTP 429/],
    ["503", async () => new Response("unavailable", { status: 503 }), /暂未返回型号列表（HTTP 503）/],
    ["bad-json", async () => new Response("<html>502 Bad Gateway</html>", { status: 200 }), /不是有效 JSON/],
    ["dns-cause", async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo"), { code: "ENOTFOUND" }) }); }, /无法解析供应商域名/],
    ["timeout", async () => { throw new DOMException("timed out", "TimeoutError"); }, /超时/],
    ["connect-timeout-cause", async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" }) }); }, /超时/],
    ["transport", async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) }); }, /网络或传输异常/],
  ];

  for (const [label, mockFetch, expectedPattern] of nonKeyCases) {
    await assert.rejects(
      readProviderDirectory(conn, mockFetch, pubHost),
      (err: unknown) => {
        assert.ok(err instanceof AgentError, label);
        assert.equal(err.code, "TEMPORARILY_UNAVAILABLE", label);
        assert.match(err.message, expectedPattern, label);
        assert.doesNotMatch(err.message, /Key|密钥/i, `${label} 不应误导用户检查或更换 API Key：${err.message}`);
        return true;
      },
    );
  }
});
