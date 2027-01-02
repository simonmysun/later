/**
 * Server-side automatic original-content snapshots.
 *
 * When SNAPSHOT_DOMAINS_FILE has matching rules, items created with a matching URL and no
 * snapshot get fetched in the background (plain HTTP GET, no browser). The HTML
 * is converted to markdown or plain text and stored via the normal snapshot
 * storage. Supports WeChat official-account article pages (#js_content) as well
 * as generic <article>/<main>/<body> pages.
 *
 * Env:
 *   SNAPSHOT_DOMAINS_FILE  rules file (default ./data/snapshot-domains.txt),
 *                          one wildcard pattern per line. Lines starting with #
 *                          are ignored; a missing/empty file disables. Patterns
 *                          are matched against the hostname (no `/`), host+path
 *                          (`mp.weixin.qq.com/s/*`, or path-only `/blog/*`), or
 *                          full URL (`https://...`). `*` matches any characters
 *                          and `?` one character.
 *   SNAPSHOT_FORMAT        markdown (default) | text
 */

import { readFileSync } from "node:fs";
import type { DB } from "./db.ts";
import {
  getItemContent,
  setItemContent,
  updateItem,
  type ContentFormat,
  type ItemResponse,
} from "./items.ts";

const MAX_SNAPSHOT_CHARS = 500_000;
const MIN_CONTENT_CHARS = 80;
const FETCH_TIMEOUT_MS = 20_000;
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0";

// ---- domain rules ----

export function parseDomainRules(raw: string | undefined): string[] {
  return String(raw ?? "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.startsWith("#"));
}

export function domainRulesFileFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return env["SNAPSHOT_DOMAINS_FILE"]?.trim() || "./data/snapshot-domains.txt";
}

