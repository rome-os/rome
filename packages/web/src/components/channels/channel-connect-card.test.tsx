// @rstest-environment jsdom
//
// The single generic channel card is driven by CHANNEL_CONFIGS. Every Talk
// channel connects through the generic setup surface
// (`/api/connections/:idOrKind/start` + `/api/setups/:cid/input`); the
// bespoke `/api/channels/*` connect/verify-status routes are gone. These tests
// cover the shared frame once (via Discord) plus the per-service config
// variations, the generic chat settings link, and Feishu's registered
// QR renderer.
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router-dom";
import i18n from "@/i18n";
import { CHANNEL_CONFIGS, ChannelConnectCard } from "@/components/channels/channel-connect-card";
import { SoleSlotScope } from "@/components/connection-slot-card";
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
    form: {
      instructions: "Paste the bot token from the Discord Developer Portal.",
      fields: [{ name: "token", label: "Discord bot token", secret: true }],
    },
  },
};

/** Route the fetch mock by URL: setup start/input, grant revoke, and the
 *  auxiliary endpoints DiscordChannelRouting hits on mount (all empty). */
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
  "discord",
  "feishu",
])("%s connection alone does not claim the guardian is paired", (service) => {
  stubFetch();
  const config = CHANNEL_CONFIGS[service];
  renderCard(
    <ChannelConnectCard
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
      config={CHANNEL_CONFIGS.discord}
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

  fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));

  await waitFor(() => expect(screen.getByLabelText("Discord bot token")).toBeTruthy());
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
        config={CHANNEL_CONFIGS.discord}
        slot={slot}
        role="primary"
        onRefresh={() => {}}
      />
    </MemoryRouter>
  );
  const { rerender } = render(card(degraded));

  fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
  const token = await screen.findByLabelText("Discord bot token");
  fireEvent.change(token, { target: { value: "new-token" } });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await waitFor(() => expect(screen.queryByLabelText("Discord bot token")).toBeNull());

  rerender(card(connected("bot", "@rome_helper")));
  rerender(card(degraded));

  expect(await screen.findByRole("button", { name: "Reconnect" })).toBeTruthy();
});

// ── Shared frame (via Discord) ──────────────────────────────────────────────

