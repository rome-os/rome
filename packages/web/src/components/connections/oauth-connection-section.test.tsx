// @rstest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import * as sonner from "sonner";
import i18n from "@/i18n";
import { OAuthConnectionSection } from "@/components/connections/oauth-connection-section";
import { SoleSlotScope } from "@/components/connection-slot-card";
import { accountCard, type ConnectionCard } from "@/lib/connection-cards";
import {
  INSTALLATIONS_UNKNOWN_RETRY_WINDOW_MS,
  type ApiConnection,
  type ConnectHint,
  type GithubAppInstallAccount,
  type GrantDisplay,
  type GrantState,
} from "@/lib/connections-api";
import { stateOfGrants, statusOfState } from "@/test/connection-state";
import { aboutOf } from "@/test/kinds";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
  rs.unstubAllGlobals();
  // Assigned directly rather than through `stubGlobal` so it cannot leak into a
  // later test as a phantom desktop shell.
  Reflect.deleteProperty(window, "rome");
});

/** Stand in for the desktop preload's bridge, which `isElectronShell` reads. */
function inDesktopShell(): void {
  window.rome = {};
}

/**
 * A setup parked at the broker hand-off.
 *
 * The start response carries `cid` — without it the hook has nothing to poll,
 * and a card that opened the hand-off would never learn the setup finished in
 * the other browser. The poll response omits it, matching `GET /api/setups/:cid`.
 */
function parkedAtRedirect(url: string) {
  const state = { status: "awaiting-redirect", url };
  return rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const requested = typeof input === "string" ? input : (input as Request).url;
    const body = requested.endsWith("/setup")
      ? { cid: "setup-parked", reattached: false, state }
      : { state };
    return new Response(JSON.stringify(body), { status: 200 });
  });
}

function githubCard(
  state: GrantState,
  {
    display = null,
    connect = { url: "https://example.com/oauth/github", available: true, unavailableReason: null },
    activeSetupCid,
  }: {
    display?: GrantDisplay | null;
    connect?: ConnectHint | null;
    activeSetupCid?: string;
  } = {},
): ConnectionCard {
  const connection: ApiConnection = {
    id: "conn-github",
    connectionKind: "github",
    connectsThrough: "sign-in",
    label: "GitHub",
    state: stateOfGrants({ user: state }),
    status: statusOfState(stateOfGrants({ user: state })),
    grants: { user: state },
    display: { user: display },
    capabilities: {
      chat: { state: "unsupported" },
      act:
        state === "authorized"
          ? { state: "unlocked" }
          : { state: "needs-auth", missingGrants: ["user"] },
      watch: { state: "unsupported" },
    },
    connect,
    setups: activeSetupCid ? { user: activeSetupCid } : {},
  };
  return accountCard(connection, "github", aboutOf("github"));
}

const GITHUB_APP_INSTALL_URL = "https://github.com/apps/rome-os/installations/new";

/** A card for Rome's GitHub App, with the install page core sends on it. */
function githubAppCard(
  state: GrantState,
  installations: number | null,
  accounts?: GithubAppInstallAccount[],
): ConnectionCard {
  const connection: ApiConnection = {
    id: state === "unauthorized" ? null : "conn-github-app",
    connectionKind: "github_app",
    connectsThrough: "sign-in",
    label: "GitHub",
    state: stateOfGrants({ user: state }),
    status: statusOfState(stateOfGrants({ user: state })),
    grants: { user: state },
    display: { user: null },
    capabilities: {
      chat: { state: "unsupported" },
      act: { state: "unsupported" },
      watch: { state: "unsupported" },
    },
    connect: {
      url: "https://example.com/oauth/github_app",
      available: true,
      unavailableReason: null,
    },
    setups: {},
    install: { url: GITHUB_APP_INSTALL_URL, installations, ...(accounts ? { accounts } : {}) },
  };
  return accountCard(connection, "github_app", aboutOf("github_app"));
}

