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

for (const [chat, path] of [
  ["a Concierge chat", "/chat/mock-topic-travel"],
  ["a new common chat", "/chat"],
] as const) {
  test(`${chat}: Slash commands types a / before the draft, as by hand`, async ({ page }) => {
    const box = await openComposer(page, path);
    await box.fill("plan the trip");
    const slash = async () => {
      await page.getByRole("button", { name: "Add to message" }).click();
      await page.getByRole("menuitem", { name: "Slash commands" }).click();
      await expect(page.getByText(LIST)).toBeVisible();
    };
    await slash();
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(box).toBeFocused();
    await expect(box).toHaveValue("/ plan the trip");

    // A second time goes back to the same slash.
    await page.keyboard.press("Escape");
    await expect(page.getByText(LIST)).toHaveCount(0);
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await expect(page.getByText(LIST)).toHaveCount(0);
    await slash();
    await expect(box).toHaveValue("/ plan the trip");

    // Typing filters the list, and a pick leaves the draft beside its chip.
    await page.keyboard.type("a");
    await expect(box).toHaveValue("/a plan the trip");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: "Remove skill" })).toBeVisible();
    await expect(box).toHaveValue("plan the trip");
    await expect(box).toBeFocused();
  });
}

test("a file path that starts the draft keeps its slash", async ({ page }) => {
  const box = await openComposer(page, "/chat/mock-topic-travel");
  await box.fill("/etc/hosts looks wrong");
  await page.getByRole("button", { name: "Add to message" }).click();
  await page.getByRole("menuitem", { name: "Slash commands" }).click();
  await expect(page.getByText(LIST)).toBeVisible();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Remove skill" })).toBeVisible();
  await expect(box).toHaveValue("/etc/hosts looks wrong");
});

test("a long draft scrolls up to its slash", async ({ page }) => {
  const box = await openComposer(page, "/chat/mock-topic-travel");
  await box.fill("line\n".repeat(30));
  await box.evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await page.getByRole("button", { name: "Add to message" }).click();
  await page.getByRole("menuitem", { name: "Slash commands" }).click();
  await expect(page.getByText(LIST)).toBeVisible();
  expect(await box.evaluate((el) => el.scrollTop)).toBe(0);
});

test("a click with no press, as assistive technology sends, opens the menu", async ({ page }) => {
  await openComposer(page, "/chat/mock-topic-travel");
  await page
    .getByRole("button", { name: "Add to message" })
    .evaluate((el: HTMLElement) => el.click());
  await expect(page.getByRole("menuitem", { name: "Slash commands" })).toBeVisible();
});
