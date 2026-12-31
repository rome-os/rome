import { expect, test } from "@playwright/test";

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  // The bar is hidden while the field has the focus. If the press took the
  // focus, the bar would come back under the finger and take the tap.
  test("a tap on + while typing opens its menu, and the file picker from it", async ({ page }) => {
    await page.goto("/chat/mock-topic-travel");
    // The composer keeps what is typed only once the chat has loaded.
    await expect(page.getByText("Where should we stay in Lisbon?")).toBeVisible({
      timeout: 30_000,
    });
    const composer = page.locator("[data-chat-composer-box]");
    const box = composer.locator("textarea");
    await box.tap();
    await box.fill("plan the trip");
    await expect(page.locator("[data-concierge-quick-bar]")).toBeHidden();
    const plus = composer.getByRole("button", { name: "Add to message" });
    await plus.tap();
    const picker = page.waitForEvent("filechooser", { timeout: 5_000 });
    await page.getByRole("menuitem", { name: "Add files or photos" }).tap();
    await picker;
    await expect(box).toBeFocused();
    await expect(page.locator("[data-quick-layer]")).toHaveCount(0);

    await plus.tap();
    await page.getByRole("menuitem", { name: "Slash commands" }).tap();
    await expect(page.getByText("Pick a skill to run")).toBeVisible();
    await expect(box).toBeFocused();
    await expect(box).toHaveValue("/ plan the trip");
  });
});
