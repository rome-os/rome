// @rstest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReleaseNotesRange } from "@rome/api-types/release-notes";
import i18n from "@/i18n";
import { isUpgradeUnderWay } from "@/lib/upgrade-under-way";
import { UpgradeIndicator } from "./UpgradeIndicator";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  rs.stubGlobal("requestIdleCallback", (cb: () => void) => {
    cb();
    return 1;
  });
  rs.stubGlobal("cancelIdleCallback", () => {});
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
  rs.unstubAllGlobals();
});

interface Scripted {
  status: number;
  body: unknown;
}

const json = ({ status, body }: Scripted) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function available(current: string, latest: string): Scripted {
  return {
    status: 200,
    body: {
      current: { version: current, sha: "abc1234" },
      latest: { version: latest },
      upgradeAvailable: current !== latest,
    },
  };
}

function notesAnswer(overrides: Partial<ReleaseNotesRange>): Scripted {
  return {
    status: 200,
    body: {
      status: "complete",
      from: "1.1.0",
      to: "1.2.0",
      releases: [],
      coveredFrom: null,
      highlights: { en: [], zh: [] },
      releaseUrl: "https://example.test/notes",
      compareUrl: null,
      ...overrides,
    } satisfies ReleaseNotesRange,
  };
}

const GUARDIAN = { kind: "guardian", userId: "g", displayName: "Ray", avatarUrl: null };

/**
 * A fake backend at the fetch seam; `check`, `notes` and `upgrade` are consumed
 * in order (the last check and notes repeat). `build` is the version build-info reports,
 * read on every probe, so a test moves it to finish the upgrade.
 */
function mockBackend(opts: {
  identity?: unknown;
  check: Scripted[];
  notes?: Scripted[];
  // "timeout" plays the request's own deadline firing (fetch rejects).
  upgrade?: (Scripted | "timeout")[];
  // Each build-info probe answers this late (on the test's timers).
  buildDelayMs?: number;
}) {
  const checks = [...opts.check];
  const notes = opts.notes ?? [{ status: 404, body: { error: "not_found" } }];
  const upgrades = [...(opts.upgrade ?? [])];
  const upgradeRequests: unknown[] = [];
  const notesRequests: string[] = [];
  const state = { build: "1.1.0" };
  rs.spyOn(globalThis, "fetch").mockImplementation((async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const url = String(input);
    if (url === "/api/auth/me") return json({ status: 200, body: opts.identity ?? GUARDIAN });
    if (url === "/api/settings") return json({ status: 200, body: { agentName: "Milo" } });
    if (url === "/api/system/upgrade/check") {
      const next = checks.length > 1 ? checks.shift() : checks[0];
      if (!next) throw new Error("unexpected upgrade check");
      return json(next);
    }
    if (url === "/api/system/upgrade" && init?.method === "POST") {
      upgradeRequests.push(JSON.parse(String(init.body)));
      const next = upgrades.shift();
      if (!next) throw new Error("unexpected upgrade request");
      if (next === "timeout") throw new DOMException("signal timed out", "TimeoutError");
      return json(next);
    }
    if (url.startsWith("/api/system/release-notes?")) {
      notesRequests.push(url.slice(url.indexOf("?")));
      return json(notes[Math.min(notesRequests.length, notes.length) - 1]!);
    }
    if (url === "/api/build-info") {
      if (opts.buildDelayMs) await new Promise((r) => setTimeout(r, opts.buildDelayMs));
      return json({ status: 200, body: { version: state.build } });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch);
  return { upgradeRequests, notesRequests, state };
}

function renderIndicator({ suppressed = false, labelled = true } = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <UpgradeIndicator suppressed={suppressed} labelled={labelled} />
    </QueryClientProvider>,
  );
}

const OFFER = "Update Milo to 1.2.0";
const UPDATING = "Milo is updating to 1.2.0…";
const FAILED = "Update to 1.2.0 failed · Retry";
const UPDATED = "Milo updated to 1.2.0 · Reload";
const ACCEPTED: Scripted = { status: 202, body: { status: "upgrading", target: "1.2.0" } };

/** Opens the confirmation from the row and confirms it. */
async function confirm(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: OFFER }));
  await user.click(await screen.findByRole("button", { name: "Upgrade and restart" }));
}

