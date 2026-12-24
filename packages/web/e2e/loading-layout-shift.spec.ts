import { expect, type Locator, type Page, test } from "@playwright/test";

/**
 * Pages whose loading placeholders stand in for the content at its own size, each
 * with words it shows only once loaded, so an error or an empty page cannot pass.
 */
const ROUTES: { route: string; loaded: string }[] = [
  { route: "/settings/general", loaded: "Log out" },
  // No AI account, so Rome credits stand above the account cards.
  { route: "/settings/general?aiTools=none", loaded: "Rome credits" },
  // The usage read failed, which adds a line to the card.
  { route: "/settings/general?aiTools=usage-error", loaded: "Usage is unavailable right now." },
  // A provider was removed, so a notice stands above the cards.
  { route: "/settings/general?aiTools=note", loaded: "is now the default" },
  // Usage not read yet, so no time of the last check.
  { route: "/settings/general?aiTools=usage-missing", loaded: "Log out" },
  { route: "/settings/team", loaded: "partner@example.com" },
  { route: "/settings/connections", loaded: "Company docs" },
  { route: "/settings/devices", loaded: "MacBook Pro" },
  // An upgraded release build, with its date and notice.
  { route: "/settings/advanced", loaded: "Rome was upgraded from 1.3.2 to 1.4.0" },
  // Voice is offered, whose rows wrap on a phone.
  { route: "/settings/advanced?voice=on", loaded: "Conversation voice" },
  // Rome Cloud refuses this Rome, which adds a row that says so.
  {
    route: "/settings/advanced?voice=signed-out",
    loaded: "Sign in to Rome Cloud again to use voice input.",
  },
  // Recaps and their audio are on, which adds three rows.
  { route: "/settings/advanced?recaps=on", loaded: "Length threshold" },
  { route: "/apps", loaded: "Fitness Tracker" },
  { route: "/routines", loaded: "Morning brief" },
  { route: "/memory", loaded: "IDENTITY.md" },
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
async function slowAnswers(page: Page): Promise<void> {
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
}

/** Loaded words on the page under test. A placeholder can hold the same ones, so it does not count. */
function content(page: Page, words: string): Locator {
  return page
    .locator("[role=dialog] [data-slot=page], main")
    .getByText(words)
    .and(page.locator(":not([data-slot=skeleton])"))
    .first();
}

/** Opens a page over slow answers and waits for it to settle. Gives its shift score. */
async function openSlowly(page: Page, route: string, loaded: string): Promise<number> {
  await slowAnswers(page);
  await page.goto(route);
  await expect(content(page, loaded)).toBeVisible({ timeout: 45_000 });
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

/**
 * Pages that swap a whole placeholder for their content, which the browser barely
 * scores as a shift, each with headings that must stay where they first show.
 */
const HEADINGS: { route: string; loaded: string; headings: string[] }[] = [
  { route: "/app-details/fitness-tracker", loaded: "v0.", headings: ["Manage"] },
  {
    route: "/routines/routine-brief",
    loaded: "daily_summary",
    headings: ["What it runs", "Run history"],
  },
  { route: "/settings/team", loaded: "partner@example.com", headings: ["Pending invites"] },
  {
    route: "/settings/advanced?voice=signed-out&recaps=on",
    loaded: "Length threshold",
    headings: ["Features", "Access and privacy"],
  },
  {
    route: "/settings/favors?packs=none",
    loaded: "No recharge packs configured.",
    headings: ["Awaiting your payment decision"],
  },
];

for (const { name, ...use } of [
  // Touch makes controls and text larger, so a phone is more than a narrow window.
  { name: "phone", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
  // Where the most text wraps.
  { name: "small phone", viewport: { width: 320, height: 800 }, hasTouch: true, isMobile: true },
  { name: "desktop", viewport: { width: 1280, height: 900 } },
]) {
  test.describe(name, () => {
    test.use(use);
    for (const { route, loaded } of ROUTES) {
      test(`${route} does not move while it loads`, async ({ context }) => {
        test.setTimeout(120_000);
        // The first visit tells this browser how long each list is.
        const first = await context.newPage();
        await openSlowly(first, route, loaded);
        await first.close();

        expect(await openSlowly(await context.newPage(), route, loaded)).toBeLessThan(NOTICEABLE);
      });
    }
    for (const { route, loaded, headings } of HEADINGS) {
      test(`${route} keeps its headings in place`, async ({ context }) => {
        test.setTimeout(120_000);
        const first = await context.newPage();
        await openSlowly(first, route, loaded);
        await first.close();

        const page = await context.newPage();
        const tops = () =>
          Promise.all(
            headings.map(async (heading) => {
              const box = await page
                .getByRole("heading", { name: heading, includeHidden: true })
                .boundingBox();
              return Math.round(box?.y ?? Number.NaN);
            }),
          );
        await slowAnswers(page);
        await page.goto(route);
        await page.getByRole("heading", { name: headings[0], includeHidden: true }).waitFor();
        await expect(content(page, loaded)).toBeHidden();
        const before = await tops();
        await expect(content(page, loaded)).toBeVisible({ timeout: 45_000 });
        await page.waitForTimeout(3_000);
        for (const [index, top] of (await tops()).entries()) {
          expect(Math.abs(top - before[index]!), headings[index]).toBeLessThanOrEqual(2);
        }
      });
    }
  });
}
