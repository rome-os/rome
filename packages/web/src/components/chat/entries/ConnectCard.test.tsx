// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import type { ConciergeConnectEntry } from "@rome/api-types/concierge";
import { conciergeConnectorsQuery } from "@/hooks/use-concierge-connectors";
import i18n from "@/i18n";

import * as connectLib from "@/lib/connect-card" with { rstest: "importActual" };

const poll = rs.hoisted(() => ({ result: true, real: false }));

// The real two-minute wait is the lib's own test; here it answers at once.
rs.mock("@/lib/connect-card", () => ({
  ...connectLib,
  waitForService: rs.fn(async (...args: Parameters<typeof connectLib.waitForService>) =>
    poll.real ? connectLib.waitForService(...args) : poll.result,
  ),
}));

import { ConnectCard } from "./ConnectCard";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

const START = "/api/connections/mail/start";

const OAUTH: ConciergeConnectEntry = {
  kind: "rome_oauth",
  url: "https://cloud.test/connect/code",
  available: true,
  unavailableReason: null,
  start: START,
};

const COMPOSIO: ConciergeConnectEntry = {
  kind: "composio",
  method: "POST",
  path: "/api/apps/connector/connectors",
  body: { provider: "mail" },
};

let working: boolean;
/** The service has an account that lost its access. */
let broken: boolean;
/** More rows the list answers, such as another account of the service. */
let moreRows: unknown[];
/** The connector list's entry for the service now, which a click acts on. */
let fresh: ConciergeConnectEntry;
/** How the connector list answers: false is a failed read. */
let listReadable: boolean;
let calls: { key: string; body: unknown }[];
let tab: { location: { href: string }; close: () => void; opener: unknown };
/** Answers for calls a test adds, by "METHOD path". */
let routes: Record<string, () => unknown>;

