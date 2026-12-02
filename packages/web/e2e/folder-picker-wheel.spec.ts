import { expect, type Page, test } from "@playwright/test";

/**
 * The folder picker's lists scroll with the mouse wheel wherever the picker
 * opens. Its popover is portalled to the body, so inside a dialog the
 * dialog's scroll lock sees a wheel over the list as outside the dialog and
 * cancels it unless the popover is modal.
 *
 * Real wheel events, not scrollTop writes: the lock only acts on the event.
 */

const DESKTOP = { width: 1440, height: 900 };
const PICKER = "[data-slot=popover-content]";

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
    name: "main chat + menu",
    open: async (page) => {
      await openAgentTab(page);
      await page.getByRole("button", { name: "Add files or change the model" }).click();
      await page.getByRole("menuitem", { name: "Choose folder…" }).click();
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
    name: "topic settings dialog",
    open: async (page) => {
      await openAgentTab(page);
      const topic = page.locator("[data-concierge-topic]").first();
      await topic.hover();
      await topic.getByRole("button", { name: /^Actions for / }).click();
      await page.getByRole("menuitem", { name: "Settings" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Add folder" }).click();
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

test("the settings dialog stays open while its folder picker closes", async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await entries.find((entry) => entry.name === "topic settings dialog")!.open(page);
  const picker = page.locator(PICKER);
  const dialog = page.getByRole("dialog", { name: "Topic settings" });
  await expect(picker).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();
  await expect(dialog).toBeVisible();

  // A modal popover takes the first click outside it to close. It also hides
  // the dialog from the accessibility tree while open, so click by position:
  // the dialog's right edge, clear of the popover, which opens at its left.
  const frame = (await dialog.boundingBox())!;
  await dialog.getByRole("button", { name: "Add folder" }).click();
  await expect(picker).toBeVisible();
  await page.mouse.click(frame.x + frame.width - 24, frame.y + frame.height / 2);
  await expect(picker).toBeHidden();
  await expect(dialog).toBeVisible();

  const rows = dialog.locator("li");
  const before = await rows.count();
  await dialog.getByRole("button", { name: "Add folder" }).click();
  await picker.getByRole("option", { name: /MacBook Pro/ }).click();
  await picker.getByRole("button", { name: "Use this folder" }).click();
  await expect(picker).toBeHidden();
  await expect(dialog).toBeVisible();
  await expect(rows).toHaveCount(before + 1);
});