const SHOPIFY_INSTALL_URL =
  "https://admin.shopify.com/oauth/install?client_id=c7248430857716e104a01db512ed40ed";

/** A Shopify card whose connect hint is Shopify's install link, as core sends it. */
function shopifyCard(
  state: GrantState,
  { display = null }: { display?: GrantDisplay | null } = {},
): ConnectionCard {
  const connection: ApiConnection = {
    id: "conn-shopify",
    connectionKind: "shopify",
    connectsThrough: "sign-in",
    label: "Shopify",
    state: stateOfGrants({ store: state }),
    status: statusOfState(stateOfGrants({ store: state })),
    grants: { store: state },
    display: { store: display },
    capabilities: {
      chat: { state: "unsupported" },
      act: { state: "unsupported" },
      watch: { state: "unsupported" },
    },
    connect: { url: SHOPIFY_INSTALL_URL, available: true, unavailableReason: null },
    setups: {},
  };
  return accountCard(connection, "shopify", aboutOf("shopify"));
}

function sectionFor(
  card: ConnectionCard,
  {
    onRefresh = () => {},
    onFlash = () => {},
  }: Partial<Record<"onRefresh" | "onFlash", () => void>> = {},
) {
  return (
    <OAuthConnectionSection
      card={card}
      slot={card.slots[0]}
      role="primary"
      onRefresh={onRefresh}
      onFlash={onFlash}
    />
  );
}

function renderSection(
  card: ConnectionCard,
  {
    onRefresh = () => {},
    onFlash = () => {},
    compact = false,
  }: Partial<Record<"onRefresh" | "onFlash", () => void>> & { compact?: boolean } = {},
) {
  const section = sectionFor(card, { onRefresh, onFlash });
  return render(compact ? <SoleSlotScope>{section}</SoleSlotScope> : section);
}

