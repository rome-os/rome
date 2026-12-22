// @rstest-environment jsdom
//
// The single generic channel card is driven by CHANNEL_CONFIGS. Every Talk
// channel connects through the generic setup surface
// (`/api/connections/:idOrKind/start` + `/api/setups/:cid/input`); the
// bespoke `/api/channels/*` connect/verify-status routes are gone. These tests
// cover the shared frame once (via Telegram) plus the per-service config
// variations, the generic chat settings link, and Feishu's registered
// QR renderer.
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router-dom";
import i18n from "@/i18n";
import { CHANNEL_CONFIGS, ChannelConnectCard } from "@/components/channels/channel-connect-card";
import type { ConnectionSlot } from "@/lib/connection-cards";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(async () => {
  cleanup();
  rs.restoreAllMocks();
  rs.unstubAllGlobals();
  if (i18n.language !== "en") {
    await i18n.changeLanguage("en");
  }
});

function unconnected(grant: string): ConnectionSlot {
  return {
    key: "bot",
    connectionId: null,
    grant,
    state: null,
    display: null,
    identity: null,
    activeSetupCid: null,
    link: "own_account",
  };
}

function connected(grant: string, identity: string | null): ConnectionSlot {
  return {
    key: "bot",
    connectionId: "conn-1",
    grant,
    state: "working",
    status: { state: "working" },
    display: identity
      ? { displayName: null, handle: identity, email: null, avatarUrl: null }
      : null,
    identity,
    activeSetupCid: null,
    link: "own_account",
  };
}

function renderCard(element: ReactElement) {
  return render(<MemoryRouter>{element}</MemoryRouter>);
}

const AWAITING_INPUT = {
  cid: "cid-1",
  reattached: false,
  state: {
    status: "awaiting-input",
    step: 1,
    form: {
      instructions: "Paste the bot token from BotFather.",
      fields: [{ name: "token", label: "Telegram bot token", secret: true }],
    },
  },
};

/** Route the fetch mock by URL: setup start/input, grant revoke, and the
 *  auxiliary endpoints the card hits on mount (all empty). */
function stubFetch(overrides: (url: string, init?: RequestInit) => Response | null = () => null) {
  return rs
    .spyOn(globalThis, "fetch")
    .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const custom = overrides(url, init);
      if (custom) return Promise.resolve(custom);
      if (init?.method === "DELETE") return Promise.resolve(new Response("{}", { status: 200 }));
      if (url.endsWith("/start")) {
        return Promise.resolve(new Response(JSON.stringify(AWAITING_INPUT), { status: 200 }));
      }
      if (url.includes("/api/setups/") && url.endsWith("/input")) {
        return Promise.resolve(
          new Response(JSON.stringify({ accepted: true, state: { status: "done", grant: {} } }), {
            status: 200,
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ channels: [], agents: [], apps: [] }), { status: 200 }),
      );
    });
}

it.each([
  "telegram",
  "feishu",
])("%s connection alone does not claim the guardian is paired", (service) => {
  stubFetch();
  const config = CHANNEL_CONFIGS[service];
  renderCard(
    <ChannelConnectCard
      name="Telegram bot"
      config={config}
      slot={connected("bot", "Rome Bot")}
      role="primary"
      onRefresh={() => {}}
    />,
  );
  expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
  expect(screen.queryByText(/linked as guardian/)).toBeNull();
});

it("renews a degraded account in place instead of only offering Disconnect", async () => {
  const fetchMock = stubFetch();
  renderCard(
    <ChannelConnectCard
      name="Telegram bot"
      config={CHANNEL_CONFIGS.telegram}
      slot={{
        ...connected("bot", "@rome_helper"),
        state: "broken",
        status: { state: "broken" as const, reason: "access-refused" as const },
      }}
      role="primary"
      onRefresh={() => {}}
    />,
  );
  expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Reconnect Telegram bot" }));

  await waitFor(() => expect(screen.getByLabelText("Telegram bot token")).toBeTruthy());
  expect(
    fetchMock.mock.calls.some(([url]) => String(url).includes("/connections/conn-1/start")),
  ).toBe(true);
});

