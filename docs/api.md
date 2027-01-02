# HTTP API

JSON over HTTP. Write operations require `Authorization: Bearer <LATER_TOKEN>`.
Reads are open by default (personal tool bound to localhost); set
`LATER_AUTH_READ=true` to require the token on reads too.

## Item shape

Every endpoint that returns an item uses the same shape:

```json
{
  "id": 1,
  "url": "https://example.com/article",
  "domain": "example.com",
  "title": null,
  "note": null,
  "summary": null,
  "summary_requested_at": null,
  "priority": 0,
  "is_read": false,
  "added_at": 1721790000000,
  "read_at": null,
  "archived_at": null,
  "content_format": null,
  "content_chars": null,
  "content_saved_at": null,
  "tags": ["tag-a", "tag-b"]
}
```

- Time fields are **epoch milliseconds** integers (or `null`). Same unit as the
  `from`/`to` query params. Format client-side with `new Date(ms)`.
- `summary_requested_at` is non-null while a manual summary request from the UI
  is queued (worker clears it after writing the summary/placeholder); `null`
  otherwise.
- `is_read` and `archived` are **one state** (`read == archive`): setting
  either true sets `is_read = true`, `read_at`, and `archived_at` to the same
  timestamp; setting it false clears all three. Default list queries hide
  read/archived items. Both field names remain as aliases for API compatibility.
- Empty text fields (`title`/`note`/`summary`) are returned as `null`, not `""`.
- `content_format` / `content_chars` / `content_saved_at` describe the optional
  original-content snapshot (`"markdown"` or `"text"`, character count, epoch
  ms saved); they are all `null` when no snapshot exists. The snapshot body is
  **not** included in item responses — fetch it via
  `GET /api/items/:id/content`.

## `POST /api/items` — create

Body: `url` (required, non-empty string; not required to be http/https),
optional `title`, `note`, `tags` (string array), `priority` (integer), plus an
optional original-content snapshot via `content` (non-empty string) and
`content_format` (`"markdown"` | `"text"`, default `"text"`). The snapshot is
saved atomically with the item. `is_read` / `summary` / `archived` are
**ignored** on create. Returns `201` with the created item. No de-duplication —
the same URL may be added repeatedly.

**Per-site URL canonicalization.** On create, the stored `url` is passed through
site-specific canonicalization rules (in `src/canonicalize/`) so the persisted
value and the exact-URL dedup key are stable. Currently:

- `readhacker.news/s/<id>` (source-article link) → `readhacker.news/c/<id>`
  (comments/discussion link), so a story link and its discussion link collapse
  to the same stored URL. The summarizer then follows the redirect to the HN
  thread and produces an article + discussion summary.

Rules are pure, tolerant string transforms and each lives in its own file; add a
new site by dropping a rule in `src/canonicalize/` and registering it in
`src/canonicalize/index.ts`. This storage-time canonicalization is distinct from
the summarizer's fetch-time URL preprocessing, which never changes the stored
value.

## `GET /api/items` — list, filter, sort

Query params:

| Param         | Values                                            | Notes |
| ------------- | ------------------------------------------------- | ----- |
| `tags`        | comma-separated tag names                         | trimmed + lowercased |
| `tag_mode`    | `and` \| `or` (default `or`)                       | `and` = all tags present |
| `untagged`    | `true`                                            | mutually exclusive with `tags` |
| `domain`      | exact host match                                  | `domain=` matches unparseable-URL items |
| `url`         | exact URL match                                   | equality, not substring; used by scripts for de-dup |
| `from` / `to` | epoch ms, inclusive range on `added_at`           | non-negative integers |
| `read`        | `true` \| `false`                                  | alias of `archived` (read == archived) |
| `archived`    | `false` (default) \| `true` \| `all`               | default hides read/archived items |
| `has_summary` | `true` \| `false`                                  | `false` = summary NULL or empty |
| `summary_requested` | `true` \| `false`                            | whether a manual summary request is queued |
| `has_content` | `true` \| `false`                                  | whether an original-content snapshot exists |
| `q`           | keyword                                           | LIKE substring across url/title/note/summary |
| `sort`        | `added_desc` (default) \| `added_asc` \| `random`  | non-random sorts have `id` tiebreak |
| `limit`       | default 50 (10 for random), hard cap 200          | over cap is clamped, not an error |
| `offset`      | default 0 (ignored for random)                    | |

