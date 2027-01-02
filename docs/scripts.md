# Automation scripts

The `scripts/` directory is a **separate subpackage** with its own
dependencies. The server has **zero runtime dependencies**. Workers can run on the host or in
containers built from `Dockerfile.scripts` (see [deployment.md](deployment.md)). All scripts talk
to the app **only over HTTP** (never the DB directly) and **never write the
`note` field** (it is user-authored).

## Install

```sh
cd scripts
npm install        # installs into scripts/node_modules (gitignored)
```

## Test / typecheck

```sh
cd scripts
npm run typecheck
npm test           # node --test over scripts/test/**
```

Unit tests cover the pure/util logic that has historically been error-prone:
URL preprocessing + HN kind classification (`lib/url-preprocess.ts`), prompt
loading (`lib/prompts.ts`), the rate limiter (`lib/throttle.ts`), fetch-backend
selection + browserless/crawl4ai parsing (`lib/fetcher.ts`, `lib/crawl4ai.ts`,
`lib/html2md.ts`), RSS/Atom feed parsing (`rss.ts`), and the Telegram export
parser (`lib/telegram-hn.ts`).

## De-duplication

Scripts skip URLs that already exist by querying the exact-URL filter:

```
GET /api/items?url=<exact>&archived=all&limit=1
```

`archived=all` is required so archived duplicates are also detected. There is no
unique constraint in the DB by design, so concurrent runs can still race; this
is acceptable for a personal tool.

## Common env

| Var             | Default                   | Used by       |
| --------------- | ------------------------- | ------------- |
| `LATER_BASE_URL`| `http://127.0.0.1:8787`   | all scripts   |
| `LATER_TOKEN`   | (required for writes)     | all scripts   |

Scripts that write fail fast with a clear message if `LATER_TOKEN` is missing
(unless `--dry-run`).

## `import-md.ts` — one-off markdown importer

```sh
node scripts/import-md.ts --dry-run path/to/notes.md path/to/dir
node scripts/import-md.ts --base http://127.0.0.1:8787 path/to/notes.md
```

The most recent markdown heading becomes the item's single tag; http(s) URLs are
extracted per line; fenced code blocks are skipped; the rest of the URL's line
becomes the note. No de-duplication.

## `rss.ts` — RSS / Atom import

Reads a feed list (default `scripts/feeds.json`), fetches each feed, and creates
an item per entry (link + title), de-duplicated by exact URL. Stateless.

```sh
node scripts/rss.ts --dry-run
node scripts/rss.ts                       # real import (LATER_TOKEN required)
node scripts/rss.ts --config other.json   # custom feed list
```

`feeds.json` shape:

```json
[
  { "url": "https://hnrss.org/frontpage", "tags": ["hn"] },
  { "url": "https://example.com/atom.xml" }
]
```

Tags applied to each imported item are `feed.tags ∪ ["rss"]`. RSS 2.0 `<item>`,
RSS 1.0/RDF `<item>`, and Atom `<entry>` (preferring `rel=alternate` links) are
all supported.

## `summarize.ts` — AI summaries

Selects manually requested items first (`summary_requested=true`, any archive
state) and then items lacking a summary
(`GET /api/items?has_summary=false&archived=false`), fetches each page via the
**unified direct-first fetch pipeline** (see below), summarizes with an **OpenAI-compatible**
`/chat/completions` endpoint, then `PATCH`es `{ summary, summary_requested:
false }` (and `title` only when the item title is empty). `note` is never
touched.

**Unified fetch pipeline (direct first, rendered backend as fallback):**

1. **Direct HTTP GET** (same implementation/extraction as backend snapshots in
   `src/autosnapshot.ts`): Firefox UA, `Accept-Language: zh-CN`, 20s timeout,
   follows redirects, no JS. If it succeeds with usable content, it is used.
2. If direct fails or extracts too little, fall back to the configured rendered
   backend (choose with `SUMMARY_FETCH_BACKEND`, or auto-detected from whichever
   base URL is set, crawl4ai preferred):
   - **crawl4ai** (`CRAWL4AI_BASE_URL`): `POST {base}/crawl {"urls":[url]}` → returns
     Markdown + `metadata.title`.
   - **browserless** (`BROWSERLESS_API_URL` + `BROWSERLESS_API_TOKEN`): `POST
     {base}/content?token=..` → returns rendered HTML (JS executed, ads blocked,
     stealth), converted locally (`lib/html2md.ts`) with `<title>` used as the
     page title.

If no rendered backend is configured, direct HTTP alone is used. Implementation
lives in `lib/fetcher.ts` (`createFetcherWithFallback`).

