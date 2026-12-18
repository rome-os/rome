// @rstest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18n from "@/i18n";
import { ComposioConnectionSection } from "@/components/connections/composio-connection-section";
import { composioCard as buildComposioCard, type ConnectionCard } from "@/lib/connection-cards";
import type { ComposioCliStatus } from "@/lib/provider-types";
import { composioAbout } from "@rome/api-types/connection-about";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

function status(overrides: Partial<ComposioCliStatus> = {}): ComposioCliStatus {
  return {
    installed: true,
    loggedIn: false,
    loginPending: false,
    webUrl: null,
    orgId: null,
    testUserId: null,
    error: null,
    ...overrides,
  };
}

/** The Composio broker card is synthesized by the presentation adapter (it is
 *  not a registry connection), so build it the same way the list does. */
function composioCard(cliStatus: ComposioCliStatus): ConnectionCard {
  // With what core says the account does, as the status route answers it.
  return buildComposioCard({ ...cliStatus, about: composioAbout("en") });
}

function renderSection(
  cliStatus: ComposioCliStatus,
  {
    card = composioCard(status()),
    onRefresh = () => {},
    onFlash = () => {},
  }: {
    card?: ConnectionCard;
    onRefresh?: () => void;
    onFlash?: (message: string) => void;
  } = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <ComposioConnectionSection
        card={card}
        slot={card.slots[0]}
        role="primary"
        composio={cliStatus}
        onRefresh={onRefresh}
        onFlash={onFlash}
      />
    </QueryClientProvider>,
  );
}

