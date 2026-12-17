import { expect, type Page, test } from "@playwright/test";

/**
 * A topic chat's name runs to its row's end. The row's menu button covers the
 * name's end while it shows, filled with the row's own fill, rather than the
 * name always keeping clear of a button that is mostly hidden.
 */
const geometry = (page: Page, id: string) =>
  page.evaluate((id) => {
    const row = document.querySelector(`[data-concierge-topic="${id}"]`)!;
    const link = row.querySelector("a")!;
    const name = link.lastElementChild!;
    const button = row.querySelector("button")!;
    return {
      namePadding: getComputedStyle(name).paddingRight,
      nameRight: name.getBoundingClientRect().right,
      buttonLeft: button.getBoundingClientRect().left,
      buttonOpacity: getComputedStyle(button).opacity,
      buttonFill: getComputedStyle(button).backgroundColor,
      rowFill: getComputedStyle(link).backgroundColor,
    };
  }, id);

test.use({ viewport: { width: 1280, height: 900 } });

for (const [where, path] of [
  ["an idle row", "/message"],
  ["the open chat's row", "/chat/mock-topic-travel"],
] as const) {
  test(`on ${where}, the menu button covers the name's end in the row's fill`, async ({ page }) => {
    await page.goto(path);
    const row = page.locator('[data-concierge-topic="mock-topic-travel"]');
    await expect(row).toBeVisible({ timeout: 30_000 });

    const idle = await geometry(page, "mock-topic-travel");
    expect(idle.namePadding).toBe("0px");
    expect(idle.buttonOpacity).toBe("0");

    await row.locator("a").hover();
    await expect
      .poll(async () => (await geometry(page, "mock-topic-travel")).buttonOpacity)
      .toBe("1");
    // Fills fade in, so the two settle before they compare.
    await expect
      .poll(async () => {
        const g = await geometry(page, "mock-topic-travel");
        return g.buttonFill === g.rowFill && g.buttonFill !== "rgba(0, 0, 0, 0)";
      })
      .toBe(true);
    const hovered = await geometry(page, "mock-topic-travel");
    expect(hovered.namePadding).toBe("0px");
    expect(hovered.buttonLeft).toBeLessThan(hovered.nameRight);
  });
}