On any crawl/LLM failure it writes a **placeholder summary**
`"<SUMMARY_FAIL_PREFIX> <reason>"` so the item is no longer selected by
`has_summary=false` (no infinite retry).

```sh
node scripts/summarize.ts --dry-run
node scripts/summarize.ts --limit 20
node scripts/summarize.ts --retry-file summary-failed.json
```

**Per-kind prompts.** The item's kind is decided authoritatively via the HN item
API (not tags), and selects the prompt (all three live in `SUMMARY_PROMPT_DIR`):

- **content** — a normal article/page → `content.md`.
- **hn-story** — a Hacker News story → the linked **article** is summarized with
  `content.md`, and the HN **thread** is summarized with `discussion.md`
  (a template with `{content}` = the article summary and `{discussion}` = the
  thread text). The two are combined into one `summary` ("… / **Discussion** …").
  Ask HN / Show HN self-posts summarize the HN page itself.
- **hn-comment** — a single Hacker News comment page → `comment.md`.

Any missing prompt file falls back to a built-in default.

**URL preprocessing (better summaries).** Before crawling, the target URL is
rewritten to a more machine-readable / more relevant page (**the stored item URL
is never changed** — only the summarization target is):

- **Redirects are followed.** Link shorteners and redirectors (e.g.
  `readhacker.news/s/<id>` → the source article, `readhacker.news/c/<id>` → the
  Hacker News item) are resolved to their final destination first, then
  classified. So a stored `readhacker.news/c/…` link is kept as-is, but the
  summary is produced from the real HN story (article + discussion).
- **arxiv** `/abs/` or `/pdf/` → `/html/` (HTML is far better for an LLM than a
  PDF), with existence checks that fall back to `ar5iv.labs.arxiv.org` and then
  the `/abs/` page.
- Missing scheme is added; common tracking params (`utm_*`, `fbclid`, `gclid`,
  …) are stripped.

External calls (URL-resolution probes + page fetch) go through a **sliding-window
rate limiter** (`SUMMARY_MAX_PER_MIN`, `SUMMARY_MIN_INTERVAL_MS`).

Env:

| Var                       | Default                     | Meaning |
| ------------------------- | --------------------------- | ------- |
| `SUMMARY_FETCH_BACKEND`   | (auto)                      | fallback rendered backend `crawl4ai` or `browserless`; direct HTTP is always tried first |
| `CRAWL4AI_BASE_URL`       | (backend)                   | crawl4ai base; `POST {base}/crawl {"urls":[url]}` |
| `CRAWL4AI_TOKEN`          | (none)                      | optional bearer for crawl4ai |
| `BROWSERLESS_API_URL`     | (backend)                   | browserless base; `POST {base}/content?token=..` |
| `BROWSERLESS_API_TOKEN`   | (none)                      | browserless token |
| `OPENAI_BASE_URL`         | `https://api.openai.com/v1` | OpenAI-compatible base |
| `OPENAI_API_KEY`          | (required)                  | LLM API key |
| `OPENAI_MODEL`            | `gpt-4o-mini`               | model name |
| `SUMMARY_MAX_INPUT_CHARS` | `12000`                     | page text truncation before the LLM call |
| `SUMMARY_FAIL_PREFIX`     | `[auto-summary-failed]`     | placeholder prefix (see coupling note below) |
| `SUMMARY_PROMPT_DIR`      | `./prompts`                 | dir with `content.md` / `discussion.md` / `comment.md` |
| `SUMMARY_PROMPT_PATH`     | (none)                      | legacy single-file override for the content prompt |
| `SUMMARY_MAX_PER_MIN`     | `20`                        | max external HTTP calls per minute |
| `SUMMARY_MIN_INTERVAL_MS` | `200`                       | min milliseconds between external calls |

Fetch backends live in `lib/fetcher.ts`; the crawl4ai response parsing is
isolated in `lib/crawl4ai.ts` (`extractCrawlResult`, `hasContent`) and the
browserless HTML→text conversion in `lib/html2md.ts`, so both are unit-tested
without network access. URL rewriting + kind classification live in
`lib/url-preprocess.ts`, prompt loading in `lib/prompts.ts`, and the rate limiter
in `lib/throttle.ts`.

### Failure / retry loop (coupling note)

`SUMMARY_FAIL_PREFIX` is **duplicated** as a hardcoded constant
(`SUMMARY_FAIL_PREFIX`) in `public/index.html`. If you change the env value, you
must change the frontend constant too. The retry loop is:

