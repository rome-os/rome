import { expect, test } from "@playwright/test";

// The menu and the skill picker hand the focus to each other as one closes and
// the other opens, which only a real browser does in order.
test("the + menu opens the skill picker, and Escape gives the text back", async ({ page }) => {
  await page.goto("/chat/mock-topic-travel");
  const box = page.locator("[data-chat-composer-box] textarea");
  await box.fill("plan the trip", { timeout: 30_000 });
  await page.getByRole("button", { name: "Add files or use a skill" }).click();
  await page.getByRole("menuitem", { name: "Use a skill" }).click();
  await expect(page.getByText("Pick a skill to run")).toBeVisible();
  await expect(box).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByText("Pick a skill to run")).toHaveCount(0);
  await expect(box).toHaveValue("plan the trip");
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  // The quick bar is hidden while the field has the focus, and comes back
  // where the + was as the menu takes it.
  test("a tap on + while typing opens the menu, not the quick bar", async ({ page }) => {
    await page.goto("/chat/mock-topic-travel");
    await page.locator("[data-chat-composer-box] textarea").tap({ timeout: 30_000 });
    await expect(page.locator("[data-concierge-quick-bar]")).toBeHidden();
    await page.getByRole("button", { name: "Add files or use a skill" }).tap();
    await expect(page.getByRole("menuitem", { name: "Use a skill" })).toBeVisible();
    await expect(page.locator("[data-quick-layer]")).toHaveCount(0);
    await page.getByRole("menuitem", { name: "Use a skill" }).tap();
    await expect(page.getByText("Pick a skill to run")).toBeVisible();
  });
});
