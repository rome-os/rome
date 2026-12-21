// @rstest-environment jsdom
import { KIND_LABELS } from "@/test/kind-labels";
import { startPath } from "@/test/kinds";
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { toast } from "sonner";
import i18n from "@/i18n";
import { TileConnect } from "@/components/connections/tile-connect";
import type { SetupState } from "@/lib/setup-api";
import * as setupApi from "@/lib/setup-api" with { rstest: "importActual" };

// The setup a tile finds running when it mounts, read as the server polls
// it: none, unless a test names one.
const running = rs.hoisted(() => ({ cid: null as string | null }));
rs.mock("@/lib/setup-api", () => ({
  ...setupApi,
  readRunningSetup: async () => {
    const cid = running.cid;
    const state = cid ? await setupApi.getSetupState(cid) : null;
    return cid && state ? { cid, state } : null;
  },
}));
afterEach(() => {
  running.cid = null;
});

rs.mock("sonner", () => ({
  toast: Object.assign(rs.fn(), { success: rs.fn(), error: rs.fn() }),
}));

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

/** A setup server: each start begins `first`, an answer moves it to `next`,
 *  and the setup polls as `polled` once `connect()` is called. */
function fakeSetups(first: SetupState, next: SetupState = { status: "done", grant: {} }) {
  let current = first;
  const requests: string[] = [];
  rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    requests.push(`${init?.method ?? "GET"} ${url}`);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (url.endsWith("/start")) {
      current = first;
      return json({ cid: "cid-1", state: current, reattached: false });
    }
    if (url.endsWith("/input")) {
      current = next;
      return json({ accepted: true, state: current });
    }
    if (url.endsWith("/cancel")) {
      // A setup that already ended stays as it ended.
      if (current.status !== "done") current = { status: "cancelled" };
      return json({ state: current });
    }
    return json({ state: current });
  });
  return {
    requests,
    connect: () => {
      current = next;
    },
    cancel: () => {
      current = { status: "cancelled" };
    },
  };
}

function renderTile(kind: string, again = false) {
  const onRefresh = rs.fn();
  const onFlash = rs.fn();
  const { unmount } = render(
    <MemoryRouter>
      <TileConnect
        service={kind}
        name={KIND_LABELS[kind] ?? kind}
        start={startPath(kind)}
        again={again}
        onRefresh={onRefresh}
        onFlash={onFlash}
      />
    </MemoryRouter>,
  );
  return { onRefresh, onFlash, unmount };
}