it("offers Reconnect again when a renewed account degrades a second time", async () => {
  stubFetch();
  const degraded = {
    ...connected("bot", "@rome_helper"),
    state: "broken" as const,
    status: { state: "broken" as const, reason: "access-refused" as const },
  };
  const card = (slot: ConnectionSlot) => (
    <MemoryRouter>
      <ChannelConnectCard
        name="Telegram bot"
        config={CHANNEL_CONFIGS.telegram}
        slot={slot}
        role="primary"
        onRefresh={() => {}}
      />
    </MemoryRouter>
  );
  const { rerender } = render(card(degraded));

  fireEvent.click(screen.getByRole("button", { name: "Reconnect Telegram bot" }));
  const token = await screen.findByLabelText("Telegram bot token");
  fireEvent.change(token, { target: { value: "new-token" } });
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Connect" }));
  await waitFor(() => expect(screen.queryByLabelText("Telegram bot token")).toBeNull());

  rerender(card(connected("bot", "@rome_helper")));
  rerender(card(degraded));

  expect(await screen.findByRole("button", { name: "Reconnect Telegram bot" })).toBeTruthy();
});

it("drops an earlier setup failure once the account reads working", async () => {
  stubFetch((url) =>
    url.endsWith("/start")
      ? new Response(
          JSON.stringify({
            cid: "cid-f",
            reattached: false,
            state: { status: "failed", reason: "Bad token." },
          }),
        )
      : null,
  );
  const degraded = {
    ...connected("bot", "@rome_helper"),
    state: "broken" as const,
    status: { state: "broken" as const, reason: "access-refused" as const },
  };
  const card = (slot: ConnectionSlot) => (
    <MemoryRouter>
      <ChannelConnectCard
        name="Telegram bot"
        config={CHANNEL_CONFIGS.telegram}
        slot={slot}
        role="primary"
        onRefresh={() => {}}
      />
    </MemoryRouter>
  );
  const { rerender } = render(card(degraded));
  fireEvent.click(screen.getByRole("button", { name: "Reconnect Telegram bot" }));
  expect(await screen.findByText("Bad token.")).toBeTruthy();

  // A refresh finds it working before this card hears the retry finish.
  rerender(card(connected("bot", "@rome_helper")));

  await waitFor(() => expect(screen.queryByText("Bad token.")).toBeNull());
});

// ── Shared frame (via Telegram) ──────────────────────────────────────────────

