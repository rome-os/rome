import { expect, test } from "@playwright/test";

/**
 * Picking Balanced in a chat's composer sends the next message at medium.
 * The dashboard once had its own copy of the effort list, and a value missing
 * from one copy ran at high with no error, so this follows the pick from the
 * menu to the turn request.
 */

declare global {
  interface Window {
    sentEfforts: unknown[];
  }
}

test("a message sent at Balanced asks for medium", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("i18nextLng", "en");
    window.sentEfforts = [];
    const fetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (
        /\/turns$/.test(new URL(url, location.origin).pathname) &&
        init?.body instanceof FormData
      ) {
        window.sentEfforts.push(init.body.get("reasoningEffort"));
      }
      return fetch(input, init);
    };
  });
  await page.goto("/chat/mock-chat-2");
  const box = page.locator("[data-chat-composer-box]");
  await expect(box.locator("textarea")).toBeVisible({ timeout: 30_000 });

  const effort = box.getByRole("button", { name: "Reasoning effort" });
  await effort.click();
  await page.getByRole("menuitem", { name: "Balanced" }).click();
  await expect(effort).toHaveText("Balanced");

  await box.locator("textarea").fill("Plan Saturday");
  await box.getByRole("button", { name: "Send" }).click();
  await expect.poll(() => page.evaluate(() => window.sentEfforts)).toEqual(["medium"]);
});