describe("OAuthConnectionSection", () => {
  it("renders + bullets, the privacy note, and a Connect button when not connected", () => {
    renderSection(githubCard("unauthorized"));
    expect(screen.getByText("This connection will let your agent")).toBeTruthy();
    expect(
      screen.getByText(
        "Work with your repositories, issues, pull requests, and project boards as you",
      ),
    ).toBeTruthy();
    // Static copy title before connecting.
    expect(screen.getByText("Your GitHub account")).toBeTruthy();
    // Privacy lock-box.
    expect(
      screen.getByText("You approve access on GitHub; you can disconnect here anytime."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
  });

  it("shows the account identity, ✓ bullets, Reconnect + Disconnect when connected", () => {
    renderSection(
      githubCard("authorized", {
        display: {
          displayName: "Ada Lovelace",
          handle: "ada",
          email: "ada@example.com",
          avatarUrl: null,
        },
      }),
      { compact: true },
    );
    // Account identity becomes the card title.
    expect(screen.getByText("Ada Lovelace")).toBeTruthy();
    expect(screen.getByText("ada@example.com")).toBeTruthy();
    expect(screen.getByText("This connection lets your agent")).toBeTruthy();
    expect(screen.queryByText("Access active")).toBeNull();
    expect(screen.queryByText("Connected")).toBeNull();
    const summary = screen.getByText("Ada Lovelace").closest("[data-slot=card]");
    const reconnect = screen.getByRole("button", { name: "Reconnect" });
    expect(summary?.contains(reconnect)).toBe(true);
    expect(reconnect.getAttribute("data-variant")).toBe("outline");
    expect(summary?.contains(screen.getByRole("button", { name: "Disconnect" }))).toBe(true);
  });

  it("marks a degraded grant as expired and promotes Reconnect to the primary action", () => {
    // The old client-side tokenExpiresAt clock is gone — "expired" is now the
    // grant ledger's own `degraded` state on the slot.
    renderSection(
      githubCard("degraded", {
        display: {
          displayName: "Ada Lovelace",
          handle: "ada",
          email: "ada@example.com",
          avatarUrl: null,
        },
      }),
      { compact: true },
    );
    const summary = screen.getByText("Ada Lovelace").closest("[data-slot=card]");
    expect(screen.getByText("ada@example.com")).toBeTruthy();
    const notice = screen.getByText("Access expired — reconnect to keep it working");
    expect(summary?.classList.contains("max-w-md")).toBe(true);
    const reconnect = screen.getByRole("button", { name: "Reconnect" });
    expect(summary?.contains(reconnect)).toBe(true);
    expect(reconnect.getAttribute("data-variant")).toBe("default");
    expect(summary?.contains(screen.getByRole("button", { name: "Disconnect" }))).toBe(true);
    expect(summary?.compareDocumentPosition(notice)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("keeps the compact account summary above Shopify's reconnect controls", () => {
    const card = shopifyCard("authorized");
    const store = "an-international-store-with-a-long-domain.myshopify.com";
    card.slots[0].identity = store;
    render(
      <SoleSlotScope>
        <OAuthConnectionSection
          card={card}
          slot={card.slots[0]}
          role="primary"
          onRefresh={() => {}}
          onFlash={() => {}}
        />
      </SoleSlotScope>,
    );

    const summary = screen.getByText(store).closest("[data-slot=card]");
    expect(summary?.classList.contains("max-w-md")).toBe(true);
    expect(summary?.contains(screen.getByRole("button", { name: "Disconnect" }))).toBe(true);
    const reconnect = screen.getByRole("link", { name: "Reconnect" });
    expect(summary?.contains(reconnect)).toBe(true);
    expect(reconnect.getAttribute("data-variant")).toBe("outline");
    expect(
      summary?.contains(screen.getByRole("button", { name: "Use your own Shopify app" })),
    ).toBe(false);
  });

  it("shows the unavailable reason and a disabled Connect when the service is unavailable", () => {
    renderSection(
      githubCard("unauthorized", {
        connect: { url: null, available: false, unavailableReason: "Not configured on this host." },
      }),
    );
    const button = screen.getByRole("button", { name: "Connect" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByText("Not configured on this host.")).toBeTruthy();
  });

  it.each([
    "authorized",
    "degraded",
  ] as const)("keeps the %s account summary when reconnect is unavailable", (state) => {
    renderSection(
      githubCard(state, {
        display: {
          displayName: "Ada Lovelace",
          handle: "ada",
          email: "ada@example.com",
          avatarUrl: "https://example.com/ada.png",
        },
        connect: { url: null, available: false, unavailableReason: "Not configured on this host." },
      }),
      { compact: true },
    );

    const summary = screen.getByText("Ada Lovelace").closest("[data-slot=card]");
    const reason = screen.getByText("Not configured on this host.");
    expect(summary?.contains(screen.getByText("ada@example.com"))).toBe(true);
    expect(summary?.querySelector("[data-slot=avatar]")).toBeTruthy();
    expect(summary?.contains(screen.getByRole("button", { name: "Disconnect" }))).toBe(true);
    expect(summary?.compareDocumentPosition(reason)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
    expect(screen.queryByText("Access expired — reconnect to keep it working")).toBeNull();
  });

  it("shows the OAuth account photo once it loads", () => {
    const avatarUrl = "https://example.com/ada.png";
    const image = new window.Image();
    rs.stubGlobal("Image", function () {
      return image;
    });

    renderSection(
      githubCard("authorized", {
        display: { displayName: "Ada Lovelace", handle: null, email: null, avatarUrl },
      }),
      { compact: true },
    );

    const avatar = screen
      .getByText("Ada Lovelace")
      .closest("[data-slot=card]")
      ?.querySelector("[data-slot=avatar]");
    expect(avatar?.querySelector("[data-slot=avatar-fallback] svg.lucide-link2")).toBeTruthy();
    expect(avatar?.querySelector("[data-slot=avatar-image]")).toBeNull();

    fireEvent.load(image);

    const photo = avatar?.querySelector("img[data-slot=avatar-image]");
    expect(photo?.getAttribute("src")).toBe(avatarUrl);
    expect(photo?.getAttribute("alt")).toBe("");
    expect(avatar?.querySelector("[data-slot=avatar-fallback]")).toBeNull();
  });

  it("Connect starts the setup and hands off to the broker redirect", async () => {
    const assign = rs.fn();
    rs.stubGlobal("location", { ...window.location, assign });
    const fetchMock = rs.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            cid: "setup-1",
            reattached: false,
            state: { status: "awaiting-redirect", url: "https://broker/authorize?state=xyz" },
          }),
          { status: 200 },
        ),
    );
    renderSection(githubCard("unauthorized"));
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://broker/authorize?state=xyz"));
    // The connect drives the generic setup surface, not a bespoke provider route.
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/connections/conn-github/grants/user/setup",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("says so when a reconnect reached another account and ended the connection", async () => {
    const toast = rs.spyOn(sonner, "toast").mockImplementation(() => "t");
    rs.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            state: {
              status: "done",
              grant: { connectionId: "conn-github-2", ended: "conn-github" },
            },
          }),
          { status: 200 },
        ),
    );
    const onRefresh = rs.fn();
    renderSection(githubCard("authorized", { activeSetupCid: "setup-reconnect" }), { onRefresh });

    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(toast.mock.calls[0]![0]).toContain("Rome ended the connection to the earlier account");
  });

  it("does NOT auto-forward on a passive reattach; offers manual resume + cancel", async () => {
    const assign = rs.fn();
    rs.stubGlobal("location", { ...window.location, assign });
    // The reattach poll returns a setup still parked at the broker hand-off.
    rs.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            state: { status: "awaiting-redirect", url: "https://broker/authorize?state=parked" },
          }),
          { status: 200 },
        ),
    );
    renderSection(githubCard("unauthorized", { activeSetupCid: "setup-parked" }));

    // The manual affordance renders (guardian can escape) and we are NOT bounced
    // back out to the broker.
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy());
    expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
  });

  it("Disconnect asks first, then revokes the grant via the registry-native DELETE and refreshes", async () => {
    const fetchMock = rs
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("{}", { status: 200 }));
    const onRefresh = rs.fn();
    renderSection(
      githubCard("authorized", {
        display: { displayName: "Ada Lovelace", handle: null, email: null, avatarUrl: null },
      }),
      { onRefresh },
    );
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    const dialog = screen.getByRole("dialog", { name: "Disconnect Ada Lovelace?" });
    expect(fetchMock).not.toHaveBeenCalledWith("/api/connections/conn-github", expect.anything());
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/connections/conn-github",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("disconnects the account the confirm was opened for when a refresh swaps it", async () => {
    const fetchMock = rs
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("{}", { status: 200 }));
    const card = githubCard("authorized", {
      display: { displayName: "Ada Lovelace", handle: null, email: null, avatarUrl: null },
    });
    const { rerender } = render(sectionFor(card));
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));

    const swapped = {
      ...card,
      slots: [{ ...card.slots[0]!, connectionId: "conn-github-2", identity: "Grace Hopper" }],
    };
    rerender(sectionFor(swapped));
    const dialog = screen.getByRole("dialog", { name: "Disconnect Ada Lovelace?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/connections/conn-github",
        expect.objectContaining({ method: "DELETE" }),
      ),
    );
    expect(fetchMock).not.toHaveBeenCalledWith("/api/connections/conn-github-2", expect.anything());
  });

  it("warns that a mailbox's collected mail is deleted when Gmail or Outlook disconnects", () => {
    rs.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response("{}", { status: 200 }),
    );
    const github = githubCard("authorized", {
      display: { displayName: "Ada Lovelace", handle: null, email: null, avatarUrl: null },
    });
    renderSection({ ...github, service: "google" });
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    const dialog = screen.getByRole("dialog", { name: "Disconnect Ada Lovelace?" });
    expect(within(dialog).getByText(/does not come back when you connect again/)).toBeTruthy();
  });

  it("Reconnect force-starts the setup and hands off to a fresh broker redirect", async () => {
    const assign = rs.fn();
    rs.stubGlobal("location", { ...window.location, assign });
    const fetchMock = rs.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            cid: "setup-2",
            reattached: false,
            state: { status: "awaiting-redirect", url: "https://broker/authorize?state=reauth" },
          }),
          { status: 200 },
        ),
    );
    renderSection(
      githubCard("authorized", {
        display: { displayName: "Ada Lovelace", handle: null, email: null, avatarUrl: null },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith("https://broker/authorize?state=reauth"),
    );
    // Reconnect force-starts the same setup (force:true cancels-and-replaces).
    const call = fetchMock.mock.calls.find(
      ([url]) => url === "/api/connections/conn-github/grants/user/setup",
    );
    expect(call).toBeTruthy();
    expect(JSON.parse((call?.[1] as RequestInit).body as string)).toEqual({
      force: true,
      returnOrigin: window.location.origin,
    });
  });

  it("offers only Connect before connecting Rome's GitHub App", () => {
    renderSection(githubAppCard("unauthorized", null));
    expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Pick repositories on GitHub" })).toBeNull();
  });

  it("says no repository is picked yet and opens the install page in this window", () => {
    const assign = rs.fn();
    rs.stubGlobal("location", { ...window.location, assign });
    renderSection(githubAppCard("authorized", 0));
    expect(screen.getByText(/isn't on any repository yet/)).toBeTruthy();
    const install = screen.getByRole("button", { name: "Pick repositories on GitHub" });
    expect(install.getAttribute("data-variant")).toBe("default");
    expect(assign).not.toHaveBeenCalled();
    fireEvent.click(install);
    expect(assign).toHaveBeenCalledWith(GITHUB_APP_INSTALL_URL);
  });

  it("opens the install page in the system browser from the desktop shell", () => {
    inDesktopShell();
    const open = rs.fn();
    rs.stubGlobal("open", open);
    renderSection(githubAppCard("authorized", 0));
    fireEvent.click(screen.getByRole("button", { name: "Pick repositories on GitHub" }));
    expect(open).toHaveBeenCalledWith(GITHUB_APP_INSTALL_URL);
  });

  it("asks an installation's owner to approve the app's new permissions on GitHub", () => {
    const assign = rs.fn();
    rs.stubGlobal("location", { ...window.location, assign });
    const installed = (login: string, organization: boolean, newPermissions: string[]) => ({
      login,
      allRepositories: true,
      repositories: null,
      repositoryCount: null,
      organization,
      settingsUrl: `https://github.com/settings/installations/${login}`,
      newPermissions,
    });
    renderSection(
      githubAppCard("authorized", 3, [
        installed("Jessie-QingYu", false, ["actions"]),
        installed("rome-os", true, ["members"]),
        installed("rome-test", true, []),
      ]),
    );
    expect(screen.getByText(/new permissions on Jessie-QingYu\. Approve them/)).toBeTruthy();
    expect(screen.getByText(/An owner of rome-os approves them/)).toBeTruthy();
    expect(screen.queryByText(/rome-test/)).toBeNull();
    const review = screen.getAllByRole("button", { name: "Review permissions on GitHub" });
    expect(review).toHaveLength(2);
    fireEvent.click(review[1]);
    expect(assign).toHaveBeenCalledWith("https://github.com/settings/installations/rome-os");
  });

  it("keeps the install page as a quiet button once the app is installed", () => {
    renderSection(githubAppCard("authorized", 1));
    expect(screen.queryByText(/isn't on any repository yet/)).toBeNull();
    const install = screen.getByRole("button", { name: "Pick repositories on GitHub" });
    expect(install.getAttribute("data-variant")).toBe("outline");
  });

  /** The desktop shell's card watching its setup finish: the callback ran in
   *  the system browser, so this card is the one that goes on. */
  function watchedSetupFinishes() {
    rs.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            state: { status: "done", grant: { connectionId: "conn-github-app" } },
          }),
          { status: 200 },
        ),
    );
  }

  function watchingCard(installations: number | null): ConnectionCard {
    const card = githubAppCard("authorized", installations);
    card.slots[0].activeSetupCid = "setup-github-app";
    return card;
  }

  it("goes on to the install page when a setup it watched finishes, as in the desktop shell", async () => {
    inDesktopShell();
    const open = rs.fn();
    rs.stubGlobal("open", open);
    watchedSetupFinishes();
    renderSection(watchingCard(0));
    await waitFor(() => expect(open).toHaveBeenCalledWith(GITHUB_APP_INSTALL_URL));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("goes on once a count unknown at the finish arrives, in the desktop shell", async () => {
    inDesktopShell();
    const open = rs.fn();
    rs.stubGlobal("open", open);
    watchedSetupFinishes();
    const view = renderSection(watchingCard(null));
    await waitFor(() =>
      expect(
        (globalThis.fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length,
      ).toBeGreaterThan(0),
    );
    expect(open).not.toHaveBeenCalled();
    view.rerender(sectionFor(watchingCard(0)));
    await waitFor(() => expect(open).toHaveBeenCalledWith(GITHUB_APP_INSTALL_URL));
  });

  it("stays when GitHub answers only after the quick reads of an unknown count", async () => {
    inDesktopShell();
    const open = rs.fn();
    rs.stubGlobal("open", open);
    watchedSetupFinishes();
    rs.useFakeTimers();
    try {
      const view = renderSection(watchingCard(null));
      await act(async () => {
        await rs.advanceTimersByTimeAsync(0);
      });
      expect(
        (globalThis.fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length,
      ).toBeGreaterThan(0);
      await act(async () => {
        await rs.advanceTimersByTimeAsync(INSTALLATIONS_UNKNOWN_RETRY_WINDOW_MS);
      });
      view.rerender(sectionFor(watchingCard(0)));
      expect(open).not.toHaveBeenCalled();
    } finally {
      rs.useRealTimers();
    }
  });

  it("stays after a connect whose account already has the app installed", async () => {
    inDesktopShell();
    const open = rs.fn();
    rs.stubGlobal("open", open);
    watchedSetupFinishes();
    const view = renderSection(watchingCard(1));
    await waitFor(() =>
      expect(
        (globalThis.fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length,
      ).toBeGreaterThan(0),
    );
    // Installations known once means the step is settled: a later count of 0
    // (an uninstall on GitHub) never sends the guardian away.
    view.rerender(sectionFor(watchingCard(0)));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(open).not.toHaveBeenCalled();
  });

  it("leaves the install step to the callback in a browser, even for a setup it watched finish", async () => {
    const assign = rs.fn();
    rs.stubGlobal("location", { ...window.location, assign });
    watchedSetupFinishes();
    renderSection(watchingCard(0));
    await waitFor(() =>
      expect(
        (globalThis.fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length,
      ).toBeGreaterThan(0),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(assign).not.toHaveBeenCalled();
  });

  it("stays when the page is opened without a connect, as after GitHub sends the browser back", () => {
    const assign = rs.fn();
    rs.stubGlobal("location", { ...window.location, assign });
    renderSection(githubAppCard("authorized", 0));
    expect(assign).not.toHaveBeenCalled();
  });

  it("connects Shopify through Shopify's install link in a new tab, never asking for the store", () => {
    const fetchMock = rs.spyOn(globalThis, "fetch");
    renderSection(shopifyCard("unauthorized"));

    const link = screen.getByRole("link", { name: "Connect in Shopify" });
    expect(link.getAttribute("href")).toBe(SHOPIFY_INSTALL_URL);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(
      screen.getByText("Shopify opens in a new tab, where you pick the store and approve Rome OS."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
    expect(screen.queryByLabelText("Store address")).toBeNull();

    fireEvent.click(link);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reconnects Shopify through the same install link", () => {
    const fetchMock = rs.spyOn(globalThis, "fetch");
    renderSection(
      shopifyCard("degraded", {
        display: {
          displayName: "Acme Goods",
          handle: "acme.myshopify.com",
          email: null,
          avatarUrl: null,
        },
      }),
      { compact: true },
    );

    const link = screen.getByRole("link", { name: "Reconnect" });
    const summary = screen.getByText("Acme Goods").closest("[data-slot=card]");
    expect(summary?.contains(link)).toBe(true);
    expect(summary?.contains(screen.getByRole("button", { name: "Disconnect" }))).toBe(true);
    expect(link.getAttribute("href")).toBe(SHOPIFY_INSTALL_URL);
    expect(link.getAttribute("target")).toBe("_blank");
    fireEvent.click(link);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    "authorized",
    "degraded",
  ] as const)("asks for the store only when the guardian reconnects their %s Shopify connection through their own app", async (state) => {
    const fetchMock = rs.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            cid: "setup-shop",
            reattached: false,
            state: {
              status: "awaiting-input",
              form: {
                instructions: "Enter the store your own Shopify app connects to.",
                fields: [{ name: "shop", label: "Store address", secret: false }],
              },
            },
          }),
          { status: 200 },
        ),
    );
    renderSection(
      shopifyCard(state, {
        display: { displayName: "Acme Goods", handle: null, email: null, avatarUrl: null },
      }),
      { compact: true },
    );
    fireEvent.click(screen.getByRole("button", { name: "Use your own Shopify app" }));
    const storeAddress = await screen.findByLabelText("Store address");
    const summary = screen.getByText("Acme Goods").closest("[data-slot=card]");
    expect(summary?.compareDocumentPosition(storeAddress)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.queryByRole("link", { name: "Reconnect" })).toBeNull();
    expect(storeAddress.closest("[data-testid=setup-input]")?.parentElement?.classList).toContain(
      "bg-surface",
    );
    expect(screen.getByText("Enter the store your own Shopify app connects to.")).toBeTruthy();
    const call = fetchMock.mock.calls.find(
      ([url]) => url === "/api/connections/conn-shopify/grants/store/setup",
    );
    expect(JSON.parse((call?.[1] as RequestInit).body as string)).toEqual({
      force: true,
      returnOrigin: window.location.origin,
    });
  });

  it("opens the hand-off on its own after the guardian submits the own-app store form", async () => {
    const assign = rs.fn();
    rs.stubGlobal("location", { ...window.location, assign });
    const asksForStore = {
      status: "awaiting-input",
      form: { fields: [{ name: "shop", label: "Store address", secret: false }] },
    };
    const handOff = { status: "awaiting-redirect", url: "https://broker/authorize?state=shop" };
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const requested = typeof input === "string" ? input : (input as Request).url;
      const body = requested.endsWith("/input")
        ? { accepted: true, state: handOff }
        : requested.endsWith("/setup")
          ? { cid: "setup-shop", reattached: false, state: asksForStore }
          : { state: asksForStore };
      return new Response(JSON.stringify(body), { status: 200 });
    });
    renderSection(shopifyCard("unauthorized"));

    fireEvent.click(screen.getByRole("button", { name: "Use your own Shopify app" }));
    fireEvent.change(await screen.findByLabelText("Store address"), {
      target: { value: "acme" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://broker/authorize?state=shop"));
  });

  it("hands Connect to the system browser in the desktop shell", async () => {
    const assign = rs.fn();
    const open = rs.fn();
    rs.stubGlobal("location", { ...window.location, assign });
    rs.stubGlobal("open", open);
    inDesktopShell();
    parkedAtRedirect("https://broker/authorize?state=xyz");

    renderSection(githubCard("unauthorized"));
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    // The Electron window has no platform authenticator, so a passkey second
    // factor cannot complete there — this URL must NOT open in it.
    await waitFor(() => expect(open).toHaveBeenCalledWith("https://broker/authorize?state=xyz"));
    expect(assign).not.toHaveBeenCalled();
  });

  it("hands the manual resume to the system browser too, not just the first attempt", async () => {
    const open = rs.fn();
    rs.stubGlobal("open", open);
    inDesktopShell();
    parkedAtRedirect("https://broker/authorize?state=parked");

    renderSection(githubCard("unauthorized", { activeSetupCid: "setup-parked" }));
    // Cancel only exists on the pending controls, so waiting for it is what
    // distinguishes the parked card from the plain Connect card underneath.
    await screen.findByRole("button", { name: "Cancel" });
    // A passive reattach still must not bounce the guardian anywhere.
    expect(open).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(open).toHaveBeenCalledWith("https://broker/authorize?state=parked");
  });

  it("keeps the manual resume a same-window navigation in a browser", async () => {
    const assign = rs.fn();
    const open = rs.fn();
    rs.stubGlobal("location", { ...window.location, assign });
    rs.stubGlobal("open", open);
    parkedAtRedirect("https://broker/authorize?state=parked");

    renderSection(githubCard("unauthorized", { activeSetupCid: "setup-parked" }));
    await screen.findByRole("button", { name: "Cancel" });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    // A browser dashboard already has the user's session and extensions; a new
    // tab would be a gratuitous change to a flow that works.
    expect(assign).toHaveBeenCalledWith("https://broker/authorize?state=parked");
    expect(open).not.toHaveBeenCalled();
  });

  it("parks Reconnect on the pending controls instead of leaving a re-clickable button", async () => {
    const open = rs.fn();
    rs.stubGlobal("open", open);
    inDesktopShell();
    parkedAtRedirect("https://broker/authorize?state=reauth");

    renderSection(
      githubCard("authorized", {
        display: { displayName: "Ada Lovelace", handle: null, email: null, avatarUrl: null },
      }),
      { compact: true },
    );
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(open).toHaveBeenCalledWith("https://broker/authorize?state=reauth"));

    // The window stays put now, so the card has to narrate the wait — and
    // Reconnect must not still be sitting there inviting a second hand-off.
    const cancel = await screen.findByRole("button", { name: "Cancel" });
    const summary = screen.getByText("Ada Lovelace").closest("[data-slot=card]");
    expect(summary?.compareDocumentPosition(cancel)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(cancel.closest(".bg-surface")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("frames an active SetupRenderer inside SoleSlotScope without nesting outside it", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            cid: "setup-shop",
            reattached: false,
            state: {
              status: "awaiting-input",
              form: {
                instructions: "Enter the store your own Shopify app connects to.",
                fields: [{ name: "shop", label: "Store address", secret: false }],
              },
            },
          }),
          { status: 200 },
        ),
    );

    const card = shopifyCard("unauthorized");
    const { unmount } = render(
      <SoleSlotScope>
        <OAuthConnectionSection
          card={card}
          slot={card.slots[0]}
          role="primary"
          onRefresh={() => {}}
          onFlash={() => {}}
        />
      </SoleSlotScope>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Use your own Shopify app" }));
    const soleInput = await screen.findByTestId("setup-input");
    expect(soleInput.parentElement?.className).toContain("rounded-12");
    expect(soleInput.parentElement?.className).toContain("border-border");
    expect(soleInput.parentElement?.className).toContain("bg-surface");
    unmount();

    renderSection(card);
    fireEvent.click(screen.getByRole("button", { name: "Use your own Shopify app" }));
    const multiInput = await screen.findByTestId("setup-input");
    expect(multiInput.parentElement?.tagName).toBe("SECTION");
    expect(multiInput.parentElement?.className).toContain("border-dashed");
  });
});
