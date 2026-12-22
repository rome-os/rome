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

test("a chat's row shows when it last moved, beside its menu button", async ({ page }) => {
  await page.goto("/message");
  const row = page.locator('[data-concierge-topic="mock-topic-travel"]');
  const time = row.locator("time");
  await expect(row).toBeVisible({ timeout: 30_000 });
  await expect(time).toHaveCSS("opacity", "0");

  await row.locator("a").hover();
  await expect(time).toHaveCSS("opacity", "1");
  const button = row.getByRole("button");
  const [timeBox, buttonBox] = [await time.boundingBox(), await button.boundingBox()];
  expect(timeBox!.x + timeBox!.width).toBeLessThanOrEqual(buttonBox!.x + 0.5);

  // On the button the row keeps its fill, so the time is no patch of its own.
  await button.hover();
  const fill = (el: Element) => getComputedStyle(el).backgroundColor;
  await expect
    .poll(async () => (await row.locator("a").evaluate(fill)) === (await time.evaluate(fill)))
    .toBe(true);

  // It stays while the menu is open, wherever the pointer goes.
  await button.click();
  await page.mouse.move(900, 600);
  await expect(time).toHaveCSS("opacity", "1");
});

test("focusing a chat's row from the keyboard shows its time and menu button together", async ({
  page,
}) => {
  await page.goto("/message");
  const row = page.locator('[data-concierge-topic="mock-topic-travel"]');
  await expect(row).toBeVisible({ timeout: 30_000 });
  await page.mouse.move(900, 600);
  await page.locator("[data-concierge-section] a").first().focus();
  await page.keyboard.press("Tab");
  await expect(row.locator("a")).toBeFocused();
  await expect(row.locator("time")).toHaveCSS("opacity", "1");
  await expect(row.getByRole("button")).toHaveCSS("opacity", "1");
  await expect(row.getByRole("button")).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
});
