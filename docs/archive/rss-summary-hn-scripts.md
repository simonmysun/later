# Historical implementation plan: RSS / AI-summary / HN automation scripts

> Archived for reference; current behavior is documented in [scripts.md](../scripts.md).

# Later: RSS / AI-summary / Hacker News automation scripts

Add three independent automation scripts plus small supporting changes. All
scripts are standalone, talk to the app **only over HTTP** (like the existing
`scripts/import-md.ts`), never touch the DB directly, and never write the
`note` field (user-authored). Scripts self-deduplicate by exact URL via a new
`url=` query param. HN stories/comments and RSS entries are added through
`POST /api/items`.

## Resolved decisions

- **Dedup**: scripts query the app over HTTP and skip URLs that already exist.
  Requires a new **exact-URL match** param on `GET /api/items` (existing `q=`
  is a LIKE substring match and unsafe for `item?id=` URLs).
- **HN canonical URL**: `https://news.ycombinator.com/item?id=<id>` for both
  stories and comments; identical dedup path. Tags distinguish them.
- **note is user-owned**: no script ever writes `note`.
- **AI provider**: OpenAI-compatible `/chat/completions` via `fetch`, config
  from env.
- **Page fetch/extraction**: self-hosted **crawl4ai** REST API (env-configured;
  default `POST {base}/crawl`), returns markdown + title. On fetch/summarize
  failure, write a **placeholder summary** with a fixed prefix so the item is no
  longer selected by `has_summary=false`.
- **Summary target**: poll `GET /api/items?has_summary=false&archived=false`.
  Fill `summary` always; fill `title` only when currently empty. Never touch
  `note`.
- **Failure retry loop**: frontend exports failure items (placeholder-prefixed)
  as `{id,url}` JSON; summary script `--retry-file <path>` reads it and
  reprocesses each, overwriting the placeholder, ignoring `has_summary`.
- **RSS**: `scripts/feeds.json` = `[{ "url", "tags"? }]`; lightweight XML parse
  dependency allowed; `title` from entry; dedup by exact URL.
- **HN stories**: forward = Firebase `topstories`; backfill = Algolia
  `search_by_date?tags=story` with `points >= threshold` (include **all** that
  meet the threshold, not top-N), walking a day cursor backward **k days per
  run**.
- **HN comments**: forward = scrape `https://news.ycombinator.com/bestcomments`
  (as hnrss does) for current ranked comment IDs; backfill = Wayback CDX
  historical snapshots of `/bestcomments` (best-effort; sparse, skip on
  missing/503). Same day cursor.
- **State**: HN day cursor + last-run info in `./data/hn-state.json` (path
  env-overridable). RSS is stateless (dedup by URL).
- **Script dependencies**: isolated in `scripts/package.json` (own
  `node_modules`). Core server stays zero-runtime-dep; Dockerfile unchanged
  (image does not run scripts).

## Affected boundaries

- `src/items.ts` — add exact `url` filter to `ListQuery` + `buildWhere`.
- `src/server.ts` — parse `url` param in `parseListQuery`.
- `test/api.test.ts` — add coverage for exact-URL match + non-substring behavior.
- `public/index.html` — add "Export summary-failed list" control.
- `scripts/` — new subpackage + three scripts + shared client + `feeds.json`.
- `README.md` — document the three scripts, env vars, cron usage.
- `.env.example` — add script-related env vars (documented, not required by server).

Server change is additive and backward compatible.

## Data flow

- **RSS**: read `feeds.json` → fetch each feed → parse entries (url+title) →
  for each, `GET /api/items?url=<exact>&archived=all` → if none, `POST`.
- **Summary**: `GET /api/items?has_summary=false&archived=false` (or read
  `--retry-file`) → for each: crawl4ai fetch → LLM summarize → `PATCH`
  `{ summary, title? }`. On failure: `PATCH { summary: "<PREFIX> reason" }`.
- **HN**: load `hn-state.json`. Forward: Firebase topstories → dedup → POST
  (tag `hn`,`hn-story`); scrape `/bestcomments` → dedup → POST
  (tag `hn`,`hn-comment`). Backward: advance cursor k days; per day-window query
  Algolia stories with `points>=threshold`, and fetch Wayback `/bestcomments`
  snapshot(s) in-window → dedup → POST. Persist new cursor.

