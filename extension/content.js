"use strict";

(function () {
  if (window.__laterSnapshotContentLoaded) return;
  window.__laterSnapshotContentLoaded = true;

  const SKIP_SELECTOR = [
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
    "input",
    "textarea",
    "select",
    "option",
    "nav",
    "aside",
    "footer",
    "[aria-hidden='true']",
    "[hidden]",
  ].join(",");

  const BLOCK_TAGS = new Set([
    "div",
    "section",
    "article",
    "main",
    "figure",
    "figcaption",
    "p",
    "dl",
    "dt",
    "dd",
    "tr",
    "header",
  ]);

  const CONTENT_SELECTORS = [
    "#js_content",
    ".rich_media_content",
    "article",
    "main",
    "[role='main']",
    ".post-content",
    ".entry-content",
    ".article-content",
    ".markdown-body",
    "#content",
    ".content",
  ];

  const api = globalThis.browser || globalThis.chrome;
  const isWeChat = location.hostname.toLowerCase() === "mp.weixin.qq.com";

  function absUrl(u) {
    try {
      return new URL(u, location.href).href;
    } catch (_e) {
      return u;
    }
  }

  function textOf(sel) {
    const el = document.querySelector(sel);
    return el ? (el.textContent || "").trim() : "";
  }

  function metaContent(name) {
    const el = document.querySelector(
      `meta[property="${name}"], meta[name="${name}"]`
    );
    return el ? (el.getAttribute("content") || "").trim() : "";
  }

  function getMeta() {
    const rawTitle =
      textOf("#activity-name") ||
      metaContent("og:title") ||
      metaContent("twitter:title") ||
      (document.title || "").trim();
    const rawAuthor =
      textOf("#js_name") ||
      metaContent("author") ||
      metaContent("article:author") ||
      "";
    const rawPublished =
      textOf("#publish_time") ||
      metaContent("article:published_time") ||
      "";
    return {
      title: rawTitle.replace(/\s+/g, " ").trim(),
      author: rawAuthor.replace(/\s+/g, " ").trim(),
      published: rawPublished.replace(/\s+/g, " ").trim(),
    };
  }

  function textLength(el) {
    return ((el.innerText || el.textContent || "") + "").trim().length;
  }

  function pickRoot() {
    if (isWeChat) {
      return (
        document.querySelector("#js_content") ||
        document.querySelector(".rich_media_content") ||
        null
      );
    }

    const candidates = [];
    for (const sel of CONTENT_SELECTORS) {
      let els;
      try {
        els = document.querySelectorAll(sel);
      } catch (_e) {
        continue;
      }
      for (const el of els) {
        const len = textLength(el);
        if (len > 0) candidates.push({ el, len });
      }
    }
    if (candidates.length === 0) return document.body;
    candidates.sort((a, b) => b.len - a.len);
    return candidates[0].len >= 80 ? candidates[0].el : document.body;
  }

  function childrenMd(node, ctx) {
    let out = "";
    for (const child of node.childNodes) out += nodeToMd(child, ctx);
    return out;
  }

  function wrapInline(node, ctx, marker) {
    const inner = childrenMd(node, ctx);
    if (!inner.trim()) return inner;
    const lead = /^\s/.test(inner) ? " " : "";
    const trail = /\s$/.test(inner) ? " " : "";
    return lead + marker + inner.trim() + marker + trail;
  }

  function renderList(node, ctx) {
    const ordered = node.tagName.toLowerCase() === "ol";
    const lines = [];
    let index = 0;
    for (const child of node.children) {
      if (child.tagName.toLowerCase() !== "li") continue;
      index += 1;
      const marker = ordered ? `${index}. ` : "- ";
      let inner = childrenMd(child, ctx).trim();
      inner = inner.replace(/\n{2,}/g, "\n");
      const parts = inner.split("\n");
      lines.push(
        parts
          .map((line, i) =>
            i === 0 ? marker + line.trim() : "  " + line.trim()
          )
          .join("\n")
      );
    }
    if (lines.length === 0) return "";
    return "\n\n" + lines.join("\n") + "\n\n";
  }

  function renderTable(node, ctx) {
    const rows = [];
    for (const tr of node.querySelectorAll("tr")) {
      const cells = [];
      for (const cell of tr.children) {
        const tag = cell.tagName.toLowerCase();
        if (tag !== "td" && tag !== "th") continue;
        cells.push(
          childrenMd(cell, ctx)
            .replace(/\s+/g, " ")
            .trim()
            .replace(/\|/g, "\\|")
        );
      }
      if (cells.length > 0) rows.push(cells);
    }
    if (rows.length === 0) return "";
    const cols = Math.max(...rows.map((r) => r.length));
    const norm = rows.map((r) => {
      const copy = r.slice();
      while (copy.length < cols) copy.push("");
      return "| " + copy.join(" | ") + " |";
    });
    const sep = "| " + new Array(cols).fill("---").join(" | ") + " |";
    return "\n\n" + [norm[0], sep, ...norm.slice(1)].join("\n") + "\n\n";
  }

  function nodeToMd(node, ctx) {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.nodeValue || "";
      return ctx.pre ? text : text.replace(/[\t\r\n\f ]+/g, " ");
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return "";

    const tag = node.tagName.toLowerCase();
    if (tag === "br") return "\n";
    if (tag === "hr") return "\n\n---\n\n";

    if (tag === "img") {
      const rawSrc =
        node.getAttribute("data-src") ||
        node.getAttribute("data-original") ||
        node.getAttribute("src") ||
        "";
      if (!rawSrc || rawSrc.startsWith("data:")) return "";
      const alt = (node.getAttribute("alt") || "").replace(/[\[\]]/g, "").trim();
      return `![${alt}](${absUrl(rawSrc)})`;
    }

    if (tag === "a") {
      const href = node.getAttribute("href") || "";
      const inner = childrenMd(node, ctx).trim();
      if (!href || href.startsWith("javascript:") || href === "#") return inner;
      const text = inner || absUrl(href);
      return `[${text}](${absUrl(href)})`;
    }

    if (/^h[1-6]$/.test(tag)) {
      const level = Number(tag[1]);
      const inner = childrenMd(node, ctx).replace(/\s+/g, " ").trim();
      if (!inner) return "";
      return "\n\n" + "#".repeat(level) + " " + inner + "\n\n";
    }

    if (tag === "pre") {
      const code = (node.textContent || "").replace(/\n+$/, "");
      if (!code) return "";
      return "\n\n```\n" + code + "\n```\n\n";
    }

    if (tag === "code") {
      if (ctx.pre) return node.textContent || "";
      const code = (node.textContent || "").replace(/\s+/g, " ").trim();
      return code ? "`" + code + "`" : "";
    }

    if (tag === "blockquote") {
      const inner = childrenMd(node, ctx).trim();
      if (!inner) return "";
      return (
        "\n\n" +
        inner
          .split("\n")
          .map((line) => "> " + line)
          .join("\n") +
        "\n\n"
      );
    }

    if (tag === "ul" || tag === "ol") return renderList(node, ctx);

    if (tag === "table") return renderTable(node, ctx);

    if (tag === "strong" || tag === "b") return wrapInline(node, ctx, "**");
    if (tag === "em" || tag === "i") return wrapInline(node, ctx, "*");

    if (BLOCK_TAGS.has(tag)) {
      return "\n\n" + childrenMd(node, ctx) + "\n\n";
    }

    return childrenMd(node, ctx);
  }

  function normalizeMarkdown(s) {
    return s
      .replace(/\r\n?/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function plainText(root) {
    const raw = (root.innerText || root.textContent || "").replace(/\r\n?/g, "\n");
    const lines = raw
      .split("\n")
      .map((line) => line.replace(/[ \t]+/g, " ").trim());
    const out = [];
    let blank = false;
    for (const line of lines) {
      if (!line) {
        if (!blank && out.length > 0) out.push("");
        blank = true;
        continue;
      }
      out.push(line);
      blank = false;
    }
    return out.join("\n").trim();
  }

  function extract(requestedFormat) {
    const root = pickRoot();
    if (!root) throw new Error("article content not found on this page");

    const meta = getMeta();
    const url = location.href;
    let format = requestedFormat === "text" ? "text" : "markdown";
    let body;

    if (format === "markdown") {
      const clone = root.cloneNode(true);
      for (const el of clone.querySelectorAll(SKIP_SELECTOR)) el.remove();
      body = normalizeMarkdown(nodeToMd(clone, { pre: false }));
      if (body.length < 50) {
        format = "text";
        body = plainText(root);
      }
    } else {
      body = plainText(root);
    }

    if (!body) throw new Error("empty page content");

    const savedAt = new Date().toISOString();
    const title = meta.title || (document.title || "").trim() || url;
    let content;
    if (format === "markdown") {
      const header = [
        `# ${title}`,
        "",
        `- 来源: ${url}`,
        `- 快照时间: ${savedAt}`,
      ];
      if (meta.author) header.push(`- 作者/公众号: ${meta.author}`);
      if (meta.published) header.push(`- 发布时间: ${meta.published}`);
      content = header.join("\n") + "\n\n" + body + "\n";
    } else {
      const header = [title, url, `快照时间: ${savedAt}`];
      if (meta.author) header.push(`作者/公众号: ${meta.author}`);
      if (meta.published) header.push(`发布时间: ${meta.published}`);
      content = header.join("\n") + "\n\n" + body + "\n";
    }

    return {
      url,
      title,
      content,
      content_format: format,
      chars: content.length,
    };
  }

  api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== "later:capture") return;
    try {
      sendResponse(extract(msg.format));
    } catch (e) {
      sendResponse({ error: (e && e.message) || String(e) });
    }
  });
})();
