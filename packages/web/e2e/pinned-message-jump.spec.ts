import { expect, type Page, test } from "@playwright/test";

/**
 * Go to message on an open pin closes it and scrolls the chat to the message.
 * Closing the pin shrinks the composer's spacer while the jump lands, and a
 * chat read at the bottom used to follow that resize back to the bottom.
 */

// A seeded chat whose long replies overflow any screen.
const CHAT_ID = "mock-chat-long-answers";
const SCROLLER = "[data-chat-scroller]";

/** Pins the chat's first reply, which fills the open pin to its full height. */
async function openChatWithPin(page: Page) {
  await page.goto(`/chat/${CHAT_ID}`);
  // A shared runner can render the route far slower than a warm local machine.
  await expect(page.locator("[data-timeline-anchor]").nth(1)).toBeVisible({ timeout: 30_000 });
  const reply = await page
    .locator("[data-timeline-anchor]")
    .nth(1)
    .evaluate((anchor: HTMLElement) => ({
      messageId: anchor.dataset.timelineAnchor!.split(" ")[0]!,
      text: anchor.innerText,
    }));
  await page.evaluate(
    ({ chatId, pin }) => {
      localStorage.setItem(
        `rome.chat.pinnedMessages.${chatId}`,
        JSON.stringify([{ ...pin, author: "agent", pinnedAt: "2026-06-01T10:00:00.000Z" }]),
      );
    },
    { chatId: CHAT_ID, pin: reply },
  );
  await page.reload();
  await expect(page.locator("[data-chat-pinned-tab]")).toBeVisible({ timeout: 30_000 });
  await page.evaluate(() => document.fonts.ready);
  return reply.messageId;
}

/** How far the message's top sits below the top of the chat's scroller. */
function messageOffset(page: Page, messageId: string) {
  return page.locator(SCROLLER).evaluate((scroller, id) => {
    const message = scroller.querySelector(`[data-timeline-anchor~="${id}"]`)!;
    return message.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  }, messageId);
}

function distanceToBottom(page: Page) {
  return page.locator(SCROLLER).evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
}

for (const viewport of [
  { name: "phone", width: 390, height: 844, hasTouch: true },
  { name: "desktop", width: 1280, height: 900, hasTouch: false },
]) {
  test.describe(viewport.name, () => {
    test.use({
      viewport: { width: viewport.width, height: viewport.height },
      hasTouch: viewport.hasTouch,
    });

    test("go to message from the bottom of a chat lands on the message", async ({ page }) => {
      const messageId = await openChatWithPin(page);
      await expect.poll(() => distanceToBottom(page)).toBeLessThan(2);

      const tab = page.locator("[data-chat-pinned-tab]");
      await tab.locator("button[aria-expanded]").click();
      await expect(tab.locator("button[aria-expanded]")).toHaveAttribute("aria-expanded", "true");
      // The open pin grows the composer, and the chat follows it down.
      await expect.poll(() => distanceToBottom(page)).toBeLessThan(2);

      await tab.getByRole("button", { name: "Go to message" }).click();

      await expect(tab.locator("button[aria-expanded]")).toHaveAttribute("aria-expanded", "false");
      // The message's top lands near the top of the chat.
      const landed = () => messageOffset(page, messageId).then((top) => top >= 0 && top < 200);
      await expect.poll(landed).toBe(true);
      // Past the frames in which the spacer settles, the chat is still there.
      await page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 300))),
          ),
      );
      expect(await landed()).toBe(true);
      expect(await distanceToBottom(page)).toBeGreaterThan(200);
    });
  });
}