describe("ChannelConnectCard — shared frame", () => {
  it("renders the unconnected card with the connect action and no Disconnect", () => {
    stubFetch();
    renderCard(
      <ChannelConnectCard
        name="Telegram bot"
        config={CHANNEL_CONFIGS.telegram}
        slot={unconnected("bot")}
        role="primary"
        onRefresh={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: "Connect Telegram bot" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
  });

  it("renders the connected card with @identity and Disconnect", () => {
    stubFetch();
    renderCard(
      <ChannelConnectCard
        name="Telegram bot"
        config={CHANNEL_CONFIGS.telegram}
        slot={connected("bot", "@rome_helper")}
        role="primary"
        onRefresh={() => {}}
      />,
    );
    expect(screen.getByText("@rome_helper")).toBeTruthy();
    expect(screen.queryByText(/linked as guardian/)).toBeNull();
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
  });

  it("shows the channel account photo once it loads", () => {
    stubFetch();
    const avatarUrl = "https://example.com/rome-helper.png";
    const image = new window.Image();
    rs.stubGlobal("Image", function () {
      return image;
    });

    const { container } = renderCard(
      <ChannelConnectCard
        name="Telegram bot"
        config={CHANNEL_CONFIGS.telegram}
        slot={{
          ...connected("bot", "@rome_helper"),
          display: { displayName: null, handle: "@rome_helper", email: null, avatarUrl },
        }}
        role="primary"
        onRefresh={() => {}}
      />,
    );

    const avatar = container.querySelector("[data-slot=avatar]");
    expect(avatar?.querySelector("[data-slot=avatar-fallback] svg")).toBeTruthy();
    fireEvent.load(image);

    const photo = avatar?.querySelector("img[data-slot=avatar-image]");
    expect(photo?.getAttribute("src")).toBe(avatarUrl);
    expect(photo?.getAttribute("alt")).toBe("");
    expect(avatar?.querySelector("[data-slot=avatar-fallback]")).toBeNull();
  });

  it("starts the setup through the generic route, then submits the pasted token", async () => {
    const fetchMock = stubFetch();
    const onRefresh = rs.fn();
    renderCard(
      <ChannelConnectCard
        name="Telegram bot"
        config={CHANNEL_CONFIGS.telegram}
        slot={unconnected("bot")}
        role="primary"
        onRefresh={onRefresh}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Connect Telegram bot" }));

    // The generic start route was hit (never the bespoke /api/channels/connect).
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/connections/telegram/start",
        expect.objectContaining({ method: "POST" }),
      ),
    );
    expect(fetchMock).not.toHaveBeenCalledWith("/api/channels/connect", expect.anything());

    const field = await screen.findByLabelText("Telegram bot token");
    fireEvent.change(field, { target: { value: "bot-token-123" } });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Connect" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/setups/cid-1/input",
        expect.objectContaining({ method: "POST" }),
      ),
    );
    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
  });

  it("re-attaches to a discovered live setup by polling its state", async () => {
    const fetchMock = stubFetch((url) =>
      url === "/api/setups/live-cid"
        ? new Response(
            JSON.stringify({
              state: { status: "presenting", view: { title: "Link your account" } },
            }),
            { status: 200 },
          )
        : null,
    );
    renderCard(
      <ChannelConnectCard
        name="Telegram bot"
        config={CHANNEL_CONFIGS.telegram}
        slot={{ ...unconnected("bot"), activeSetupCid: "live-cid" }}
        role="primary"
        onRefresh={() => {}}
      />,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/setups/live-cid"));
  });

  it("shows a live setup a later refresh discovers, without a click", async () => {
    stubFetch((url) =>
      url === "/api/setups/live-cid"
        ? new Response(JSON.stringify({ state: AWAITING_INPUT.state }))
        : null,
    );
    const card = (activeSetupCid: string | null) => (
      <MemoryRouter>
        <ChannelConnectCard
          name="Telegram bot"
          config={CHANNEL_CONFIGS.telegram}
          slot={{ ...unconnected("bot"), activeSetupCid }}
          role="primary"
          onRefresh={() => {}}
        />
      </MemoryRouter>
    );
    const { rerender } = render(card(null));
    expect(screen.queryByRole("dialog")).toBeNull();

    rerender(card("live-cid"));

    expect(await screen.findByLabelText("Telegram bot token")).toBeTruthy();
  });

  it("keeps a live setup the guardian cancelled from taking over the next Connect", async () => {
    const fetchMock = stubFetch((url) =>
      url === "/api/setups/live-cid"
        ? new Response(JSON.stringify({ state: AWAITING_INPUT.state }))
        : url === "/api/setups/live-cid/cancel"
          ? new Response(JSON.stringify({ state: { status: "cancelled" } }))
          : null,
    );
    renderCard(
      <ChannelConnectCard
        name="Telegram bot"
        config={CHANNEL_CONFIGS.telegram}
        slot={{ ...unconnected("bot"), activeSetupCid: "live-cid" }}
        role="primary"
        onRefresh={() => {}}
      />,
    );
    await screen.findByLabelText("Telegram bot token");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));

    // The list has not refreshed, so the card still names the cancelled setup.
    fireEvent.click(await screen.findByRole("button", { name: "Connect Telegram bot" }));
    fireEvent.change(await screen.findByLabelText("Telegram bot token"), {
      target: { value: "bot-token-123" },
    });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Connect" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/setups/cid-1/input",
        expect.objectContaining({ method: "POST" }),
      ),
    );
  });

  it("keeps a setup cancelled before the list named it from taking over the next Connect", async () => {
    const starts = ["cid-a", "cid-b"];
    const fetchMock = stubFetch((url) => {
      if (url.endsWith("/start")) {
        return new Response(JSON.stringify({ ...AWAITING_INPUT, cid: starts.shift() }));
      }
      if (url === "/api/setups/cid-a/cancel" || url === "/api/setups/cid-a") {
        return new Response(JSON.stringify({ state: { status: "cancelled" } }));
      }
      if (url === "/api/setups/cid-b") {
        return new Response(JSON.stringify({ state: AWAITING_INPUT.state }));
      }
      return null;
    });
    const card = (activeSetupCid: string | null) => (
      <MemoryRouter>
        <ChannelConnectCard
          name="Telegram bot"
          config={CHANNEL_CONFIGS.telegram}
          slot={{ ...unconnected("bot"), activeSetupCid }}
          role="primary"
          onRefresh={() => {}}
        />
      </MemoryRouter>
    );
    const { rerender } = render(card(null));
    fireEvent.click(screen.getByRole("button", { name: "Connect Telegram bot" }));
    await screen.findByLabelText("Telegram bot token");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    fireEvent.click(await screen.findByRole("button", { name: "Connect Telegram bot" }));
    await screen.findByLabelText("Telegram bot token");

    // A list read from before the cancel names the first setup only now.
    rerender(card("cid-a"));
    fireEvent.change(screen.getByLabelText("Telegram bot token"), {
      target: { value: "bot-token-123" },
    });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Connect" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/setups/cid-b/input",
        expect.objectContaining({ method: "POST" }),
      ),
    );
  });

  it("offers a resumed setup's platform page as a link, never opening it unasked", async () => {
    stubFetch((url) =>
      url === "/api/setups/live-cid"
        ? new Response(
            JSON.stringify({
              state: { status: "awaiting-redirect", url: "https://slack.test/ok" },
            }),
          )
        : null,
    );
    const open = rs.spyOn(window, "open");
    const card = (activeSetupCid: string | null) => (
      <MemoryRouter>
        <ChannelConnectCard
          name="Telegram bot"
          config={CHANNEL_CONFIGS.telegram}
          slot={{ ...unconnected("bot"), activeSetupCid }}
          role="primary"
          onRefresh={() => {}}
        />
      </MemoryRouter>
    );
    const { rerender } = render(card(null));
    // Found by a later refresh, as when the guardian comes back to the page.
    rerender(card("live-cid"));

    const link = await screen.findByRole("link", { name: "Continue in Telegram bot" });
    expect(link.getAttribute("href")).toBe("https://slack.test/ok");
    expect(open).not.toHaveBeenCalled();
  });

  it("waits on a resumed setup's first read instead of offering another start", async () => {
    stubFetch((url) =>
      url === "/api/setups/slow-cid" ? (new Promise(() => {}) as unknown as Response) : null,
    );
    renderCard(
      <ChannelConnectCard
        name="Telegram bot"
        config={CHANNEL_CONFIGS.telegram}
        slot={{ ...unconnected("bot"), activeSetupCid: "slow-cid" }}
        role="primary"
        onRefresh={() => {}}
      />,
    );

    const connect = await screen.findByRole("button", { name: "Connect Telegram bot" });
    expect(connect.hasAttribute("disabled")).toBe(true);
  });

  it("Disconnect asks first, then DELETEs the slot's grant and refreshes", async () => {
    const fetchMock = stubFetch();
    const onRefresh = rs.fn();
    renderCard(
      <ChannelConnectCard
        name="Telegram bot"
        config={CHANNEL_CONFIGS.telegram}
        slot={connected("bot", "@rome_helper")}
        role="primary"
        onRefresh={onRefresh}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(screen.getByText("Disconnect @rome_helper?")).toBeTruthy();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);

    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith("/api/connections/conn-1", {
      method: "DELETE",
    });
  });
});

