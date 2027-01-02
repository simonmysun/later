# Deployment and configuration

Server environment variables are listed in the [README Quick start section](../README.md#quick-start).

## Run with Docker

The app image runs the `.ts` source directly on Node 24 (no build) as a
non-root user, with no runtime dependencies.

```sh
cp .env.example .env      # set LATER_TOKEN (docker compose reads it from here)

docker compose up -d later # app only: build + start
docker compose logs -f later
docker compose down        # stop everything
```

By default the port is published only to `127.0.0.1:8787` on the host. The
SQLite database (and its `-wal`/`-shm` sidecars) is persisted to `./data` via a
bind mount. Change the published address in `docker-compose.yml` if you need to
reach it from other hosts, and consider `LATER_AUTH_READ=true` in that case.

Plain Docker without compose:

```sh
docker build -t later:latest .
docker run -d --name later \
  -e LATER_TOKEN=change-me \
  -p 127.0.0.1:8787:8787 \
  -v "$PWD/data:/app/data" \
  later:latest
```

### Compose with the automation workers

`docker compose` defines four services: the app (`later`) plus three
independently-scheduled workers — `rss`, `summarize`, and `hn` — built from
`Dockerfile.scripts` (a separate image that installs the scripts' single
dependency, `fast-xml-parser`). Each worker runs its script in a loop: run,
`sleep <INTERVAL>`, repeat.

```sh
cp .env.example .env      # set LATER_TOKEN, CRAWL4AI_BASE_URL, OPENAI_API_KEY, ...

docker compose up -d              # app + all three workers
docker compose up -d later hn     # app + only the HN worker
docker compose logs -f summarize  # follow one worker
docker compose ps                 # see all services
```

Key properties:

- **State persistence / resume.** The HN backfill cursor lives in
  `./data/hn-state.json` (mounted from the host `./data` volume). A plain
  `docker compose up` after `down` **resumes exactly where the previous run left
  off** — the cursor keeps walking further into the past each run. RSS is
  stateless (dedup by URL); the summarizer is driven by `has_summary=false`.
- **Editable prompts.** `./scripts/prompts` is mounted read-only into the
  `summarize` worker at `/app/prompts` (`SUMMARY_PROMPT_DIR`). It holds three
  prompts — `content.md`, `discussion.md`, `comment.md` — selected by item kind
  (see the summarizer section). Edit them on the host and changes take effect on
  the worker's next loop iteration — no rebuild. Any missing/empty file falls
  back to a built-in default.
- **Editable feeds.** `./feeds.json` is mounted read-only into the `rss` worker,
  overriding the image's built-in `scripts/feeds.json`.
- **Networking.** Workers reach the app over the compose network at
  `http://later:8787` (set automatically); `LATER_BASE_URL` in `.env` only
  affects host-run scripts.
- **Cadence.** `RSS_INTERVAL`, `SUMMARY_INTERVAL` (+ `SUMMARY_LIMIT`), and
  `HN_INTERVAL` (seconds) control how often each worker runs; see `.env.example`.

The `summarize` worker needs `OPENAI_API_KEY` plus a fetch backend — set either
`CRAWL4AI_BASE_URL` or `BROWSERLESS_API_URL` (see [scripts.md](scripts.md)). If you don't want the
AI summary worker, start only the services you need, e.g.
`docker compose up -d later rss hn`.

## Backend auto-snapshots

The server can automatically fetch and store original-content snapshots for
newly created items whose URL matches configured rules. This covers links
arriving from RSS/HN/other automation (including WeChat official-account
articles) that never pass through the browser extension.

Configure via environment variables on the `later` server (see `.env.example`
and `docker-compose.yml`):

- `SNAPSHOT_DOMAINS_FILE` — path to a rules file, default
  `./data/snapshot-domains.txt` (inside the Docker data volume). One wildcard
  pattern per line; blank lines and lines starting with `#` are ignored. The
  file is read on each new item creation, so edits take effect without a
  restart. A missing or empty file disables the feature.
- `SNAPSHOT_FORMAT` — `markdown` (default) or `text`.

Rule matching (`*` = any characters, `?` = one character, case-insensitive):

- No `/` — matched against the hostname: `mp.weixin.qq.com` (exact host),
  `*.weixin.qq.com` (any subdomain).
- Contains `/` — matched against `host + path + query`: `mp.weixin.qq.com/s/*`
  (any WeChat article link), `*.example.com/blog/*`; a leading `/` matches the
  path only (`/blog/*` on any host).
- Starts with a scheme — matched against the full URL:
  `https://example.com/blog/*`.

Example `data/snapshot-domains.txt`:

```
mp.weixin.qq.com
*.weixin.qq.com
mp.weixin.qq.com/s/*
https://example.com/blog/*
```

When `POST /api/items` creates an item with no snapshot and a matching URL, the
server asynchronously performs a plain HTTP GET (browser-like User-Agent,
20s timeout) and saves the extracted content via the snapshot storage. This
direct HTTP path is also the primary fetch used by the summarizer; on failure,
both snapshot fetch and summary fetch fall back to Browserless when configured
(`BROWSERLESS_API_URL` / `BROWSERLESS_API_TOKEN`, optionally set on the `later`
app service for snapshot fallback). It supports WeChat pages (`#activity-name`, `#js_name`, `#publish_time`,
`#js_content`) and generic pages (`<article>`, `<main>`, `<body>`), converting
HTML to Markdown or plain text. Items created with an inline `content` are
never fetched or overwritten; an existing snapshot is also never overwritten
(so a concurrent extension upload wins). If the item has no `title`, the
fetched page title fills it. Fetch/extraction failures are logged and leave the
item without a snapshot; there is no automatic retry or backfill of older
items, and no JavaScript rendering (pages that need login/captcha/JS should
still use the extension). Extracted snapshot bodies are capped at 500k chars.

## Notes & caveats

- `node:sqlite` uses a **synchronous** API and blocks the event loop; fine for a
  single-user tool.
- WAL mode is enabled (`journal_mode=WAL`, `busy_timeout=5000`,
  `synchronous=NORMAL`, `foreign_keys=ON`). The DB file must live on a **local**
  filesystem (not NFS).
- The DB and its `-wal` / `-shm` sidecar files are gitignored. To back up, copy
  all three together, or checkpoint first.
- Time-range filters depend on the client converting dates to epoch ms in the
  correct timezone.
