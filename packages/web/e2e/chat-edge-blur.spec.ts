import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 1280, height: 900 } });

for (const chat of [
  { name: "common chat", path: "/chat/mock-chat-fitness-plan" },
  { name: "assistant chat", path: "/assistants" },
  { name: "Concierge chat", path: "/message" },
]) {
  test(`${chat.name}: top blur stays inside the reserved header area`, async ({ page }) => {
    await page.goto(chat.path);
    await expect(page.locator("[data-chat-composer-box] textarea")).toBeVisible({
      timeout: 30_000,
    });
    const blur = page.locator("[data-slot=progressive-blur]").first();
    await expect(blur).toBeVisible();
    const clearTop = await page.locator("[data-chat-scroller]").evaluate((scroller) => {
      return (
        scroller.getBoundingClientRect().top +
        Number.parseFloat(getComputedStyle(scroller).scrollPaddingTop)
      );
    });
    const bounds = (await blur.boundingBox())!;
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(clearTop + 1);
  });

  if (chat.name === "Concierge chat") continue;

  test(`${chat.name}: the header leaves the scrollbar track reachable`, async ({ page }) => {
    await page.goto(chat.path);
    await expect(page.locator("[data-chat-composer-box] textarea")).toBeVisible({
      timeout: 30_000,
    });
    const header = page.locator("[data-slot=progressive-blur]").first().locator("xpath=..");
    const headerBounds = (await header.boundingBox())!;
    const y = headerBounds.y + headerBounds.height / 2;
    const scroller = page.locator("[data-chat-scroller]");
    const overlay = await scroller.evaluate((el) => el.matches("[data-slot=scroll-area-viewport]"));
    if (overlay) {
      // The scroll area's own scrollbar floats over the pane's right edge and
      // shows while the pointer is over the pane: the header must not cover it.
      const bounds = (await scroller.boundingBox())!;
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      const bar = page
        .locator("[data-slot=scroll-area]")
        .filter({ has: scroller })
        .locator("> [data-slot=scroll-area-scrollbar]");
      await expect(bar).toHaveAttribute("data-state", "visible");
      const hitsBar = await bar.evaluate(
        (el, point) => el.contains(document.elementFromPoint(point.x, point.y)),
        { x: bounds.x + bounds.width - 4, y },
      );
      expect(hitsBar).toBe(true);
    } else {
      // A styled scrollbar reserves a classic gutter even on macOS Chromium.
      await page.addStyleTag({
        content:
          "* { scrollbar-width: auto !important; scrollbar-color: auto !important; scrollbar-gutter: stable; } ::-webkit-scrollbar { width: 16px; }",
      });
      const hit = await scroller.evaluate((el, y) => {
        const bounds = el.getBoundingClientRect();
        return {
          gutter: el.offsetWidth - el.clientWidth,
          hitsScroller: document.elementFromPoint(bounds.right - 4, y) === el,
        };
      }, y);
      expect(hit.gutter).toBe(16);
      expect(hit.hitsScroller).toBe(true);
    }
    await header.getByRole("button").first().click();
    await expect(page.getByRole("menu")).toBeVisible();
  });
}
