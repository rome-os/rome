import { expect, type Locator, type Page, test } from "@playwright/test";

/**
 * Pages whose loading placeholders stand in for the content at its own size, each
 * with words it shows only once loaded, so an error or an empty page cannot pass. `tab`
 * is opened first where the page shows it.
 */
const ROUTES: { route: string; loaded: string; tab?: string }[] = [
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
  // On a phone the sync status is behind a tab.
  { route: "/memory", loaded: "Not connected to any source", tab: "Overview" },
];

/**
 * A shift score a guardian does not notice: a badge or a button settling in its
 * own row. A block that moves the ones below it scores ten times this or more.
 */
const NOTICEABLE = 0.01;

/**
 * Slows every API read by its own amount, so answers land one after another,
 * and adds up the shifts inside the page under test. The sidebar and the chat
 * behind the Settings dialog are not part of it. `held` keeps every answer back
 * until `__release` is called, or only the answers of the path it names.
 */
async function slowAnswers(
  page: Page,
  { held = false }: { held?: boolean | string } = {},
): Promise<void> {
  await page.addInitScript((held) => {
    localStorage.setItem("i18nextLng", "en");
    const state = window as unknown as {
      __shift: number;
      __pending: number;
      __served: number;
      __release: () => void;
    };
    const released = new Promise<void>((resolve) => {
      state.__release = resolve;
      if (!held) resolve();
    });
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
        if (typeof held !== "string" || url.pathname === held) await released;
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
  }, held);
}

/** Loaded words on the page under test. A placeholder can hold the same ones, so it does not count. */
function content(page: Page, words: string): Locator {
  return page
    .locator("[role=dialog] [data-slot=page], main")
    .getByText(words)
    .and(page.locator(":not([data-slot=skeleton])"))
    .first();
}

/** Waits until no read is on its way for a second: one that ends can start another. */
async function settle(page: Page): Promise<void> {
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
}

/** Opens the tab `name` where the page shows it, and scores shifts from then on. */
async function openTab(page: Page, name: string): Promise<void> {
  const option = page.getByRole("radio", { name });
  // The page is up once it shows the tab, or what the tab would open.
  await expect(option.or(page.getByRole("status", { name: /loading/i })).first()).toBeAttached();
  await page.waitForTimeout(300);
  if (await option.isVisible()) {
    await option.click();
    // Opening the tab swaps the view, which is not a shift while loading.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              (window as unknown as { __shift: number }).__shift = 0;
              resolve();
            }),
          ),
        ),
    );
  }
}

/** Opens a page over slow answers and waits for it to settle. Gives its shift score. */
async function openSlowly(
  page: Page,
  { route, loaded, tab }: { route: string; loaded: string; tab?: string },
): Promise<number> {
  await slowAnswers(page);
  await page.goto(route);
  if (tab) await openTab(page, tab);
  await expect(content(page, loaded)).toBeVisible({ timeout: 45_000 });
  await settle(page);
  return page.evaluate(() => (window as unknown as { __shift: number }).__shift);
}

/**
 * Pages that swap a whole placeholder for their content, which the browser barely
 * scores as a shift, each with headings that must stay where they first show.
 */
const HEADINGS: { route: string; loaded: string; headings: string[]; tab?: string }[] = [
  { route: "/app-details/fitness-tracker", loaded: "v0.", headings: ["Manage"] },
  {
    route: "/routines/routine-brief",
    loaded: "daily_summary",
    headings: ["What it runs", "Run history"],
  },
  { route: "/settings/team", loaded: "partner@example.com", headings: ["Pending invites"] },
  // A member, whose own row also holds GitHub and its choice.
  {
    route: "/settings/team?as=member",
    loaded: "partner@example.com",
    headings: ["Pending invites"],
  },
  // Nobody else yet, whose line wraps on a phone.
  {
    route: "/settings/team?team=alone",
    loaded: "friend@example.com",
    headings: ["Pending invites"],
  },
  // A Discord account Rome cannot message, which adds a warning.
  {
    route: "/settings/team?discord=away",
    loaded: "partner@example.com",
    headings: ["Pending invites"],
  },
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
  // The hint under the sync card, which is a line of text rather than a heading.
  {
    route: "/memory",
    loaded: "Not connected to any source",
    headings: ["Keep a private, versioned copy on GitHub."],
    tab: "Overview",
  },
  {
    route: "/memory?sync=linked",
    loaded: "rome-demo/memory",
    headings: ["Keep a private, versioned copy on GitHub."],
    tab: "Overview",
  },
];

