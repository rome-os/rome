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
    kindLabel: "GitHub",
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
    kindLabel: "GitHub",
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
    kindLabel: "Shopify",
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
    expect(screen.getByRole("button", { name: "Connect GitHub" })).toBeTruthy();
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
    const reconnect = screen.getByRole("button", { name: "Reconnect GitHub" });
    expect(summary?.contains(reconnect)).toBe(true);
    expect(reconnect.getAttribute("data-variant")).toBe("outline");
    expect(summary?.contains(screen.getByRole("button", { name: "Disconnect" }))).toBe(true);
  });

  it("marks a degraded grant as expired and offers Reconnect beside Disconnect, as channels do", () => {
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
    const reconnect = screen.getByRole("button", { name: "Reconnect GitHub" });
    expect(summary?.contains(reconnect)).toBe(true);
    expect(reconnect.getAttribute("data-size")).toBe("sm");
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
    expect(screen.queryByRole("button", { name: "Reconnect GitHub" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Connect GitHub" })).toBeNull();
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

  it("offers only Connect before connecting Rome's GitHub App", () => {
    renderSection(githubAppCard("unauthorized", null));
    expect(screen.getByRole("button", { name: "Connect GitHub" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Pick repositories on GitHub" })).toBeNull();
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

  it("Connect starts the setup and opens the broker's page in a new tab", async () => {
    const assign = rs.fn();
    rs.stubGlobal("location", { ...window.location, assign });
    const open = rs.fn(() => ({ opener: window }));
    rs.stubGlobal("open", open);
    const fetchMock = parkedAtRedirect("https://broker/authorize?state=xyz");
    renderSection(githubCard("unauthorized"));
    fireEvent.click(screen.getByRole("button", { name: "Connect GitHub" }));
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith("https://broker/authorize?state=xyz", "_blank"),
    );
    expect(assign).not.toHaveBeenCalled();
    // The connect drives the generic setup surface, not a bespoke provider route.
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/connections/conn-github/grants/user/setup",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("hands Connect to the system browser in the desktop shell", async () => {
    const open = rs.fn();
    rs.stubGlobal("open", open);
    inDesktopShell();
    parkedAtRedirect("https://broker/authorize?state=xyz");
    renderSection(githubCard("unauthorized"));
    fireEvent.click(screen.getByRole("button", { name: "Connect GitHub" }));
    // The Electron window has no platform authenticator, so a passkey second
    // factor cannot complete there: the shell sends this to the system browser.
    await waitFor(() => expect(open).toHaveBeenCalledWith("https://broker/authorize?state=xyz"));
  });

  it("offers a setup left at the broker as a link and Cancel, without opening it", async () => {
    const open = rs.fn();
    rs.stubGlobal("open", open);
    parkedAtRedirect("https://broker/authorize?state=parked");
    renderSection(githubCard("unauthorized", { activeSetupCid: "setup-parked" }));

    const link = await screen.findByRole("link", { name: "Continue in GitHub" });
    expect(link.getAttribute("href")).toBe("https://broker/authorize?state=parked");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(open).not.toHaveBeenCalled();
  });

  it("Reconnect force-starts the setup, opens the broker's page and waits in its place", async () => {
    const open = rs.fn(() => ({ opener: window }));
    rs.stubGlobal("open", open);
    const fetchMock = parkedAtRedirect("https://broker/authorize?state=reauth");
    renderSection(
      githubCard("authorized", {
        display: { displayName: "Ada Lovelace", handle: null, email: null, avatarUrl: null },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Reconnect GitHub" }));
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith("https://broker/authorize?state=reauth", "_blank"),
    );
    // Force cancels and replaces any setup already running.
    const call = fetchMock.mock.calls.find(
      ([url]) => url === "/api/connections/conn-github/grants/user/setup",
    );
    expect(JSON.parse((call?.[1] as RequestInit).body as string)).toEqual({
      force: true,
      returnOrigin: window.location.origin,
    });
    // Reconnect is not left there inviting a second hand-off.
    expect(await screen.findByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reconnect GitHub" })).toBeNull();
  });

  it("links GitHub's install page in a new tab, leaving what is missing to the header", () => {
    renderSection(githubAppCard("authorized", 0));
    expect(screen.queryByText(/any repository/)).toBeNull();
    const install = screen.getByRole("link", { name: "Pick repositories on GitHub" });
    expect(install.getAttribute("href")).toBe(GITHUB_APP_INSTALL_URL);
    expect(install.getAttribute("target")).toBe("_blank");
    expect(install.getAttribute("data-variant")).toBe("default");
  });

  it("keeps the install page as a quiet link once the app is installed", () => {
    renderSection(githubAppCard("authorized", 1));
    const install = screen.getByRole("link", { name: "Pick repositories on GitHub" });
    expect(install.getAttribute("data-variant")).toBe("outline");
  });

  it("links each installation's page that approves the app's new permissions", () => {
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
    // The header says what each needs; the card only links where it is done.
    expect(screen.queryByText(/new permissions/)).toBeNull();
    expect(
      screen
        .getByRole("link", { name: "Approve permissions for Jessie-QingYu on GitHub" })
        .getAttribute("href"),
    ).toBe("https://github.com/settings/installations/Jessie-QingYu");
    expect(
      screen
        .getByRole("link", { name: "Approve permissions for rome-os on GitHub" })
        .getAttribute("href"),
    ).toBe("https://github.com/settings/installations/rome-os");
    expect(screen.queryByText(/rome-test/)).toBeNull();
  });

  it.each([
    "authorized",
    "degraded",
  ] as const)("asks for the store in the dialog when the guardian reconnects their %s Shopify connection through their own app", async (state) => {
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
                instructionsNeeded: true,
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
    );
    fireEvent.click(screen.getByRole("button", { name: "Use your own Shopify app" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByLabelText("Store address")).toBeTruthy();
    expect(
      within(dialog).getByText("Enter the store your own Shopify app connects to."),
    ).toBeTruthy();
    const call = fetchMock.mock.calls.find(
      ([url]) => url === "/api/connections/conn-shopify/grants/store/setup",
    );
    expect(JSON.parse((call?.[1] as RequestInit).body as string)).toEqual({
      force: true,
      returnOrigin: window.location.origin,
    });
  });

  it("opens the hand-off on its own after the guardian submits the own-app store form", async () => {
    const open = rs.fn(() => ({ opener: window }));
    rs.stubGlobal("open", open);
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
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    await waitFor(() =>
      expect(open).toHaveBeenCalledWith("https://broker/authorize?state=shop", "_blank"),
    );
  });
  it("leaves the store dialog for the wait, with the page as a link when the browser blocks it", async () => {
    rs.stubGlobal(
      "open",
      rs.fn(() => null),
    );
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
          : { state: handOff };
      return new Response(JSON.stringify(body), { status: 200 });
    });
    renderSection(shopifyCard("unauthorized"));

    fireEvent.click(screen.getByRole("button", { name: "Use your own Shopify app" }));
    fireEvent.change(await screen.findByLabelText("Store address"), {
      target: { value: "acme" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    const link = await screen.findByRole("link", { name: "Continue in Shopify" });
    expect(link.getAttribute("href")).toBe("https://broker/authorize?state=shop");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("does not open a setup found later on its own after a reconnect finished", async () => {
    const open = rs.fn(() => ({ opener: window }));
    rs.stubGlobal("open", open);
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const requested = typeof input === "string" ? input : (input as Request).url;
      if (requested.endsWith("/setup")) {
        return new Response(
          JSON.stringify({
            cid: "setup-mine",
            reattached: false,
            state: { status: "awaiting-redirect", url: "https://broker/authorize?state=mine" },
          }),
          { status: 200 },
        );
      }
      const state = requested.endsWith("/setup-mine")
        ? { status: "done", grant: { connectionId: "conn-github" } }
        : { status: "awaiting-redirect", url: "https://broker/authorize?state=other" };
      return new Response(JSON.stringify({ state }), { status: 200 });
    });
    const display = { displayName: "Ada Lovelace", handle: null, email: null, avatarUrl: null };
    const onRefresh = rs.fn();
    const { rerender } = renderSection(githubCard("authorized", { display }), { onRefresh });
    fireEvent.click(screen.getByRole("button", { name: "Reconnect GitHub" }));
    await waitFor(() => expect(onRefresh).toHaveBeenCalled(), { timeout: 4000 });

    rerender(sectionFor(githubCard("authorized", { display, activeSetupCid: "setup-other" })));
    expect(await screen.findByRole("link", { name: "Continue in GitHub" })).toBeTruthy();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("goes on to the install page when the list shows the account before the setup's last poll, in the desktop shell", async () => {
    inDesktopShell();
    const open = rs.fn();
    rs.stubGlobal("open", open);
    parkedAtRedirect("https://broker/authorize?state=app");
    const { rerender } = renderSection(githubAppCard("unauthorized", null));
    fireEvent.click(screen.getByRole("button", { name: /^Connect GitHub/ }));
    await waitFor(() => expect(open).toHaveBeenCalledWith("https://broker/authorize?state=app"));
    rerender(sectionFor(githubAppCard("authorized", 0)));
    await waitFor(() => expect(open).toHaveBeenCalledWith(GITHUB_APP_INSTALL_URL));
  });

  it("stays when another browser connects the account while the desktop card is open", async () => {
    inDesktopShell();
    const open = rs.fn();
    rs.stubGlobal("open", open);
    const { rerender } = renderSection(githubAppCard("unauthorized", null));
    rerender(sectionFor(githubAppCard("authorized", 0)));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(open).not.toHaveBeenCalled();
  });

  it("offers a setup that replaced the clicked one before it finished as a link", async () => {
    const open = rs.fn(() => ({ opener: window }));
    rs.stubGlobal("open", open);
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const requested = typeof input === "string" ? input : (input as Request).url;
      const state = requested.endsWith("/setup-other")
        ? { status: "awaiting-redirect", url: "https://broker/authorize?state=other" }
        : { status: "awaiting-redirect", url: "https://broker/authorize?state=mine" };
      const body = requested.endsWith("/setup")
        ? { cid: "setup-mine", reattached: false, state }
        : { state };
      return new Response(JSON.stringify(body), { status: 200 });
    });
    const display = { displayName: "Ada Lovelace", handle: null, email: null, avatarUrl: null };
    const { rerender } = renderSection(githubCard("authorized", { display }));
    fireEvent.click(screen.getByRole("button", { name: "Reconnect GitHub" }));
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1));

    rerender(sectionFor(githubCard("authorized", { display, activeSetupCid: "setup-other" })));
    const link = await screen.findByRole("link", { name: "Continue in GitHub" });
    expect(link.getAttribute("href")).toBe("https://broker/authorize?state=other");
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("cancels the new reconnect, not the finished one, on a second Reconnect", async () => {
    rs.stubGlobal(
      "open",
      rs.fn(() => ({ opener: window })),
    );
    let starts = 0;
    let answerSecond: (() => void) | null = null;
    const fetchMock = rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const requested = typeof input === "string" ? input : (input as Request).url;
      if (requested.endsWith("/setup")) {
        starts += 1;
        if (starts === 2) await new Promise<void>((resolve) => (answerSecond = resolve));
        return new Response(
          JSON.stringify({
            cid: `setup-${starts}`,
            reattached: false,
            state: { status: "awaiting-redirect", url: `https://broker/authorize?state=${starts}` },
          }),
          { status: 200 },
        );
      }
      if (requested.endsWith("/cancel")) {
        return new Response(JSON.stringify({ state: { status: "cancelled" } }), { status: 200 });
      }
      const state = requested.endsWith("/setup-1")
        ? { status: "done", grant: { connectionId: "conn-github" } }
        : { status: "awaiting-redirect", url: "https://broker/authorize?state=2" };
      return new Response(JSON.stringify({ state }), { status: 200 });
    });
    const onRefresh = rs.fn();
    renderSection(
      githubCard("authorized", {
        display: { displayName: "Ada Lovelace", handle: null, email: null, avatarUrl: null },
      }),
      { onRefresh },
    );
    fireEvent.click(screen.getByRole("button", { name: "Reconnect GitHub" }));
    await waitFor(() => expect(onRefresh).toHaveBeenCalled(), { timeout: 4000 });

    fireEvent.click(await screen.findByRole("button", { name: "Reconnect GitHub" }));
    // While the second start is in flight there is no Cancel aimed at the first.
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    await act(async () => answerSecond?.());
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes("setup-2/cancel"))).toBe(
        true,
      ),
    );
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("setup-1/cancel"))).toBe(
      false,
    );
  });
});