/** Read and parse the wildcard rules file. Missing/unreadable file => []. */
export function loadDomainRules(filePath?: string): string[] {
  const path = filePath ?? domainRulesFileFromEnv();
  if (!path) return [];
  try {
    return parseDomainRules(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
}

function wildcardToRegExp(pattern: string): RegExp {
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${source}$`, "i");
}

export function matchesRule(urlStr: string, rule: string): boolean {
  const pattern = rule.trim();
  if (!pattern) return false;
  let u: URL;
  try {
    u = new URL(urlStr);
  } catch {
    return false;
  }
  const re = wildcardToRegExp(pattern);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(pattern)) {
    return re.test(u.href) || re.test(urlStr);
  }
  if (pattern.includes("/")) {
    if (pattern.startsWith("/")) return re.test(u.pathname + u.search);
    return re.test(u.host + u.pathname + u.search);
  }
  return re.test(u.hostname) || re.test(u.host);
}

export function shouldAutoSnapshot(urlStr: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const rules = loadDomainRules(domainRulesFileFromEnv(env));
  return rules.some((rule) => matchesRule(urlStr, rule));
}

export function snapshotFormatFromEnv(env: NodeJS.ProcessEnv = process.env): ContentFormat {
  return env["SNAPSHOT_FORMAT"]?.trim().toLowerCase() === "text" ? "text" : "markdown";
}

// ---- HTML helpers ----

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  rsquo: "\u2019",
  lsquo: "\u2018",
  ldquo: "\u201c",
  rdquo: "\u201d",
};

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => safeCodePoint(parseInt(dec, 10)))
    .replace(/&([a-z][a-z0-9]*);/gi, (m, name: string) => {
      const key = name.toLowerCase();
      return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key]! : m;
    });
}

function safeCodePoint(cp: number): string {
  if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return "";
  try {
    return String.fromCodePoint(cp);
  } catch {
    return "";
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripComments(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, " ");
}

function stripTags(html: string): string {
  return html.replace(/<[^>]*>/g, " ");
}

const SKIP_BLOCKS = [
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "canvas",
  "iframe",
  "object",
  "embed",
  "video",
  "audio",
  "form",
  "button",
  "nav",
  "aside",
  "footer",
];

function stripUnwantedBlocks(html: string): string {
  let s = html;
  for (const tag of SKIP_BLOCKS) {
    const re = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, "gi");
    s = s.replace(re, " ");
  }
  return s;
}

/** Parse attributes from an opening tag string (e.g. `<a href="...">`). */
function attrsOf(openTag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const s = openTag
    .replace(/^<\s*\/?\s*[a-zA-Z][\w:-]*/, "")
    .replace(/\/?>\s*$/, "");
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    const name = m[1]!.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(attrs, name)) continue;
    attrs[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return attrs;
}

/** Given contentStart right after an opening tag, return its inner HTML. */
function innerForTag(html: string, tag: string, contentStart: number): string | null {
  const re = new RegExp(`<\\s*(/?)\\s*${escapeRegExp(tag)}\\b[^>]*>`, "gi");
  re.lastIndex = contentStart;
  let depth = 1;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const full = m[0];
    if (/^<\s*\//.test(full)) {
      depth -= 1;
    } else if (!/\/\s*>$/.test(full)) {
      depth += 1;
    }
    if (depth === 0) return html.slice(contentStart, m.index);
  }
  return null;
}

function findElementByAttr(html: string, attr: string, value: string): string | null {
  const re = /<([a-zA-Z][\w:-]*)(\s[^>]*)?>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const openTag = m[0];
    if (/\/\s*>$/.test(openTag)) continue;
    const attrs = attrsOf(openTag);
    if ((attrs[attr] ?? "").toLowerCase() !== value.toLowerCase()) continue;
    const inner = innerForTag(html, m[1]!, re.lastIndex);
    if (inner !== null) return inner;
  }
  return null;
}

function findLongestElement(
  html: string,
  tag: string,
  predicate?: (attrs: Record<string, string>) => boolean,
): string | null {
  const re = new RegExp(`<${escapeRegExp(tag)}\\b([^>]*)>`, "gi");
  let best: string | null = null;
  let bestLen = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const openTag = m[0];
    if (/\/\s*>$/.test(openTag)) continue;
    if (predicate) {
      const attrs = attrsOf(openTag);
      if (!predicate(attrs)) continue;
    }
    const inner = innerForTag(html, tag, re.lastIndex);
    if (inner === null) continue;
    const len = stripTags(inner).trim().length;
    if (len > bestLen) {
      best = inner;
      bestLen = len;
    }
  }
  return best;
}

function metaContent(html: string, key: string): string {
  const re = /<meta\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const attrs = attrsOf(m[0]);
    if (attrs["property"] === key || attrs["name"] === key) {
      const content = (attrs["content"] ?? "").trim();
      if (content) return content;
    }
  }
  return "";
}

function titleTagContent(html: string): string {
  const m = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  if (!m) return "";
  return decodeEntities(stripTags(m[1]!)).replace(/\s+/g, " ").trim();
}

function plainTextOfFragment(html: string): string {
  return decodeEntities(stripTags(html)).replace(/\s+/g, " ").trim();
}

function elementTextById(html: string, id: string): string {
  const inner = findElementByAttr(html, "id", id);
  if (inner === null) return "";
  return plainTextOfFragment(inner);
}

function isWeChatHost(pageUrl: string): boolean {
  try {
    return new URL(pageUrl).hostname.toLowerCase() === "mp.weixin.qq.com";
  } catch {
    return false;
  }
}

function resolveUrl(raw: string, pageUrl: string): string {
  try {
    return new URL(raw, pageUrl).href;
  } catch {
    return raw;
  }
}

// ---- HTML -> text / markdown ----

/** Convert an HTML fragment to readable plain text. */
export function htmlToPlainText(fragment: string): string {
  let s = stripUnwantedBlocks(stripComments(fragment));
  s = s.replace(/<(br|hr)\s*\/?>/gi, "\n");
  s = s.replace(/<li\b[^>]*>/gi, "\n- ");
  s = s.replace(
    /<\/?(p|div|section|article|header|main|figure|figcaption|blockquote|pre|ul|ol|li|tr|table|h[1-6]|dt|dd)\b[^>]*>/gi,
    "\n",
  );
  s = s.replace(/<img\b[^>]*>/gi, (tag) => {
    const alt = attrsOf(tag)["alt"] ?? "";
    return alt ? ` ${alt} ` : " ";
  });
  s = stripTags(s);
  s = decodeEntities(s);
  s = s.replace(/[ \t\f\v\r]+/g, " ");
  s = s
    .split("\n")
    .map((line) => line.trim())
    .join("\n");
  s = s.replace(/\n{3,}/g, "\n\n").trim();
  return s;
}

/** Convert an HTML fragment to Markdown (best-effort, no dependencies). */
export function htmlToMarkdown(fragment: string, pageUrl: string): string {
  let s = stripUnwantedBlocks(stripComments(fragment));

  // Preserve fenced code blocks through the whitespace cleanup below.
  const preBlocks: string[] = [];
  s = s.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/gi, (_m, inner: string) => {
    const code = decodeEntities(stripTags(inner))
      .replace(/\r\n?/g, "\n")
      .replace(/\n+$/, "");
    const idx = preBlocks.push(code) - 1;
    return `\n\n\u0000PRE${idx}\u0000\n\n`;
  });

  // Inline code.
  s = s.replace(/<code\b[^>]*>([\s\S]*?)<\/code\s*>/gi, (_m, inner: string) => {
    const code = decodeEntities(stripTags(inner)).replace(/\s+/g, " ").trim();
    return code ? "`" + code + "`" : "";
  });

  // Images (prefer lazy-loading data-src attributes).
  s = s.replace(/<img\b[^>]*>/gi, (tag) => {
    const attrs = attrsOf(tag);
    const raw = attrs["data-src"] || attrs["data-original"] || attrs["src"] || "";
    if (!raw || raw.startsWith("data:")) return "";
    const alt = (attrs["alt"] ?? "").replace(/[\[\]]/g, "").trim();
    return `![${alt}](${resolveUrl(raw, pageUrl)})`;
  });

  // Headings.
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi, (_m, level: string, inner: string) => {
    const text = decodeEntities(stripTags(inner)).replace(/\s+/g, " ").trim();
    return text ? `\n\n${"#".repeat(Number(level))} ${text}\n\n` : "";
  });

  // Bold / italic.
  const inlineTags: Array<[string, string]> = [
    ["strong", "**"],
    ["b", "**"],
    ["em", "*"],
    ["i", "*"],
  ];
  for (const [tag, marker] of inlineTags) {
    const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}\\s*>`, "gi");
    s = s.replace(re, (_m, inner: string) => {
      const text = decodeEntities(stripTags(inner)).trim();
      return text ? marker + text + marker : "";
    });
  }

  // Links.
  s = s.replace(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi, (_m, attrStr: string, inner: string) => {
    const attrs = attrsOf(`<a ${attrStr}>`);
    const href = attrs["href"] ?? "";
    const text = decodeEntities(stripTags(inner)).replace(/\s+/g, " ").trim();
    if (!href || href.startsWith("javascript:") || href === "#") return text;
    const abs = resolveUrl(href, pageUrl);
    return `[${text || abs}](${abs})`;
  });

  // Block-level structure.
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<hr\s*\/?>/gi, "\n\n---\n\n");
  s = s.replace(/<li\b[^>]*>/gi, "\n- ");
  s = s.replace(/<\/(li|tr)\s*>/gi, "\n");
  s = s.replace(/<\/(td|th)\s*>/gi, " | ");
  s = s.replace(
    /<\/(p|div|section|article|main|header|figure|figcaption|blockquote|ul|ol|table|dt|dd)\s*>/gi,
    "\n\n",
  );

  // Strip remaining tags, decode entities, normalize whitespace.
  s = stripTags(s);
  s = decodeEntities(s);
  s = s.replace(/[ \t\f\v\r]+/g, " ");
  s = s.replace(/ *\n */g, "\n");
  s = s.replace(/\n{3,}/g, "\n\n");

  // Restore fenced code blocks.
  s = s.replace(/\u0000PRE(\d+)\u0000/g, (_m, idx: string) => {
    const code = preBlocks[Number(idx)];
    return "```\n" + (code ?? "") + "\n```";
  });
  s = s.replace(/\n{3,}/g, "\n\n");
  return s.trim();
}

