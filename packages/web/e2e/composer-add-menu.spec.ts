import { expect, type Page, test } from "@playwright/test";

// The + menu, the list and the field hand the focus to each other as one closes
// and the next opens, which only a real browser does in order.

const LIST = "Pick a skill to run";

async function openComposer(page: Page, path: string) {
  await page.addInitScript(() => localStorage.setItem("i18nextLng", "en"));
  await page.goto(path);
  // The composer keeps what is typed only once the chat has loaded.
  if (path !== "/chat") {
    await expect(page.getByText("Where should we stay in Lisbon?")).toBeVisible({
      timeout: 30_000,
    });
  }
  const box = page.locator("[data-chat-composer-box] textarea");
  await expect(box).toBeVisible({ timeout: 30_000 });
  return box;
}

const cursor = (page: Page) =>
  page
    .locator("[data-chat-composer-box] textarea")
    .evaluate((el) => (el as HTMLTextAreaElement).selectionStart);

for (const [chat, path] of [
  ["a Concierge chat", "/chat/mock-topic-travel"],
  ["a new common chat", "/chat"],
] as const) {
  test(`${chat}: Slash commands opens the list and keeps the draft`, async ({ page }) => {
    const box = await openComposer(page, path);
    await box.fill("plan the trip");
    const plus = page.getByRole("button", { name: "Add to message" });
    await plus.click();
    await page.getByRole("menuitem", { name: "Slash commands" }).click();
    await expect(page.getByText(LIST)).toBeVisible();
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(box).toBeFocused();

    // Closed with nothing picked, the field is as it was.
    await page.keyboard.press("Escape");
    await expect(page.getByText(LIST)).toHaveCount(0);
    await expect(box).toHaveValue("plan the trip");
    await expect(box).toBeFocused();
    await expect.poll(() => cursor(page)).toBe("plan the trip".length);

    // Typing filters the list, and a pick leaves the draft beside its chip.
    await plus.click();
    await page.getByRole("menuitem", { name: "Slash commands" }).click();
    await expect(page.getByText(LIST)).toBeVisible();
    await page.keyboard.type("a");
    await expect(box).toHaveValue("/a plan the trip");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: "Remove skill" })).toBeVisible();
    await expect(box).toHaveValue("plan the trip");
    await expect(box).toBeFocused();
  });
}

test("a click on Send with the list open sends the draft without the slash", async ({ page }) => {
  const box = await openComposer(page, "/chat/mock-topic-travel");
  await box.fill("plan the trip");
  await page.getByRole("button", { name: "Add to message" }).click();
  await page.getByRole("menuitem", { name: "Slash commands" }).click();
  await expect(page.getByText(LIST)).toBeVisible();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(
    page.locator("[data-chat-transcript]").getByText("plan the trip", { exact: true }),
  ).toBeVisible();
});