describe("UpgradeIndicator", () => {
  it("offers the guardian the newer release on one short line, the agent named in full", async () => {
    mockBackend({ check: [available("1.1.0", "1.2.0")] });
    renderIndicator();
    const user = userEvent.setup();

    const row = await screen.findByRole("button", { name: OFFER });
    expect(row.textContent).toBe("Update to 1.2.0");
    await user.hover(row);
    expect((await screen.findByRole("tooltip")).textContent).toContain(OFFER);
  });

  it("shows the icon alone in the bare rail, with the text in its tooltip", async () => {
    mockBackend({ check: [available("1.1.0", "1.2.0")] });
    renderIndicator({ labelled: false });
    const user = userEvent.setup();

    const row = await screen.findByRole("button", { name: OFFER });
    expect(row.textContent).toBe("");
    await user.hover(row);
    expect((await screen.findByRole("tooltip")).textContent).toContain(OFFER);
  });

  it("shows nothing when the latest release is not newer", async () => {
    // The server's own flag says "available" for any mismatch, a rollback too.
    mockBackend({ check: [available("1.3.0", "1.2.0")] });
    renderIndicator();

    await waitFor(() =>
      expect(globalThis.fetch).toHaveBeenCalledWith("/api/system/upgrade/check", expect.anything()),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("button", { name: OFFER })).toBeNull();
  });

  it("offers a dashboard admin the same row and confirmation", async () => {
    const backend = mockBackend({
      identity: { kind: "visitor", accountId: "a", email: "v@example.com", avatarUrl: null },
      check: [available("1.1.0", "1.2.0")],
      upgrade: [ACCEPTED],
    });
    renderIndicator();
    await confirm(userEvent.setup());

    expect(await screen.findByRole("status", { name: UPDATING })).toBeTruthy();
    expect(backend.upgradeRequests).toEqual([{ target: "1.2.0" }]);
  });

  it("does not check before anyone is signed in", async () => {
    mockBackend({ identity: { kind: "anonymous" }, check: [available("1.1.0", "1.2.0")] });
    renderIndicator();

    await waitFor(() =>
      expect(globalThis.fetch).toHaveBeenCalledWith("/api/auth/me", expect.anything()),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("button", { name: OFFER })).toBeNull();
    expect(globalThis.fetch).not.toHaveBeenCalledWith(
      "/api/system/upgrade/check",
      expect.anything(),
    );
  });

  it("reads the release notes with the offer, before the dialog opens", async () => {
    const backend = mockBackend({ check: [available("1.1.0", "1.2.0")] });
    renderIndicator();

    await screen.findByRole("button", { name: OFFER });
    await waitFor(() => expect(backend.notesRequests).toEqual(["?to=1.2.0&from=1.1.0"]));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    "failed",
    "missing",
  ] as const)("reads the notes again when the dialog opens on an early answer of %s", async (status) => {
    const highlight = { text: "Connect Freshdesk.", pr: 1, version: "1.2.0", breaking: false };
    const backend = mockBackend({
      check: [available("1.1.0", "1.2.0")],
      notes: [notesAnswer({ status }), notesAnswer({ highlights: { en: [highlight], zh: [] } })],
    });
    renderIndicator();
    const row = await screen.findByRole("button", { name: OFFER });
    await waitFor(() => expect(backend.notesRequests).toHaveLength(1));
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));

    await userEvent.setup().click(row);

    expect(await screen.findByText("Connect Freshdesk.")).toBeTruthy();
    expect(backend.notesRequests).toHaveLength(2);
  });

  it.each([
    ["the tab comes back into view", ["visibilitychange"]],
    ["the network comes back", ["offline", "online"]],
  ])("keeps an open dialog's message in place when %s", async (_when, events) => {
    const backend = mockBackend({
      check: [available("1.1.0", "1.2.0")],
      notes: [notesAnswer({ status: "missing" })],
    });
    renderIndicator();
    await userEvent.setup().click(await screen.findByRole("button", { name: OFFER }));
    const message = "Release notes for 1.2.0 are not available.";
    await screen.findByText(message);
    const reads = backend.notesRequests.length;

    for (const event of events) act(() => void window.dispatchEvent(new Event(event)));
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));

    expect(backend.notesRequests).toHaveLength(reads);
    expect(screen.getByText(message)).toBeTruthy();
  });

  it("hides the offer while the nightly upgrade banner is up", async () => {
    const backend = mockBackend({ check: [available("1.1.0", "1.2.0")] });
    renderIndicator({ suppressed: true });

    await waitFor(() =>
      expect(globalThis.fetch).toHaveBeenCalledWith("/api/system/upgrade/check", expect.anything()),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("button", { name: OFFER })).toBeNull();
    expect(backend.notesRequests).toEqual([]);
  });

  it("confirms, then closes the dialog and shows the upgrade in the row", async () => {
    const backend = mockBackend({ check: [available("1.1.0", "1.2.0")], upgrade: [ACCEPTED] });
    renderIndicator();
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: OFFER }));
    expect(await screen.findByText("Upgrade Milo to 1.2.0?")).toBeTruthy();
    expect(backend.upgradeRequests).toHaveLength(0);
    // The Rome logo marks the dialog, not a lettered placeholder tile.
    const dialog = screen.getByRole("dialog");
    expect(dialog.querySelector("svg[viewBox='0 0 51 48']")).toBeTruthy();
    expect(within(dialog).queryByText("R")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Upgrade and restart" }));

    const status = await screen.findByRole("status", { name: UPDATING });
    expect(backend.upgradeRequests).toEqual([{ target: "1.2.0" }]);
    expect(status.querySelector(".animate-spin")).toBeTruthy();
    // Nothing blocks the page: the dialog is gone.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("says updated with Reload once the backend is on the target, and reloads only on a click", async () => {
    const reload = rs.fn();
    rs.stubGlobal("location", { ...window.location, reload });
    rs.useFakeTimers({ shouldAdvanceTime: true });
    const backend = mockBackend({ check: [available("1.1.0", "1.2.0")], upgrade: [ACCEPTED] });
    renderIndicator();
    const user = userEvent.setup({ advanceTimers: rs.advanceTimersByTime });

    try {
      await confirm(user);
      expect(await screen.findByRole("status", { name: UPDATING })).toBeTruthy();
      // The chat names an outage an upgrade only while it is under way.
      expect(isUpgradeUnderWay()).toBe(true);

      backend.state.build = "1.2.0";
      await rs.advanceTimersByTimeAsync(3_000);

      const done = await screen.findByRole("button", { name: UPDATED });
      expect(done.textContent).toBe("UpdatedReload");
      expect(isUpgradeUnderWay()).toBe(false);
      // It stays: no reload and no timer takes it away.
      await rs.advanceTimersByTimeAsync(10 * 60_000);
      expect(screen.getByRole("button", { name: UPDATED })).toBe(done);
      expect(reload).not.toHaveBeenCalled();

      await user.click(done);
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      rs.useRealTimers();
    }
  });

  it("re-checks and asks again with the new latest when the target is stale (409)", async () => {
    const backend = mockBackend({
      check: [available("1.1.0", "1.2.0"), available("1.1.0", "1.3.0")],
      upgrade: [
        { status: 409, body: { error: "target_not_latest", latest: "1.3.0" } },
        { status: 202, body: { status: "upgrading", target: "1.3.0" } },
      ],
    });
    renderIndicator();
    const user = userEvent.setup();
    await confirm(user);

    expect(await screen.findByText("Upgrade Milo to 1.3.0?")).toBeTruthy();
    expect(
      screen.getByText(
        "A newer version (1.3.0) was published in the meantime — confirm again to upgrade to it.",
      ),
    ).toBeTruthy();
    const button = screen.getByRole("button", {
      name: "Upgrade and restart",
    }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    await user.click(button);

    expect(await screen.findByRole("status", { name: "Milo is updating to 1.3.0…" })).toBeTruthy();
    expect(backend.upgradeRequests).toEqual([{ target: "1.2.0" }, { target: "1.3.0" }]);
  });

  it("keeps the dialog open with the error when the request fails", async () => {
    mockBackend({
      check: [available("1.1.0", "1.2.0")],
      upgrade: [{ status: 502, body: { error: "pantheon_unreachable" } }],
    });
    renderIndicator();
    await confirm(userEvent.setup());

    expect(await screen.findByText("Upgrade request failed: pantheon_unreachable")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
  });

  it.each([
    ["the code alone", { status: 409, body: { error: "upgrade_in_progress" } }],
    [
      "the code with a sentence",
      {
        status: 409,
        body: {
          error: "upgrade_in_progress",
          message: "Cannot update your Rome while it is upgrading",
        },
      },
    ],
    [
      "the sentence alone",
      { status: 400, body: { error: "Cannot update your Rome while it is upgrading" } },
    ],
  ])("reads an upgrade already in progress, refused with %s, as updating", async (_shape, refusal) => {
    // Started elsewhere: another tab or device, or this page before a reload.
    mockBackend({ check: [available("1.1.0", "1.2.0")], upgrade: [refusal] });
    renderIndicator();
    await confirm(userEvent.setup());

    expect(await screen.findByRole("status", { name: UPDATING })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Upgrade and restart" })).toBeNull();
    expect(screen.queryByText(/Upgrade request failed/)).toBeNull();
  });

  it("gives the dialog back when the upgrade request times out", async () => {
    mockBackend({ check: [available("1.1.0", "1.2.0")], upgrade: ["timeout"] });
    renderIndicator();
    await confirm(userEvent.setup());

    // A lost request must not leave the dialog locked: the error shows and both
    // buttons work again.
    expect(await screen.findByText("Upgrade request failed: request_timeout")).toBeTruthy();
    const cancel = screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement;
    const button = screen.getByRole("button", {
      name: "Upgrade and restart",
    }) as HTMLButtonElement;
    expect(cancel.disabled).toBe(false);
    expect(button.disabled).toBe(false);
  });

  it("fails after 40 minutes of wall-clock time, and Retry asks again", async () => {
    rs.useFakeTimers({ shouldAdvanceTime: true });
    // The old backend never comes back on the target, and every probe takes 4 s.
    const backend = mockBackend({
      check: [available("1.1.0", "1.2.0")],
      upgrade: [ACCEPTED, ACCEPTED],
      buildDelayMs: 4_000,
    });
    renderIndicator();
    const user = userEvent.setup({ advanceTimers: rs.advanceTimersByTime });

    try {
      await confirm(user);
      expect(await screen.findByRole("status", { name: UPDATING })).toBeTruthy();

      await rs.advanceTimersByTimeAsync(40 * 60_000 + 8_000);

      const failed = await screen.findByRole("button", { name: FAILED });
      await user.click(failed);
      // Retry first asks build-info whether the upgrade landed after all.
      await rs.advanceTimersByTimeAsync(4_000);

      expect(await screen.findByRole("status", { name: UPDATING })).toBeTruthy();
      await waitFor(() =>
        expect(backend.upgradeRequests).toEqual([{ target: "1.2.0" }, { target: "1.2.0" }]),
      );
    } finally {
      rs.useRealTimers();
    }
  });

  it("keeps the failed row with the reason in its tooltip when a retry cannot be sent", async () => {
    rs.useFakeTimers({ shouldAdvanceTime: true });
    mockBackend({
      check: [available("1.1.0", "1.2.0")],
      upgrade: [ACCEPTED, { status: 502, body: { error: "pantheon_unreachable" } }],
      buildDelayMs: 4_000,
    });
    renderIndicator();
    const user = userEvent.setup({ advanceTimers: rs.advanceTimersByTime });

    try {
      await confirm(user);
      await rs.advanceTimersByTimeAsync(40 * 60_000 + 8_000);
      await user.click(await screen.findByRole("button", { name: FAILED }));
      await rs.advanceTimersByTimeAsync(4_000);

      const failed = await screen.findByRole("button", {
        name: "Update to 1.2.0 failed: pantheon_unreachable · Retry",
      });
      expect(failed.textContent).toBe("Update failedRetry");
    } finally {
      rs.useRealTimers();
    }
  });

  it("finishes on Retry without asking again when the backend is already on the target", async () => {
    rs.useFakeTimers({ shouldAdvanceTime: true });
    const backend = mockBackend({
      check: [available("1.1.0", "1.2.0")],
      upgrade: [ACCEPTED],
      buildDelayMs: 4_000,
    });
    renderIndicator();
    const user = userEvent.setup({ advanceTimers: rs.advanceTimersByTime });

    try {
      await confirm(user);
      await rs.advanceTimersByTimeAsync(40 * 60_000 + 8_000);
      const failed = await screen.findByRole("button", { name: FAILED });

      backend.state.build = "1.2.0";
      await user.click(failed);
      await rs.advanceTimersByTimeAsync(4_000);

      expect(await screen.findByRole("button", { name: UPDATED })).toBeTruthy();
      expect(backend.upgradeRequests).toEqual([{ target: "1.2.0" }]);
    } finally {
      rs.useRealTimers();
    }
  });
});

describe("UpgradeIndicator in the Mac app", () => {
  const APP_OFFER = "Update Rome for Mac to 1.2.5";

  function installAppUpdate(version: string | null) {
    let listener: ((next: string | null) => void) | null = null;
    const bridge = {
      get: rs.fn(async () => version),
      install: rs.fn(async () => undefined),
      onChange: rs.fn((callback: (next: string | null) => void) => {
        listener = callback;
        return () => {
          listener = null;
        };
      }),
    };
    window.rome = { appUpdate: bridge };
    return { bridge, push: (next: string | null) => listener?.(next) };
  }

  afterEach(() => {
    delete window.rome;
  });

  it("offers the app's downloaded update when Rome has none, and restarts it on confirm", async () => {
    mockBackend({ check: [available("1.2.0", "1.2.0")] });
    const { bridge } = installAppUpdate("1.2.5");
    renderIndicator();
    const user = userEvent.setup();

    const row = await screen.findByRole("button", { name: APP_OFFER });
    expect(row.textContent).toBe("Update Mac app to 1.2.5");
    await user.click(row);
    expect(
      await screen.findByRole("dialog", { name: "Update Rome for Mac to 1.2.5?" }),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Restart and update" }));
    expect(bridge.install).toHaveBeenCalledTimes(1);
  });

  it("shows Rome's offer first, one row at a time", async () => {
    mockBackend({ check: [available("1.1.0", "1.2.0")] });
    installAppUpdate("1.2.5");
    renderIndicator();

    expect(await screen.findByRole("button", { name: OFFER })).toBeTruthy();
    expect(screen.queryByRole("button", { name: APP_OFFER })).toBeNull();
  });

  it("shows the update the app reports once it is downloaded", async () => {
    mockBackend({ check: [available("1.2.0", "1.2.0")] });
    const { bridge, push } = installAppUpdate(null);
    renderIndicator();
    await waitFor(() => expect(bridge.get).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: APP_OFFER })).toBeNull();

    act(() => push("1.2.5"));
    expect(await screen.findByRole("button", { name: APP_OFFER })).toBeTruthy();
  });
});
