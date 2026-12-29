import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, "../../..");
const deployScript = path.join(repoRoot, "scripts/deploy-frame.sh");
const repoTemplate = path.join(repoRoot, "deploy/nginx/video.wangjinkun333.me.conf");

let tempDir = "";

before(async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), "frame-nginx-check-"));
});

after(async () => {
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
});

async function runNginxCheck(
  sitePath: string,
  opts: { strict?: boolean; templatePath?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FRAME_NGINX_CHECK_ONLY: "1",
    FRAME_NGINX_SITE: sitePath,
    FRAME_NGINX_TEMPLATE: opts.templatePath ?? repoTemplate,
    ...(opts.strict === undefined ? {} : { FRAME_STRICT_NGINX_CHECK: opts.strict ? "1" : "0" }),
  };
  try {
    const { stdout, stderr } = await execFileAsync("bash", [deployScript], { cwd: repoRoot, env });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    };
  }
}

describe("U1.6 · scripts/deploy-frame.sh 只读 Nginx 路由核对（精准继承与零配置泄露）", () => {
  test("脚本语法与仓库模板 deploy/nginx/video.wangjinkun333.me.conf 严格检查通过", async () => {
    const syntax = await execFileAsync("bash", ["-n", deployScript], { cwd: repoRoot });
    assert.equal(syntax.stderr, "");

    const res = await runNginxCheck(repoTemplate);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /Nginx route check OK/);
    assert.match(res.stdout, /sse_events/);
    assert.match(res.stdout, /upload_init/);
    assert.match(res.stdout, /upload_chunk_put/);
    assert.match(res.stdout, /upload_complete/);
  });

  test("北京站风格有效配置（proxy_buffering off 仅写在 location / 与上传 location，而非 server 顶层）严格检查退出 0", async () => {
    const site = path.join(tempDir, "beijing-valid.conf");
    await writeFile(site, `
server {
    listen 80;
    server_name video.wangjinkun333.me;
    location / { return 301 https://$server_name$request_uri; }
}
server {
    listen 443 ssl http2;
    server_name video.wangjinkun333.me;
    client_max_body_size 128m;
    proxy_read_timeout 600s;
    proxy_send_timeout 600s;
    client_body_timeout 300s;

    location ~ "^/api/agent/v1/conversations/[^/]+/(?:uploads|upload-sessions(?:/.*)?)$" {
        if ($request_method = OPTIONS) {
            return 204;
        }
        client_max_body_size 1025m;
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_pass http://127.0.0.1:4317;
    }

    location / {
        proxy_buffering off;
        proxy_pass http://127.0.0.1:4317;
    }
}
`, "utf8");

    const res = await runNginxCheck(site);
    assert.equal(res.code, 0, `北京站有效配置不应误报 SSE：${res.stderr}`);
    assert.match(res.stdout, /Nginx route check OK/);
  });

  test("旧版仅覆盖 /uploads 站点：严格模式退出 1 并列出全部 3 个失败上传探针；普通告警模式仅告警不中断（退出 0）", async () => {
    const site = path.join(tempDir, "legacy-uploads-only.conf");
    await writeFile(site, `
server {
    listen 443 ssl http2;
    server_name video.wangjinkun333.me;
    client_max_body_size 256m;

    location ~ ^/api/agent/v1/conversations/[^/]+/uploads$ {
        client_max_body_size 1025m;
        proxy_request_buffering off;
        proxy_buffering off;
        proxy_pass http://127.0.0.1:4317;
    }

    location / {
        proxy_buffering off;
        proxy_pass http://127.0.0.1:4317;
    }
}
`, "utf8");

    const strictRes = await runNginxCheck(site, { strict: true });
    assert.equal(strictRes.code, 1);
    assert.match(strictRes.stderr, /probe=upload_init .*directive=proxy_request_buffering effective=on expected=off/);
    assert.match(strictRes.stderr, /probe=upload_chunk_put .*directive=proxy_request_buffering effective=on expected=off/);
    assert.match(strictRes.stderr, /probe=upload_complete .*directive=proxy_request_buffering effective=on expected=off/);
    assert.doesNotMatch(strictRes.stderr, /probe=sse_events/);
    assert.doesNotMatch(strictRes.stderr, /probe=upload_legacy/);

    // 普通部署告警模式（strict=0）：打印结构化告警，但退出 0 不中断部署。
    const warnRes = await runNginxCheck(site, { strict: false });
    assert.equal(warnRes.code, 0);
    assert.match(warnRes.stderr, /mode=warn/);
    assert.match(warnRes.stderr, /probe=upload_init/);
    assert.match(warnRes.stderr, /probe=upload_chunk_put/);
    assert.match(warnRes.stderr, /probe=upload_complete/);
  });

  test("SSE 缺失 proxy_buffering off（含 ^~ 前缀压过正则与嵌套块）时严格检查退出 1 并指明 sse_events", async () => {
    const brokenSse = path.join(tempDir, "broken-sse.conf");
    await writeFile(brokenSse, `
server {
    listen 443 ssl http2;
    server_name video.wangjinkun333.me;

    location ~ ^/api/agent/v1/conversations/[^/]+/(?:uploads|upload-sessions(?:/.*)?)$ {
        client_max_body_size 0;
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_pass http://127.0.0.1:4317;
    }

    location / {
        proxy_pass http://127.0.0.1:4317;
    }
}
`, "utf8");
    const res1 = await runNginxCheck(brokenSse, { strict: true });
    assert.equal(res1.code, 1);
    assert.match(res1.stderr, /probe=sse_events matched=prefix directive=proxy_buffering effective=on expected=off/);
    assert.doesNotMatch(res1.stderr, /probe=upload_/);

    // 验证 Nginx 匹配优先级：^~ 前缀压过后续正则 ~，因此 /events 命中 ^~ 的 proxy_buffering on。
    const prefixWins = path.join(tempDir, "prefix-stop-wins.conf");
    await writeFile(prefixWins, `
server {
    listen 443 ssl http2;
    proxy_buffering off;

    location ^~ /api/agent/v1/conversations/conv_probe/events {
        proxy_buffering on;
        proxy_pass http://127.0.0.1:4317;
    }

    location ~ /events$ {
        proxy_buffering off;
        proxy_pass http://127.0.0.1:4317;
    }

    location ~ ^/api/agent/v1/conversations/[^/]+/(?:uploads|upload-sessions(?:/.*)?)$ {
        client_max_body_size 1025m;
        proxy_request_buffering off;
        proxy_pass http://127.0.0.1:4317;
    }
}
`, "utf8");
    const res2 = await runNginxCheck(prefixWins, { strict: true });
    assert.equal(res2.code, 1);
    assert.match(res2.stderr, /probe=sse_events matched=prefix_stop directive=proxy_buffering effective=on expected=off/);
  });

  test("零配置泄露：失败站点包含自定义敏感请求头时，stdout 与 stderr 绝不输出任何原始头或统一 diff", async () => {
    const leakySite = path.join(tempDir, "secret-header-site.conf");
    await writeFile(leakySite, `
server {
    listen 443 ssl http2;
    server_name video.wangjinkun333.me;
    proxy_set_header X-Secret-Token "SECRET_HEADER_SHOULD_NEVER_LEAK";

    location ~ ^/api/agent/v1/conversations/[^/]+/uploads$ {
        proxy_set_header X-Secret-Token "SECRET_HEADER_SHOULD_NEVER_LEAK";
        client_max_body_size 1025m;
        proxy_request_buffering off;
        proxy_pass http://127.0.0.1:4317;
    }

    location / {
        proxy_set_header Authorization "Bearer SECRET_HEADER_SHOULD_NEVER_LEAK";
        proxy_pass http://127.0.0.1:4317;
    }
}
`, "utf8");

    const res = await runNginxCheck(leakySite, { strict: true });
    assert.equal(res.code, 1);
    const combined = `${res.stdout}\n${res.stderr}`;
    assert.ok(!combined.includes("SECRET_HEADER_SHOULD_NEVER_LEAK"), "绝不能泄露敏感头值");
    assert.ok(!combined.includes("X-Secret-Token"), "绝不能泄露自定义请求头名称");
    assert.ok(!combined.includes("proxy_set_header"), "绝不能回显原始 proxy_set_header 配置行");
    assert.ok(!combined.includes("@@"), "绝不能打印 unified diff 原始内容");
    assert.match(res.stderr, /probe=sse_events/);
    assert.match(res.stderr, /probe=upload_init/);
    assert.match(res.stderr, /probe=upload_chunk_put/);
    assert.match(res.stderr, /probe=upload_complete/);
  });
});
