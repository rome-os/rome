import { expect, test } from "@playwright/test";

// A message of pictures or files alone has no bubble, so its mark sits on the
// top-left corner of its first picture, or else its first file chip. The box
// around them can be wider than what it draws: a wide picture shrinks to fit
// its cap, and a row of tiles that wraps keeps its start side empty. The mock's
// Sent pictures chat holds a wide screenshot, five tiles and a file, each
// sent alone with a mark.
const CHAT = "/chat/mock-topic-sent-pictures";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("i18nextLng", "en"));
});

for (const width of [390, 1280]) {
  test(`a mark sits on the first file's corner at ${width}px`, async ({ page }) => {
    // Tall enough to show the whole chat, so every lazy picture loads.
    await page.setViewportSize({ width, height: 1400 });
    await page.goto(CHAT);
    await expect(page.getByText("Five photos from the garden").first()).toBeVisible({
      timeout: 30_000,
    });
    // A picture lays out at its own shape only once it loads.
    await expect
      .poll(() =>
        page.evaluate(() =>
          [...document.querySelectorAll<HTMLImageElement>("[data-user-message] img")].every(
            (img) => img.complete && img.naturalWidth > 0,
          ),
        ),
      )
      .toBe(true);

    const offsets = await page.locator("[data-reaction]").evaluateAll((marks) =>
      marks.map((mark) => {
        const first = mark.closest("[data-user-message]")!.querySelector("img, a[download]")!;
        const badge = mark.getBoundingClientRect();
        const corner = first.getBoundingClientRect();
        return {
          x: badge.left + badge.width / 2 - corner.left,
          y: badge.top + badge.height / 2 - corner.top,
        };
      }),
    );
    // The wide screenshot twice, the tiles and the file.
    expect(offsets).toHaveLength(4);
    for (const { x, y } of offsets) {
      expect(Math.abs(x)).toBeLessThan(1);
      expect(Math.abs(y)).toBeLessThan(1);
    }
  });
}
