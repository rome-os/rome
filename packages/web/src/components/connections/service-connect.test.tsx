// @rstest-environment jsdom
//
// Connecting and reconnecting from a service's page, whichever way the service
// connects: a form or a QR code in a dialog, or a platform page in a new tab.
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import i18n from "@/i18n";
import {
  INSTALLATIONS_UNKNOWN_RETRY_WINDOW_MS,
  type ApiConnection,
  type ConnectHint,
} from "@/lib/connections-api";
import { kindsOf } from "@/test/kinds";
import { connectionOf, named, renderService } from "@/test/service-page";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(async () => {
  cleanup();
  rs.restoreAllMocks();
  rs.unstubAllGlobals();
  // Assigned directly rather than through `stubGlobal` so it cannot leak into a
  // later test as a phantom desktop shell.
  Reflect.deleteProperty(window, "rome");
  if (i18n.language !== "en") await i18n.changeLanguage("en");
});

/** Stand in for the desktop preload's bridge, which `isElectronShell` reads. */
function inDesktopShell(): void {
  window.rome = {};
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const state = (body: unknown) => json({ state: body });
const started = (cid: string, body: unknown) => json({ cid, reattached: false, state: body });
const isStart = (url: string) => url.endsWith("/start") || url.endsWith("/setup");

const ASKS_TOKEN = {
  status: "awaiting-input",
  step: 1,
  form: { fields: [{ name: "token", label: "Bot token", secret: true }] },
};
const redirect = (name: string) => ({
  status: "awaiting-redirect",
  url: `https://broker/authorize?state=${name}`,
});

/** Answers by URL: `answer` first, then a setup that asks for a bot token and
 *  is done once it has one. */
function stubFetch(
  answer: (url: string, init?: RequestInit) => Response | Promise<Response> | null = () => null,
) {
  return rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const custom = answer(url, init);
    if (custom) return custom;
    if (isStart(url)) return started("cid-1", ASKS_TOKEN);
    if (url.endsWith("/input"))
      return json({ accepted: true, state: { status: "done", grant: {} } });
    return json({});
  });
}

/** A setup parked at a platform's page. */
const parkedAt = (name: string) =>
  stubFetch((url) => (isStart(url) ? started("parked", redirect(name)) : state(redirect(name))));

function stubOpen(result: unknown = { opener: window }) {
  const open = rs.fn(() => result);
  rs.stubGlobal("open", open);
  return open;
}

const submitToken = async () => {
  fireEvent.change(await screen.findByLabelText("Bot token"), { target: { value: "t-123" } });
  fireEvent.click(
    within(screen.getByRole("dialog", { name: /onnect/ })).getByRole("button", { name: "Connect" }),
  );
};
const setupDialog = () => screen.findByRole("dialog", { name: /onnect/ });

const telegram = (overrides: Parameters<typeof connectionOf>[1] = {}) =>
  connectionOf("telegram", { display: named({ handle: "@rome_bot" }), ...overrides });
const unconnected = (kind: string, setup?: string) => connectionOf(kind, { state: null, setup });

