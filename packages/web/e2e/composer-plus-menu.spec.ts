import { expect, test, type Page } from "@playwright/test";

const SEARCH = { name: "Search skills…" };

async function openChat(page: Page) {
  await page.goto("/chat/mock-topic-travel");
  // The composer keeps what is typed only once the chat has loaded.
  await expect(page.getByText("Where should we stay in Lisbon?")).toBeVisible({ timeout: 30_000 });
  return page.locator("[data-chat-composer-box] textarea");
}

// The + menu, the skill menu and the field hand the focus to each other as one
// closes and the next opens, which only a real browser does in order.
test("the skill menu takes the focus from the + menu, and Escape gives it back to the message", async ({
  page,
}) => {
  const box = await openChat(page);
  await box.fill("plan the trip");
  await page.getByRole("button", { name: "Add files or use a skill" }).click();
  await page.getByRole("menuitem", { name: "Use a skill" }).click();
  await expect(page.getByRole("textbox", SEARCH)).toBeFocused();
  await page.keyboard.type("zzzz");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("textbox", SEARCH)).toHaveCount(0);
  await expect(box).toBeFocused();
  await expect(box).toHaveValue("plan the trip");
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  // The quick bar is hidden while the field has the focus, and comes back
  // where the + was as the menu takes it.
  test("a tap on + while typing opens the menu, not the quick bar", async ({ page }) => {
    const box = await openChat(page);
    await box.tap();
    await box.fill("plan the trip");
    await expect(page.locator("[data-concierge-quick-bar]")).toBeHidden();
    await page.getByRole("button", { name: "Add files or use a skill" }).tap();
    await expect(page.getByRole("menuitem", { name: "Use a skill" })).toBeVisible();
    await expect(page.locator("[data-quick-layer]")).toHaveCount(0);

    // The skill menu raises no keyboard, and Send still sends the message alone.
    await page.getByRole("menuitem", { name: "Use a skill" }).tap();
    await expect(page.getByRole("textbox", SEARCH)).toBeVisible();
    await expect(page.getByRole("textbox", SEARCH)).not.toBeFocused();
    const sent = page.locator("[data-chat-composer-box]").getByRole("button", { name: "Send" });
    await sent.tap();
    await expect(page.getByText("plan the trip", { exact: true }).last()).toBeVisible();
    await expect(page.getByText("/plan the trip")).toHaveCount(0);
  });
});
