"use strict";

const api = globalThis.browser || globalThis.chrome;

const DEFAULTS = {
  baseUrl: "http://127.0.0.1:8787",
  token: "",
  domains: "",
  autoCapture: true,
  format: "markdown",
};

const $ = (id) => document.getElementById(id);

function setStatus(message, isError) {
  const el = $("status");
  el.textContent = message;
  el.className = isError ? "error" : "";
}

function readForm() {
  return {
    baseUrl: $("base-url").value.trim() || DEFAULTS.baseUrl,
    token: $("token").value.trim(),
    domains: $("domains").value,
    autoCapture: $("auto-capture").checked,
    format: $("format").value === "text" ? "text" : "markdown",
  };
}

async function load() {
  const cfg = await api.storage.local.get(DEFAULTS);
  $("base-url").value = cfg.baseUrl || DEFAULTS.baseUrl;
  $("token").value = cfg.token || "";
  $("domains").value = cfg.domains || "";
  $("format").value = cfg.format === "text" ? "text" : "markdown";
  $("auto-capture").checked = cfg.autoCapture !== false;
}

$("save").addEventListener("click", async () => {
  try {
    await api.storage.local.set(readForm());
    setStatus("Saved", false);
  } catch (e) {
    setStatus("Save failed: " + ((e && e.message) || e), true);
  }
});

$("test").addEventListener("click", async () => {
  const cfg = readForm();
  const base = cfg.baseUrl.replace(/\/+$/, "");
  setStatus("Testing…", false);
  try {
    const res = await fetch(base + "/api/items?limit=1", {
      headers: cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {},
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const data = JSON.parse(text);
        if (data && data.error) msg += ": " + data.error;
      } catch (_e) {
        /* ignore */
      }
      throw new Error(msg);
    }
    setStatus("Connected", false);
  } catch (e) {
    setStatus("Failed: " + ((e && e.message) || e), true);
  }
});

void load();