describe("a service that asks for its key", () => {
  it("starts at the kind, sends the key, and reads the list again", async () => {
    const fetchMock = stubFetch();
    const onRefresh = rs.fn();
    renderService("telegram", [unconnected("telegram")], { onRefresh });

    fireEvent.click(screen.getByRole("button", { name: /^Connect Telegram/ }));
    await submitToken();

    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
    const posted = fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(posted.map(([url]) => url)).toEqual([
      "/api/connections/telegram/start",
      "/api/setups/cid-1/input",
    ]);
  });

  it("reconnects a broken account in place, and offers it again when it breaks again", async () => {
    const fetchMock = stubFetch();
    const broken = telegram({ state: "broken" });
    const { show } = renderService("telegram", [broken]);

    fireEvent.click(screen.getByRole("button", { name: /^Reconnect/ }));
    await submitToken();
    await waitFor(() => expect(screen.queryByLabelText("Bot token")).toBeNull());
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/connections/conn-1/start");

    show([telegram()]);
    expect(screen.queryByRole("button", { name: /^Reconnect/ })).toBeNull();
    show([broken]);
    expect(screen.getByRole("button", { name: /^Reconnect/ })).toBeTruthy();
  });

  it.each([
    ["names both", 200, "Connected to @new_bot instead. @rome_bot was not reconnected."],
    [
      "says so without names it cannot read",
      502,
      "Connected to another account instead. The one you chose was not reconnected.",
    ],
  ])("%s when Reconnect reaches another account", async (_what, status, words) => {
    const warned = rs.spyOn(toast, "warning");
    const connected = rs.spyOn(toast, "success");
    const broken = telegram({ state: "broken" });
    const added = telegram({ id: "conn-2", display: named({ handle: "@new_bot" }) });
    stubFetch((url) => {
      if (url === "/api/connections")
        return new Response(JSON.stringify({ kinds: kindsOf([broken, added]) }), { status });
      if (!url.endsWith("/input")) return null;
      const grant = { connectionId: "conn-2", insteadOf: "conn-1" };
      return json({ accepted: true, state: { status: "done", grant } });
    });
    const onRefresh = rs.fn();
    renderService("telegram", [broken], { onRefresh });

    fireEvent.click(screen.getByRole("button", { name: /^Reconnect/ }));
    await submitToken();

    await waitFor(() => expect(warned.mock.calls.map(([said]) => said)).toEqual([words]));
    expect(connected).not.toHaveBeenCalled();
    expect(onRefresh).toHaveBeenCalled();
  });

  it("takes the notice away once the account is reconnected", async () => {
    const dismissed = rs.spyOn(toast, "dismiss");
    const warned = rs.spyOn(toast, "warning");
    let grant: object = { connectionId: "conn-2", insteadOf: "conn-1" };
    const broken = telegram({ state: "broken" });
    stubFetch((url) => {
      if (url === "/api/connections") return json({ kinds: kindsOf([broken]) });
      if (!url.endsWith("/input")) return null;
      return json({ accepted: true, state: { status: "done", grant } });
    });
    renderService("telegram", [broken]);
    const reconnect = async () => {
      fireEvent.click(await screen.findByRole("button", { name: /^Reconnect/ }));
      await submitToken();
    };

    await reconnect();
    await waitFor(() => expect(warned).toHaveBeenCalled());
    expect(dismissed).not.toHaveBeenCalled();
    grant = { connectionId: "conn-1" };
    await reconnect();

    const notice = (warned.mock.calls[0]?.[1] as { id: string }).id;
    await waitFor(() => expect(dismissed).toHaveBeenCalledWith(notice));
  });

  it("returns to Reconnect when the guardian cancels", async () => {
    stubFetch((url) =>
      isStart(url)
        ? started("cid-r", { status: "presenting", view: { title: "Reconnecting…" } })
        : url.endsWith("/cancel")
          ? state({ status: "cancelled" })
          : null,
    );
    renderService("telegram", [telegram({ state: "broken" })]);
    fireEvent.click(screen.getByRole("button", { name: /^Reconnect/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("button", { name: /^Reconnect/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Disconnect/ })).toBeTruthy();
  });
});

describe("a setup still running from before", () => {
  it("shows by itself, also when a later refresh finds it", async () => {
    stubFetch((url) => (url === "/api/setups/live" ? state(ASKS_TOKEN) : null));
    const { show } = renderService("telegram", [unconnected("telegram")]);
    expect(screen.queryByLabelText("Bot token")).toBeNull();
    show([unconnected("telegram", "live")]);
    expect(await screen.findByLabelText("Bot token")).toBeTruthy();
  });

  it("offers no second start until its first read answers", async () => {
    stubFetch((url) => (url === "/api/setups/slow" ? new Promise(() => {}) : null));
    renderService("telegram", [unconnected("telegram", "slow")]);
    const connect = await screen.findByRole("button", { name: /^Connect Telegram/ });
    expect(connect.hasAttribute("disabled")).toBe(true);
  });

  it("does not take over the next Connect once the guardian cancelled it", async () => {
    const fetchMock = stubFetch((url) =>
      url === "/api/setups/live"
        ? state(ASKS_TOKEN)
        : url === "/api/setups/live/cancel"
          ? state({ status: "cancelled" })
          : null,
    );
    renderService("telegram", [unconnected("telegram", "live")]);
    fireEvent.click(within(await setupDialog()).getByRole("button", { name: "Cancel" }));

    // The list has not refreshed, so it still names the cancelled setup.
    fireEvent.click(await screen.findByRole("button", { name: /^Connect Telegram/ }));
    await submitToken();
    await waitFor(() =>
      expect(fetchMock.mock.calls.map(([url]) => url)).toContain("/api/setups/cid-1/input"),
    );
  });

  it("does not take over the next Connect when the list names it only after the cancel", async () => {
    const starts = ["cid-a", "cid-b"];
    const fetchMock = stubFetch((url) =>
      isStart(url)
        ? started(starts.shift()!, ASKS_TOKEN)
        : url.includes("cid-a")
          ? state({ status: "cancelled" })
          : url === "/api/setups/cid-b"
            ? state(ASKS_TOKEN)
            : null,
    );
    const { show } = renderService("telegram", [unconnected("telegram")]);
    fireEvent.click(screen.getByRole("button", { name: /^Connect Telegram/ }));
    fireEvent.click(within(await setupDialog()).getByRole("button", { name: "Cancel" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Connect Telegram/ }));
    await screen.findByLabelText("Bot token");

    show([unconnected("telegram", "cid-a")]);
    await submitToken();
    await waitFor(() =>
      expect(fetchMock.mock.calls.map(([url]) => url)).toContain("/api/setups/cid-b/input"),
    );
  });

  it("offers a platform page as a link and Cancel, never opening it unasked", async () => {
    const open = stubOpen();
    parkedAt("left");
    renderService("google", [unconnected("google", "parked")]);
    const link = await screen.findByRole("link", { name: "Continue in Gmail" });
    expect(link.getAttribute("href")).toBe("https://broker/authorize?state=left");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(open).not.toHaveBeenCalled();
  });
});

it("shows Feishu's QR code in the dialog, in the guardian's language", async () => {
  await i18n.changeLanguage("zh-CN");
  const view = {
    id: "feishu.qr",
    params: { expiresAt: "2026-11-27T18:00:00.000Z" },
    title: "Scan to create the agent app",
    body: [{ id: "scan", text: "Scan this QR code." }],
    links: [
      { id: "openCreatePage", label: "Open the page", url: "https://accounts.feishu.cn/qr/1" },
      { id: "qrCode", label: "QR code", url: "data:image/png;base64,QQ==" },
    ],
  };
  stubFetch((url) => (url === "/api/setups/feishu" ? state({ status: "presenting", view }) : null));
  renderService("feishu", [unconnected("feishu", "feishu")]);
  const code = (await screen.findByAltText("用飞书或 Lark 扫码")) as HTMLImageElement;
  expect(code.src).toBe("data:image/png;base64,QQ==");
  expect(screen.getByRole("link", { name: "打开应用创建页面" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "取消" })).toBeTruthy();
});

describe("a service the guardian signs in to", () => {
  const gmail = (setup?: string) =>
    connectionOf("google", {
      state: "broken",
      setup,
      grant: "user",
      display: named({ email: "ada@example.com" }, "user"),
    });
  const reconnect = () => screen.findByRole("button", { name: "Reconnect Gmail" });

  it("opens its page in a new tab, or the system browser in the desktop shell", async () => {
    const open = stubOpen();
    parkedAt("xyz");
    renderService("google", [unconnected("google")]);
    fireEvent.click(screen.getByRole("button", { name: "Connect Gmail" }));
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith("https://broker/authorize?state=xyz", "_blank"),
    );
    cleanup();

    // The Electron window has no platform authenticator, so a passkey second
    // factor cannot complete there.
    inDesktopShell();
    renderService("google", [unconnected("google")]);
    fireEvent.click(screen.getByRole("button", { name: "Connect Gmail" }));
    await waitFor(() => expect(open).toHaveBeenCalledWith("https://broker/authorize?state=xyz"));
  });

  it("replaces a running setup on Reconnect, and waits in its place", async () => {
    const open = stubOpen();
    const fetchMock = parkedAt("again");
    renderService("google", [gmail()]);
    fireEvent.click(await reconnect());
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      force: true,
      returnOrigin: window.location.origin,
    });
    expect(await screen.findByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reconnect Gmail" })).toBeNull();
  });

  it("offers as a link a setup found after the guardian's own finished", async () => {
    const open = stubOpen();
    stubFetch((url) =>
      isStart(url)
        ? started("mine", redirect("mine"))
        : state(url.endsWith("/mine") ? { status: "done", grant: {} } : redirect("other")),
    );
    const onRefresh = rs.fn();
    const { show } = renderService("google", [gmail()], { onRefresh });
    fireEvent.click(await reconnect());
    await waitFor(() => expect(onRefresh).toHaveBeenCalled(), { timeout: 4000 });
    show([gmail("other")]);
    expect(await screen.findByRole("link", { name: "Continue in Gmail" })).toBeTruthy();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("offers as a link a setup that replaced the guardian's own before it finished", async () => {
    const open = stubOpen();
    stubFetch((url) =>
      isStart(url)
        ? started("mine", redirect("mine"))
        : state(redirect(url.endsWith("/other") ? "other" : "mine")),
    );
    const { show } = renderService("google", [gmail()]);
    fireEvent.click(await reconnect());
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    show([gmail("other")]);
    const link = await screen.findByRole("link", { name: "Continue in Gmail" });
    expect(link.getAttribute("href")).toBe("https://broker/authorize?state=other");
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("cancels the new reconnect, not the finished one, on a second Reconnect", async () => {
    stubOpen();
    let starts = 0;
    let answerSecond: (() => void) | null = null;
    const fetchMock = stubFetch((url) => {
      if (isStart(url)) {
        starts += 1;
        const answer = started(`setup-${starts}`, redirect(String(starts)));
        return starts === 2
          ? new Promise((resolve) => (answerSecond = () => resolve(answer)))
          : answer;
      }
      if (url.endsWith("/cancel")) return state({ status: "cancelled" });
      return state(url.endsWith("/setup-1") ? { status: "done", grant: {} } : redirect("2"));
    });
    const onRefresh = rs.fn();
    renderService("google", [gmail()], { onRefresh });
    fireEvent.click(await reconnect());
    await waitFor(() => expect(onRefresh).toHaveBeenCalled(), { timeout: 4000 });

    fireEvent.click(await reconnect());
    // While the second start is in flight there is no Cancel aimed at the first.
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    await act(async () => answerSecond?.());
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    const cancelled = () =>
      fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.endsWith("/cancel"));
    await waitFor(() => expect(cancelled()).toEqual(["/api/setups/setup-2/cancel"]));
  });

  it("says why it cannot be connected here, and holds Connect", () => {
    const connect: ConnectHint = {
      url: null,
      available: false,
      unavailableReason: "Not configured on this host.",
    };
    renderService("google", [{ ...unconnected("google"), connect }]);
    const button = screen.getByRole("button", { name: "Connect Gmail" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByText("Not configured on this host.")).toBeTruthy();
    cleanup();

    // A broken account cannot reconnect here either, and can still disconnect.
    renderService("google", [{ ...gmail(), connect }]);
    expect(screen.getByText("Not configured on this host.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reconnect Gmail" })).toBeNull();
    expect(screen.getByRole("button", { name: "Disconnect Gmail" })).toBeTruthy();
  });
});

describe("Rome's GitHub App in the desktop shell", () => {
  const INSTALL = "https://github.com/apps/rome-os/installations/new";
  const app = (connected: boolean, installations: number | null, setup?: string): ApiConnection =>
    connectionOf("github_app", {
      state: connected ? "working" : null,
      grant: "user",
      setup,
      install: { url: INSTALL, installations },
    });
  /** The callback runs in the system browser, so this page hears the setup end. */
  const finishes = () =>
    stubFetch(() => state({ status: "done", grant: { connectionId: "conn-1" } }));
  /** The page, open while the setup it showed connects the account. */
  async function connects(installations: number | null) {
    const open = stubOpen();
    finishes();
    const onRefresh = rs.fn();
    const { show } = renderService("github_app", [app(false, null, "setup")], { onRefresh });
    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
    show([app(true, installations)]);
    return { open, show };
  }
  const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 50))));

  it("goes on to GitHub's install page once the app connects and reaches nothing", async () => {
    inDesktopShell();
    const { open } = await connects(0);
    await waitFor(() => expect(open).toHaveBeenCalledWith(INSTALL));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("goes on when the count arrives later, but not after the quick reads of it end", async () => {
    inDesktopShell();
    const soon = await connects(null);
    expect(soon.open).not.toHaveBeenCalled();
    soon.show([app(true, 0)]);
    await waitFor(() => expect(soon.open).toHaveBeenCalledWith(INSTALL));
    cleanup();

    rs.useFakeTimers();
    try {
      const open = stubOpen();
      const { show } = renderService("github_app", [app(false, null, "setup")]);
      await act(async () => void (await rs.advanceTimersByTimeAsync(0)));
      show([app(true, null)]);
      await act(
        async () => void (await rs.advanceTimersByTimeAsync(INSTALLATIONS_UNKNOWN_RETRY_WINDOW_MS)),
      );
      show([app(true, 0)]);
      expect(open).not.toHaveBeenCalled();
    } finally {
      rs.useRealTimers();
    }
  });

  it("stays once the app is installed, also when it is uninstalled later", async () => {
    inDesktopShell();
    const { open, show } = await connects(1);
    show([app(true, 0)]);
    await settle();
    expect(open).not.toHaveBeenCalled();
  });

  it("goes on when the list has the account before the setup's last poll", async () => {
    inDesktopShell();
    const open = stubOpen();
    parkedAt("app");
    const { show } = renderService("github_app", [app(false, null)]);
    fireEvent.click(screen.getByRole("button", { name: /^Connect GitHub/ }));
    await waitFor(() => expect(open).toHaveBeenCalledWith("https://broker/authorize?state=app"));
    show([app(true, 0)]);
    await waitFor(() => expect(open).toHaveBeenCalledWith(INSTALL));
  });

  it("stays when another browser connected the account, or none did just now", async () => {
    inDesktopShell();
    const open = stubOpen();
    const { show } = renderService("github_app", [app(false, null)]);
    show([app(true, 0)]);
    await settle();
    cleanup();
    renderService("github_app", [app(true, 0)]);
    await settle();
    expect(open).not.toHaveBeenCalled();
  });

  it("leaves the step to the callback tab in a browser", async () => {
    const { open } = await connects(0);
    await settle();
    expect(open).not.toHaveBeenCalled();
  });
});

describe("Shopify", () => {
  const INSTALL = "https://admin.shopify.com/oauth/install?client_id=c72";
  const shopify = (state: "working" | "broken" | null) =>
    connectionOf("shopify", {
      state,
      grant: "store",
      display: named({ displayName: "Acme Goods" }, "store"),
      connect: { url: INSTALL, available: true, unavailableReason: null },
    });
  const ownApp = () => screen.queryByRole("button", { name: "Use your own Shopify app" });
  const ASKS_STORE = {
    status: "awaiting-input",
    step: 1,
    form: { fields: [{ name: "shop", label: "Store address", secret: false }] },
  };

  it("opens Shopify's install page, which has no setup to wait for", async () => {
    const open = stubOpen();
    stubFetch((url) =>
      isStart(url) ? json({ state: { status: "awaiting-redirect", url: INSTALL } }) : null,
    );
    renderService("shopify", [shopify(null)]);
    fireEvent.click(screen.getByRole("button", { name: "Connect Shopify" }));
    await waitFor(() => expect(open).toHaveBeenCalledWith(INSTALL, "_blank"));
    expect(await screen.findByRole("button", { name: "Connect Shopify" })).toBeTruthy();
    expect(screen.queryByLabelText("Store address")).toBeNull();
  });

  it("says before the first store and beside others that Shopify still reviews Rome OS", () => {
    renderService("shopify", [shopify(null)]);
    expect(screen.getByText(/only connect development stores/)).toBeTruthy();
    cleanup();
    renderService("shopify", [{ ...shopify("working"), severalAccounts: true }]);
    expect(screen.getByText(/only connect development stores/)).toBeTruthy();
  });

  it("offers the guardian's own app until the store works", () => {
    renderService("shopify", [shopify("working")]);
    expect(ownApp()).toBeNull();
    cleanup();
    renderService("shopify", [shopify("broken")]);
    expect(ownApp()).toBeTruthy();
  });

  it.each([
    ["a new store beside those that work", "working", "shopify"],
    ["the store whose access was refused", "broken", "conn-2"],
  ] as const)("connects %s with the guardian's own app", async (_what, second, id) => {
    const fetchMock = stubFetch((url) => (isStart(url) ? started("shop", ASKS_STORE) : null));
    const stores = [shopify("working"), { ...shopify(second), id: "conn-2" }];
    renderService(
      "shopify",
      stores.map((store) => ({ ...store, severalAccounts: true })),
    );
    fireEvent.click(ownApp()!);
    await waitFor(() =>
      expect(fetchMock.mock.calls[0]?.[0]).toBe(`/api/connections/${id}/grants/store/setup`),
    );
  });

  it.each([
    [null, "shopify"],
    ["broken", "conn-1"],
  ] as const)("asks for the store of the guardian's own app, then opens its page (%s)", async (was, id) => {
    const open = stubOpen();
    const fetchMock = stubFetch((url) =>
      url.endsWith("/input")
        ? json({ accepted: true, state: redirect("shop") })
        : isStart(url)
          ? started("shop", ASKS_STORE)
          : state(ASKS_STORE),
    );
    renderService("shopify", [shopify(was)]);
    fireEvent.click(ownApp()!);
    fireEvent.change(await screen.findByLabelText("Store address"), { target: { value: "acme" } });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`/api/connections/${id}/grants/store/setup`);
    fireEvent.click(within(await setupDialog()).getByRole("button", { name: "Connect" }));
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith("https://broker/authorize?state=shop", "_blank"),
    );
  });

  it("asks for the store once when the refreshed list has the setup too", async () => {
    stubOpen();
    stubFetch((url) => (isStart(url) ? started("shop", ASKS_STORE) : state(ASKS_STORE)));
    const { show } = renderService("shopify", [shopify(null)]);
    fireEvent.click(ownApp()!);
    await screen.findByLabelText("Store address");
    show([{ ...shopify(null), setups: { store: "shop" } }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getAllByLabelText("Store address")).toHaveLength(1);
  });

  it("leaves the dialog for the wait, with the page as a link when the browser blocks it", async () => {
    stubOpen(null);
    stubFetch((url) =>
      url.endsWith("/input")
        ? json({ accepted: true, state: redirect("shop") })
        : isStart(url)
          ? started("shop", ASKS_STORE)
          : state(redirect("shop")),
    );
    renderService("shopify", [shopify(null)]);
    fireEvent.click(ownApp()!);
    fireEvent.change(await screen.findByLabelText("Store address"), { target: { value: "acme" } });
    fireEvent.click(within(await setupDialog()).getByRole("button", { name: "Connect" }));
    const link = await screen.findByRole("link", { name: "Continue in Shopify" });
    expect(link.getAttribute("href")).toBe("https://broker/authorize?state=shop");
    expect(screen.queryByLabelText("Store address")).toBeNull();
  });
});

