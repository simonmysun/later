"use strict";

const api = globalThis.browser || globalThis.chrome;

const DEFAULTS = {
  baseUrl: "http://127.0.0.1:8787",
  token: "",
  domains: "",
  autoCapture: true,
  format: "markdown",
};

const MIN_AUTO_CHARS = 100;
const MENU_PAGE = "later-save-page";
const MENU_SELECTION = "later-save-selection";

const lastAuto = new Map();

function getConfig() {
  return api.storage.local.get(DEFAULTS);
}

function parseDomains(text) {
  return String(text || "")
    .split(/\r?\n|,/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0 && !s.startsWith("#"));
}

function ruleMatches(urlStr, rule) {
  if (!rule) return false;
  try {
    const u = new URL(urlStr);
    if (rule.includes("/")) {
      if (/^https?:\/\//.test(rule)) return urlStr.toLowerCase().startsWith(rule);
      const hostAndPath = (u.hostname + u.pathname).toLowerCase();
      return hostAndPath === rule || hostAndPath.startsWith(rule);
    }
    const host = u.hostname.toLowerCase();
    return host === rule || host.endsWith("." + rule);
  } catch (_e) {
    return false;
  }
}

async function apiFetch(url, options) {
  const res = await fetch(url, options);
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch (_e) {
      data = null;
    }
  }
  if (!res.ok) {
    const msg = data && data.error ? data.error : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

async function saveSnapshot(payload, cfg, force) {
  const base = String(cfg.baseUrl || "").trim().replace(/\/+$/, "");
  const token = String(cfg.token || "").trim();
  if (!base) throw new Error("later base URL is not configured");
  if (!token) throw new Error("later token is not configured");

  const auth = { Authorization: `Bearer ${token}` };
  const headers = { ...auth, "Content-Type": "application/json" };

  const lookup = new URL(base + "/api/items");
  lookup.searchParams.set("url", payload.url);
  lookup.searchParams.set("archived", "all");
  lookup.searchParams.set("limit", "1");

  const found = await apiFetch(lookup.href, { headers: auth });
  const existing =
    found && Array.isArray(found.items) && found.items.length > 0
      ? found.items[0]
      : null;

  if (!existing) {
    const item = await apiFetch(base + "/api/items", {
      method: "POST",
      headers,
      body: JSON.stringify({
        url: payload.url,
        title: payload.title || undefined,
        content: payload.content,
        content_format: payload.content_format,
      }),
    });
    return { status: "created", id: item.id };
  }

  if (!force && existing.content_format) {
    return { status: "skipped", reason: "snapshot already exists", id: existing.id };
  }

  if (!existing.title && payload.title) {
    await apiFetch(`${base}/api/items/${existing.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ title: payload.title }),
    });
  }

  await apiFetch(`${base}/api/items/${existing.id}/content`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      content: payload.content,
      content_format: payload.content_format,
    }),
  });
  return { status: "updated", id: existing.id };
}

async function sendCaptureMessage(tabId, format) {
  const message = { type: "later:capture", format };
  try {
    return await api.tabs.sendMessage(tabId, message);
  } catch (_e) {
    // document_idle may fire just after the tab reaches "complete"; retry once.
    await new Promise((resolve) => setTimeout(resolve, 500));
    return api.tabs.sendMessage(tabId, message);
  }
}

async function captureTab(tabId, cfg, force) {
  let payload;
  try {
    payload = await sendCaptureMessage(tabId, cfg.format || "markdown");
  } catch (_e) {
    return {
      status: "error",
      error: "content script unavailable (reload the page and try again)",
    };
  }
  if (!payload) return { status: "error", error: "empty capture" };
  if (payload.error) return { status: "error", error: payload.error };
  const chars = typeof payload.chars === "number" ? payload.chars : String(payload.content || "").length;
  if (!force && chars < MIN_AUTO_CHARS) {
    return { status: "skipped", reason: "content too short" };
  }
  return saveSnapshot(payload, cfg, force);
}

function setBadge(tabId, text, color) {
  if (typeof tabId !== "number") return;
  try {
    const p1 = api.browserAction.setBadgeText({ tabId, text });
    if (p1 && typeof p1.catch === "function") p1.catch(() => {});
    if (color) {
      const p2 = api.browserAction.setBadgeBackgroundColor({ tabId, color });
      if (p2 && typeof p2.catch === "function") p2.catch(() => {});
    }
    setTimeout(() => {
      try {
        const p3 = api.browserAction.setBadgeText({ tabId, text: "" });
        if (p3 && typeof p3.catch === "function") p3.catch(() => {});
      } catch (_e) {
        /* tab may be gone */
      }
    }, 3000);
  } catch (_e) {
    /* badge is best-effort */
  }
}

function reportTabResult(tabId, res) {
  if (res.status === "created" || res.status === "updated") {
    setBadge(tabId, "\u2713", "#16a34a");
  } else if (res.status === "error") {
    setBadge(tabId, "!", "#dc2626");
  }
}

async function handleAuto(tabId, tab) {
  const url = tab && tab.url;
  if (!url || !/^https?:/i.test(url)) return;
  try {
    const cfg = await getConfig();
    if (!cfg.autoCapture) return;
    const rules = parseDomains(cfg.domains);
    if (!rules.some((rule) => ruleMatches(url, rule))) return;
    if (lastAuto.get(tabId) === url) return;
    lastAuto.set(tabId, url);

    const res = await captureTab(tabId, cfg, false);
    if (res.status === "created" || res.status === "updated") {
      reportTabResult(tabId, res);
    } else if (res.status === "error") {
      lastAuto.delete(tabId);
      reportTabResult(tabId, res);
      console.warn("[later] auto capture failed:", res.error);
    } else {
      if (res.reason === "content too short") lastAuto.delete(tabId);
      console.log("[later] auto capture skipped:", res.reason || res.status);
    }
  } catch (e) {
    lastAuto.delete(tabId);
    reportTabResult(tabId, { status: "error", error: String(e) });
    console.warn("[later] auto capture failed:", e);
  }
}

api.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "loading") {
    lastAuto.delete(tabId);
    return;
  }
  if (changeInfo.status !== "complete") return;
  void handleAuto(tabId, tab);
});

api.tabs.onRemoved.addListener((tabId) => {
  lastAuto.delete(tabId);
});

async function createMenus() {
  try {
    await api.contextMenus.removeAll();
  } catch (_e) {
    /* ignore */
  }
  api.contextMenus.create({
    id: MENU_PAGE,
    title: "Save page snapshot to later",
    contexts: ["page", "frame"],
  });
  api.contextMenus.create({
    id: MENU_SELECTION,
    title: "Save selection to later",
    contexts: ["selection"],
  });
}

api.runtime.onInstalled.addListener(() => {
  void createMenus();
});
api.runtime.onStartup.addListener(() => {
  void createMenus();
});

function selectionPayload(info, tab) {
  const url = (tab && tab.url) || info.pageUrl || "";
  const title = (tab && tab.title) || "";
  const selection = String(info.selectionText || "").trim();
  const header = [];
  if (title) header.push(title);
  if (url) header.push(url);
  return {
    url,
    title,
    content: header.join("\n") + "\n\n" + selection + "\n",
    content_format: "text",
  };
}

api.contextMenus.onClicked.addListener((info, tab) => {
  void (async () => {
    if (!tab || typeof tab.id !== "number" || !tab.url) return;
    if (!/^https?:/i.test(tab.url)) return;
    try {
      const cfg = await getConfig();
      if (info.menuItemId === MENU_SELECTION) {
        if (!info.selectionText || !String(info.selectionText).trim()) return;
        const res = await saveSnapshot(selectionPayload(info, tab), cfg, true);
        reportTabResult(tab.id, res);
        console.log("[later] saved selection:", res);
      } else if (info.menuItemId === MENU_PAGE) {
        const res = await captureTab(tab.id, cfg, true);
        reportTabResult(tab.id, res);
        console.log("[later] saved page:", res);
      }
    } catch (e) {
      reportTabResult(tab.id, { status: "error", error: String(e) });
      console.warn("[later] context menu save failed:", e);
    }
  })();
});
