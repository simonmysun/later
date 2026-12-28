/**
 * Parser for the public Telegram channel web preview (`https://t.me/s/<channel>`).
 *
 * The @hntrending channel republishes HN items from hnrss. BestComments posts
 * contain a link to the HN comment; we use this as the historical backfill
 * source instead of sparse Wayback snapshots.
 */

export interface TelegramChannelPage {
  /** All message ids found on the page (for the backwards `?before=` cursor). */
  messageIds: number[];
  minId: number | null;
  maxId: number | null;
  /** HN comment ids extracted from BestComments posts on the page. */
  commentIds: number[];
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    })
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/gi, (_m, name: string) => {
      switch (name.toLowerCase()) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        case "nbsp":
          return " ";
        default:
          return _m;
      }
    });
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Parse a t.me/s/<channel> page. Messages are delimited by
 * `data-post="<channel>/<id>"`; BestComments messages are identified by the
 * "BestComments" label in their text.
 */
export function parseTelegramChannelPage(html: string, channel: string): TelegramChannelPage {
  const chan = channel.trim().replace(/^@/, "");
  if (!chan) return { messageIds: [], minId: null, maxId: null, commentIds: [] };

  const re = new RegExp(`data-post="${escapeRegExp(chan)}/(\\d+)"`, "gi");
  const starts: Array<{ pos: number; id: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    starts.push({ pos: m.index, id: Number(m[1]) });
  }
  if (starts.length === 0) {
    return { messageIds: [], minId: null, maxId: null, commentIds: [] };
  }

  const messageIds: number[] = [];
  const commentIds: number[] = [];
  const seenComments = new Set<number>();

  for (let i = 0; i < starts.length; i++) {
    const id = starts[i]!.id;
    messageIds.push(id);
    const end = i + 1 < starts.length ? starts[i + 1]!.pos : html.length;
    const block = html.slice(starts[i]!.pos, end);
    const text = decodeHtmlEntities(block.replace(/<[^>]+>/g, " "));
    if (!/\bBestComments\b/i.test(text) || !/\bNew comment by\b/i.test(text)) continue;

    const links = [...block.matchAll(/https?:\/\/news\.ycombinator\.com\/item\?id=(\d+)/g)];
    if (links.length === 0) continue;
    const commentId = Number(links[0]![1]);
    if (!Number.isFinite(commentId) || commentId <= 0) continue;
    if (seenComments.has(commentId)) continue;
    seenComments.add(commentId);
    commentIds.push(commentId);
  }

  const minId = Math.min(...messageIds);
  const maxId = Math.max(...messageIds);
  return { messageIds, minId, maxId, commentIds };
}


/**
 * Parse an exported comment-id file: one HN comment per line, either a bare
 * numeric id or a news.ycombinator.com/item?id=<id> URL. Blank lines and
 * `#` comments are ignored; duplicates are removed preserving order.
 */
export function parseCommentIdList(text: string): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /(?:^|item\?id=)(\d+)\b/.exec(line);
    if (!m) continue;
    const id = Number(m[1]);
    if (!Number.isFinite(id) || id <= 0 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}