// ── Per-service config variations ───────────────────────────────────────────

describe("ChannelConnectCard — config variations", () => {
  it("uses the same Connect label for every channel but one that names its own", () => {
    stubFetch();
    for (const cfg of Object.values(CHANNEL_CONFIGS)) {
      const { unmount } = renderCard(
        <ChannelConnectCard
          name="Telegram bot"
          config={cfg}
          slot={unconnected("bot")}
          role="primary"
          onRefresh={() => {}}
        />,
      );
      const label = cfg.connectLabelKey ? "Link Discord" : "Connect Telegram bot";
      expect(screen.getByRole("button", { name: label })).toBeTruthy();
      unmount();
    }
  });

  it("shows the blurb detail line instead of a raw i18n key", () => {
    stubFetch();
    renderCard(
      <ChannelConnectCard
        name="Telegram bot"
        config={CHANNEL_CONFIGS.discord_app}
        slot={unconnected("bot")}
        role="primary"
        onRefresh={() => {}}
      />,
    );
    expect(screen.getByText("Talk to Rome on Discord")).toBeTruthy();
    expect(screen.getByText("Add it to a server, then @mention it.")).toBeTruthy();
    expect(screen.queryByText(/blurbDetail/)).toBeNull();
  });

  it("has a Detail string in every language for each blurb it renders", () => {
    // The card reads `${blurbKey}Detail`, so a grep for the key finds no user.
    for (const lang of ["en", "zh-CN"]) {
      for (const cfg of Object.values(CHANNEL_CONFIGS)) {
        if (!cfg.blurbKey) continue;
        expect(
          i18n.exists(`${cfg.blurbKey}Detail`, { lng: lang, ns: "settings", fallbackLng: false }),
        ).toBe(true);
      }
    }
  });

  it("asks first for an account of a kind that takes no agent too, with what it costs", async () => {
    const fetchMock = stubFetch();
    renderCard(
      <ChannelConnectCard
        name="Telegram bot"
        config={CHANNEL_CONFIGS.email}
        slot={{ ...connected("inbox", "agent@rome.computer"), link: null }}
        role="primary"
        onRefresh={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    const dialog = screen.getByRole("dialog");
    // It names no chats lost: the account is not one an agent is linked to.
    expect(within(dialog).getByText(/Rome can no longer use this account/)).toBeTruthy();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(true),
    );
  });

  it("shows no guardian note for email when connected", () => {
    stubFetch();
    renderCard(
      <ChannelConnectCard
        name="Telegram bot"
        config={CHANNEL_CONFIGS.email}
        slot={{ ...connected("inbox", "agent@rome.computer"), link: null }}
        role="primary"
        onRefresh={() => {}}
      />,
    );
    expect(screen.getByText("agent@rome.computer")).toBeTruthy();
    expect(screen.queryByText(/linked as guardian/i)).toBeNull();
  });

  it("falls back to the telegram-user name when connected without a folded identity", () => {
    stubFetch();
    renderCard(
      <ChannelConnectCard
        name="Telegram bot"
        config={CHANNEL_CONFIGS.telegram_user}
        slot={{ ...connected("session", null), link: "delegate" }}
        role="secondary"
        onRefresh={() => {}}
      />,
    );
    expect(screen.getByText("Telegram user")).toBeTruthy();
  });

  it("uses the unnamed disconnect confirm title when a slot falls back to an app name", () => {
    stubFetch();
    renderCard(
      <ChannelConnectCard
        name="Telegram bot"
        config={CHANNEL_CONFIGS.discord_app}
        slot={{
          ...connected("bot", null),
          state: "broken",
          status: { state: "broken" as const, reason: "access-refused" as const },
          link: "own_account",
        }}
        role="primary"
        onRefresh={() => {}}
      />,
    );

    expect(screen.getByText("Rome")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Disconnect this account?")).toBeTruthy();
    expect(within(dialog).queryByText("Disconnect Rome?")).toBeNull();
  });
});

// ── Registered custom components ─────────────────────────────────────────────

describe("ChannelConnectCard — custom components", () => {
  it("shows Feishu's QR code in the connect dialog", async () => {
    stubFetch((url) =>
      url === "/api/setups/feishu-cid"
        ? new Response(
            JSON.stringify({
              state: {
                status: "presenting",
                view: {
                  title: "Scan to authorize",
                  links: [{ label: "Feishu QR", url: "data:image/png;base64,QQ==" }],
                },
              },
            }),
            { status: 200 },
          )
        : null,
    );
    renderCard(
      <ChannelConnectCard
        name="Telegram bot"
        config={CHANNEL_CONFIGS.feishu}
        slot={{ ...unconnected("app"), activeSetupCid: "feishu-cid" }}
        role="primary"
        onRefresh={() => {}}
      />,
    );
    const dialog = await screen.findByRole("dialog");
    const img = within(dialog).getByAltText("Scan to authorize") as HTMLImageElement;
    expect(img.src).toBe("data:image/png;base64,QQ==");
  });

  it("localizes Feishu's QR dialog in zh-CN", async () => {
    await i18n.changeLanguage("zh-CN");
    const expiresAt = "2026-11-27T18:00:00.000Z";
    stubFetch((url) =>
      url === "/api/setups/feishu-cid"
        ? new Response(
            JSON.stringify({
              state: {
                status: "presenting",
                view: {
                  id: "feishu.qr",
                  params: { expiresAt },
                  title: "Scan to create the agent app",
                  body: [
                    {
                      id: "scan",
                      text: "Scan this QR code in the Feishu/Lark mobile app to create Rome's agent app in your tenant.",
                    },
                    { id: "expires", text: `The QR code expires at ${expiresAt}.` },
                  ],
                  links: [
                    {
                      id: "openCreatePage",
                      label: "Open the app-creation page",
                      url: "https://accounts.feishu.cn/qr/1",
                    },
                    { id: "qrCode", label: "QR code", url: "data:image/png;base64,QQ==" },
                  ],
                },
              },
            }),
            { status: 200 },
          )
        : null,
    );
    renderCard(
      <ChannelConnectCard
        name="Telegram bot"
        config={CHANNEL_CONFIGS.feishu}
        slot={{ ...unconnected("app"), activeSetupCid: "feishu-cid" }}
        role="primary"
        onRefresh={() => {}}
      />,
    );

    const dialog = await screen.findByRole("dialog");
    const img = within(dialog).getByAltText("用飞书或 Lark 扫码") as HTMLImageElement;
    expect(img.src).toBe("data:image/png;base64,QQ==");
    expect(within(dialog).getByRole("link", { name: "打开应用创建页面" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "取消" })).toBeTruthy();
  });

  it("returns to the initial Connect state when a setup is cancelled", async () => {
    stubFetch((url) => {
      if (url === "/api/setups/feishu-cid") {
        return new Response(
          JSON.stringify({
            state: {
              status: "presenting",
              view: {
                title: "Scan to authorize",
                links: [{ label: "Feishu QR", url: "data:image/png;base64,QQ==" }],
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url === "/api/setups/feishu-cid/cancel") {
        return new Response(JSON.stringify({ state: { status: "cancelled" } }), { status: 200 });
      }
      return null;
    });
    renderCard(
      <ChannelConnectCard
        name="Telegram bot"
        config={CHANNEL_CONFIGS.feishu}
        slot={{ ...unconnected("app"), activeSetupCid: "feishu-cid" }}
        role="primary"
        onRefresh={() => {}}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("button", { name: "Connect Telegram bot" })).toBeTruthy();
    expect(screen.queryByTestId("setup-cancelled")).toBeNull();
  });

  it("returns to Reconnect when cancelling a broken connection's reconnect setup", async () => {
    stubFetch((url) => {
      if (url === "/api/connections/conn-1/start") {
        return new Response(
          JSON.stringify({
            cid: "reconnect-cid",
            reattached: false,
            state: {
              status: "presenting",
              view: { title: "Reconnecting…" },
            },
          }),
          { status: 200 },
        );
      }
      if (url === "/api/setups/reconnect-cid/cancel") {
        return new Response(JSON.stringify({ state: { status: "cancelled" } }), { status: 200 });
      }
      return null;
    });
    renderCard(
      <ChannelConnectCard
        name="Telegram bot"
        config={CHANNEL_CONFIGS.feishu}
        slot={{
          ...connected("app", "Rome Bot"),
          state: "broken",
          status: { state: "broken" as const, reason: "access-refused" as const },
        }}
        role="primary"
        onRefresh={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Reconnect Telegram bot" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("button", { name: "Reconnect Telegram bot" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
    expect(screen.queryByTestId("setup-cancelled")).toBeNull();
  });
});

describe("Link Discord: one click connects and opens Discord's page", () => {
  const INSTALL = "https://discord.com/oauth2/authorize?x=1";
  const ended = (status: "done" | "failed") =>
    new Response(
      JSON.stringify({
        cid: `cid-${status}`,
        reattached: false,
        state:
          status === "done"
            ? { status, grant: {} }
            : { status, reason: "Not linked to Rome Cloud." },
      }),
      { status: 200 },
    );
  /** Answers the setup start with each of `starts` in turn, and the install link with `link`. */
  function stubLink(starts: Array<"done" | "failed">, link: () => Response) {
    const queue = [...starts];
    return stubFetch((url) => {
      if (url.endsWith("/start")) return ended(queue.shift() ?? "done");
      if (url === "/api/connections/discord-app/install-link") return link();
      return null;
    });
  }
  const tabStub = () => ({ opener: {}, location: { href: "" }, close: rs.fn() });
  const card = (onRefresh = () => {}) =>
    renderCard(
      <ChannelConnectCard
        name="Telegram bot"
        config={CHANNEL_CONFIGS.discord_app}
        slot={unconnected("bot")}
        role="primary"
        onRefresh={onRefresh}
      />,
    );

  afterEach(() => {
    delete window.rome;
  });

  it("sends the tab opened in the click to Discord once connected", async () => {
    stubLink(["done"], () => Response.json({ url: INSTALL }));
    const tab = tabStub();
    const open = rs.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    card();
    fireEvent.click(screen.getByRole("button", { name: "Link Discord" }));
    expect(open).toHaveBeenCalledWith("", "_blank");
    await waitFor(() => expect(tab.location.href).toBe(INSTALL));
    expect(tab.opener).toBeNull();
  });

  it("hands Discord's page to the system browser in the Mac app, which gives no tab", async () => {
    window.rome = {};
    stubLink(["done"], () => Response.json({ url: INSTALL }));
    const open = rs.spyOn(window, "open").mockReturnValue(null);
    card();
    fireEvent.click(screen.getByRole("button", { name: "Link Discord" }));
    await waitFor(() => expect(open).toHaveBeenCalledWith(INSTALL));
    expect(open).not.toHaveBeenCalledWith("", "_blank");
  });

  it("closes the tab when connecting fails, and opens Discord when Link Discord is pressed again and works", async () => {
    stubLink(["failed", "done"], () => Response.json({ url: INSTALL }));
    const first = tabStub();
    const second = tabStub();
    rs.spyOn(window, "open")
      .mockReturnValueOnce(first as unknown as Window)
      .mockReturnValueOnce(second as unknown as Window);
    card();
    fireEvent.click(screen.getByRole("button", { name: "Link Discord" }));
    await waitFor(() => expect(first.close).toHaveBeenCalled());
    expect(await screen.findByText("Not linked to Rome Cloud.")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Link Discord" }));
    await waitFor(() => expect(second.location.href).toBe(INSTALL));
    // The retry that worked answers the failure.
    expect(screen.queryByText("Not linked to Rome Cloud.")).toBeNull();
  });

  it("says so when there is no link to open, and closes the tab", async () => {
    stubLink(["done"], () => new Response(null, { status: 502 }));
    const tab = tabStub();
    rs.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    card();
    fireEvent.click(screen.getByRole("button", { name: "Link Discord" }));
    expect(await screen.findByText("Couldn't open Discord. Try again.")).toBeTruthy();
    expect(tab.close).toHaveBeenCalled();
  });
});
