import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TOKEN = "test-token";
const tmp = mkdtempSync(join(tmpdir(), "later-autosnap-test-"));
const rulesPath = join(tmp, "snapshot-domains.txt");
const wxRulesPath = join(tmp, "wx-domains.txt");
writeFileSync(rulesPath, "127.0.0.1\n");
writeFileSync(wxRulesPath, "# WeChat articles\nmp.weixin.qq.com\n");
process.env.LATER_TOKEN = TOKEN;
process.env.DB_PATH = join(tmp, "test.db");
process.env.LATER_AUTH_READ = "false";
process.env.SNAPSHOT_DOMAINS_FILE = rulesPath;
process.env.SNAPSHOT_FORMAT = "markdown";

const {
  parseDomainRules,
  loadDomainRules,
  matchesRule,
  shouldAutoSnapshot,
  snapshotFormatFromEnv,
  htmlToMarkdown,
  extractSnapshotFromHtml,
  fetchAutoSnapshot,
} = await import("../src/autosnapshot.ts");
const { requestListener } = await import("../src/server.ts");
const { closeDb } = await import("../src/db.ts");

const WECHAT_URL = "https://mp.weixin.qq.com/s/TESTID";
const WECHAT_HTML = `<!DOCTYPE html>
<html><head>
<title>页面标题</title>
<meta property="og:title" content="微信测试标题">
</head><body>
<h1 id="activity-name">  微信测试标题  </h1>
<a id="js_name"> 测试公众号 </a>
<em id="publish_time">2026-12-20</em>
<div id="js_content" class="rich_media_content">
  <div>
    <p>第一段内容，包含 <strong>加粗</strong> 和 <a href="/rel/link">相对链接</a>，以及更多用于满足最小长度要求的正文文字。</p>
    <p>第二段内容足够长以通过最小长度检查，这是一段普通的正文文本，用来测试提取效果；再补充一些文字确保长度超过八十字。</p>
    <p><img data-src="https://mmbiz.qpic.cn/mmbiz_png/test.png" alt="测试图片"></p>
  </div>
</div>
<div id="js_pc_qr_code">二维码区域不应出现在快照里</div>
</body></html>`;

test("domain rules file: one wildcard per line, host/host-path/full-URL matching", () => {
  assert.deepEqual(
    parseDomainRules("# comment\nmp.weixin.qq.com\n Example.COM \n\n*.foo.test\n"),
    ["mp.weixin.qq.com", "Example.COM", "*.foo.test"],
  );
  assert.equal(matchesRule(WECHAT_URL, "mp.weixin.qq.com"), true);
  assert.equal(matchesRule(WECHAT_URL, "weixin.qq.com"), false);
  assert.equal(matchesRule(WECHAT_URL, "*.weixin.qq.com"), true);
  assert.equal(matchesRule("https://weixin.qq.com/s/a", "*.weixin.qq.com"), false);
  assert.equal(matchesRule(WECHAT_URL, "mp.weixin.qq.com/s/*"), true);
  assert.equal(matchesRule(WECHAT_URL, "mp.weixin.qq.com/mp/*"), false);
  assert.equal(matchesRule(WECHAT_URL, "https://mp.weixin.qq.com/s/*"), true);
  assert.equal(matchesRule(WECHAT_URL, "http://mp.weixin.qq.com/s/*"), false);
  assert.equal(matchesRule("https://other.test/blog/post", "*/blog/*"), true);
  assert.equal(matchesRule("https://other.test/blog/post", "/blog/*"), true);
  assert.equal(matchesRule("https://other.test/x", "/blog/*"), false);
  assert.equal(matchesRule("https://a.example.com/x", "?.example.com"), true);
  assert.equal(matchesRule("https://ab.example.com/x", "?.example.com"), false);

  assert.deepEqual(loadDomainRules(join(tmp, "missing.txt")), []);
  assert.deepEqual(loadDomainRules(wxRulesPath), ["mp.weixin.qq.com"]);
  assert.equal(shouldAutoSnapshot(WECHAT_URL, { SNAPSHOT_DOMAINS_FILE: join(tmp, "missing.txt") }), false);
  assert.equal(shouldAutoSnapshot(WECHAT_URL, { SNAPSHOT_DOMAINS_FILE: wxRulesPath }), true);
  assert.equal(shouldAutoSnapshot("http://127.0.0.1:1234/article"), true);

  assert.equal(snapshotFormatFromEnv({}), "markdown");
  assert.equal(snapshotFormatFromEnv({ SNAPSHOT_FORMAT: "TEXT" }), "text");
  assert.equal(snapshotFormatFromEnv({ SNAPSHOT_FORMAT: "bogus" }), "markdown");
});

