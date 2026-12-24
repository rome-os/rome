import { expect, type Page, test } from "@playwright/test";

/** Pages whose loading placeholders stand in for the content at its own size. */
const ROUTES = [
  "/settings/general",
  // No AI account, so Rome credits stand above the account cards.
  "/settings/general?aiTools=none",
  // The usage read failed, which adds a line to the card.
  "/settings/general?aiTools=usage-error",
  "/settings/team",
  "/settings/connections",
  "/settings/devices",
  "/settings/advanced",
  "/apps",
  "/routines",
  "/memory",
];

/**
 * A shift score a guardian does not notice: a badge or a button settling in its
 * own row. A block that moves the ones below it scores ten times this or more.
 */
const NOTICEABLE = 0.01;

/**
 * Slows every API read by its own amount, so answers land one after another,
 * and adds up the shifts inside the page under test. The sidebar and the chat
 * behind the Settings dialog are not part of it.
 */
async function openSlowly(page: Page, route: string): Promise<number> {
  await page.addInitScript(() => {
    localStorage.setItem("i18nextLng", "en");
    const state = window as unknown as { __shift: number; __pending: number; __served: number };
    state.__shift = 0;
    state.__pending = 0;
    state.__served = 0;
    const fetchNow = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (!url.pathname.startsWith("/api/") || /health|bootstrap/.test(url.pathname)) {
        return fetchNow(input, init);
      }
      let hash = 0;
      for (const char of url.pathname) hash = (hash * 31 + char.charCodeAt(0)) % 997;
      state.__pending += 1;
      try {
        const response = await fetchNow(input, init);
        await new Promise((resolve) => setTimeout(resolve, 600 + hash));
        return response;
      } finally {
        state.__pending -= 1;
        state.__served += 1;
      }
    };
    const root = () =>
      document.querySelector("[role=dialog] [data-slot=page]") ?? document.querySelector("main");
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as unknown as {
        value: number;
        sources: { node: Node | null }[];
      }[]) {
        if (entry.sources.some(({ node }) => node && root()?.contains(node))) {
          state.__shift += entry.value;
        }
      }
    }).observe({ type: "layout-shift", buffered: true });
  });
  await page.goto(route);
  // Quiet for a second after the first answers: a read can start another.
  let quietSince = Date.now();
  await expect
    .poll(
      async () => {
        const { pending, served } = await page.evaluate(() => {
          const state = window as unknown as { __pending: number; __served: number };
          return { pending: state.__pending, served: state.__served };
        });
        if (pending > 0 || served === 0) quietSince = Date.now();
        return Date.now() - quietSince;
      },
      { timeout: 45_000, intervals: [100] },
    )
    .toBeGreaterThan(1_000);
  return page.evaluate(() => (window as unknown as { __shift: number }).__shift);
}

for (const { name, ...use } of [
  // Touch makes controls and text larger, so a phone is more than a narrow window.
  { name: "phone", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
  { name: "desktop", viewport: { width: 1280, height: 900 } },
]) {
  test.describe(name, () => {
    test.use(use);
    for (const route of ROUTES) {
      test(`${route} does not move while it loads`, async ({ context }) => {
        test.setTimeout(120_000);
        // The first visit tells this browser how long each list is.
        const first = await context.newPage();
        await openSlowly(first, route);
        await first.close();

        expect(await openSlowly(await context.newPage(), route)).toBeLessThan(NOTICEABLE);
      });
    }
  });
}