1. Run `summarize.ts`; failures get the placeholder summary.
2. In the web UI, click **"Export failed summaries"**. It queries
   `q=<PREFIX>&has_summary=true&archived=all`, re-verifies each result with
   `summary.startsWith(PREFIX)` (guarding LIKE substring false positives), and
   downloads a `summary-failed.json` file of `{ id, url }`.
3. Re-run `node scripts/summarize.ts --retry-file summary-failed.json`, which
   reprocesses those items by id and overwrites the placeholder, ignoring
   `has_summary`.

## `hn.ts` — Hacker News stories + best comments

Adds HN stories and best comments as items, de-duplicated by the canonical URL
`https://news.ycombinator.com/item?id=<id>` (same for stories and comments; only
the tags differ: `["hn","hn-story"]` vs `["hn","hn-comment"]`).

```sh
node scripts/hn.ts --forward-only --dry-run
node scripts/hn.ts --forward-only          # current top stories + best comments
node scripts/hn.ts --stories-only          # current top stories only (no comments/backfill)
node scripts/hn.ts --comments-only         # current best comments only (no stories/backfill)
node scripts/hn.ts --backfill-only         # walk cursor back k days
node scripts/hn.ts                          # forward + backfill
```

- **Forward stories**: Firebase `topstories.json` (all returned ids, up to 500),
  hydrate per id, and keep every story with `score >= HN_STORY_MIN_POINTS`.
- **Forward comments**: scrape `news.ycombinator.com/bestcomments` for comment
  ids (capped by `HN_COMMENTS_FORWARD_MAX`).
- **Backfill stories**: Algolia `search_by_date` per day window; keeps **all**
  stories with `points >= HN_STORY_MIN_POINTS` (not top-N).
- **Backfill comments**: drains a local comment-id list exported once from the
  public `@hntrending` Telegram channel (`t.me/s/hntrending`), importing at most
  `HN_COMMENTS_BACKFILL_MAX` (default 50) items per backfill run, no more often
  than `HN_COMMENTS_BACKFILL_INTERVAL` (default 86400s = daily), and tracking
  the file offset in `hn-state.json`. Export the list with
  `node scripts/export-telegram-comments.ts --channel hntrending --out data/bestcomments-backfill.txt`
  (one HN comment id per line, newest first; `--before`/`--append` support
  resuming). Unlike the old Wayback source this does not depend on archive
  snapshots.

A day cursor + last-run time is persisted to `HN_STATE_PATH`
(default `./data/hn-state.json`); each backfill run advances it by
`HN_BACKFILL_DAYS`. RSS is stateless; only HN keeps state.

Env:

| Var                       | Default                  | Meaning |
| ------------------------- | ------------------------ | ------- |
| `HN_BACKFILL_DAYS`        | `3`                      | days the cursor advances per backfill run |
| `HN_STORY_MIN_POINTS`     | `100`                    | story threshold (forward score / backfill points) |
| `HN_COMMENTS_FORWARD_MAX` | `30`                     | max forward best-comments per run |
| `HN_COMMENTS_BACKFILL_FILE` | `./data/bestcomments-backfill.txt` | exported comment-id file for backfill |
| `HN_COMMENTS_BACKFILL_MAX` | `50`                    | comment ids imported from the file per backfill run |
| `HN_COMMENTS_BACKFILL_INTERVAL` | `86400`             | seconds between file backfill runs (daily) |
| `HN_STATE_PATH`           | `./data/hn-state.json`   | cursor + offset + last-run state file |

## `export-telegram-comments.ts` — export @hntrending BestComments

One-off exporter that crawls the public Telegram channel web preview
(`https://t.me/s/hntrending`) backwards and writes the HN comment ids from
`BestComments` posts, newest first, one id per line:

```sh
node scripts/export-telegram-comments.ts --channel hntrending --out data/bestcomments-backfill.txt
```

Options: `--before <msgId>` and `--append` to resume/merge an existing file,
`--delay-ms` (default 300), `--max-pages N`. The output file is consumed slowly
by `hn.ts`'s comment backfill (see above).

## Cron examples

Run on the host (not in the container). Ensure the script env vars are exported
(e.g. `set -a; . /path/to/.env; set +a`).

```cron
# RSS every 30 minutes
*/30 * * * * cd /path/to/later/scripts && node rss.ts >> /var/log/later-rss.log 2>&1
# HN forward hourly, plus a backfill step
0 * * * *   cd /path/to/later/scripts && node hn.ts >> /var/log/later-hn.log 2>&1
# Summaries every 15 minutes
*/15 * * * * cd /path/to/later/scripts && node summarize.ts --limit 20 >> /var/log/later-sum.log 2>&1
```
