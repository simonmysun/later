/**
 * One-off exporter for the public @hntrending Telegram channel preview.
 *
 * Crawls https://t.me/s/<channel> backwards with `?before=<messageId>`, filters
 * BestComments posts, and writes their HN comment ids (one per line, newest
 * first) to a text file for hn.ts's slow comment backfill.
 *
 * Usage:
 *   node export-telegram-comments.ts [--channel hntrending] [--out ./data/bestcomments-backfill.txt]
 *                                    [--before <msgId>] [--append] [--delay-ms 300] [--max-pages N]
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseTelegramChannelPage, parseCommentIdList } from "./lib/telegram-hn.ts";

const UA = "Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0";

interface Args {
  channel: string;
  out: string;
  before?: number;
  append: boolean;
  delayMs: number;
  maxPages?: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    channel: "hntrending",
    out: "./data/bestcomments-backfill.txt",
    append: false,
    delayMs: 300,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--channel") args.channel = argv[++i] ?? args.channel;
    else if (a === "--out") args.out = resolve(argv[++i] ?? args.out);
    else if (a === "--before") args.before = Number(argv[++i]);
    else if (a === "--append") args.append = true;
    else if (a === "--delay-ms") args.delayMs = Number(argv[++i] ?? args.delayMs);
    else if (a === "--max-pages") args.maxPages = Number(argv[++i]);
    else {
      console.error(`Unknown argument: ${a}`);
      process.exit(1);
    }
  }
  if (!Number.isFinite(args.before ?? 0)) args.before = undefined;
  return args;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchPage(channel: string, before?: number): Promise<string> {
  const url = `https://t.me/s/${encodeURIComponent(channel)}${before ? `?before=${before}` : ""}`;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml" },
        signal: AbortSignal.timeout(25_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (e) {
      lastErr = e;
      if (attempt < 5) await sleep(1500 * attempt);
    }
  }
  throw new Error(
    `fetch ${url} failed: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
  );
}

async function saveIds(path: string, ids: Set<number>, channel: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const sorted = [...ids].sort((a, b) => b - a);
  const header = `# HN BestComments exported from Telegram @${channel} (${sorted.length} ids, newest first)\n`;
  await writeFile(path, header + sorted.join("\n") + (sorted.length ? "\n" : ""), "utf8");
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const ids = new Set<number>();
  if (args.append) {
    try {
      for (const id of parseCommentIdList(await readFile(args.out, "utf8"))) ids.add(id);
      console.log(`Loaded ${ids.size} existing id(s) from ${args.out}`);
    } catch {
      /* first run */
    }
  }

  let before = args.before;
  let pages = 0;
  let messages = 0;
  for (;;) {
    if (args.maxPages && pages >= args.maxPages) {
      console.log(`Stopped at --max-pages=${args.maxPages}`);
      break;
    }
    const html = await fetchPage(args.channel, before);
    const page = parseTelegramChannelPage(html, args.channel);
    pages++;
    if (page.messageIds.length === 0) {
      console.log(`Reached end/empty page after ${pages} page(s), before=${before ?? "(newest)"}`);
      break;
    }
    messages += page.messageIds.length;
    const beforeCount = ids.size;
    for (const id of page.commentIds) ids.add(id);
    before = page.minId ?? before;
    if (pages % 20 === 0 || page.messageIds.length < 20) {
      console.log(
        `pages=${pages} messages=${messages} commentIds=${ids.size} (+${ids.size - beforeCount}) before=${before}`,
      );
    }
    if (pages % 100 === 0) await saveIds(args.out, ids, args.channel);
    if (args.delayMs > 0) await sleep(args.delayMs);
  }

  await saveIds(args.out, ids, args.channel);
  console.log(
    `Done. pages=${pages} messages=${messages} uniqueCommentIds=${ids.size} nextBefore=${before ?? "?"} out=${args.out}`,
  );
  if (messages === 0) {
    console.error("No messages parsed; is the channel name/preview correct?");
    process.exit(1);
  }
}

main().catch(async (e) => {
  console.error(e);
  process.exit(1);
});