// ---- extraction ----

export interface SnapshotExtractOptions {
  format?: ContentFormat;
  fallbackTitle?: string;
  /** Include the snapshot metadata header (default true). */
  header?: boolean;
}

export interface SnapshotResult {
  title: string;
  content: string;
  content_format: ContentFormat;
}

export function extractSnapshotFromHtml(
  rawHtml: string,
  pageUrl: string,
  opts: SnapshotExtractOptions = {},
): SnapshotResult {
  const format: ContentFormat = opts.format === "text" ? "text" : "markdown";
  const html = stripComments(rawHtml);
  const wechat = isWeChatHost(pageUrl) || /id\s*=\s*["']js_content["']/i.test(html);

  let title = "";
  let author = "";
  let published = "";

  if (wechat) {
    title = elementTextById(html, "activity-name");
    author = elementTextById(html, "js_name");
    published = elementTextById(html, "publish_time");
  }
  if (!title) title = metaContent(html, "og:title") || metaContent(html, "twitter:title");
  if (!title) title = titleTagContent(html);
  if (!title) title = (opts.fallbackTitle ?? "").trim();
  if (!author) author = metaContent(html, "author") || metaContent(html, "article:author");
  if (!published) published = metaContent(html, "article:published_time");

  let fragment: string | null = null;
  if (wechat) {
    fragment = findElementByAttr(html, "id", "js_content");
    if (fragment === null) {
      fragment = findLongestElement(html, "div", (attrs) => {
        const classes = (attrs["class"] ?? "").split(/\s+/);
        return classes.includes("rich_media_content");
      });
    }
    if (fragment === null && isWeChatHost(pageUrl)) {
      throw new Error("WeChat article content not found (deleted or verification page)");
    }
  }
  if (fragment === null) {
    const cleaned = stripUnwantedBlocks(html);
    const article = findLongestElement(cleaned, "article");
    if (article !== null && plainTextOfFragment(article).length > 0) {
      fragment = article;
    } else {
      const main = findLongestElement(cleaned, "main");
      if (main !== null && plainTextOfFragment(main).length > 0) {
        fragment = main;
      } else {
        fragment = findLongestElement(cleaned, "body") ?? cleaned;
      }
    }
  }

  let body: string;
  if (format === "markdown") {
    body = htmlToMarkdown(fragment, pageUrl);
    if (body.length < 50) {
      const plain = htmlToPlainText(fragment);
      if (plain.length > body.length) body = plain;
    }
  } else {
    body = htmlToPlainText(fragment);
  }

  if (body.length < MIN_CONTENT_CHARS) {
    throw new Error("extracted content is too short");
  }

  const safeTitle = (title || opts.fallbackTitle || pageUrl).replace(/\s+/g, " ").trim();
  const savedAt = new Date().toISOString();
  let content: string;
  if (opts.header === false) {
    content = body + "\n";
  } else if (format === "markdown") {
    const header = [`# ${safeTitle}`, "", `- 来源: ${pageUrl}`, `- 快照时间: ${savedAt}`];
    if (author) header.push(`- 作者/公众号: ${author}`);
    if (published) header.push(`- 发布时间: ${published}`);
    content = header.join("\n") + "\n\n" + body + "\n";
  } else {
    const header = [safeTitle, pageUrl, `快照时间: ${savedAt}`];
    if (author) header.push(`作者/公众号: ${author}`);
    if (published) header.push(`发布时间: ${published}`);
    content = header.join("\n") + "\n\n" + body + "\n";
  }

  if (content.length > MAX_SNAPSHOT_CHARS) {
    content = content.slice(0, MAX_SNAPSHOT_CHARS) + "\n...[truncated]\n";
  }

  return { title: safeTitle, content, content_format: format };
}

export interface FetchSnapshotOptions {
  format?: ContentFormat;
  fallbackTitle?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  header?: boolean;
  /** Explicit Browserless base URL for fallback (default process.env.BROWSERLESS_API_URL). */
  browserlessApiUrl?: string;
  /** Explicit Browserless token (default process.env.BROWSERLESS_API_TOKEN). */
  browserlessApiToken?: string;
}

/** Direct HTTP GET (same method used by snapshots and summarizer direct fetch). */
async function fetchDirectHtml(
  pageUrl: string,
  opts: FetchSnapshotOptions,
): Promise<{ html: string; url: string }> {
  const doFetch = opts.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs ?? FETCH_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await doFetch(pageUrl, {
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const ct = res.headers.get("content-type") ?? "";
    if (ct && !/html|xml|text\/plain/i.test(ct)) {
      throw new Error(`unsupported content-type: ${ct}`);
    }
    return { html: await res.text(), url: res.url || pageUrl };
  } finally {
    clearTimeout(timer);
  }
}

/** Direct HTTP fetch + extraction only (no Browserless fallback). */
export async function fetchDirectPage(
  pageUrl: string,
  opts: FetchSnapshotOptions = {},
): Promise<SnapshotResult> {
  const { html, url } = await fetchDirectHtml(pageUrl, opts);
  return extractSnapshotFromHtml(html, url, {
    format: opts.format,
    fallbackTitle: opts.fallbackTitle,
    header: opts.header,
  });
}

async function fetchBrowserlessHtml(
  pageUrl: string,
  opts: FetchSnapshotOptions,
): Promise<{ html: string; url: string }> {
  const base = (opts.browserlessApiUrl ?? process.env.BROWSERLESS_API_URL ?? "").trim().replace(/\/+$/, "");
  const token = (opts.browserlessApiToken ?? process.env.BROWSERLESS_API_TOKEN ?? "").trim();
  if (!base) throw new Error("browserless not configured");
  const doFetch = opts.fetchImpl ?? fetch;
  const qs = new URLSearchParams({ blockAds: "true", stealth: "true" });
  if (token) qs.set("token", token);
  const res = await doFetch(`${base}/content?${qs.toString()}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url: pageUrl,
      bestAttempt: true,
      gotoOptions: { waitUntil: "networkidle2", timeout: 55000 },
    }),
    signal: AbortSignal.timeout(70_000),
  });
  if (!res.ok) throw new Error(`browserless HTTP ${res.status}`);
  return { html: await res.text(), url: res.url || pageUrl };
}

/**
 * Unified snapshot fetch: direct HTTP GET first (fast, works for static HTML and
 * many bot-protected sites), falling back to Browserless when direct fails or
 * yields unusable content and Browserless is configured.
 */
export async function fetchAutoSnapshot(
  pageUrl: string,
  opts: FetchSnapshotOptions = {},
): Promise<SnapshotResult> {
  let directErr: unknown;
  try {
    return await fetchDirectPage(pageUrl, opts);
  } catch (e) {
    directErr = e;
  }
  const base = (opts.browserlessApiUrl ?? process.env.BROWSERLESS_API_URL ?? "").trim();
  if (!base) throw directErr;
  try {
    const { html, url } = await fetchBrowserlessHtml(pageUrl, opts);
    return extractSnapshotFromHtml(html, url, {
      format: opts.format,
      fallbackTitle: opts.fallbackTitle,
      header: opts.header,
    });
  } catch (fallbackErr) {
    const msg1 = directErr instanceof Error ? directErr.message : String(directErr);
    const msg2 = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
    throw new Error(`direct fetch failed (${msg1}); browserless fallback failed (${msg2})`);
  }
}

export interface AutoSnapshotOutcome {
  saved: boolean;
  reason?: string;
}

export interface AutoSnapshotOptions extends FetchSnapshotOptions {
  /** Manual trigger: replace an existing snapshot instead of skipping. */
  overwrite?: boolean;
}

/**
 * Fetch and store a snapshot for one item if it does not already have one.
 * By default never overwrites an existing snapshot (e.g. one uploaded by the
 * extension concurrently); pass overwrite:true for an explicit manual trigger.
 * Also fills an empty item title from the fetched page.
 */
export async function autoSnapshotItem(
  db: DB,
  item: Pick<ItemResponse, "id" | "url" | "title">,
  opts: AutoSnapshotOptions = {},
): Promise<AutoSnapshotOutcome> {
  const { overwrite = false, ...fetchOpts } = opts;
  if (getItemContent(db, item.id) && !overwrite) {
    return { saved: false, reason: "already has snapshot" };
  }
  const result = await fetchAutoSnapshot(item.url, {
    ...fetchOpts,
    fallbackTitle: item.title ?? undefined,
  });
  // Re-check: an extension PUT may have arrived while we were fetching.
  if (!overwrite && getItemContent(db, item.id)) {
    return { saved: false, reason: "already has snapshot" };
  }
  const updated = setItemContent(db, item.id, result.content, result.content_format);
  if (!updated) return { saved: false, reason: "item no longer exists" };
  if (!updated.title && result.title) {
    updateItem(db, item.id, { title: result.title });
  }
  return { saved: true };
}
