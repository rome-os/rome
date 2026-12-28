import { expect, type Page, test } from "@playwright/test";

/**
 * The folder picker's lists scroll with the mouse wheel wherever the picker
 * opens. Its popover is portalled to the body, so inside another layer with a
 * scroll lock a wheel over the list counts as outside that layer and is
 * cancelled unless the popover is modal.
 *
 * Real wheel events, not scrollTop writes: the lock only acts on the event.
 */

const DESKTOP = { width: 1440, height: 900 };
const PICKER = "[data-slot=popover-content]:not([data-quick-layer])";
const LAYER = "[data-quick-layer]";

async function openAgentTab(page: Page) {
  await page.goto("/chat");
  // A shared runner can render the route far slower than a warm local machine.
  const agent = page.locator("[data-slot=segmented-control-item]", { hasText: "Agent" });
  await agent.click({ timeout: 30_000 });
}

const entries: { name: string; open: (page: Page) => Promise<void> }[] = [
  {
    name: "chat composer",
    open: async (page) => {
      await page.goto("/chat");
      await page.getByRole("button", { name: "Project", exact: true }).click({ timeout: 30_000 });
    },
  },
  {
    name: "new topic page",
    open: async (page) => {
      await openAgentTab(page);
      await page.locator("[data-new-chat-row=topic]").click();
      await page.getByRole("button", { name: "Add working folder" }).click();
    },
  },
  {
    name: "quick bar's folder layer",
    open: async (page) => {
      // Straight to the topic: opening it from the sidebar closes a layer that
      // the previous chat's bar opened while the page was still changing.
      await page.goto("/chat/mock-topic-travel");
      await page.getByRole("button", { name: /^Working folders: / }).click({ timeout: 30_000 });
      await page.locator(LAYER).getByRole("button", { name: "Add folder" }).click();
    },
  },
];

for (const entry of entries) {
  test(`the folder list scrolls with the wheel in the ${entry.name}`, async ({ page }) => {
    await page.setViewportSize(DESKTOP);
    await entry.open(page);
    const picker = page.locator(PICKER);
    await picker.getByRole("option", { name: /MacBook Pro/ }).click();
    // The mock MacBook's home holds more folders than the list's 260px show.
    await expect(picker.getByRole("option", { name: "Pictures" })).toBeVisible();
    const list = picker.locator("[cmdk-list]");
    await expect
      .poll(() => list.evaluate((el) => el.scrollHeight - el.clientHeight))
      .toBeGreaterThan(0);

    const box = (await list.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 200);
    await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  });
}

test("the folder layer stays open while its folder picker closes", async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await entries.find((entry) => entry.name === "quick bar's folder layer")!.open(page);
  const picker = page.locator(PICKER);
  const layer = page.locator(LAYER);
  await expect(picker).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();
  await expect(layer).toBeVisible();

  const rows = layer.locator("li");
  const before = await rows.count();
  await layer.getByRole("button", { name: "Add folder" }).click();
  await picker.getByRole("option", { name: /MacBook Pro/ }).click();
  await picker.getByRole("button", { name: "Use this folder" }).click();
  await expect(picker).toBeHidden();
  await expect(layer).toBeVisible();
  await expect(rows).toHaveCount(before + 1);
});