## Ordered task list

1. **Server: exact-URL filter (`src/items.ts`)**
   - Add `url?: string` to `ListQuery`.
   - In `buildWhere`, when `q.url !== undefined`, add `i.url = ?` param
     (exact equality, before/independent of the `q` LIKE branch).

2. **Server: parse `url` param (`src/server.ts`)**
   - In `parseListQuery`, read `sp.get("url")`; pass through as `url` (undefined
     when absent). No enum/validation beyond string.

3. **Tests (`test/api.test.ts`)**
   - `GET /api/items?url=<exact>` returns only exact matches.
   - Substring URL (e.g. `item?id=419` vs `item?id=41972880`) does **not**
     match under `url=` (contrast with `q=` behavior).
   - Combine `url=` with `archived=all` (scripts use this to catch archived
     duplicates).

4. **Scripts subpackage (`scripts/package.json`)**
   - `"type":"module"`, one lightweight XML/RSS parser dependency (e.g.
     `fast-xml-parser` or equivalent), `@types/node` dev.
   - `.gitignore`: add `scripts/node_modules/`.
   - Optionally move `import-md.ts` under this package's scripts (keep path).

5. **Shared HTTP client (`scripts/lib/later-client.ts`)**
   - `baseUrl` + `token` from env (`LATER_BASE_URL` default
     `http://127.0.0.1:8787`, `LATER_TOKEN`).
   - `existsByUrl(url)`: `GET /api/items?url=<exact>&archived=all&limit=1` →
     boolean.
   - `createItem({url,title?,tags,priority?})` → POST (skips if `existsByUrl`).
   - `listNeedingSummary()`: `GET /api/items?has_summary=false&archived=false`
     paginated.
   - `patchItem(id, patch)` → PATCH with Bearer token.
   - Shared retry/backoff for `429`/`5xx`; summarize failure vs skip.

6. **RSS script (`scripts/rss.ts`)**
   - Read `scripts/feeds.json` (`[{url, tags?}]`); `--config <path>` override;
     `--dry-run`.
   - Fetch each feed; parse RSS2.0 `<item>` and Atom `<entry>`; extract link
     (Atom `link[href]`, prefer `rel=alternate`) + title.
   - Tags = feed `tags` ∪ `["rss"]`; never set `note`.
   - Dedup via `existsByUrl`; POST new; summarize counts (added/skipped/failed).

7. **AI summary script (`scripts/summarize.ts`)**
   - Env: `CRAWL4AI_BASE_URL`, `CRAWL4AI_TOKEN?`, `OPENAI_BASE_URL`,
     `OPENAI_API_KEY`, `OPENAI_MODEL`, `SUMMARY_MAX_INPUT_CHARS`,
     `SUMMARY_FAIL_PREFIX` (default `[auto-summary-failed]`).
   - Flags: `--limit N`, `--dry-run`, `--retry-file <path>`.
   - Target selection: default `listNeedingSummary()`; with `--retry-file`, read
     `{id,url}[]` JSON and process those (ignore `has_summary`).
   - Per item: crawl4ai `POST {base}/crawl {urls:[url]}` → markdown +
     `metadata.title`; truncate to `SUMMARY_MAX_INPUT_CHARS`; call OpenAI-compat
     `/chat/completions` for a concise summary.
   - `PATCH { summary }`, and `title` only if item title empty (prefer LLM/page
     title). Never touch `note`.
   - On crawl/LLM failure or empty content: `PATCH { summary:
     "<PREFIX> <short reason>" }`; log; continue. Summaries counts at end.

