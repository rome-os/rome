import { expect, type Page, test } from "@playwright/test";
import { taskLink } from "@rome/api-types/task-link";

// A task link wraps inside its chip, as the words around it do: every line of
// it stays inside the bubble, its mark stays with the name's first character,
// and the punctuation after it stays with the name's last one.
const TASKS = [
  { id: "flights", name: "Lisbon：比较三月的 flights，整理成 price table" },
  { id: "hotels", name: "Kyoto Trip：把酒店清单的 Google 表改成 shared" },
  { id: "path", name: "packages/web/src/components/chat/task-link/TaskLink.test.tsx" },
  { id: "table", name: "Internationalization" },
];
const [flights, hotels, path, table] = TASKS.map(({ id, name }) => taskLink(name, id));
const REPLY = `开工了，两件事各一个：${flights}、${hotels}。等两个都做完了，我就把 list 发给你。\n\nThen ${path}, last.`;

const TABLE = `| Task | Where | Next step |
| --- | --- | --- |
| ${table} | Lisbon and Porto | Pick a departure date |`;

async function openReply(page: Page, reply: string, chips: number) {
  await page.addInitScript(
    ({ tasks, reply }) => {
      const fetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
        const session = url.pathname.match(/^\/api\/chat\/sessions\/([^/]+)\/messages$/)?.[1];
        if (session) {
          const messages = [
            {
              id: "task-link-reply",
              sessionId: decodeURIComponent(session),
              role: "assistant",
              turnId: "task-link-turn",
              createdAt: "2026-09-15T09:00:00Z",
              content: JSON.stringify([{ type: "text", content: reply }]),
            },
          ];
          return Response.json(
            url.searchParams.has("limit") ? { messages, nextCursor: null } : messages,
          );
        }
        if (/^\/api\/chats\/[^/]+\/task-links$/.test(url.pathname))
          return Response.json({
            tasks: tasks.map((task) => ({ ...task, status: "active", endReason: null })),
          });
        return fetch(input, init);
      };
    },
    { tasks: TASKS, reply },
  );
  await page.goto("/message");
  await expect(page.locator('[data-task-link][data-status="active"]')).toHaveCount(chips, {
    timeout: 30_000,
  });
  await page.evaluate(() => document.fonts.ready);
}

function measureChips(page: Page) {
  return page.locator("[data-task-link]").evaluateAll((chips) =>
    chips.map((chip) => {
      const charBox = (text: Text, index: number) => {
        const range = document.createRange();
        range.setStart(text, index);
        range.setEnd(text, index + 1);
        return range.getBoundingClientRect();
      };
      const sameLine = (a: DOMRect, b: DOMRect) => a.top < b.bottom && b.top < a.bottom;
      const bubble = chip.closest("[data-chat-bubble]")!.getBoundingClientRect();
      const lines = [...chip.getClientRects()];
      const mark = chip.querySelector("[data-task-link-mark]")!.getBoundingClientRect();
      const name = chip.querySelector("[data-task-link-name]")!.firstChild as Text;
      return {
        overflow: Math.max(
          ...lines.map((line) => Math.max(line.right - bubble.right, bubble.left - line.left)),
        ),
        lines: lines.length,
        markWithName: sameLine(mark, charBox(name, 0)),
        punctuationWithName: sameLine(
          charBox(name, name.length - 1),
          charBox(chip.nextSibling as Text, 0),
        ),
      };
    }),
  );
}

// CI runs Chromium only. Safari breaks lines around inline blocks where Chromium
// does not, so run a change to the chip in WebKit too.
for (const width of [320, 390, 640, 1280]) {
  test(`task links wrap inside their bubble at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await openReply(page, REPLY, 3);

    const chips = await measureChips(page);
    for (const chip of chips) {
      expect(chip.overflow).toBeLessThanOrEqual(0);
      expect(chip.markWithName).toBe(true);
      expect(chip.punctuationWithName).toBe(true);
    }
    if (width < 640) expect(Math.min(...chips.map((chip) => chip.lines))).toBeGreaterThan(1);
  });
}

test("a table column does not split a word of a task link", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await openReply(page, TABLE, 1);

  const lines = await page
    .locator("[data-task-link]")
    .evaluate((chip) => chip.getClientRects().length);
  expect(lines).toBe(1);
});
