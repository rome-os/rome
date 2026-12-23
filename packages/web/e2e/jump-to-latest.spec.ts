import { expect, test } from "@playwright/test";

// A seeded chat whose long replies overflow any screen.
const CHAT_ID = "mock-chat-long-answers";

for (const viewport of [
  { name: "phone", width: 390, height: 844, hasTouch: true },
  { name: "desktop", width: 1280, height: 900, hasTouch: false },
  { name: "narrow", width: 320, height: 800, hasTouch: true },
]) {
  test.describe(viewport.name, () => {
    test.use({
      viewport: { width: viewport.width, height: viewport.height },
      hasTouch: viewport.hasTouch,
      reducedMotion: "no-preference",
    });

    test("jump to latest fades out in place", async ({ page }) => {
      await page.goto(`/chat/${CHAT_ID}`);
      // A shared runner can render the route far slower than a warm local machine.
      await expect(page.locator("[data-timeline-anchor]").nth(1)).toBeVisible({ timeout: 30_000 });
      await page.evaluate(() => document.fonts.ready);
      const latest = page.getByRole("button", { name: "Jump to the latest message" });
      // A real wheel: the chat keeps to its tail through any scroll that no one made.
      await page.locator("[data-timeline-anchor]").last().hover();
      await expect(async () => {
        await page.mouse.wheel(0, -600);
        await expect(latest).toHaveCSS("opacity", "1", { timeout: 1_000 });
      }).toPass();
      const positions = await latest.evaluate(async (button) => {
        const before = button.getBoundingClientRect().toJSON();
        return new Promise<{ before: DOMRect; during: DOMRect; opacity: number }>((resolve) => {
          const onTransition = (event: TransitionEvent) => {
            if (event.target !== button || event.propertyName !== "opacity") return;
            button.removeEventListener("transitionrun", onTransition);
            const fade = button
              .getAnimations()
              .find(
                (animation) =>
                  animation instanceof CSSTransition && animation.transitionProperty === "opacity",
              )!;
            fade.pause();
            fade.currentTime = Number(fade.effect!.getComputedTiming().duration) / 2;
            const during = button.getBoundingClientRect().toJSON();
            const opacity = Number(getComputedStyle(button).opacity);
            fade.finish();
            resolve({ before, during, opacity });
          };
          button.addEventListener("transitionrun", onTransition);
          button.click();
        });
      });
      expect(positions.opacity).toBeGreaterThan(0);
      expect(positions.opacity).toBeLessThan(1);
      expect(Math.abs(positions.during.x - positions.before.x)).toBeLessThan(1);
      expect(Math.abs(positions.during.y - positions.before.y)).toBeLessThan(1);
    });
  });
}
