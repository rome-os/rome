import { expect, test } from "@playwright/test";

const tabs = ["general", "connections", "advanced"];

for (const width of [390, 1440]) {
  test(`Settings keeps its header and controls inside the viewport at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(() => localStorage.setItem("i18nextLng", "en"));
    let headerLeft: number | undefined;
    const dialog = page.getByRole("dialog", { name: "Settings" });
    const heading = dialog.getByRole("heading", { name: "Settings", exact: true });
    // Load once, then switch sections from the menu. Each fresh load also
    // renders the main chat behind the dialog, and five of them exceed the
    // test timeout on a shared runner.
    await page.goto(`/settings/${tabs[0]}`);
    // The first wait covers the cold load: the app boots and the main chat
    // renders behind the dialog. On a shared runner that passes the 5 s
    // default, so it gets the cold-load budget the other specs use.
    await expect(heading).toBeVisible({ timeout: 30_000 });
    for (const tab of tabs) {
      if (tab !== tabs[0]) await dialog.locator(`nav a[href="/settings/${tab}"]`).click();
      await expect(heading).toBeVisible();
      await expect(dialog.locator('nav a[aria-current="page"]')).toHaveAttribute(
        "href",
        `/settings/${tab}`,
      );
      const body = dialog.locator('[data-slot="page"]').first();
      await expect(
        body
          .getByRole("combobox")
          .or(body.getByRole("button"))
          .or(body.getByRole("switch"))
          .first(),
      ).toBeVisible();
      if (tab === "advanced") {
        // Developer settings is always open, so its switches show without a click.
        await expect(
          page.getByRole("switch", { name: "Show Claude and ChatGPT usage" }),
        ).toBeVisible();
      }
      await page.evaluate(() => document.fonts.ready);
      const x = (await heading.boundingBox())!.x;
      headerLeft ??= x;
      expect(x).toBe(headerLeft);
      const overflowing = await page
        .locator('[data-slot="form-row"]')
        .evaluateAll((rows) =>
          rows.filter((row) => row.scrollWidth > row.clientWidth + 1).map((row) => row.textContent),
        );
      expect(overflowing).toEqual([]);
      expect(await body.evaluate((el) => el.getBoundingClientRect().right)).toBeLessThanOrEqual(
        width,
      );
    }
  });
}

for (const width of [390, 1440]) {
  test(`Settings detail routes keep a way back and contain wide content at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(() => localStorage.setItem("i18nextLng", "en"));
    await page.goto("/settings/connections/github_app");
    const dialog = page.getByRole("dialog", { name: "Settings" });
    // The cold load, as above; the detail also waits for the connections,
    // which took 7 s in all on a shared runner.
    await expect(dialog.getByRole("heading", { name: "GitHub", exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await dialog.getByRole("button", { name: "Connections", exact: true }).click();
    await expect(page).toHaveURL(/\/settings\/connections$/);
    await page.goBack();
    expect(
      await dialog.locator('[data-slot="page"]').evaluate((el) => el.getBoundingClientRect().right),
    ).toBeLessThanOrEqual(width);
  });
}

for (const width of [320, 390]) {
  test.describe(`Connections on a ${width}px touch viewport`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: true });

    test("connected account actions fit the summary", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("i18nextLng", "en"));
      await page.goto("/settings/connections/github_app");
      const dialog = page.getByRole("dialog", { name: "Settings" });
      const summary = dialog.locator('[data-slot="card"]').filter({ hasText: "Rome Demo" });
      await expect(summary).toBeVisible({ timeout: 30_000 });
      await expect(summary.getByRole("button", { name: "Reconnect", exact: true })).toBeVisible();
      await expect(summary.getByRole("button", { name: "Disconnect", exact: true })).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      expect(
        await summary.evaluate((card) => card.scrollWidth - card.clientWidth),
      ).toBeLessThanOrEqual(1);
      const bounds = await summary.boundingBox();
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    });
  });
}

test("A Connections card opens its detail inside Settings, and Escape returns to the card", async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem("i18nextLng", "en"));
  await page.goto("/settings/connections");
  const dialog = page.getByRole("dialog", { name: "Settings" });
  const card = dialog.getByRole("button", { name: "Open GitHub" });
  await card.click();
  await expect(dialog.getByRole("dialog", { name: "GitHub" })).toBeVisible();
  await expect(dialog.getByLabel("Search connections")).toBeHidden();
  // Settings is the only modal: no dialog sits outside it.
  const outside = await dialog.evaluate(
    (settings) =>
      [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].filter(
        (other) => other !== settings && !settings.contains(other),
      ).length,
  );
  expect(outside).toBe(0);
  await page.keyboard.press("Escape");
  await expect(card).toBeFocused();
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(/\/settings\/connections$/);
});