8. **HN script (`scripts/hn.ts`)**
   - Env: `HN_BACKFILL_DAYS` (k, default e.g. 3), `HN_STORY_MIN_POINTS`
     (threshold, default e.g. 100), `HN_COMMENTS_FORWARD_MAX` (M),
     `HN_STATE_PATH` (default `./data/hn-state.json`).
   - Flags: `--forward-only`, `--backfill-only`, `--dry-run`.
   - **Forward stories**: Firebase `topstories.json` → hydrate items →
     canonical URL → dedup → POST tags `["hn","hn-story"]`.
   - **Forward comments**: GET `https://news.ycombinator.com/bestcomments`,
     parse comment ids from HTML (anchors to `item?id=`), hydrate (Firebase or
     Algolia by objectID) → dedup → POST tags `["hn","hn-comment"]`.
   - **Backfill (per run, advance k days)**: for each day in
     `[cursor-k, cursor)`:
     - Stories: Algolia `search_by_date?tags=story&numericFilters=created_at_i>=D0,created_at_i<D1`
       paginated; keep those with `points >= HN_STORY_MIN_POINTS` (**all**, no
       top-N); dedup → POST.
     - Comments (best-effort): Wayback CDX
       `cdx/search/cdx?url=news.ycombinator.com/bestcomments&from=&to=` for that
       window; for each snapshot fetch archived HTML, parse comment ids,
       hydrate → dedup → POST. Skip missing/503 snapshots.
   - Persist new cursor + `lastRunAt` to `HN_STATE_PATH` (init cursor = today).
   - Rate-limit external calls; tolerate per-item failures.

9. **Frontend: export summary-failed list (`public/index.html`)**
   - Add an "Export failed summaries" button.
   - Fetch `GET /api/items?q=<SUMMARY_FAIL_PREFIX>&has_summary=true&archived=all`
     (paginate), then client-side confirm `summary.startsWith(PREFIX)` (guards
     LIKE false positives), map to `{id,url}`, download as JSON.
   - Prefix is a hardcoded constant in the page matching `SUMMARY_FAIL_PREFIX`
     default; note the coupling in README.

10. **Docs/config**
    - `.env.example`: add `LATER_BASE_URL`, `CRAWL4AI_*`, `OPENAI_*`,
      `SUMMARY_*`, `HN_*` (all script-side; server ignores them).
    - `README.md`: new "Automation scripts" section — install
      (`cd scripts && npm i`), run each script, `feeds.json` format, env vars,
      failure/retry loop, cron examples; note scripts are host-run (not in the
      Docker image).

## Failure modes

- crawl4ai/LLM down or paywalled page → placeholder summary; no infinite retry;
  recoverable via frontend export + `--retry-file`.
- Wayback sparse/503 → comment backfill is best-effort; log and skip.
- Algolia pagination cap (1000 hits/window) → keep day windows small (≤ few
  days) so a single day rarely exceeds the cap; if a day hits the cap, log a
  warning (acceptable partial coverage for a personal tool).
- Duplicate POST race (two runs) → `existsByUrl` reduces but doesn't fully
  prevent duplicates (app has no unique constraint by design); acceptable.
- Token missing → scripts that write must fail fast with a clear message.

## Validation plan

- `npm run typecheck` (server) and `npm test` (server) — including new exact-URL
  tests — pass.
- `scripts/` typecheck.
- RSS: `--dry-run` against a known feed prints expected url/title/tags; second
  real run adds 0 (dedup) after first run.
- Summary: seed an item with no summary; run against a reachable crawl4ai + LLM
  (or a stub base URL) → `summary` set, `title` filled if empty, `note`
  untouched; force a failure (unreachable crawl4ai) → placeholder written and
  item excluded from next `has_summary=false` poll.
- Frontend export: after a forced failure, export button downloads a `{id,url}`
  JSON containing that item; `summarize.ts --retry-file` reprocesses it and
  overwrites the placeholder.
- HN: `--forward-only --dry-run` lists current top stories + best comments as
  canonical `item?id=` URLs with correct tags; real forward run adds them,
  rerun adds 0. `--backfill-only` advances `hn-state.json` cursor by k days and
  adds threshold-meeting past stories; Wayback comment backfill logs skips on
  missing snapshots. Confirm no `note` is ever written (spot-check via API).

## Open items (non-blocking; confirm at implementation)

- Exact crawl4ai request/response shape (env-configurable defaults now; adjust
  when you provide the real spec).
- Chosen XML parser package name/version.
- Concrete defaults for k / points threshold / comment M / summary input cap.