Response (non-random): `{ "items": [...], "total": N, "limit": L, "offset": O }`.
Response (random): `{ "items": [...] }`.

Invalid enum/boolean/integer params return `400`.

## `GET /api/items/:id` — one item

## `PATCH /api/items/:id` — update

Body: any subset of `title`, `note`, `summary`, `priority`, `is_read`, `tags`,
`archived`. Only provided fields change. Snapshot content is not changed via
PATCH; use the `/api/items/:id/content` endpoints below.

- `is_read` and `archived` are aliases of the same state: `true` marks the item
  read + archived (sets `read_at` / `archived_at`), `false` marks it unread +
  active (clears both timestamps). Supplying both with different values is `400`.
- `summary` empty/whitespace is normalized to `null`.
- `summary_requested: true` queues a manual summary request
  (`summary_requested_at`); `false` clears it.
- `tags` replaces the item's whole tag set.

## `POST /api/items/:id/summarize` — queue manual AI summary

Requires Bearer token. Sets `summary_requested_at` so the `summarize` worker
processes this item first on its next poll, regardless of existing summary or
archive state. Returns the updated item. The worker clears the flag after
writing the new summary (or failure placeholder).

## `POST /api/items/:id/snapshot` — manual original-content snapshot

Requires Bearer token. Synchronously fetches the item URL with the unified snapshot fetcher (direct
HTTP first, Browserless fallback when configured, ignoring
`SNAPSHOT_DOMAINS_FILE` rules) and stores/replaces the snapshot using
`SNAPSHOT_FORMAT`; fills an empty title.
Returns the updated item, or `502` with an error message if the fetch/extraction
fails (deleted page, captcha/verification page, etc.).

## `DELETE /api/items/:id` — permanent delete

Deletes the item permanently (cascades `item_tags` and any snapshot in
`item_contents`). There is no soft delete; to hide an item without losing it,
use read/archive (`PATCH {is_read:true}` or `{archived:true}`). `?hard=true` is
still accepted for compatibility but has no additional effect.

## `GET /api/tags` — tags with counts

Returns `[{ "name": "...", "count": N }, ...]`. Counts only active/unread
(non-archived) items by default; pass `archived=all` to count everything.

## Original-content snapshots

Snapshots are optional plain-text bodies storing the page's original content as
markdown or text. There is **no full-text index**; `q=` searches only
`url`/`title`/`note`/`summary`. Storage is the 1:1 `item_contents` table
(cascades on delete).

- `POST /api/items` — can create the snapshot together with the item via
  `content` + `content_format` (see above).
- `GET /api/items/:id/content` — returns
  `{ "item_id", "content", "content_format", "saved_at" }`. `404` if the item
  does not exist or has no snapshot. Follows the same read-auth rules as every
  other GET (`LATER_AUTH_READ`).
- `PUT /api/items/:id/content` — create or replace the snapshot. **Requires
  Bearer token.** Body: `{ "content": "...", "content_format": "markdown" | "text" }`;
  `content_format` is optional and defaults to `"text"`. `content` must be a
  non-empty string; invalid format/empty content => `400`. Returns the updated
  item (metadata only).
- `DELETE /api/items/:id/content` — remove the snapshot. **Requires Bearer
  token.** Returns the updated item; idempotent for an existing item. `404` if
  the item does not exist.

Request bodies (including snapshot `content`) are capped by the JSON body guard
at 5 MiB.

## External summary service

The summary is populated out-of-band:

1. `GET /api/items?has_summary=false` to fetch items needing a summary
   (active items only by default).
2. Generate the summary externally.
3. `PATCH /api/items/:id` with `{ "summary": "..." }` and the Bearer token.

This service does not distinguish "not yet processed" from "failed". The bundled
`summarize.ts` script (see [scripts.md](scripts.md)) handles this by writing a **placeholder summary**
with a fixed prefix on failure, so the item drops out of `has_summary=false`;
the frontend can then export those items for a targeted retry.