test("htmlToMarkdown: headings, inline formatting, links, lists, code, images", () => {
  const html = `<h2>Hi</h2><p>Hello <strong>bold</strong> and <a href="/x">link</a>.</p>
    <ul><li>one</li><li>two</li></ul>
    <pre><code>const a = 1;
  indented &lt;tag&gt;</code></pre>
    <p><img data-src="/pic.png" alt="pic"></p>`;
  const md = htmlToMarkdown(html, "https://example.com/article");
  assert.ok(md.includes("## Hi"));
  assert.ok(md.includes("**bold**"));
  assert.ok(md.includes("[link](https://example.com/x)"));
  assert.ok(md.includes("- one"));
  assert.ok(md.includes("- two"));
  assert.ok(md.includes("```"));
  assert.ok(md.includes("  indented <tag>"));
  assert.ok(md.includes("![pic](https://example.com/pic.png)"));
});

test("WeChat extraction: markdown + text, metadata header, excludes extra page chrome", () => {
  const res = extractSnapshotFromHtml(WECHAT_HTML, WECHAT_URL, { format: "markdown" });
  assert.equal(res.title, "微信测试标题");
  assert.equal(res.content_format, "markdown");
  assert.ok(res.content.startsWith("# 微信测试标题"));
  assert.ok(res.content.includes("- 来源: " + WECHAT_URL));
  assert.ok(res.content.includes("作者/公众号: 测试公众号"));
  assert.ok(res.content.includes("发布时间: 2026-12-20"));
  assert.ok(res.content.includes("**加粗**"));
  assert.ok(res.content.includes("[相对链接](https://mp.weixin.qq.com/rel/link)"));
  assert.ok(res.content.includes("![测试图片](https://mmbiz.qpic.cn/mmbiz_png/test.png)"));
  assert.ok(!res.content.includes("二维码区域"));

  const txt = extractSnapshotFromHtml(WECHAT_HTML, WECHAT_URL, { format: "text" });
  assert.equal(txt.content_format, "text");
  assert.ok(txt.content.startsWith("微信测试标题\n" + WECHAT_URL));
  assert.ok(txt.content.includes("作者/公众号: 测试公众号"));
  assert.ok(txt.content.includes("第一段内容"));
  assert.ok(!txt.content.includes("**加粗**"));
  assert.ok(!txt.content.includes("二维码区域"));
});

test("WeChat deleted/verification page without #js_content throws", () => {
  const dead = `<html><body><div class="weui-msg">The content has been deleted by the author.</div></body></html>`;
  assert.throws(
    () => extractSnapshotFromHtml(dead, "https://mp.weixin.qq.com/s/DEAD"),
    /WeChat article content not found/,
  );
});

test("generic page: og:title + <article> extraction excludes nav/footer", () => {
  const longText = "This is a sufficiently long paragraph of article body content. ".repeat(4);
  const html = `<html><head><title>Site Name</title><meta property="og:title" content="Generic Title"></head>
    <body><nav>NAVMARKER</nav><article><h1>Generic Heading</h1><p>${longText}</p></article><footer>FOOTERMARKER</footer></body></html>`;
  const res = extractSnapshotFromHtml(html, "https://example.com/post", { format: "markdown" });
  assert.equal(res.title, "Generic Title");
  assert.ok(res.content.includes("Generic Heading"));
  assert.ok(res.content.includes("article body content"));
  assert.ok(!res.content.includes("NAVMARKER"));
  assert.ok(!res.content.includes("FOOTERMARKER"));
});

