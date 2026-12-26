import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 1280, height: 900 } });

// jsdom runs the layer's Escape and the field's in one go; a browser unmounts
// the layer between them.
test("Escape closes the quick bar's Info layer and stores no typed name", async ({ page }) => {
  const saves: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") saves.push(request.url());
  });
  await page.goto("/chat/mock-topic-travel");
  const info = page.locator("[data-concierge-quick-bar]").getByRole("button").first();
  const name = page.locator("[data-quick-layer] input");
  await info.click({ timeout: 30_000 });
  await expect(name).toHaveValue("Travel planning");
  await name.press("End");
  await name.pressSequentially(" to Lisbon");
  await name.press("Escape");
  await expect(name).toHaveCount(0);
  await info.click();
  await expect(name).toHaveValue("Travel planning");
  expect(saves).toEqual([]);
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  // The bar is hidden while the field has the focus. If the press took the
  // focus, the bar would come back under the finger and take the tap.
  test("a tap on the paperclip while typing opens the file picker", async ({ page }) => {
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
    const picker = page.waitForEvent("filechooser", { timeout: 5_000 });
    await composer.getByRole("button", { name: "Add files" }).tap();
    await picker;
    await expect(box).toBeFocused();
    await expect(page.locator("[data-quick-layer]")).toHaveCount(0);
  });
});
