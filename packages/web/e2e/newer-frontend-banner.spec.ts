import { expect, test } from "@playwright/test";

/**
 * The notice that a newer Rome is served is centered over the page, so with the
 * apps pane open it lies across the line between the chat and the pane. The
 * notice must cover that line, not be cut by it.
 */
test.use({ viewport: { width: 1440, height: 900 }, hasTouch: false });

test("the newer version notice covers the line beside the apps pane", async ({ page }) => {
  await page.addInitScript(() => {
    // The page asks for the served frontend at most once a minute, so its clock
    // can jump, and the server then answers with a script this page never loaded.
    const now = Date.now.bind(Date);
    let ahead = 0;
    Date.now = () => now() + ahead;
    const fetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (input !== "/") return fetch(input, init);
      return new Response('<script src="/newer.js"></script>', {
        headers: { "content-type": "text/html" },
      });
    };
    window.addEventListener("test:newer-frontend", () => {
      ahead = 2 * 60_000;
      window.dispatchEvent(new Event("focus"));
    });
  });
  await page.goto("/chat/mock-chat-long-answers");
  await page.getByRole("button", { name: "Show apps" }).click({ timeout: 30_000 });
  const divider = page.getByRole("separator", { name: "Resize chat and apps" });
  await expect(divider).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("test:newer-frontend")));
  const notice = page.getByRole("status").filter({ hasText: "was updated" });
  await expect(notice).toBeVisible();

  const line = (await divider.boundingBox())!;
  const capsule = (await notice.locator("> div").boundingBox())!;
  // Otherwise the two do not cross and the check below proves nothing.
  expect(line.x).toBeGreaterThan(capsule.x);
  expect(line.x).toBeLessThan(capsule.x + capsule.width);

  const onTop = await notice.evaluate(
    (el, [x, y]) => el.contains(document.elementFromPoint(x, y)),
    [line.x + line.width / 2, capsule.y + capsule.height / 2] as const,
  );
  expect(onTop).toBe(true);

  // The line still takes the pointer where the notice is not.
  const width = () => divider.getAttribute("aria-valuenow").then(Number);
  const before = await width();
  await page.mouse.move(line.x, 600);
  await page.mouse.down();
  await page.mouse.move(line.x + 80, 600, { steps: 4 });
  await page.mouse.up();
  await expect.poll(width).toBeGreaterThan(before + 60);
});