describe("ComposioConnectionSection", () => {
  it("offers to open the sign-in tab again while the sign-in runs, in case it was blocked", async () => {
    // A strict popup blocker refuses the first tab.
    const open = rs.spyOn(window, "open").mockReturnValue(null);
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) === "/api/integrations/composio/login")
        return Response.json({ loginUrl: "https://composio.example/login" });
      return Response.json({ composio: status({ loginPending: true }) });
    });
    renderSection(status({ loggedIn: false }), { card: composioCard(status({ loggedIn: false })) });
    expect(screen.queryByRole("button", { name: "Open tab" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    fireEvent.click(await screen.findByRole("button", { name: "Open tab" }));
    expect(open).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenLastCalledWith(
      "https://composio.example/login",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("renders + bullets and a Connect control when installed but not logged in", () => {
    renderSection(status({ loggedIn: false }), { card: composioCard(status({ loggedIn: false })) });
    expect(screen.getByText("This connection will let your agent")).toBeTruthy();
    expect(
      screen.getByText("Act through the third-party apps you connect via Composio"),
    ).toBeTruthy();
    expect(screen.getByText("Your Composio account")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
  });

  it("renders ✓ bullets and a Disconnect action when logged in", () => {
    renderSection(status({ loggedIn: true }), { card: composioCard(status({ loggedIn: true })) });
    expect(screen.getByText("This connection lets your agent")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
  });

  it("shows the unavailable note when the CLI is not installed", () => {
    renderSection(status({ installed: false }));
    expect(screen.getByText("Composio is not available on this host.")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows event delivery while signed in and sets it up again on request", async () => {
    let registered = false;
    const fetchMock = rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input) === "/api/apps/connector/webhook/register" && init?.method === "POST") {
        registered = true;
        return Response.json({ ok: true });
      }
      return Response.json({ webhookRegistered: registered, relayConfigured: true });
    });
    renderSection(status({ loggedIn: true }), { card: composioCard(status({ loggedIn: true })) });
    expect(await screen.findByText("Needs setup")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Set up again" }));
    expect(await screen.findByText("Ready")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/apps/connector/webhook/register",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("says when the Composio webhook delivers to another Rome", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      String(input) === "/api/apps/connector/webhook/target"
        ? Response.json({ target: "elsewhere" })
        : Response.json({ webhookRegistered: true, relayConfigured: true }),
    );
    renderSection(status({ loggedIn: true }), { card: composioCard(status({ loggedIn: true })) });
    expect(await screen.findByText("Going to another Rome")).toBeTruthy();
    expect(screen.queryByText("Ready")).toBeNull();
  });

  it("shows the pinned Composio project, marks the default, and notes what a switch leaves behind", async () => {
    let selected = "pr_second";
    const fetchMock = rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/apps/connector/projects/select" && init?.method === "POST") {
        selected = JSON.parse(String(init.body)).projectId;
        return Response.json({ ok: true, webhookError: "Relay is not configured." });
      }
      if (url === "/api/apps/connector/projects") {
        return Response.json({
          fixed: false,
          items: [
            {
              id: "pr_default",
              name: "Main",
              selected: selected === "pr_default",
              isDefault: true,
            },
            {
              id: "pr_second",
              name: "Second",
              selected: selected === "pr_second",
              isDefault: false,
            },
          ],
        });
      }
      return Response.json({ webhookRegistered: true, relayConfigured: true });
    });
    const user = userEvent.setup();
    const onFlash = rs.fn();
    renderSection(status({ loggedIn: true }), {
      card: composioCard(status({ loggedIn: true })),
      onFlash,
    });

    const picker = await screen.findByRole("combobox", { name: "Composio project" });
    expect(within(picker).getByText("Second")).toBeTruthy();
    await user.click(picker);
    await user.click(await screen.findByRole("option", { name: "Main (default)" }));

    expect(
      await screen.findByText(
        "Connect your services again in this project, then ask Rome to follow them again.",
      ),
    ).toBeTruthy();
    expect(onFlash).toHaveBeenCalledWith("Relay is not configured.");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/apps/connector/projects/select",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ projectId: "pr_default" }),
      }),
    );
  });

  it("shows no project row when the account has a single project", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      String(input) === "/api/apps/connector/projects"
        ? Response.json({
            fixed: false,
            items: [{ id: "pr_only", name: "Only", selected: true, isDefault: true }],
          })
        : Response.json({ webhookRegistered: true, relayConfigured: true }),
    );
    renderSection(status({ loggedIn: true }), { card: composioCard(status({ loggedIn: true })) });

    expect(await screen.findByText("Ready")).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("Project")).toBeNull());
    expect(screen.queryByRole("combobox", { name: "Composio project" })).toBeNull();
  });

  it("shows the project row when the pinned project is gone from the list, even with one left", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      String(input) === "/api/apps/connector/projects"
        ? Response.json({
            fixed: false,
            items: [{ id: "pr_only", name: "Only", selected: false, isDefault: true }],
          })
        : Response.json({ webhookRegistered: true, relayConfigured: true }),
    );
    renderSection(status({ loggedIn: true }), { card: composioCard(status({ loggedIn: true })) });

    expect(await screen.findByRole("combobox", { name: "Composio project" })).toBeTruthy();
  });

  it("Disconnect asks first, then posts to the composio logout endpoint and refreshes", async () => {
    const fetchMock = rs
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("{}", { status: 200 }));
    const onRefresh = rs.fn();
    renderSection(status({ loggedIn: true }), {
      card: composioCard(status({ loggedIn: true })),
      onRefresh,
    });
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    const dialog = screen.getByRole("dialog", { name: "Disconnect Composio?" });
    expect(fetchMock).not.toHaveBeenCalledWith(
      "/api/integrations/composio/logout",
      expect.anything(),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/integrations/composio/logout",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("Connect opens the login URL and refreshes after the account signs in", async () => {
    // login → returns the login URL; status → immediately reports loggedIn so the
    // poll exits on its first iteration.
    const fetchMock = rs.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url.endsWith("/composio/login")) {
        return Promise.resolve(
          new Response(JSON.stringify({ loginUrl: "https://composio.example/login" }), {
            status: 200,
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ composio: { loggedIn: true } }), { status: 200 }),
      );
    });
    const openMock = rs.spyOn(window, "open").mockReturnValue(null);
    const onRefresh = rs.fn();
    renderSection(status({ loggedIn: false }), {
      card: composioCard(status({ loggedIn: false })),
      onRefresh,
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(onRefresh).toHaveBeenCalled(), { timeout: 5000 });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/integrations/composio/login",
      expect.objectContaining({ method: "POST" }),
    );
    expect(openMock).toHaveBeenCalledWith(
      "https://composio.example/login",
      "_blank",
      "noopener,noreferrer",
    );
  });
});