test("fetchAutoSnapshot passes browser-like headers and supports injectable fetch", async () => {
  const longText = "Fetched body text that is long enough to pass the minimum content check. ".repeat(3);
  const html = `<html><head><title>Fetched Title</title></head><body><article><p>${longText}</p></article></body></html>`;
  let seen: { url: string; headers: Record<string, string> } | null = null;
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen = {
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
    };
    return {
      ok: true,
      status: 200,
      url: String(input),
      headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
      text: async () => html,
    } as unknown as Response;
  }) as typeof fetch;
  const res = await fetchAutoSnapshot("https://example.com/p", { format: "text", fetchImpl: fakeFetch });
  assert.ok(seen);
  assert.equal(seen!.url, "https://example.com/p");
  assert.ok(String(seen!.headers["User-Agent"]).includes("Mozilla/5.0"));
  assert.equal(res.title, "Fetched Title");
  assert.equal(res.content_format, "text");
  assert.ok(res.content.includes("Fetched body text"));
});

// ---- integration with the HTTP server ----

let appServer: Server;
let base: string;
let mockServer: Server;
let mockBase: string;
const mockHits = new Map<string, number>();

const ARTICLE_HTML = `<!DOCTYPE html><html><head>
<title>Fallback Title</title>
<meta property="og:title" content="自动快照测试标题">
<meta name="author" content="自动快照作者">
</head><body>
<header>HEADERMARKER</header>
<article><h1>自动快照测试标题</h1>
<p>自动快照测试正文，这是一段足够长的文章内容，用于验证后端在创建条目后会自动抓取原文并保存为快照。再补充一些文字来确保内容长度超过最小限制。</p>
</article></body></html>`;

before(async () => {
  mockServer = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0]!;
    mockHits.set(path, (mockHits.get(path) ?? 0) + 1);
    if (path === "/article") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(ARTICLE_HTML);
      return;
    }
    if (path === "/manual") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!DOCTYPE html><html><head><title>Manual Snapshot Title</title></head><body>
        <article><h1>Manual Snapshot Title</h1>
        <p>Manual snapshot article body with enough text to pass the minimum content check for extraction and storage in the snapshot table.</p>
        </article></body></html>`);
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  });
  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const maddr = mockServer.address();
  if (maddr && typeof maddr === "object") mockBase = `http://127.0.0.1:${maddr.port}`;

  appServer = createServer((req, res) => {
    void requestListener(req, res);
  });
  await new Promise<void>((resolve) => appServer.listen(0, "127.0.0.1", resolve));
  const addr = appServer.address();
  if (addr && typeof addr === "object") base = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => appServer.close(() => resolve()));
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

async function req(
  method: string,
  path: string,
  body?: unknown,
  token?: string,
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetch(base + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

const AUTH = (m: string, p: string, b?: unknown) => req(m, p, b, TOKEN);

async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs = 3000): Promise<T | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  return null;
}

test("integration: POST matching domain auto-fetches and stores snapshot; fills empty title", async () => {
  const created = await AUTH("POST", "/api/items", { url: `${mockBase}/article` });
  assert.equal(created.status, 201);
  assert.equal(created.json.content_format, null);
  assert.equal(created.json.title, null);

  const got = await waitFor(async () => {
    const g = await req("GET", `/api/items/${created.json.id}/content`);
    return g.status === 200 ? g : null;
  });
  assert.ok(got, "snapshot should be auto-created");
  assert.equal(got!.json.content_format, "markdown");
  assert.ok(got!.json.content.includes("# 自动快照测试标题"));
  assert.ok(got!.json.content.includes("作者/公众号: 自动快照作者"));
  assert.ok(got!.json.content.includes("自动快照测试正文"));
  assert.ok(!got!.json.content.includes("HEADERMARKER"));

  const item = await req("GET", `/api/items/${created.json.id}`);
  assert.equal(item.json.title, "自动快照测试标题");
  assert.equal(item.json.content_format, "markdown");
  assert.equal(typeof item.json.content_saved_at, "number");
});

