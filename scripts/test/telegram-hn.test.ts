import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTelegramChannelPage, parseCommentIdList } from "../lib/telegram-hn.ts";

const HTML = `<!DOCTYPE html><html><body>
<div class="tgme_widget_message" data-post="hntrending/26580">
  <div class="tgme_widget_message_text">🇾HNTrending BestComments New comment by alice in "Story" (10 minutes ago) Content ... <a href="https://news.ycombinator.com/item?id=51094093">link</a></div>
</div>
<div class="tgme_widget_message" data-post="hntrending/26579">
  <div class="tgme_widget_message_text">🇾HNTrending TrendingPosts Time to DeClaude (50 minutes ago) <a href="https://news.ycombinator.com/item?id=51092397">story</a></div>
</div>
<div class="tgme_widget_message" data-post="hntrending/26578">
  <div class="tgme_widget_message_text">🇾HNTrending BestComments New comment by bob in "Other" <a href="https://news.ycombinator.com/item?id=51090001">link</a> and <a href="https://news.ycombinator.com/item?id=51090001">discussion</a></div>
</div>
</body></html>`;

test("parseTelegramChannelPage: extracts message range and comment ids only from BestComments", () => {
  const page = parseTelegramChannelPage(HTML, "hntrending");
  assert.deepEqual(page.messageIds, [26580, 26579, 26578]);
  assert.equal(page.minId, 26578);
  assert.equal(page.maxId, 26580);
  assert.deepEqual(page.commentIds, [51094093, 51090001]);
  assert.deepEqual(parseTelegramChannelPage("<html>no posts</html>", "hntrending"), {
    messageIds: [],
    minId: null,
    maxId: null,
    commentIds: [],
  });
});

test("parseCommentIdList: ids/URLs, ignores comments/blank lines, dedupes", () => {
  const text = [
    "# header",
    "",
    "51094093",
    "https://news.ycombinator.com/item?id=51090001",
    "  51094093  ",
    "not a line",
    "# 123",
  ].join("\n");
  assert.deepEqual(parseCommentIdList(text), [51094093, 51090001]);
});
