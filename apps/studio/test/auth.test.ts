import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { buildFrameApp } from "../src/server/agent/app.js";
import { createAgentRuntime } from "../src/server/agent/assembly.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import {
  StudioAuthenticator,
  createPasswordHash,
  readStudioAuthEnvironment,
} from "../src/server/auth.js";
import type { Bootstrap } from "../src/shared/agent/generated/contracts.js";

describe("studio authentication", () => {
  it("requires complete hashed credentials in production", () => {
    assert.throws(
      () => readStudioAuthEnvironment({}, { required: true, secureCookie: true }),
      /VIDEO_FACTORY_AUTH_USERNAME/,
    );
    assert.equal(readStudioAuthEnvironment({}, { required: false, secureCookie: false }), undefined);

    const auth = readStudioAuthEnvironment({
      VIDEO_FACTORY_AUTH_USERNAME: "owner",
      VIDEO_FACTORY_AUTH_PASSWORD_HASH: createPasswordHash("long password", Buffer.from("test-salt")),
      VIDEO_FACTORY_AUTH_SESSION_SECRET: "a-session-secret-with-at-least-32-characters",
    }, { required: true, secureCookie: true });

    assert.equal(auth?.username, "owner");
    assert.equal(auth?.secureCookie, true);
  });

  it("limits repeated failed logins for one client", async () => {
    let now = 1_000;
    const auth = new StudioAuthenticator({
      username: "owner",
      passwordHash: createPasswordHash("correct password", Buffer.from("test-salt")),
      sessionSecret: "a-session-secret-with-at-least-32-characters",
      secureCookie: false,
      loginAttemptLimit: 2,
      loginWindowMs: 1_000,
      now: () => now,
    });

    assert.equal(await auth.authenticate("owner", "wrong", "127.0.0.1"), "rejected");
    assert.equal(await auth.authenticate("owner", "wrong-again", "127.0.0.1"), "rejected");
    assert.equal(await auth.authenticate("owner", "correct password", "127.0.0.1"), "limited");
    now += 1_001;
    assert.deepEqual(await auth.authenticate("owner", "correct password", "127.0.0.1"), { id: "owner", username: "owner", sessionVersion: 0 });
  });

  it("counts concurrent login attempts before async verification, keeping the per-window cap", async () => {
    const auth = new StudioAuthenticator({
      username: "owner",
      passwordHash: createPasswordHash("correct password", Buffer.from("test-salt")),
      sessionSecret: "a-session-secret-with-at-least-32-characters",
      secureCookie: false,
      loginAttemptLimit: 5,
      loginWindowMs: 60_000,
      now: () => 1_000,
    });

    // 10 个并发失败请求：同步预计数使第 6 个起立即 limited；若计数滞后于 scrypt await，
    // 全部请求都会越过上限进入校验（回归即 10 拒 0 限）。
    const results = await Promise.all(
      Array.from({ length: 10 }, () => auth.authenticate("owner", "wrong", "127.0.0.1")),
    );
    assert.equal(results.filter(result => result === "rejected").length, 5);
    assert.equal(results.filter(result => result === "limited").length, 5);
  });

  it("rejects an expired signed session", () => {
    let now = 1_000;
    const auth = new StudioAuthenticator({
      username: "owner",
      passwordHash: createPasswordHash("correct password", Buffer.from("test-salt")),
      sessionSecret: "a-session-secret-with-at-least-32-characters",
      secureCookie: false,
      sessionTtlSeconds: 1,
      now: () => now,
    });
    const cookie = auth.createSessionCookie();

    assert.equal(auth.authenticatedAccount(cookie)?.username, "owner");
    now += 1_001;
    assert.equal(auth.authenticatedAccount(cookie)?.username, undefined);
  });

  it("revokes the session on logout; other sessions keep working", () => {
    let now = 1_000;
    const auth = new StudioAuthenticator({
      username: "owner",
      passwordHash: createPasswordHash("correct password", Buffer.from("test-salt")),
      sessionSecret: "a-session-secret-with-at-least-32-characters",
      secureCookie: false,
      sessionTtlSeconds: 3_600,
      now: () => now,
    });
    const cookie = auth.createSessionCookie();
    const otherCookie = auth.createSessionCookie();
    assert.equal(auth.authenticatedAccount(cookie)?.username, "owner");

    // 登出吊销当前会话：同一签名 Cookie（含被复制的）立即失效，其他会话不受影响。
    auth.revokeSession(cookie);
    assert.equal(auth.authenticatedAccount(cookie)?.username, undefined);
    assert.equal(auth.authenticatedAccount(otherCookie)?.username, "owner");

    // 伪造/无关 Cookie 不影响吊销逻辑，也不产生副作用。
    auth.revokeSession(undefined);
    auth.revokeSession("vf_session=tampered.payload.sig");
    assert.equal(auth.authenticatedAccount(otherCookie)?.username, "owner");

    // 吊销记录随会话自然过期被清理：过期后再签发同名 nonce 不会被误伤（nonce 随机，此处验证清理不抛错且校验如常）。
    now += 3_600_001;
    assert.equal(auth.authenticatedAccount(otherCookie)?.username, undefined);
    const fresh = auth.createSessionCookie();
    assert.equal(auth.authenticatedAccount(fresh)?.username, "owner");
  });

  it("caps loginWindows and revokedSessions maps by evicting expired then oldest entries", async () => {
    let now = 1_000;
    const auth = new StudioAuthenticator({
      username: "owner",
      passwordHash: createPasswordHash("correct password", Buffer.from("test-salt")),
      sessionSecret: "a-session-secret-with-at-least-32-characters",
      secureCookie: false,
      loginAttemptLimit: 1,
      loginWindowMs: 60_000,
      sessionTtlSeconds: 600,
      maxLoginWindows: 2,
      maxRevokedSessions: 2,
      now: () => now,
    });

    // loginWindows 上限为 2：插入第 3 个伪造来源时淘汰最老条目（c1），总大小受限于上限。
    assert.equal(await auth.authenticate("owner", "wrong", "c1"), "rejected");
    assert.equal(await auth.authenticate("owner", "wrong", "c1"), "limited");
    assert.equal(await auth.authenticate("owner", "wrong", "c2"), "rejected");
    assert.equal(await auth.authenticate("owner", "wrong", "c3"), "rejected");
    assert.equal(await auth.authenticate("owner", "wrong", "c2"), "limited");
    assert.equal(await auth.authenticate("owner", "wrong", "c3"), "limited");
    // c1 已被最老淘汰，因此再次尝试不会被原窗口阻断。
    assert.equal(await auth.authenticate("owner", "wrong", "c1"), "rejected");

    // revokedSessions 上限为 2：先淘汰过期，再淘汰最老条目。
    const s1 = auth.createSessionCookie();
    const s2 = auth.createSessionCookie();
    const s3 = auth.createSessionCookie();
    auth.revokeSession(s1);
    auth.revokeSession(s2);
    assert.equal(auth.authenticatedAccount(s1), undefined);
    assert.equal(auth.authenticatedAccount(s2), undefined);
    auth.revokeSession(s3);
    assert.equal(auth.authenticatedAccount(s3), undefined);
    assert.equal(auth.authenticatedAccount(s2), undefined);
    // s1 被最老淘汰（验证容量上限生效，不无限增长）。
    assert.equal(auth.authenticatedAccount(s1)?.username, "owner");
  });

  it("piggybacks role-filtered bootstrap on /api/auth/session with private no-store cache headers", async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-auth-session-"));
    const runtime = await createAgentRuntime({
      dataDir: dir,
      skillsRoot: defaultSkillsRoot,
      host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
      models: [
        {
          binding: {
            providerId: FAUX_PROVIDER,
            modelId: FAUX_TEXT_MODEL,
            connectionId: "conn-configured",
            configurationRevisionId: "rev-1",
          },
          name: "已配置模型",
          kind: "text",
          features: ["chat"],
          availability: "configured",
          verificationNote: "可用",
          isDefault: true,
        },
        {
          binding: {
            providerId: FAUX_PROVIDER,
            modelId: "faux-unverified",
            connectionId: "conn-unverified",
            configurationRevisionId: "rev-2",
          },
          name: "未验证模型",
          kind: "text",
          features: ["chat"],
          availability: "unverified",
          verificationNote: "待验证",
          isDefault: false,
        },
      ],
      defaultModelId: FAUX_TEXT_MODEL,
    });
    const origin = "http://studio.test";
    const password = "Session-bootstrap-fixture-2026";
    const app = buildFrameApp({
      agent: { service: runtime.service, resolveOwner: () => undefined, uiOrigin: origin },
      auth: {
        username: "owner",
        passwordHash: createPasswordHash(password, Buffer.from("test-salt")),
        sessionSecret: "a-session-secret-with-at-least-32-characters",
        secureCookie: false,
      },
    });
    t.after(async () => {
      await app.close();
      await runtime.close();
      await rm(dir, { force: true, recursive: true });
    });

    // 未登录请求：返回 private, no-store，不附带 bootstrap。
    const anon = await app.inject({ url: "/api/auth/session" });
    assert.equal(anon.statusCode, 200);
    assert.equal(anon.headers["cache-control"], "private, no-store");
    assert.deepEqual(anon.json(), { enabled: true, authenticated: false });

    const login = async (username: string) => {
      const response = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        headers: {
          origin,
          host: "studio.test",
          "content-type": "application/json",
          "x-video-factory-request": "studio",
        },
        payload: { username, password },
      });
      assert.equal(response.statusCode, 200, response.body);
      return String(response.headers["set-cookie"]).split(";")[0]!;
    };

    // 管理员会话：附带完整 bootstrap，与 /api/agent/v1/bootstrap 完全一致。
    const adminCookie = await login("owner");
    const adminSession = await app.inject({ url: "/api/auth/session", headers: { cookie: adminCookie } });
    const adminBootstrap = await app.inject({ url: "/api/agent/v1/bootstrap", headers: { cookie: adminCookie } });
    assert.equal(adminSession.statusCode, 200);
    assert.equal(adminSession.headers["cache-control"], "private, no-store");
    const adminBody = adminSession.json() as { enabled: boolean; authenticated: boolean; username: string; ownerId: string; bootstrap?: Bootstrap };
    assert.equal(adminBody.enabled, true);
    assert.equal(adminBody.authenticated, true);
    assert.equal(adminBody.username, "owner");
    assert.deepEqual(adminBody.bootstrap, adminBootstrap.json());
    assert.equal(adminBody.bootstrap?.accountRole, "admin");
    assert.equal(adminBody.bootstrap?.models.length, 2);

    // 创作者会话：仅返回 availability === "configured" 的模型，与 /api/agent/v1/bootstrap 一致。
    const created = await app.inject({
      method: "POST",
      url: "/api/agent/v1/settings/accounts",
      headers: {
        origin,
        host: "studio.test",
        cookie: adminCookie,
        "content-type": "application/json",
        "x-video-factory-request": "studio",
      },
      payload: {
        commandId: "create-creator-1",
        expectedRevision: 1,
        username: "creator-1",
        password,
        role: "creator",
      },
    });
    assert.equal(created.statusCode, 201, created.body);

    const creatorCookie = await login("creator-1");
    const creatorSession = await app.inject({ url: "/api/auth/session", headers: { cookie: creatorCookie } });
    const creatorBootstrap = await app.inject({ url: "/api/agent/v1/bootstrap", headers: { cookie: creatorCookie } });
    assert.equal(creatorSession.statusCode, 200);
    assert.equal(creatorSession.headers["cache-control"], "private, no-store");
    const creatorBody = creatorSession.json() as { enabled: boolean; authenticated: boolean; username: string; ownerId: string; bootstrap?: Bootstrap };
    assert.equal(creatorBody.enabled, true);
    assert.equal(creatorBody.authenticated, true);
    assert.equal(creatorBody.username, "creator-1");
    assert.deepEqual(creatorBody.bootstrap, creatorBootstrap.json());
    assert.equal(creatorBody.bootstrap?.accountRole, "creator");
    assert.deepEqual(creatorBody.bootstrap?.models.map(model => model.binding.modelId), [FAUX_TEXT_MODEL]);
  });

  it("attaches bootstrap in local mode only for loopback requests with a resolved owner", async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-local-session-"));
    const runtime = await createAgentRuntime({
      dataDir: dir,
      skillsRoot: defaultSkillsRoot,
      host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
      models: [
        {
          binding: {
            providerId: FAUX_PROVIDER,
            modelId: FAUX_TEXT_MODEL,
            connectionId: "conn-local",
            configurationRevisionId: "rev-local",
          },
          name: "本地模型",
          kind: "text",
          features: ["chat"],
          availability: "configured",
          verificationNote: "本地可用",
          isDefault: true,
        },
      ],
      defaultModelId: FAUX_TEXT_MODEL,
    });
    let currentOwner: string | undefined = "local-owner";
    const app = buildFrameApp({
      agent: { service: runtime.service, resolveOwner: () => currentOwner, uiOrigin: "http://127.0.0.1:4318" },
    });
    t.after(async () => {
      await app.close();
      await runtime.close();
      await rm(dir, { force: true, recursive: true });
    });

    const expectedBootstrap = (await app.inject({ url: "/api/agent/v1/bootstrap", remoteAddress: "127.0.0.1" })).json();

    for (const remoteAddress of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      const loopback = await app.inject({ url: "/api/auth/session", remoteAddress });
      assert.equal(loopback.statusCode, 200);
      assert.equal(loopback.headers["cache-control"], "private, no-store");
      assert.deepEqual(loopback.json(), { enabled: false, authenticated: true, bootstrap: expectedBootstrap });
    }

    // 非环回直连或经受信任反代转发的外部客户端，严禁附带本地 bootstrap。
    const remote = await app.inject({ url: "/api/auth/session", remoteAddress: "203.0.113.10" });
    assert.equal(remote.statusCode, 200);
    assert.equal(remote.headers["cache-control"], "private, no-store");
    assert.deepEqual(remote.json(), { enabled: false, authenticated: true });

    const proxied = await app.inject({
      url: "/api/auth/session",
      remoteAddress: "127.0.0.1",
      headers: { "x-forwarded-for": "203.0.113.10" },
    });
    assert.equal(proxied.statusCode, 200);
    assert.equal(proxied.headers["cache-control"], "private, no-store");
    assert.deepEqual(proxied.json(), { enabled: false, authenticated: true });

    // resolveOwner 为空时也不附带 bootstrap。
    currentOwner = "";
    const emptyOwner = await app.inject({ url: "/api/auth/session", remoteAddress: "127.0.0.1" });
    assert.equal(emptyOwner.statusCode, 200);
    assert.equal(emptyOwner.headers["cache-control"], "private, no-store");
    assert.deepEqual(emptyOwner.json(), { enabled: false, authenticated: true });
  });

  it("does not allow a valid login on another account from the same IP to reset failed-login rate limiting", async () => {
    const adminHash = createPasswordHash("admin-secret", Buffer.from("salt-admin"));
    const creatorHash = createPasswordHash("creator-secret", Buffer.from("salt-creator"));
    const accounts = new Map([
      ["admin", { id: "u-admin", username: "admin", sessionVersion: 0, disabledAt: null, passwordHash: adminHash }],
      ["creator", { id: "u-creator", username: "creator", sessionVersion: 0, disabledAt: null, passwordHash: creatorHash }],
    ]);
    const auth = new StudioAuthenticator({
      username: "admin",
      passwordHash: adminHash,
      sessionSecret: "a-session-secret-with-at-least-32-characters",
      secureCookie: false,
      loginAttemptLimit: 3,
      loginWindowMs: 60_000,
      findAccount: name => accounts.get(name),
      now: () => 1_000,
    });

    assert.equal(await auth.authenticate("admin", "wrong-1", "10.0.0.9"), "rejected");
    assert.equal(await auth.authenticate("admin", "wrong-2", "10.0.0.9"), "rejected");
    // 同 IP 用另一个合法账号登录成功，不得清零对 admin 的失败计数。
    assert.deepEqual(await auth.authenticate("creator", "creator-secret", "10.0.0.9"), {
      id: "u-creator",
      username: "creator",
      sessionVersion: 0,
    });
    assert.equal(await auth.authenticate("admin", "wrong-3", "10.0.0.9"), "rejected");
    assert.equal(await auth.authenticate("admin", "admin-secret", "10.0.0.9"), "limited");
  });

  it("issues SameSite=Lax cookies and refreshes sliding TTL with the same nonce once half elapsed", () => {
    let now = 10_000;
    const auth = new StudioAuthenticator({
      username: "owner",
      passwordHash: createPasswordHash("correct password", Buffer.from("test-salt")),
      sessionSecret: "a-session-secret-with-at-least-32-characters",
      secureCookie: true,
      sessionTtlSeconds: 1_000,
      now: () => now,
    });

    const initialCookie = auth.createSessionCookie();
    assert.match(initialCookie, /SameSite=Lax/);
    assert.doesNotMatch(initialCookie, /SameSite=Strict/);
    assert.equal(auth.maybeRefreshSessionCookie(initialCookie), null, "刚签发剩余超过一半有效期时不重复续签");

    // 过半（已消耗 501s，剩余 499s <= 500s）：触发滑动续签，过期时间顺延且复用同一 nonce。
    now += 501_000;
    const refreshedCookie = auth.maybeRefreshSessionCookie(initialCookie);
    assert.ok(refreshedCookie, "剩余 <=50% TTL 时应触发滑动续签");
    assert.match(refreshedCookie, /SameSite=Lax/);
    assert.equal(auth.sessionExpiryMs(refreshedCookie), now + 1_000_000);
    assert.equal(auth.authenticatedAccount(refreshedCookie)?.username, "owner");

    // 原 Cookie 过了旧有效期后失效，续签后的 Cookie 仍有效。
    now += 500_000;
    assert.equal(auth.authenticatedAccount(initialCookie), undefined);
    assert.equal(auth.authenticatedAccount(refreshedCookie)?.username, "owner");

    // 复用同一 nonce：对续签后的 Cookie 吊销也会使同会话所有未过期副本立即失效。
    now = 511_000;
    const secondRefresh = auth.maybeRefreshSessionCookie(initialCookie)!;
    assert.ok(secondRefresh);
    auth.revokeSession(secondRefresh);
    assert.equal(auth.authenticatedAccount(secondRefresh), undefined);
    assert.equal(auth.authenticatedAccount(initialCookie), undefined);
  });

  it("F-01: revoking an older pre-refresh cookie keeps sliding-refreshed copies revoked past the old expiresAt", () => {
    let now = 10_000;
    const auth = new StudioAuthenticator({
      username: "owner",
      passwordHash: createPasswordHash("correct password", Buffer.from("test-salt")),
      sessionSecret: "a-session-secret-with-at-least-32-characters",
      secureCookie: true,
      sessionTtlSeconds: 1_000,
      now: () => now,
    });

    // T=10s 签发旧 Cookie（expiresAt = 1,010,000）
    const oldCookie = auth.createSessionCookie();
    // T=600s 滑动续签产生同 nonce 新副本（expiresAt = 1,600,000）
    now = 600_000;
    const refreshedCopy = auth.maybeRefreshSessionCookie(oldCookie);
    assert.ok(refreshedCopy);
    assert.equal(auth.authenticatedAccount(refreshedCopy)?.username, "owner");

    // T=700s 某标签页持旧 Cookie 发起退出吊销（此时 revokeUntil 至少延至 700,000 + 1,000,000 = 1,700,000）
    now = 700_000;
    auth.revokeSession(oldCookie);
    assert.equal(auth.authenticatedAccount(oldCookie), undefined);
    assert.equal(auth.authenticatedAccount(refreshedCopy), undefined);

    // T=1,100s（已超过旧 Cookie 的 expiresAt=1,010,000，但仍在续签副本 1,600,000 有效期内）：
    // 触发另一条会话吊销执行 purgeRevokedSessions，续签副本绝不能复活！
    now = 1_100_000;
    const unrelatedSession = auth.createSessionCookie();
    auth.revokeSession(unrelatedSession);
    assert.equal(auth.authenticatedAccount(refreshedCopy), undefined, "已吊销会话的滑动续签副本不得在旧 expiresAt 过后复活");
  });
});
