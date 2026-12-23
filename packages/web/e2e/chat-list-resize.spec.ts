import { expect, type Page, test } from "@playwright/test";

/**
 * The chat list's right edge resizes it, docked or peeked, and the width holds
 * across reloads.
 */
test.use({ viewport: { width: 1280, height: 900 } });

const edge = (page: Page) => page.locator("[data-chat-list-edge]");

const listWidth = (page: Page) =>
  edge(page).evaluate((el) => Math.round(el.parentElement!.getBoundingClientRect().width));

/** Presses the edge, moves it by `dx`, and leaves the button down. */
async function dragEdge(page: Page, dx: number) {
  const box = (await edge(page).boundingBox())!;
  const x = box.x + box.width / 2;
  await page.mouse.move(x, 500);
  await page.mouse.down();
  await page.mouse.move(x + dx, 500, { steps: 8 });
}

test("dragging the docked list's edge resizes it and moves the page", async ({ page }) => {
  await page.goto("/message");
  await expect(edge(page)).toBeVisible({ timeout: 30_000 });
  expect(await listWidth(page)).toBe(256);
  const pageLeft = () =>
    page.evaluate(() => Math.round(document.querySelector("main")!.getBoundingClientRect().left));
  const before = await pageLeft();

  await dragEdge(page, 100);
  await page.mouse.up();
  expect(await listWidth(page)).toBe(356);
  expect(await pageLeft()).toBe(before + 100);

  await page.reload();
  await expect(edge(page)).toBeVisible({ timeout: 30_000 });
  expect(await listWidth(page)).toBe(356);
});

test("the list stops at its limits, and a double click resets it", async ({ page }) => {
  await page.goto("/message");
  await expect(edge(page)).toBeVisible({ timeout: 30_000 });
  await dragEdge(page, 600);
  await page.mouse.up();
  expect(await listWidth(page)).toBe(480);
  await dragEdge(page, -600);
  await page.mouse.up();
  expect(await listWidth(page)).toBe(224);

  await edge(page).dblclick();
  await expect.poll(() => listWidth(page)).toBe(256);
});

test("a narrow window caps the list and a wide one gives the width back", async ({ page }) => {
  await page.goto("/message");
  await expect(edge(page)).toBeVisible({ timeout: 30_000 });
  await dragEdge(page, 200);
  await page.mouse.up();
  expect(await listWidth(page)).toBe(456);

  await page.setViewportSize({ width: 800, height: 900 });
  await expect.poll(() => listWidth(page)).toBe(320);
  // A click or a key that cannot move the edge does not replace what is kept.
  await dragEdge(page, 0);
  await page.mouse.up();
  await edge(page).press("ArrowRight");
  await page.reload();
  await expect(edge(page)).toBeVisible({ timeout: 30_000 });
  expect(await listWidth(page)).toBe(320);
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect.poll(() => listWidth(page)).toBe(456);
});

test("a list closed in the middle of a drag leaves the next peek free to close", async ({
  page,
}) => {
  await page.goto("/message");
  await expect(edge(page)).toBeVisible({ timeout: 30_000 });
  await dragEdge(page, 40);
  await page.keyboard.press("ControlOrMeta+b");
  await expect(edge(page)).toHaveCount(0);
  await page.mouse.up();

  await page.mouse.move(1, 500);
  const peek = page.locator("[data-chat-peek]");
  await expect(peek).toBeVisible();
  await page.mouse.move(1200, 500);
  await expect(peek).toHaveCount(0);
});

test("the peeked list resizes and stays open while its edge is dragged", async ({ page }) => {
  await page.goto("/message");
  await expect(edge(page)).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press("ControlOrMeta+b");
  await expect(edge(page)).toHaveCount(0);

  await page.mouse.move(300, 500);
  await page.mouse.move(1, 500);
  const peek = page.locator("[data-chat-peek]");
  await expect(peek).toBeVisible();

  // Past the widest the list goes, so the pointer rests outside the panel for
  // longer than the peek takes to close.
  await dragEdge(page, 500);
  await page.waitForTimeout(500);
  await expect(peek).toBeVisible();
  expect(await listWidth(page)).toBe(480);
  await page.mouse.up();

  await page.mouse.move(1200, 500);
  await expect(peek).toHaveCount(0);
});