describe("ChannelConnectCard — shared frame", () => {
  it("renders the unconnected card with the connect action and no Disconnect", () => {
    stubFetch();
    renderCard(
      <ChannelConnectCard
        config={CHANNEL_CONFIGS.discord}
        slot={unconnected("bot")}
        role="primary"
        onRefresh={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
  });

  it("renders the connected card with @identity and Disconnect", () => {
    stubFetch();
    renderCard(
      <ChannelConnectCard
        config={CHANNEL_CONFIGS.discord}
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
        config={CHANNEL_CONFIGS.discord}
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
        config={CHANNEL_CONFIGS.discord}
        slot={unconnected("bot")}
        role="primary"
        onRefresh={onRefresh}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    // The generic start route was hit (never the bespoke /api/channels/connect).
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/connections/discord/start",
        expect.objectContaining({ method: "POST" }),
      ),
    );
    expect(fetchMock).not.toHaveBeenCalledWith("/api/channels/connect", expect.anything());

    const field = await screen.findByLabelText("Discord bot token");
    fireEvent.change(field, { target: { value: "bot-token-123" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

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
        config={CHANNEL_CONFIGS.discord}
        slot={{ ...unconnected("bot"), activeSetupCid: "live-cid" }}
        role="primary"
        onRefresh={() => {}}
      />,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/setups/live-cid"));
  });

  it("Disconnect asks first, then DELETEs the slot's grant and refreshes", async () => {
    const fetchMock = stubFetch();
    const onRefresh = rs.fn();
    renderCard(
      <ChannelConnectCard
        config={CHANNEL_CONFIGS.discord}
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
    expect(fetchMock).toHaveBeenCalledWith("/api/connections/conn-1/grants/bot", {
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
          config={cfg}
          slot={unconnected("bot")}
          role="primary"
          onRefresh={() => {}}
        />,
      );
      const label = cfg.connectLabelKey ? "Link Discord" : "Connect";
      expect(screen.getByRole("button", { name: label })).toBeTruthy();
      unmount();
    }
  });

  it("shows the blurb detail line instead of a raw i18n key", () => {
    stubFetch();
    renderCard(
      <ChannelConnectCard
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
  it("renders the Feishu QR image from the presenting payload's data-url link", async () => {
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
        config={CHANNEL_CONFIGS.feishu}
        slot={{ ...unconnected("app"), activeSetupCid: "feishu-cid" }}
        role="primary"
        onRefresh={() => {}}
      />,
    );
    const img = (await screen.findByAltText("Feishu QR")) as HTMLImageElement;
    expect(img.src).toBe("data:image/png;base64,QQ==");
  });

  it("localizes the Feishu QR alt text and links in zh-CN", async () => {
    await i18n.changeLanguage("zh-CN");
    const expiresAt = "2026-11-27T18:00:00.000Z";
    const expectedTime = new Intl.DateTimeFormat("zh-CN", { timeStyle: "short" }).format(
      new Date(expiresAt),
    );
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
        config={CHANNEL_CONFIGS.feishu}
        slot={{ ...unconnected("app"), activeSetupCid: "feishu-cid" }}
        role="primary"
        onRefresh={() => {}}
      />,
    );

    const img = (await screen.findByAltText("二维码")) as HTMLImageElement;
    expect(img.src).toBe("data:image/png;base64,QQ==");
    expect(screen.getByText("用飞书或 Lark 扫码")).toBeTruthy();
    expect(screen.getByText(/使用飞书或 Lark 手机客户端扫描此二维码/)).toBeTruthy();
    expect(screen.getByText(`二维码将于 ${expectedTime} 过期。`)).toBeTruthy();
    expect(screen.queryByText(new RegExp(expiresAt))).toBeNull();
    expect(screen.getByRole("link", { name: "打开应用创建页面" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "取消" })).toBeTruthy();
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
        config={CHANNEL_CONFIGS.feishu}
        slot={{ ...unconnected("app"), activeSetupCid: "feishu-cid" }}
        role="primary"
        onRefresh={() => {}}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("button", { name: "Connect" })).toBeTruthy();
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

    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("button", { name: "Reconnect" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
    expect(screen.queryByTestId("setup-cancelled")).toBeNull();
  });

  it("wraps active setup in a card container inside SoleSlotScope, without nesting in multi-slot cards", async () => {
    stubFetch();
    const { unmount } = renderCard(
      <SoleSlotScope>
        <ChannelConnectCard
          config={CHANNEL_CONFIGS.discord}
          slot={unconnected("bot")}
          role="primary"
          onRefresh={() => {}}
        />
      </SoleSlotScope>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    const soleInput = await screen.findByTestId("setup-input");
    expect(soleInput.parentElement?.className).toContain("rounded-12");
    expect(soleInput.parentElement?.className).toContain("border-border");
    expect(soleInput.parentElement?.className).toContain("bg-surface");
    unmount();

    renderCard(
      <ChannelConnectCard
        config={CHANNEL_CONFIGS.telegram}
        slot={unconnected("bot")}
        role="primary"
        onRefresh={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    const multiInput = await screen.findByTestId("setup-input");
    expect(multiInput.parentElement?.tagName).toBe("SECTION");
    expect(multiInput.parentElement?.className).toContain("border-dashed");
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

  it("closes the tab when connecting fails, and opens Discord after a Retry that works", async () => {
    stubLink(["failed", "done"], () => Response.json({ url: INSTALL }));
    const first = tabStub();
    const second = tabStub();
    rs.spyOn(window, "open")
      .mockReturnValueOnce(first as unknown as Window)
      .mockReturnValueOnce(second as unknown as Window);
    card();
    fireEvent.click(screen.getByRole("button", { name: "Link Discord" }));
    await waitFor(() => expect(first.close).toHaveBeenCalled());
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(second.location.href).toBe(INSTALL));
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