describe("Discord: one click connects and opens Discord's page", () => {
  const PAGE = "https://discord.com/oauth2/authorize?x=1";
  const done = () => started("cid-done", { status: "done", grant: {} });
  const failed = () => started("cid-f", { status: "failed", reason: "Not linked to Rome Cloud." });
  /** Answers each start in turn, and the page that adds Rome with `page`. */
  function stubDiscord(starts: (() => Response)[], page = () => json({ url: PAGE })) {
    stubFetch((url) =>
      isStart(url) ? starts.shift()!() : url.endsWith("/discord-app/install-link") ? page() : null,
    );
  }
  const tabStub = () => ({ opener: {}, location: { href: "" }, close: rs.fn() });
  const press = async () =>
    fireEvent.click(await screen.findByRole("button", { name: "Connect Discord" }));
  const page = (onFlash = rs.fn()) => {
    renderService("discord_app", [unconnected("discord_app")], { onFlash });
    return onFlash;
  };

  it("sends the tab opened in the click to Discord once connected", async () => {
    stubDiscord([done]);
    const tab = tabStub();
    const open = stubOpen(tab);
    page();
    await press();
    expect(open).toHaveBeenCalledWith("", "_blank");
    await waitFor(() => expect(tab.location.href).toBe(PAGE));
    expect(tab.opener).toBeNull();
  });

  it("hands the page to the system browser in the Mac app, which gives no tab", async () => {
    inDesktopShell();
    stubDiscord([done]);
    const open = stubOpen(null);
    page();
    await press();
    await waitFor(() => expect(open).toHaveBeenCalledWith(PAGE));
    expect(open).not.toHaveBeenCalledWith("", "_blank");
  });

  it("closes the tab and says why when connecting fails, and works on the next press", async () => {
    stubDiscord([failed, done]);
    const tabs = [tabStub(), tabStub()];
    const queue = [...tabs];
    rs.stubGlobal("open", () => queue.shift());
    const onFlash = page();
    await press();
    await waitFor(() => expect(onFlash).toHaveBeenCalledWith("Not linked to Rome Cloud."));
    expect(tabs[0]!.close).toHaveBeenCalled();
    await press();
    await waitFor(() => expect(tabs[1]!.location.href).toBe(PAGE));
  });

  it("closes the tab and says so when there is no page to open", async () => {
    stubDiscord([done], () => new Response(null, { status: 502 }));
    const tab = tabStub();
    stubOpen(tab);
    const onFlash = page();
    await press();
    await waitFor(() => expect(onFlash).toHaveBeenCalledWith("Couldn't open Discord. Try again."));
    expect(tab.close).toHaveBeenCalled();
  });
});