test("integration: POST with inline snapshot is not auto-fetched/overwritten", async () => {
  const path = "/inline";
  const before = mockHits.get(path) ?? 0;
  const created = await AUTH("POST", "/api/items", {
    url: `${mockBase}${path}`,
    content: "inline snapshot body",
    content_format: "text",
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.content_format, "text");
  await new Promise((r) => setTimeout(r, 200));
  const got = await req("GET", `/api/items/${created.json.id}/content`);
  assert.equal(got.status, 200);
  assert.equal(got.json.content, "inline snapshot body");
  assert.equal(got.json.content_format, "text");
  assert.equal(mockHits.get(path) ?? 0, before);
});


test("integration: manual snapshot endpoint fetches on demand, needs token, overwrites", async () => {
  const originalRules = readFileSync(rulesPath, "utf8");
  writeFileSync(rulesPath, "");
  try {
    const created = await AUTH("POST", "/api/items", { url: `${mockBase}/manual` });
    assert.equal(created.status, 201);
    assert.equal(created.json.content_format, null);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal((await req("GET", `/api/items/${created.json.id}/content`)).status, 404);

    const noTok = await req("POST", `/api/items/${created.json.id}/snapshot`);
    assert.equal(noTok.status, 401);

    const snap = await AUTH("POST", `/api/items/${created.json.id}/snapshot`);
    assert.equal(snap.status, 200);
    assert.equal(snap.json.content_format, "markdown");
    const content = await req("GET", `/api/items/${created.json.id}/content`);
    assert.equal(content.status, 200);
    assert.ok(content.json.content.includes("Manual snapshot article body"));

    const withInline = await AUTH("POST", "/api/items", {
      url: `${mockBase}/manual`,
      content: "old inline snapshot",
      content_format: "text",
    });
    const overwritten = await AUTH("POST", `/api/items/${withInline.json.id}/snapshot`);
    assert.equal(overwritten.status, 200);
    assert.equal(overwritten.json.content_format, "markdown");
    const c2 = await req("GET", `/api/items/${withInline.json.id}/content`);
    assert.ok(c2.json.content.includes("Manual snapshot article body"));
    assert.notEqual(c2.json.content, "old inline snapshot");
  } finally {
    writeFileSync(rulesPath, originalRules);
  }
});


test("fetchAutoSnapshot: direct failure falls back to Browserless", async () => {
  const longText = "Fallback article body text long enough to pass the minimum length threshold. ".repeat(3);
  const blHtml = `<!DOCTYPE html><html><head><title>Fallback Title</title></head><body><article><h1>Fallback</h1><p>${longText}</p></article></body></html>`;
  const calls: Array<{ url: string; body?: string }> = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: typeof init?.body === "string" ? init.body : undefined });
    if (url.includes("/content?")) {
      return new Response(blHtml, {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }
    return new Response("blocked", { status: 403 });
  }) as unknown as typeof fetch;

  const res = await fetchAutoSnapshot("https://blocked.example/article", {
    format: "markdown",
    header: false,
    fetchImpl: fakeFetch,
    browserlessApiUrl: "https://bl.example",
    browserlessApiToken: "tok",
  });
  assert.equal(calls.length, 2);
  assert.ok(calls[0]!.url.startsWith("https://blocked.example/article"));
  assert.ok(calls[1]!.url.includes("/content?"));
  assert.ok(calls[1]!.url.includes("token=tok"));
  assert.ok(calls[1]!.body!.includes("https://blocked.example/article"));
  assert.equal(res.title, "Fallback Title");
  assert.ok(res.content.includes("Fallback article body text"));
  assert.ok(!res.content.startsWith("# Fallback Title"));
});

test("fetchAutoSnapshot: both direct and Browserless failure reports both errors", async () => {
  const fakeFetch = (async (input: string | URL | Request) => {
    if (String(input).includes("/content?")) return new Response("x", { status: 500 });
    return new Response("x", { status: 503 });
  }) as unknown as typeof fetch;
  await assert.rejects(
    () =>
      fetchAutoSnapshot("https://x.test/a", {
        fetchImpl: fakeFetch,
        browserlessApiUrl: "https://bl.example",
      }),
    /direct fetch failed.*browserless fallback failed/,
  );
});