let opened: string[];
beforeEach(() => {
  opened = [];
  rs.spyOn(window, "open").mockImplementation((url) => {
    opened.push(String(url));
    return {} as Window;
  });
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

const POLL = { timeout: 5000 };

describe("TileConnect", () => {
  it("opens the sign-in page in a new tab, waits on the tile, and says when it connected", async () => {
    const server = fakeSetups({ status: "awaiting-redirect", url: "https://broker/google" });
    const { onRefresh } = renderTile("google");

    fireEvent.click(screen.getByRole("button", { name: "Connect Gmail" }));

    await waitFor(() => expect(opened).toEqual(["https://broker/google"]));
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();

    server.connect();
    await waitFor(() => expect(onRefresh).toHaveBeenCalled(), POLL);
    expect(toast.success).toHaveBeenCalledWith("Connected to Gmail.", expect.anything());
  });

  it("still says it connected when a refresh moved the card before the setup answered", async () => {
    const server = fakeSetups({ status: "awaiting-redirect", url: "https://broker/google" });
    const { unmount } = renderTile("google");

    fireEvent.click(screen.getByRole("button", { name: "Connect Gmail" }));
    await waitFor(() => expect(opened).toEqual(["https://broker/google"]));
    unmount();
    server.connect();

    await waitFor(
      () => expect(toast.success).toHaveBeenCalledWith("Connected to Gmail.", expect.anything()),
      POLL,
    );
  });

  it("reconnects Discord's app without opening its add-to-server page again", async () => {
    const server = fakeSetups({
      status: "presenting",
      view: { title: "Connecting", progress: true },
    });
    const { onRefresh } = renderTile("discord_app", true);

    fireEvent.click(screen.getByRole("button", { name: /^Reconnect/ }));
    // Reconnect first learns no setup runs there, then starts over.
    await waitFor(() => expect(server.requests).toContain(`POST ${startPath("discord_app")}`));
    server.connect();

    await waitFor(() => expect(onRefresh).toHaveBeenCalled(), POLL);
    expect(opened).toEqual([]);
  });

  it("cancels a sign-in from the tile and offers Connect again", async () => {
    const server = fakeSetups({ status: "awaiting-redirect", url: "https://broker/google" });
    renderTile("google");

    fireEvent.click(screen.getByRole("button", { name: "Connect Gmail" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));

    await screen.findByRole("button", { name: "Connect Gmail" });
    expect(server.requests).toContain("POST /api/setups/cid-1/cancel");

    // The cancel's answer has landed: a next Connect starts afresh.
    await waitFor(() => expect(server.requests.at(-1)).toBe("POST /api/setups/cid-1/cancel"));
    fireEvent.click(screen.getByRole("button", { name: "Connect Gmail" }));
    await waitFor(() => expect(opened).toEqual(["https://broker/google", "https://broker/google"]));
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
  });

  it("says Continue for a sign-in the server has running, and opens it only on the click", async () => {
    running.cid = "cid-1";
    const server = fakeSetups({ status: "awaiting-redirect", url: "https://broker/google" });
    renderTile("google", true);

    const resume = await screen.findByRole("button", { name: "Continue in Gmail" });
    expect(opened).toEqual([]);
    fireEvent.click(resume);

    await waitFor(() => expect(opened).toEqual(["https://broker/google"]));
    // Continue reads that setup by its id, also on Reconnect, which otherwise
    // starts over: it starts nothing.
    expect(server.requests.filter((each) => each.startsWith("POST"))).toEqual([]);
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
  });

  it("waits on the tile after Continue until the setup's state lands, so a second click cannot start over", async () => {
    running.cid = "cid-1";
    let reads = 0;
    let answer: () => void = () => {};
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    const signIn = { state: { status: "awaiting-redirect", url: "https://broker/google" } };
    rs.spyOn(globalThis, "fetch").mockImplementation(async () => {
      reads += 1;
      if (reads === 1) return json(signIn);
      return new Promise<Response>((resolve) => {
        answer = () => resolve(json(signIn));
      });
    });
    renderTile("google", true);

    fireEvent.click(await screen.findByRole("button", { name: "Continue in Gmail" }));

    expect(screen.queryByRole("button", { name: /^Reconnect/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    await act(async () => {
      answer();
    });
    await waitFor(() => expect(opened).toEqual(["https://broker/google"]));
  });

  it("starts nothing when the setup behind Continue ended meanwhile", async () => {
    running.cid = "cid-1";
    const server = fakeSetups({ status: "awaiting-redirect", url: "https://broker/google" });
    renderTile("google");
    const resume = await screen.findByRole("button", { name: "Continue in Gmail" });

    // Cancelled in the tab that started it, before this tile read it again.
    server.cancel();
    fireEvent.click(resume);

    await screen.findByRole("button", { name: "Connect Gmail" });
    expect(opened).toEqual([]);
    expect(server.requests.filter((each) => each.startsWith("POST"))).toEqual([]);
  });

  it("refreshes the list, opening nothing, when a sign-in it shows connects elsewhere", async () => {
    running.cid = "cid-1";
    const server = fakeSetups({ status: "awaiting-redirect", url: "https://broker/google" });
    const onRefresh = rs.fn();
    const onConnected = rs.fn();
    render(
      <MemoryRouter>
        <TileConnect
          service="google"
          name="Gmail"
          start={startPath("google")}
          cancelOnLeave
          onConnected={onConnected}
          onRefresh={onRefresh}
          onFlash={rs.fn()}
        />
      </MemoryRouter>,
    );
    await screen.findByRole("button", { name: "Continue in Gmail" });

    server.connect();

    await waitFor(() => expect(onRefresh).toHaveBeenCalled(), POLL);
    // Opening the new account is for the guardian's own click.
    expect(onConnected).not.toHaveBeenCalled();
    expect(opened).toEqual([]);
  });

  it("continues, not replaces, a running setup when Reconnect is clicked before the read answers", async () => {
    running.cid = "cid-1";
    let lookup: () => void = () => {};
    const requests: string[] = [];
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    const signIn = { state: { status: "awaiting-redirect", url: "https://broker/google" } };
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      requests.push(`${init?.method ?? "GET"} ${String(input)}`);
      if (requests.length > 1) return json(signIn);
      return new Promise<Response>((resolve) => {
        lookup = () => resolve(json(signIn));
      });
    });
    renderTile("google", true);

    fireEvent.click(screen.getByRole("button", { name: /^Reconnect/ }));
    expect(screen.getByRole("status")).toBeTruthy();
    await act(async () => {
      lookup();
    });

    await waitFor(() => expect(opened).toEqual(["https://broker/google"]));
    expect(requests.filter((each) => each.startsWith("POST"))).toEqual([]);
  });

  it("starts nothing for a Reconnect still waiting on the read when the tile goes away", async () => {
    running.cid = "cid-gone";
    let lookup: () => void = () => {};
    const requests: string[] = [];
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      requests.push(`${init?.method ?? "GET"} ${String(input)}`);
      // The read finds that setup gone, so a Reconnect would start over.
      return new Promise<Response>((resolve) => {
        lookup = () => resolve(new Response("{}", { status: 404 }));
      });
    });
    const { unmount } = renderTile("google", true);

    fireEvent.click(screen.getByRole("button", { name: /^Reconnect/ }));
    unmount();
    await act(async () => {
      lookup();
    });

    expect(requests.filter((each) => each.startsWith("POST"))).toEqual([]);
  });

  it("starts over on a Reconnect after the setup it found was cancelled", async () => {
    running.cid = "cid-1";
    const server = fakeSetups({ status: "awaiting-redirect", url: "https://broker/google" });
    renderTile("google", true);
    await screen.findByRole("button", { name: "Continue in Gmail" });

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(server.requests).toContain("POST /api/setups/cid-1/cancel"));
    fireEvent.click(await screen.findByRole("button", { name: /^Reconnect/ }));

    await waitFor(() => expect(opened).toEqual(["https://broker/google"]));
    const calls = (globalThis.fetch as unknown as { mock: { calls: [string, RequestInit?][] } })
      .mock.calls;
    const start = calls.find(
      ([url, init]) => url === startPath("google") && init?.method === "POST",
    );
    expect(JSON.parse(String(start?.[1]?.body)).force).toBe(true);
  });

  it("puts Continue back to Connect once the setup it shows ends elsewhere", async () => {
    running.cid = "cid-1";
    const server = fakeSetups({ status: "awaiting-redirect", url: "https://broker/google" });
    const { onRefresh } = renderTile("google");
    await screen.findByRole("button", { name: "Continue in Gmail" });

    server.cancel();

    await screen.findByRole("button", { name: "Connect Gmail" }, POLL);
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it("cancels a sign-in it did not start, by its id, without opening it", async () => {
    running.cid = "cid-1";
    const server = fakeSetups({ status: "awaiting-redirect", url: "https://broker/google" });
    renderTile("google");
    await screen.findByRole("button", { name: "Continue in Gmail" });

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await screen.findByRole("button", { name: "Connect Gmail" });
    await waitFor(() => expect(server.requests).toContain("POST /api/setups/cid-1/cancel"));
    expect(opened).toEqual([]);
  });

  it("asks a form the server has running in its dialog once Continue is clicked", async () => {
    running.cid = "cid-1";
    fakeSetups({
      status: "awaiting-input",
      step: 1,
      form: { fields: [{ name: "token", label: "Bot token", secret: true }] },
    });
    renderTile("telegram");

    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Continue in Telegram bot" }));
    expect(await screen.findByLabelText("Bot token")).toBeTruthy();
  });

  it("keeps Connect after a cancel when the read of a running setup answers later", async () => {
    running.cid = "cid-old";
    let answerRead: () => void = () => {};
    const signIn = (url: string) => ({ status: "awaiting-redirect", url });
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
      if (url === "/api/setups/cid-old")
        return new Promise<Response>((resolve) => {
          answerRead = () => resolve(json({ state: signIn("https://broker/old") }));
        });
      if (url.endsWith("/start"))
        return json({ cid: "cid-1", state: signIn("https://broker/new"), reattached: false });
      if (url.endsWith("/cancel")) return json({ state: { status: "cancelled" } });
      return json({ state: signIn("https://broker/new") });
    });
    renderTile("google");

    fireEvent.click(screen.getByRole("button", { name: "Connect Gmail" }));
    await waitFor(() => expect(opened).toEqual(["https://broker/new"]));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await screen.findByRole("button", { name: "Connect Gmail" });
    await act(async () => {
      answerRead();
    });

    expect(screen.getByRole("button", { name: "Connect Gmail" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Continue in Gmail" })).toBeNull();
  });

  it("offers Connect again only once the cancel has reached the server", async () => {
    const starts: string[] = [];
    let cancelled: () => void = () => {};
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
      const signIn = { status: "awaiting-redirect", url: "https://broker/google" };
      if (url.endsWith("/cancel"))
        return new Promise<Response>((resolve) => {
          cancelled = () => resolve(json({ state: { status: "cancelled" } }));
        });
      if (url.endsWith("/start")) {
        starts.push(url);
        return json({ cid: "cid-1", state: signIn, reattached: false });
      }
      return json({ state: signIn });
    });
    renderTile("google");

    fireEvent.click(screen.getByRole("button", { name: "Connect Gmail" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));

    const connect = await screen.findByRole("button", { name: "Connect Gmail" });
    expect(connect.hasAttribute("disabled")).toBe(true);
    cancelled();
    await waitFor(() => expect(connect.hasAttribute("disabled")).toBe(false));
    expect(starts).toHaveLength(1);
  });

  it("puts the tile back to Connect when the server loses its setup", async () => {
    fakeSetups({
      status: "presenting",
      view: { title: "Scan with WhatsApp", qr: "data:image/png;base64,AA" },
    });
    renderTile("whatsapp");
    fireEvent.click(screen.getByRole("button", { name: "Connect WhatsApp" }));
    await screen.findByRole("dialog");

    rs.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 404 }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), POLL);
    expect(screen.getByRole("button", { name: "Connect WhatsApp" })).toBeTruthy();
  });

  it("offers the sign-in page as a link when the browser blocks the new tab", async () => {
    fakeSetups({ status: "awaiting-redirect", url: "https://broker/google" });
    rs.spyOn(window, "open").mockReturnValue(null);
    renderTile("google");

    fireEvent.click(screen.getByRole("button", { name: "Connect Gmail" }));

    const link = await screen.findByRole("link", { name: "Continue in Gmail" });
    expect(link.getAttribute("href")).toBe("https://broker/google");
  });

  it("asks for a bot token in a dialog, and closes it once connected", async () => {
    fakeSetups({
      status: "awaiting-input",
      step: 1,
      form: { fields: [{ name: "token", label: "Bot token", secret: true }] },
    });
    const { onRefresh } = renderTile("telegram");

    fireEvent.click(screen.getByRole("button", { name: "Connect Telegram bot" }));

    const dialog = await screen.findByRole("dialog", { name: "Connect Telegram bot" });
    expect(opened).toEqual([]);
    fireEvent.change(within(dialog).getByLabelText("Bot token"), {
      target: { value: "123:abc" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onRefresh).toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith("Connected to Telegram bot.", expect.anything());
  });

  it("shows the fields and links of a form, without its instructions", async () => {
    fakeSetups({
      status: "awaiting-input",
      step: 1,
      form: {
        instructions: "Create a Telegram bot with @BotFather, then paste its token below.",
        steps: [{ text: "Open Telegram and start a chat with @BotFather." }],
        links: [{ label: "Open @BotFather", url: "https://t.me/BotFather" }],
        fields: [
          { name: "token", label: "Bot token", description: "Looks like 123:abc", secret: true },
        ],
        note: "Keep the token secret.",
      },
    });
    renderTile("telegram");

    fireEvent.click(screen.getByRole("button", { name: "Connect Telegram bot" }));

    const dialog = await screen.findByRole("dialog", { name: "Connect Telegram bot" });
    expect(within(dialog).getByLabelText("Bot token")).toBeTruthy();
    expect(within(dialog).getByRole("link", { name: "Open @BotFather" })).toBeTruthy();
    for (const prose of [
      "Create a Telegram bot with @BotFather, then paste its token below.",
      "Open Telegram and start a chat with @BotFather.",
      "Looks like 123:abc",
      "Keep the token secret.",
    ]) {
      expect(within(dialog).queryByText(prose)).toBeNull();
    }
  });

  it("shows a form's steps when the fields cannot be filled without them", async () => {
    fakeSetups({
      status: "awaiting-input",
      step: 1,
      form: {
        steps: [
          {
            text: "Open the Manager and enable the Messaging API.",
            link: { label: "the Manager", url: "https://manager.line.biz/" },
          },
        ],
        stepsNeeded: true,
        fields: [{ name: "channelId", label: "Channel ID", secret: false }],
      },
    });
    renderTile("line");

    fireEvent.click(screen.getByRole("button", { name: "Connect LINE" }));

    const dialog = await screen.findByRole("dialog", { name: "Connect LINE" });
    const step = within(dialog).getByRole("listitem");
    expect(step.textContent).toBe("Open the Manager and enable the Messaging API.");
    expect(within(step).getByRole("link", { name: "the Manager" }).getAttribute("href")).toBe(
      "https://manager.line.biz/",
    );
  });

  it("shows a form's instructions when the answer depends on them", async () => {
    fakeSetups({
      status: "awaiting-input",
      step: 1,
      form: {
        instructions: "Telegram sent a login code by SMS. Enter it below.",
        instructionsNeeded: true,
        fields: [{ name: "code", label: "Login code", secret: false }],
      },
    });
    renderTile("telegram_user");

    fireEvent.click(screen.getByRole("button", { name: /^Connect / }));

    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText("Telegram sent a login code by SMS. Enter it below."),
    ).toBeTruthy();
  });

  it("shows a QR code with its one line, and cancels from the dialog", async () => {
    const server = fakeSetups({
      status: "presenting",
      view: {
        title: "Scan with WhatsApp",
        body: ["Open WhatsApp on your phone, then Linked devices."],
        qr: "data:image/png;base64,AAAA",
      },
    });
    renderTile("whatsapp");

    fireEvent.click(screen.getByRole("button", { name: "Connect WhatsApp" }));

    const dialog = await screen.findByRole("dialog", { name: "Connect WhatsApp" });
    expect(within(dialog).getByRole("img", { name: "Scan with WhatsApp" })).toBeTruthy();
    expect(
      within(dialog).queryByText("Open WhatsApp on your phone, then Linked devices."),
    ).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(server.requests).toContain("POST /api/setups/cid-1/cancel");
  });

  it("says connected when the QR was scanned just before Cancel", async () => {
    const server = fakeSetups({
      status: "presenting",
      view: { title: "Scan with WhatsApp", qr: "data:image/png;base64,AAAA" },
    });
    const { onRefresh } = renderTile("whatsapp");
    fireEvent.click(screen.getByRole("button", { name: "Connect WhatsApp" }));
    const dialog = await screen.findByRole("dialog", { name: "Connect WhatsApp" });

    // Scanned since the last poll: the cancel finds the setup connected.
    server.connect();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
    expect(server.requests).toContain("POST /api/setups/cid-1/cancel");
  });

  it("says so when it could not cancel a setup that is still live", async () => {
    const presenting: SetupState = {
      status: "presenting",
      view: { title: "Scan with WhatsApp", qr: "data:image/png;base64,AAAA" },
    };
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
      if (url.endsWith("/start")) {
        return json({ cid: "cid-3", state: presenting, reattached: false });
      }
      if (url.endsWith("/cancel")) return new Response("{}", { status: 502 });
      return json({ state: presenting });
    });
    const { onFlash } = renderTile("whatsapp");
    fireEvent.click(screen.getByRole("button", { name: "Connect WhatsApp" }));
    const dialog = await screen.findByRole("dialog");

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() =>
      expect(onFlash).toHaveBeenCalledWith("Couldn't cancel. It may still connect."),
    );
  });

  it("says so when neither the cancel nor the read-back gets an answer", async () => {
    const presenting: SetupState = {
      status: "presenting",
      view: { title: "Scan with WhatsApp", qr: "data:image/png;base64,AAAA" },
    };
    let down = false;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
      if (url.endsWith("/start")) {
        return json({ cid: "cid-4", state: presenting, reattached: false });
      }
      if (down) return new Response("{}", { status: 502 });
      return json({ state: presenting });
    });
    const { onFlash } = renderTile("whatsapp");
    fireEvent.click(screen.getByRole("button", { name: "Connect WhatsApp" }));
    const dialog = await screen.findByRole("dialog");

    down = true;
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() =>
      expect(onFlash).toHaveBeenCalledWith("Couldn't cancel. It may still connect."),
    );
  });

  it("asks Feishu's setup how to connect, with the answers it picked, and shows the QR code", async () => {
    const modeForm: SetupState = {
      status: "awaiting-input",
      step: 1,
      form: {
        id: "feishu.mode",
        fields: [
          {
            name: "mode",
            label: "Setup method",
            secret: false,
            options: ["agent-ready", "manual"],
            value: "agent-ready",
          },
          {
            name: "domain",
            label: "Domain",
            secret: false,
            options: ["feishu", "lark"],
            value: "feishu",
          },
        ],
      },
    };
    const qr: SetupState = {
      status: "presenting",
      view: {
        id: "feishu.qr",
        title: "Scan to create the agent app",
        links: [{ id: "qrCode", label: "QR code", url: "data:image/png;base64,AAAA" }],
      },
    };
    const answers: unknown[] = [];
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
      if (url.endsWith("/start")) return json({ cid: "cid-1", state: modeForm });
      if (url.endsWith("/input")) {
        answers.push(JSON.parse(String(init?.body)).answers);
        return json({ accepted: true, state: qr });
      }
      return json({ state: qr });
    });
    renderTile("feishu");

    fireEvent.click(screen.getByRole("button", { name: "Connect Feishu" }));

    const dialog = await screen.findByRole("dialog", { name: "Connect Feishu" });
    await within(dialog).findByText("Setup method");
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));

    expect(
      await within(dialog).findByRole("img", { name: "Scan with Feishu or Lark" }),
    ).toBeTruthy();
    expect(answers).toEqual([{ mode: "agent-ready", domain: "feishu" }]);
  });

  it("keeps Feishu's mode form with the error when its answer is refused", async () => {
    const modeForm: SetupState = {
      status: "awaiting-input",
      step: 1,
      form: {
        id: "feishu.mode",
        fields: [
          {
            name: "mode",
            label: "Setup method",
            secret: false,
            options: ["agent-ready", "manual"],
            value: "agent-ready",
          },
        ],
      },
    };
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      String(input).endsWith("/input")
        ? new Response("", { status: 404 })
        : new Response(JSON.stringify({ cid: "cid-1", state: modeForm }), { status: 200 }),
    );
    renderTile("feishu");

    fireEvent.click(screen.getByRole("button", { name: "Connect Feishu" }));

    const dialog = await screen.findByRole("dialog", { name: "Connect Feishu" });
    fireEvent.click(await within(dialog).findByRole("button", { name: "Connect" }));
    await within(dialog).findByText("This setup is no longer active.");
    expect(within(dialog).getByText("Setup method")).toBeTruthy();
  });

  it("keeps a refused answer in the dialog, and closing it still works once the setup is gone", async () => {
    fakeSetups({
      status: "awaiting-input",
      step: 1,
      form: { fields: [{ name: "token", label: "Bot token", secret: true }] },
    });
    const { onFlash } = renderTile("telegram");
    fireEvent.click(screen.getByRole("button", { name: "Connect Telegram bot" }));
    const dialog = await screen.findByRole("dialog", { name: "Connect Telegram bot" });
    rs.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 404 }));

    fireEvent.change(within(dialog).getByLabelText("Bot token"), { target: { value: "123:abc" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));

    await within(dialog).findByText("This setup is no longer active.");
    expect(onFlash).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("button", { name: "Connect Telegram bot" })).toBeTruthy();
  });

  it("drops an answer to a closed dialog, so it cannot end the next Connect", async () => {
    const form: SetupState = {
      status: "awaiting-input",
      step: 1,
      form: { fields: [{ name: "token", label: "Bot token", secret: true }] },
    };
    let answerOld: (response: Response) => void = () => {};
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
      if (url.endsWith("/start")) return json({ cid: "cid-1", state: form, reattached: false });
      if (url.endsWith("/input")) return new Promise<Response>((resolve) => (answerOld = resolve));
      return json({ state: { status: "cancelled" } });
    });
    renderTile("telegram");

    fireEvent.click(screen.getByRole("button", { name: "Connect Telegram bot" }));
    let dialog = await screen.findByRole("dialog", { name: "Connect Telegram bot" });
    fireEvent.change(within(dialog).getByLabelText("Bot token"), { target: { value: "123:abc" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "Connect Telegram bot" }));
    dialog = await screen.findByRole("dialog", { name: "Connect Telegram bot" });
    answerOld(new Response(JSON.stringify({ accepted: true, state: { status: "cancelled" } })));

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(within(screen.getByRole("dialog")).getByLabelText("Bot token")).toBeTruthy();
  });

  it("offers Cancel only once the setup has started, so no start lands after it", async () => {
    rs.spyOn(globalThis, "fetch").mockReturnValue(new Promise<Response>(() => {}));
    renderTile("google");

    fireEvent.click(screen.getByRole("button", { name: "Connect Gmail" }));

    await screen.findByRole("status");
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  it("opens a waiting view's platform page in a new tab, as Slack's approve screen", async () => {
    const server = fakeSetups({
      status: "presenting",
      view: {
        title: "Approve in Slack",
        progress: true,
        links: [{ label: "Open Slack", url: "https://slack.com/oauth/approve" }],
      },
    });
    const { onRefresh } = renderTile("slack_app");

    fireEvent.click(screen.getByRole("button", { name: "Connect Slack" }));

    await waitFor(() => expect(opened).toEqual(["https://slack.com/oauth/approve"]));
    expect(screen.queryByRole("dialog")).toBeNull();
    server.connect();
    await waitFor(() => expect(onRefresh).toHaveBeenCalled(), POLL);
  });

  it("shows a QR code beside a link in the dialog, and opens no tab", async () => {
    fakeSetups({
      status: "presenting",
      view: {
        title: "Scan with Feishu or Lark",
        progress: true,
        links: [
          { label: "Open the app-creation page", url: "https://open.feishu.cn/create" },
          { id: "qrCode", label: "QR code", url: "data:image/png;base64,AAAA" },
        ],
      },
    });
    renderTile("feishu");

    fireEvent.click(screen.getByRole("button", { name: "Connect Feishu" }));

    await screen.findByRole("dialog", { name: "Connect Feishu" });
    expect(opened).toEqual([]);
  });

  it("waits on the tile for a setup that needs nothing from the guardian", async () => {
    const server = fakeSetups({
      status: "presenting",
      view: { title: "Setting up email", progress: true },
    });
    const { onRefresh } = renderTile("email");

    fireEvent.click(screen.getByRole("button", { name: "Connect Email" }));

    await screen.findByRole("button", { name: "Cancel" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opened).toEqual([]);
    server.connect();
    await waitFor(() => expect(onRefresh).toHaveBeenCalled(), POLL);
  });

  it("says a start failed and offers Connect again when the request never reaches Rome", async () => {
    rs.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
    const { onFlash } = renderTile("composio:notion");

    fireEvent.click(screen.getByRole("button", { name: "Connect composio:notion" }));

    await waitFor(() => expect(onFlash).toHaveBeenCalledWith("Failed to start the setup."));
    expect(screen.getByRole("button", { name: "Connect composio:notion" })).toBeTruthy();
  });

  describe("a start with no setup behind it, as a Composio service's authorize page", () => {
    function handOff() {
      rs.spyOn(globalThis, "fetch").mockImplementation(
        async () =>
          new Response(
            JSON.stringify({
              connectionKind: "composio:notion",
              state: { status: "awaiting-redirect", url: "https://composio/notion" },
            }),
            { status: 200 },
          ),
      );
    }

    it("opens its page and offers Connect again", async () => {
      handOff();
      renderTile("composio:notion");

      fireEvent.click(screen.getByRole("button", { name: "Connect composio:notion" }));

      await waitFor(() => expect(opened).toEqual(["https://composio/notion"]));
      await screen.findByRole("button", { name: "Connect composio:notion" });
    });

    it("offers its page as a link the guardian can cancel when the browser blocks the tab", async () => {
      handOff();
      rs.spyOn(window, "open").mockReturnValue(null);
      renderTile("composio:notion");

      fireEvent.click(screen.getByRole("button", { name: "Connect composio:notion" }));

      const link = await screen.findByRole("link", { name: /^Continue in/ });
      expect(link.getAttribute("href")).toBe("https://composio/notion");
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.getByRole("button", { name: "Connect composio:notion" })).toBeTruthy();
    });
  });

  it("says why a setup failed and offers Connect again", async () => {
    fakeSetups({ status: "failed", reason: "Rome Cloud is unreachable." });
    const { onFlash } = renderTile("email");

    fireEvent.click(screen.getByRole("button", { name: "Connect Email" }));

    await waitFor(() => expect(onFlash).toHaveBeenCalledWith("Rome Cloud is unreachable."));
    expect(screen.getByRole("button", { name: "Connect Email" })).toBeTruthy();
  });

  describe("adding an account, which ends when the guardian leaves", () => {
    function renderAdd() {
      return render(
        <MemoryRouter>
          <TileConnect
            service="telegram"
            name="Telegram bot"
            start={startPath("telegram")}
            cancelOnLeave
            onRefresh={rs.fn()}
            onFlash={rs.fn()}
          />
        </MemoryRouter>,
      );
    }

    function fakeServer(startAnswer: Promise<Response>) {
      const cancelled: string[] = [];
      rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.endsWith("/start")) return startAnswer;
        if (url.endsWith("/cancel")) {
          cancelled.push(url);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ state: TOKEN_FORM }), { status: 200 });
      });
      return cancelled;
    }

    const TOKEN_FORM: SetupState = {
      status: "awaiting-input",
      step: 1,
      form: { fields: [{ name: "token", label: "Bot token", secret: true }] },
    };
    const started = () =>
      new Response(JSON.stringify({ cid: "cid-add", state: TOKEN_FORM }), { status: 200 });

    it("cancels the setup it started", async () => {
      const cancelled = fakeServer(Promise.resolve(started()));
      const { unmount } = renderAdd();
      fireEvent.click(screen.getByRole("button", { name: /Telegram bot/ }));
      await screen.findByRole("dialog");
      unmount();
      await waitFor(() => expect(cancelled).toEqual(["/api/setups/cid-add/cancel"]));
    });

    it("leaves running a setup it joined with Continue", async () => {
      running.cid = "cid-other";
      const cancelled = fakeServer(Promise.resolve(started()));
      const { unmount } = renderAdd();
      fireEvent.click(await screen.findByRole("button", { name: "Continue in Telegram bot" }));
      await screen.findByRole("dialog");
      unmount();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(cancelled).toEqual([]);
    });

    it("cancels a setup whose start answers after it left", async () => {
      let answer!: (response: Response) => void;
      const cancelled = fakeServer(new Promise((resolve) => (answer = resolve)));
      const { unmount } = renderAdd();
      fireEvent.click(screen.getByRole("button", { name: /Telegram bot/ }));
      unmount();
      answer(started());
      await waitFor(() => expect(cancelled).toEqual(["/api/setups/cid-add/cancel"]));
    });
  });
});