beforeEach(() => {
  working = false;
  broken = false;
  moreRows = [];
  fresh = COMPOSIO;
  routes = {};
  listReadable = true;
  poll.result = true;
  poll.real = false;
  calls = [];
  tab = { location: { href: "" }, close: rs.fn(), opener: {} };
  rs.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
  rs.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
    const key = `${init?.method ?? "GET"} ${String(input)}`;
    calls.push({ key, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (key === "GET /api/concierge/connectors" && !routes[key]) {
      if (!listReadable) return new Response("{}", { status: 502 });
      return new Response(
        JSON.stringify({
          connectors: [
            {
              service: "mail",
              origin: fresh.kind === "composio" ? "composio" : "connection",
              state: working ? "working" : broken ? "broken" : null,
              connect: working ? null : fresh,
            },
            ...moreRows,
          ],
        }),
      );
    }
    const route = routes[key];
    if (route) return new Response(JSON.stringify(route()));
    if (key === "POST /api/apps/connector/connectors") {
      return new Response(JSON.stringify({ authorizationUrl: "https://composio.test/auth" }));
    }
    return new Response(null, { status: 202 });
  }) as typeof fetch);
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

/** Where the app is, so a test sees a page opened in the app itself. */
function Here() {
  return <output aria-label="Location">{useLocation().pathname}</output>;
}

function renderCard(
  connect: ConciergeConnectEntry = COMPOSIO,
  icon: string | null = "glyph:gmail",
  count = 1,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  service = "mail",
) {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Here />
        {Array.from({ length: count }, (_, i) => (
          <ConnectCard
            key={i}
            service={service}
            label="Mail"
            icon={icon}
            connect={connect}
            chatId="concierge"
          />
        ))}
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const notices = () => calls.filter((call) => call.key.endsWith("/service-connected"));

describe("ConnectCard", () => {
  it("reads the connector list once for every card in the chat", async () => {
    working = true;
    renderCard(OAUTH, "glyph:gmail", 3);

    await waitFor(() => expect(screen.getAllByText("Connected")).toHaveLength(3));
    expect(calls.filter((call) => call.key === "GET /api/concierge/connectors")).toHaveLength(1);
  });

  it("goes by its own read, not a list cached from before a disconnect", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(conciergeConnectorsQuery.queryKey, {
      connectors: [{ service: "mail", state: "working", connect: null }],
    } as never);
    renderCard(OAUTH, "glyph:gmail", 1, client);

    expect(screen.queryByText("Connected")).toBeNull();
    await waitFor(() =>
      expect(client.getQueryState(conciergeConnectorsQuery.queryKey)?.dataUpdateCount).toBe(2),
    );
    expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
    expect(screen.queryByText("Connected")).toBeNull();
  });

  it("does not trust the cached list when its own read fails", async () => {
    listReadable = false;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(conciergeConnectorsQuery.queryKey, {
      connectors: [{ service: "mail", state: "working", connect: null }],
    } as never);
    renderCard(OAUTH, "glyph:gmail", 1, client);

    await waitFor(() =>
      expect(client.getQueryState(conciergeConnectorsQuery.queryKey)?.status).toBe("error"),
    );
    expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
    expect(screen.queryByText("Connected")).toBeNull();
  });

  it("offers no button while its own read is under way", async () => {
    working = true;
    renderCard();

    expect(screen.queryByRole("button")).toBeNull();
    expect(await screen.findByText("Connected")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("puts the service's mark before its name", () => {
    const { container } = renderCard();

    const mark = container.querySelector("img");
    const name = screen.getByText("Mail");
    expect(mark).not.toBeNull();
    expect(mark?.compareDocumentPosition(name)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("shows a tile with the initial for a service with no icon", () => {
    const { container } = renderCard(OAUTH, null);

    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("M")).toBeTruthy();
  });

  it("shows the service and one button, and nothing else", async () => {
    renderCard();

    expect(screen.getByText("Mail")).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Connect" })).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("opens the entry's link in a tab, shows Connected, and tells the Concierge once", async () => {
    renderCard();

    await userEvent.setup().click(await screen.findByRole("button", { name: "Connect" }));

    expect(await screen.findByText("Connected")).toBeTruthy();
    expect(window.open).toHaveBeenCalledWith("", "_blank");
    expect(tab.location.href).toBe("https://composio.test/auth");
    expect(tab.opener).toBeNull();
    await waitFor(() =>
      expect(notices()).toEqual([
        {
          key: "POST /api/concierge/chats/concierge/service-connected",
          body: { service: "mail" },
        },
      ]),
    );
  });

  it("shows Connected without waking the Concierge when the service already worked", async () => {
    working = true;
    renderCard();

    expect(await screen.findByText("Connected")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(notices()).toEqual([]);
  });

  it("offers another try, with no notice, when the service did not connect in time", async () => {
    poll.result = false;
    renderCard();

    await userEvent.setup().click(await screen.findByRole("button", { name: "Connect" }));

    expect(await screen.findByText("Not connected yet")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(notices()).toEqual([]);
  });

  it("shows the reason a start failed, and closes the tab it opened", async () => {
    fresh = { ...(COMPOSIO as object), path: "/elsewhere" } as ConciergeConnectEntry;
    renderCard();

    await userEvent.setup().click(await screen.findByRole("button", { name: "Connect" }));

    expect(await screen.findByText("This connection cannot start here")).toBeTruthy();
    expect(tab.close).toHaveBeenCalled();
    expect(notices()).toEqual([]);
  });

  it("shows why a service cannot be connected here, with a way to Settings", async () => {
    fresh = { kind: "rome_oauth", url: null, available: false, unavailableReason: "Not set up" };
    renderCard(fresh);

    expect(screen.getByText("Not set up")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
    expect(screen.getByRole("link", { name: "Settings" }).getAttribute("href")).toBe(
      "/settings/connections",
    );
  });
});

describe("ConnectCard acts on the connector list as it is at the click", () => {
  it("shows Connected and tells the Concierge once, starting nothing, when it works by the click", async () => {
    renderCard(COMPOSIO);
    // It turns working after the card is drawn, before the click.
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    working = true;

    await userEvent.setup().click(await screen.findByRole("button", { name: "Connect" }));

    expect(await screen.findByText("Connected")).toBeTruthy();
    expect(tab.close).toHaveBeenCalled();
    expect(calls.some((call) => call.key.startsWith("POST /api/apps"))).toBe(false);
    await waitFor(() => expect(notices()).toHaveLength(1));
    expect(notices()[0]?.body).toEqual({ service: "mail" });
  });

  it("shows an error and starts nothing when the list cannot be read", async () => {
    renderCard(COMPOSIO);
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    listReadable = false;

    await userEvent.setup().click(await screen.findByRole("button", { name: "Connect" }));

    expect(await screen.findByText("Could not check the connection")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(tab.close).toHaveBeenCalled();
    expect(calls.some((call) => call.key.startsWith("POST"))).toBe(false);
  });

  it("shows why a service cannot be connected when the list says so now", async () => {
    fresh = { kind: "rome_oauth", url: null, available: false, unavailableReason: "Not set up" };
    renderCard(OAUTH);

    expect(await screen.findByText("Not set up")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
  });
});

describe("ConnectCard in the Mac app", () => {
  afterEach(() => {
    delete window.rome;
  });

  it("hands the link to the system browser instead of reporting a blocked pop-up", async () => {
    window.rome = {};
    // The Mac app opens no window of its own: it denies every open and
    // forwards a web link to the system browser.
    const open = rs.spyOn(window, "open").mockReturnValue(null);
    renderCard();

    await userEvent.setup().click(await screen.findByRole("button", { name: "Connect" }));

    expect(await screen.findByText("Connected")).toBeTruthy();
    expect(screen.queryByText("Pop-up blocked")).toBeNull();
    expect(open).toHaveBeenCalledWith("https://composio.test/auth");
  });
});

describe("ConnectCard when the browser blocks the tab", () => {
  it("starts nothing and points to Settings", async () => {
    rs.spyOn(window, "open").mockReturnValue(null);
    renderCard(COMPOSIO);
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    const before = calls.length;

    await userEvent.setup().click(await screen.findByRole("button", { name: "Connect" }));

    expect(await screen.findByText("Pop-up blocked")).toBeTruthy();
    expect(calls).toHaveLength(before);
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
    expect(screen.getByRole("link", { name: "Settings" }).getAttribute("href")).toBe(
      "/settings/connections",
    );
    expect(notices()).toEqual([]);
  });
});

describe("ConnectCard for a Rome connection", () => {
  const asksPhone = {
    status: "awaiting-input",
    step: 1,
    form: { fields: [{ name: "phone", label: "Phone number", secret: false }] },
  };

  it("runs a form setup in the card's dialog, shows Connected, and leaves telling the chat to Rome", async () => {
    fresh = { kind: "dashboard", start: START };
    routes[`POST ${START}`] = () => ({ cid: "setup-1", reattached: false, state: asksPhone });
    routes["GET /api/setups/setup-1"] = () => ({ state: asksPhone });
    routes["POST /api/setups/setup-1/input"] = () => ({
      accepted: true,
      state: { status: "done", grant: { connectionId: "conn-1" } },
    });
    renderCard({ kind: "dashboard" });
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Connect" }));
    await user.type(await screen.findByLabelText("Phone number"), "+1555");
    await user.click(screen.getByRole("button", { name: "Connect" }));

    expect(await screen.findByText("Connected")).toBeTruthy();
    // Settings never opens: the guardian stays in the chat.
    expect(screen.getByRole("status", { name: "Location" }).textContent).toBe("/");
    // The start names the chat, and Rome tells it; the card does not.
    expect(calls.find((call) => call.key === `POST ${START}`)?.body).toMatchObject({
      chatId: "concierge",
    });
    expect(notices()).toEqual([]);
  });

  it("keeps a form being filled in open when a later list read fails", async () => {
    fresh = { kind: "dashboard", start: START };
    routes[`POST ${START}`] = () => ({ cid: "setup-1", reattached: false, state: asksPhone });
    routes["GET /api/setups/setup-1"] = () => ({ state: asksPhone });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderCard({ kind: "dashboard" }, undefined, 1, client);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Connect" }));
    await user.type(await screen.findByLabelText("Phone number"), "+15");
    listReadable = false;
    await client.refetchQueries({ queryKey: conciergeConnectorsQuery.queryKey });
    await waitFor(() =>
      expect(client.getQueryState(conciergeConnectorsQuery.queryKey)?.status).toBe("error"),
    );

    expect((screen.getByLabelText("Phone number") as HTMLInputElement).value).toBe("+15");
  });

  it("stays Connected when the page after connecting fails to open", async () => {
    const discordStart = "/api/connections/discord_app/start";
    moreRows = [
      {
        service: "discord_app",
        origin: "connection",
        state: null,
        connect: { kind: "dashboard", start: discordStart },
      },
    ];
    routes[`POST ${discordStart}`] = () => ({
      cid: "setup-9",
      reattached: false,
      state: asksPhone,
    });
    routes["GET /api/setups/setup-9"] = () => ({ state: asksPhone });
    routes["POST /api/setups/setup-9/input"] = () => ({
      accepted: true,
      state: { status: "done", grant: { connectionId: "conn-9" } },
    });
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter>
          <ConnectCard
            service="discord_app"
            label="Discord"
            connect={{ kind: "dashboard" }}
            chatId="concierge"
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Connect" }));
    await user.type(await screen.findByLabelText("Phone number"), "+1555");
    await user.click(screen.getByRole("button", { name: "Connect" }));

    expect(await screen.findByText("Connected")).toBeTruthy();
    await waitFor(() => expect(tab.close).toHaveBeenCalled());
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("names no other account beside Connected once one is repaired", async () => {
    broken = true;
    fresh = { kind: "dashboard", start: START };
    moreRows = [
      {
        service: "mail",
        origin: "connection",
        state: "broken",
        account: "@other_bot",
        connect: { kind: "dashboard", start: "/api/connections/mail-2/start" },
      },
    ];
    routes[`POST ${START}`] = () => ({ cid: "setup-1", reattached: false, state: asksPhone });
    routes["GET /api/setups/setup-1"] = () => ({ state: asksPhone });
    routes["POST /api/setups/setup-1/input"] = () => {
      broken = false;
      working = true;
      return { accepted: true, state: { status: "done", grant: { connectionId: "conn-1" } } };
    };
    renderCard({ kind: "dashboard" });
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Reconnect Mail" }));
    await user.type(await screen.findByLabelText("Phone number"), "+1555");
    await user.click(screen.getByRole("button", { name: "Connect" }));

    expect(await screen.findByText("Connected")).toBeTruthy();
    await waitFor(() =>
      expect(calls.filter((call) => call.key === "GET /api/concierge/connectors").length).toBe(2),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText("@other_bot")).toBeNull();
  });

  it("clears the last failure when the guardian tries again", async () => {
    fresh = { kind: "dashboard", start: START };
    let attempt = 0;
    routes[`POST ${START}`] = () =>
      ++attempt === 1
        ? { cid: "setup-1", reattached: false, state: { status: "failed", reason: "Bad token" } }
        : { cid: "setup-2", reattached: false, state: asksPhone };
    routes["GET /api/setups/setup-1"] = () => ({
      state: { status: "failed", reason: "Bad token" },
    });
    routes["GET /api/setups/setup-2"] = () => ({ state: asksPhone });
    renderCard({ kind: "dashboard" });
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Connect" }));
    expect(await screen.findByText("Bad token")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Try again" }));

    await screen.findByLabelText("Phone number");
    expect(screen.queryByText("Bad token")).toBeNull();
  });

  it("opens a sign-in setup's page in a new tab", async () => {
    fresh = OAUTH;
    routes[`POST ${START}`] = () => ({
      cid: "setup-2",
      reattached: false,
      state: { status: "awaiting-redirect", url: "https://cloud.test/authorize" },
    });
    routes["GET /api/setups/setup-2"] = () => ({
      state: { status: "awaiting-redirect", url: "https://cloud.test/authorize" },
    });
    renderCard(OAUTH);

    await userEvent.setup().click(await screen.findByRole("button", { name: "Connect" }));

    await waitFor(() =>
      expect(window.open).toHaveBeenCalledWith("https://cloud.test/authorize", "_blank"),
    );
  });

  it("says on Shopify's card that Shopify still reviews Rome OS", async () => {
    renderCard(OAUTH, null, 1, undefined, "shopify");
    expect(await screen.findByText(/only connect development stores/)).toBeTruthy();
    cleanup();
    renderCard(OAUTH);
    await screen.findByRole("button", { name: "Connect" });
    expect(screen.queryByText(/only connect development stores/)).toBeNull();
  });

  it("watches a start with no setup behind it, and tells the chat once it connects", async () => {
    fresh = OAUTH;
    routes[`POST ${START}`] = () => ({
      connectionKind: "shopify",
      state: { status: "awaiting-redirect", url: "https://shopify.test/install" },
    });
    renderCard(OAUTH);

    await userEvent.setup().click(await screen.findByRole("button", { name: "Connect" }));

    expect(await screen.findByText("Connected")).toBeTruthy();
    expect(window.open).toHaveBeenCalledWith("https://shopify.test/install", "_blank");
    await waitFor(() => expect(notices()).toHaveLength(1));
  });

  it("is connected once the store it is for works, while another one stays broken", async () => {
    poll.real = true;
    const store = (id: string, state: string) => ({
      service: "shopify",
      origin: "connection",
      connectionId: id,
      account: `${id}.myshopify.com`,
      state,
      connect: { kind: "dashboard", start: `/api/connections/${id}/start` },
    });
    moreRows = [store("acme", "broken"), store("globex", "broken")];
    routes["POST /api/connections/acme/start"] = () => {
      moreRows = [store("acme", "working"), store("globex", "broken")];
      return {
        connectionKind: "shopify",
        state: { status: "awaiting-redirect", url: "https://shopify.test/install" },
      };
    };
    renderCard({ kind: "dashboard" }, null, 1, undefined, "shopify");

    await userEvent.setup().click(await screen.findByRole("button", { name: "Reconnect Mail" }));

    expect(await screen.findByText("Connected", {}, { timeout: 4000 })).toBeTruthy();
    await waitFor(() => expect(notices()).toHaveLength(1));
  });

  it("watches a page with no setup behind it once the guardian follows its link past a blocked tab", async () => {
    rs.spyOn(window, "open").mockReturnValue(null);
    fresh = OAUTH;
    routes[`POST ${START}`] = () => ({
      connectionKind: "shopify",
      state: { status: "awaiting-redirect", url: "https://shopify.test/install" },
    });
    renderCard(OAUTH);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Connect" }));
    const link = await screen.findByRole("link", { name: "Continue in Mail" });
    link.addEventListener("click", (event) => event.preventDefault());
    await user.click(link);

    expect(await screen.findByText("Connected")).toBeTruthy();
    await waitFor(() => expect(notices()).toHaveLength(1));
  });

  it("still offers Reconnect when another account was reached", async () => {
    broken = true;
    fresh = { kind: "dashboard", start: START };
    routes[`POST ${START}`] = () => ({ cid: "setup-1", reattached: false, state: asksPhone });
    routes["GET /api/setups/setup-1"] = () => ({ state: asksPhone });
    routes["POST /api/setups/setup-1/input"] = () => ({
      accepted: true,
      state: { status: "done", grant: { connectionId: "conn-2", insteadOf: "conn-1" } },
    });
    renderCard({ kind: "dashboard" });
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Reconnect Mail" }));
    await user.type(await screen.findByLabelText("Phone number"), "+1555");
    await user.click(screen.getByRole("button", { name: "Connect" }));

    await waitFor(() =>
      expect(calls.filter((call) => call.key === "GET /api/concierge/connectors").length).toBe(2),
    );
    expect(await screen.findByRole("button", { name: "Reconnect Mail" })).toBeTruthy();
    expect(screen.queryByText("Connected")).toBeNull();
  });

  it("fixes a broken account as Settings does, starting over", async () => {
    broken = true;
    fresh = OAUTH;
    routes[`POST ${START}`] = () => ({
      cid: "setup-3",
      reattached: false,
      state: { status: "awaiting-redirect", url: "https://cloud.test/authorize" },
    });
    routes["GET /api/setups/setup-3"] = () => ({
      state: { status: "awaiting-redirect", url: "https://cloud.test/authorize" },
    });
    renderCard(OAUTH);

    await userEvent.setup().click(await screen.findByRole("button", { name: "Reconnect Mail" }));

    await waitFor(() =>
      expect(calls.find((call) => call.key === `POST ${START}`)?.body).toMatchObject({
        force: true,
        chatId: "concierge",
      }),
    );
  });

  it("takes up the setup once the list reads again, for a card drawn when it could not", async () => {
    listReadable = false;
    fresh = { kind: "dashboard", start: START };
    routes[`POST ${START}`] = () => ({
      cid: "setup-4",
      reattached: false,
      state: { status: "awaiting-redirect", url: "https://cloud.test/authorize" },
    });
    routes["GET /api/setups/setup-4"] = () => ({
      state: { status: "awaiting-redirect", url: "https://cloud.test/authorize" },
    });
    const saved: ConciergeConnectEntry = { ...OAUTH, start: undefined };
    renderCard(saved);
    const user = userEvent.setup();
    const first = await screen.findByRole("button", { name: "Connect" });
    listReadable = true;

    await user.click(first);
    await waitFor(() => expect(tab.close).toHaveBeenCalled());
    await user.click(await screen.findByRole("button", { name: "Connect" }));

    await waitFor(() => expect(calls.some((call) => call.key === `POST ${START}`)).toBe(true));
  });

  it("points to Settings for a service with no setup to run", async () => {
    fresh = { kind: "dashboard" };
    renderCard({ kind: "dashboard" });

    const link = await screen.findByRole("link", { name: "Settings" });
    expect(link.getAttribute("href")).toBe("/settings/connections");
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
  });

  it("repairs the account that needs it when a working one is listed first", async () => {
    working = true;
    const other = "/api/connections/mail-2/start";
    moreRows = [
      {
        service: "mail",
        origin: "connection",
        state: "broken",
        account: "@second_bot",
        connect: { ...OAUTH, start: other },
      },
    ];
    routes[`POST ${other}`] = () => ({
      cid: "setup-5",
      reattached: false,
      state: { status: "awaiting-redirect", url: "https://cloud.test/authorize" },
    });
    routes["GET /api/setups/setup-5"] = () => ({
      state: { status: "awaiting-redirect", url: "https://cloud.test/authorize" },
    });
    renderCard(OAUTH);

    expect(await screen.findByText("@second_bot")).toBeTruthy();
    await userEvent.setup().click(screen.getByRole("button", { name: "Reconnect Mail" }));

    expect(screen.queryByText("Connected")).toBeNull();
    await waitFor(() =>
      expect(calls.find((call) => call.key === `POST ${other}`)?.body).toMatchObject({
        force: true,
        chatId: "concierge",
      }),
    );
  });
  it("starts the service's Composio sign-in when Rome's own connection beside it works", async () => {
    working = true;
    fresh = OAUTH;
    poll.result = false;
    moreRows = [{ service: "mail", origin: "composio", state: null, connect: COMPOSIO }];
    renderCard(COMPOSIO);

    await userEvent.setup().click(await screen.findByRole("button", { name: "Connect" }));

    await waitFor(() =>
      expect(calls.some((call) => call.key === "POST /api/apps/connector/connectors")).toBe(true),
    );
    expect(notices()).toEqual([]);
  });
  it("runs no setup from the stored card when the list cannot be read", async () => {
    listReadable = false;
    renderCard(OAUTH);

    await userEvent.setup().click(await screen.findByRole("button", { name: "Connect" }));

    await waitFor(() => expect(screen.getByText("Could not check the connection")).toBeTruthy());
    expect(calls.some((call) => call.key === `POST ${START}`)).toBe(false);
  });

  it("stays with Rome's own connection once it works, whatever Composio has", async () => {
    working = true;
    fresh = OAUTH;
    moreRows = [{ service: "mail", origin: "composio", state: null, connect: COMPOSIO }];
    renderCard(OAUTH);

    expect(await screen.findByText("Connected")).toBeTruthy();
  });
  it("runs no setup from the stored card when the list no longer has the service", async () => {
    fresh = OAUTH;
    routes["GET /api/concierge/connectors"] = () => ({ connectors: [] });
    renderCard(OAUTH);

    await userEvent.setup().click(await screen.findByRole("button", { name: "Connect" }));

    await waitFor(() => expect(tab.close).toHaveBeenCalled());
    expect(calls.some((call) => call.key === `POST ${START}`)).toBe(false);
  });
  it("connects by the provider the list offers now, for a card drawn for the other", async () => {
    fresh = COMPOSIO;
    poll.result = false;
    renderCard(OAUTH);

    await userEvent.setup().click(await screen.findByRole("button", { name: "Connect" }));

    await waitFor(() =>
      expect(calls.some((call) => call.key === "POST /api/apps/connector/connectors")).toBe(true),
    );
  });
});
