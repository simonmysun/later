# Firefox extension

A Manifest V2 Firefox extension captures the page content from inside the
browser and sends it to `later`. It has no dependencies and does not need a
build step.

**Load:** open `about:debugging#/runtime/this-firefox` → *Load Temporary
Add-on* → select `extension/manifest.json` (reload the page after installing so
content scripts are injected; for a permanent install package/sign the folder).
Click the toolbar button to configure:

- **later base URL** (default `http://127.0.0.1:8787`) and **Bearer token**.
- **Domains for automatic snapshots**, one rule per line (lines starting with
  `#` are ignored). A rule can be a hostname (`mp.weixin.qq.com`, subdomains
  included), a `host/path` prefix (`mp.weixin.qq.com/s/`), or a full
  `https://...` URL prefix.
- **Snapshot format**: `markdown` (default) or `text`, and the auto-capture
  toggle.

When a matching page finishes loading, the content script extracts readable
content (title/account/publish-time header plus body; WeChat articles use
`#js_content` and friends) and the background script either creates the item
with the snapshot or attaches/replaces it on an existing exact-URL item. Auto
capture skips pages whose snapshot already exists, content that is too short,
and WeChat deleted/verification pages without article content.

Right-click menu: **Save page snapshot to later** captures the whole page and
overwrites any existing snapshot; **Save selection to later** sends the selected
text as a `text` snapshot (with title/url header). The toolbar badge shows `✓`
after a save and `!` on failure (see the extension console for details). All
writes use the configured Bearer token. The extension and backend auto-snapshot
rules can be used together: extension auto-capture skips items that already have
a snapshot, and backend auto-fetch skips items created with inline content.
