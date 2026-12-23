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