const isPlain = (route: string) => !route.includes("?");

// Each test takes two slow visits, so only the size where the most text wraps runs every state.
for (const { name, covers, ...use } of [
  {
    // Touch makes controls and text larger, so a phone is more than a narrow window.
    name: "small phone",
    covers: () => true,
    viewport: { width: 320, height: 800 },
    hasTouch: true,
    isMobile: true,
  },
  {
    // Where an account card's actions wrap under its name.
    name: "small tablet",
    covers: (route: string) => route === "/settings/general",
    viewport: { width: 600, height: 900 },
    hasTouch: true,
    isMobile: true,
  },
  { name: "desktop", covers: isPlain, viewport: { width: 1280, height: 900 } },
]) {
  test.describe(name, () => {
    test.use(use);
    for (const entry of ROUTES.filter(({ route }) => covers(route))) {
      const { route } = entry;
      test(`${route} does not move while it loads`, async ({ context }) => {
        test.setTimeout(120_000);
        // The first visit tells this browser how long each list is.
        const first = await context.newPage();
        await openSlowly(first, entry);
        await first.close();

        expect(await openSlowly(await context.newPage(), entry)).toBeLessThan(NOTICEABLE);
      });
    }
    for (const { route, loaded, headings, tab } of HEADINGS.filter(({ route }) => covers(route))) {
      test(`${route} keeps its headings in place`, async ({ context }) => {
        test.setTimeout(120_000);
        const first = await context.newPage();
        await openSlowly(first, { route, loaded, tab });
        await first.close();

        const page = await context.newPage();
        const landmark = (words: string) =>
          page
            .getByRole("heading", { name: words, includeHidden: true })
            .or(page.locator("main p").filter({ hasText: words }))
            .first();
        const tops = () =>
          Promise.all(
            headings.map(async (heading) => {
              const box = await landmark(heading).boundingBox();
              return Math.round(box?.y ?? Number.NaN);
            }),
          );
        await slowAnswers(page, { held: true });
        await page.goto(route);
        if (tab) await openTab(page, tab);
        for (const heading of headings) {
          await landmark(heading).waitFor();
        }
        const before = await tops();
        await page.evaluate(() => (window as unknown as { __release: () => void }).__release());
        await expect(content(page, loaded)).toBeVisible({ timeout: 45_000 });
        await settle(page);
        for (const [index, top] of (await tops()).entries()) {
          expect(Math.abs(top - before[index]!), headings[index]).toBeLessThanOrEqual(2);
        }
      });
    }
  });
}

test("the upgrade dialog keeps its size and buttons in place while the notes load", async ({
  context,
}) => {
  test.setTimeout(120_000);
  const open = async (page: Page) => {
    await slowAnswers(page, { held: "/api/system/release-notes" });
    await page.goto("/apps?upgrade=available");
    await page.locator("button.rome-upgrade-row").click({ timeout: 45_000 });
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("status", { name: "Loading what's new" })).toBeVisible();
    return dialog;
  };
  const load = async (page: Page, dialog: Locator) => {
    await page.evaluate(() => (window as unknown as { __release: () => void }).__release());
    await expect(dialog.getByRole("button", { name: "Show all 6" })).toBeVisible();
  };

  // The first visit tells this browser how tall the notes are.
  const first = await context.newPage();
  await load(first, await open(first));
  await first.waitForTimeout(300);
  await first.close();

  const page = await context.newPage();
  const dialog = await open(page);
  const parts = [dialog, dialog.getByRole("button", { name: "Upgrade and restart" })];
  const boxes = () => Promise.all(parts.map((part) => part.boundingBox()));
  const before = await boxes();
  await load(page, dialog);
  for (const [index, box] of (await boxes()).entries()) {
    expect(Math.abs(box!.y - before[index]!.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(box!.height - before[index]!.height)).toBeLessThanOrEqual(1);
  }
});
