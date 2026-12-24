// @rstest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ListedSpace, SpaceListening, SpacesPage } from "@rome/api-types/spaces";
import { MemoryRouter } from "react-router-dom";
import { ConnectionsSection } from "@/components/ConnectionsSection";
import i18n from "@/i18n";
import SettingsDialog from "@/pages/SettingsDialog";
import { kindsOf } from "@/test/kinds";
import { connectionOf, named, renderService } from "@/test/service-page";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

let page: SpacesPage;
/** Refuses the next change of a space. */
let refuses: boolean;
let changes: SpaceListening[];

beforeEach(() => {
  page = { spaces: [], complete: true };
  refuses = false;
  changes = [];
  rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (String(input) !== "/api/spaces") return Response.json({ servers: [], workspaces: [] });
    if (init?.method !== "PATCH") return Response.json(page);
    if (refuses) return Response.json({ error: "no" }, { status: 503 });
    const change = JSON.parse(String(init.body)) as SpaceListening;
    changes.push(change);
    page = {
      ...page,
      spaces: page.spaces.map((space) =>
        space.id === change.id && space.account.id === change.account.id
          ? { ...space, listening: change.listening }
          : space,
      ),
    };
    return Response.json(change);
  });
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

const space = (account: string, id: string, name: string | null, listening = true) =>
  ({ account: { platform: "discord", id: account }, id, name, listening }) satisfies ListedSpace;

const discord = (id = "bot", overrides: Parameters<typeof connectionOf>[1] = {}) =>
  connectionOf("discord_app", {
    id,
    link: "own_account",
    agent: "main",
    account: { platform: "discord", id },
    display: named({ displayName: id }),
    ...overrides,
  });

const slack = (overrides: Parameters<typeof connectionOf>[1] = {}) =>
  connectionOf("slack_app", {
    link: "own_account",
    agent: "main",
    account: { platform: "slack", id: "T1" },
    ...overrides,
  });
const T1 = { account: { platform: "slack", id: "T1" }, id: "T1", name: "Acme", listening: true };

const repliesHere = () =>
  screen.findByRole<HTMLButtonElement>("switch", { name: "Rome replies here" });
const isOn = (toggle: HTMLElement) => toggle.getAttribute("aria-checked") === "true";
const rows = () =>
  screen.getAllByRole("button", { name: /(On|Off)$/ }).map((row) => row.textContent);

describe("an account that is one space", () => {
  it("has the switch in its card, which says what off means", async () => {
    page.spaces = [T1];
    renderService("slack_app", [slack()]);
    const toggle = await repliesHere();
    expect(isOn(toggle)).toBe(true);
    expect(screen.queryByText(/While off/)).toBeNull();

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(changes).toEqual([{ account: T1.account, id: "T1", listening: false }]),
    );
    expect(await screen.findByText(/While off, Rome does not record or answer/)).toBeTruthy();
    expect(isOn(toggle)).toBe(false);
  });

  it("goes back and says so when Rome refuses the change", async () => {
    page.spaces = [T1];
    refuses = true;
    renderService("slack_app", [slack()]);
    const toggle = await repliesHere();
    fireEvent.click(toggle);
    expect(await screen.findByText("Could not change it. Try again.")).toBeTruthy();
    expect(isOn(toggle)).toBe(true);
  });

  it("keeps the switch working while the sign-in is expired", async () => {
    page = { spaces: [T1], complete: true };
    renderService("slack_app", [slack({ state: "broken" })]);
    const toggle = await repliesHere();
    fireEvent.click(toggle);
    await waitFor(() => expect(changes).toHaveLength(1));
    expect(screen.getAllByText("Sign-in expired")).toHaveLength(1);
  });

  it("is found by the connection's id when no sign-in named the account", async () => {
    page.spaces = [{ ...T1, account: { platform: "slack", id: "conn-1" }, id: "conn-1" }];
    renderService("slack_app", [slack({ account: null })]);
    expect(isOn(await repliesHere())).toBe(true);
  });

  it("has no switch, and asks for none, for the guardian's own account", async () => {
    renderService("telegram_user", [connectionOf("telegram_user", { link: "delegate" })]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByRole("switch")).toBeNull();
    expect(globalThis.fetch).not.toHaveBeenCalledWith("/api/spaces", expect.anything());
  });
});

describe("Discord's places", () => {
  it("lists direct messages, then what is off, then the rest by name", async () => {
    page.spaces = [
      space("bot", "1", "Zebra"),
      space("bot", "2", "Apple"),
      space("bot", "3", "Moon", false),
      space("bot", "4", null, false),
      space("bot", "direct", "Direct messages"),
      space("other", "9", "Someone else's"),
    ];
    renderService("discord_app", [discord()]);
    await screen.findByText("Zebra");
    expect(rows()).toEqual([
      "Direct messagesOn",
      "Unknown nameOff",
      "MoonOff",
      "AppleOn",
      "ZebraOn",
    ]);
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("opens a place's page, whose change shows in the list", async () => {
    page.spaces = [space("bot", "1", "Zebra"), space("bot", "direct", "Direct messages")];
    const onClose = rs.fn();
    renderService("discord_app", [discord()], { onClose });
    fireEvent.click(await screen.findByRole("button", { name: /^Zebra/ }));
    expect(screen.getByRole("dialog", { name: "Zebra" })).toBeTruthy();
    const toggle = await repliesHere();
    fireEvent.click(toggle);
    await waitFor(() => expect(changes).toMatchObject([{ id: "1", listening: false }]));
    await waitFor(() => expect(isOn(toggle)).toBe(false));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("searches from nine places on", async () => {
    page.spaces = Array.from({ length: 9 }, (_, n) => space("bot", `${n}`, `Server ${n}`));
    renderService("discord_app", [discord()]);
    const search = await screen.findByRole("textbox", { name: "Search servers" });
    fireEvent.change(search, { target: { value: "ver 7" } });
    expect(rows()).toEqual(["Server 7On"]);
    fireEvent.change(search, { target: { value: "nowhere" } });
    expect(screen.getByRole("status").textContent).toBe("No results for “nowhere”.");
  });

  it.each([
    ["working", "Discord is not answering. Only places that are off are shown.", 1],
    ["broken", "Reconnect to list every place. Only places that are off are shown.", 0],
  ] as const)("says why it lists only what is off (%s)", async (state, words, adds) => {
    page = { spaces: [space("bot", "3", "Moon", false)], complete: false };
    renderService("discord_app", [discord("bot", { state })]);
    expect(await screen.findByText(words)).toBeTruthy();
    expect(rows()).toEqual(["MoonOff"]);
    expect(screen.queryAllByRole("button", { name: "Add to server" })).toHaveLength(adds);
  });

  it("stays on a place turned on while only what is off is listed", async () => {
    page = { spaces: [space("bot", "3", "Moon", false)], complete: false };
    renderService("discord_app", [discord()]);
    fireEvent.click(await screen.findByRole("button", { name: /^Moon/ }));
    const toggle = await repliesHere();
    page = { spaces: [], complete: false };
    fireEvent.click(toggle);
    const reads = () => rs.mocked(globalThis.fetch).mock.calls.length;
    await waitFor(() => expect(reads()).toBeGreaterThan(3));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByRole("dialog", { name: "Moon" })).toBeTruthy();
    expect(isOn(toggle)).toBe(true);
    expect(toggle.disabled).toBe(false);
  });

  it("says the list could not be read, and reads it again", async () => {
    rs.mocked(globalThis.fetch).mockImplementationOnce(
      async () => new Response(null, { status: 500 }),
    );
    page.spaces = [space("bot", "1", "Zebra")];
    renderService("discord_app", [discord()]);
    expect(await screen.findByText("Could not load where Rome replies.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Zebra")).toBeTruthy();
  });
});

describe("several accounts", () => {
  const servers = (account: string, names: string[], off: string[] = []) => [
    space(account, "direct", "Direct messages"),
    ...names.map((name) => space(account, `${account}-${name}`, name, !off.includes(name))),
  ];

  it("sums up each account in its row", async () => {
    page.spaces = [...servers("Acme", ["A", "B", "C"], ["A", "B"]), ...servers("Dev", ["D"])];
    renderService("discord_app", [discord("Acme"), discord("Dev")]);
    expect(await screen.findByText("3 servers, 2 off")).toBeTruthy();
    expect(screen.getByText("1 server")).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("finds servers with their account's name, and opens them", async () => {
    page.spaces = [
      ...servers("Acme", ["Ray's Lab", "B", "C", "D"], ["Ray's Lab"]),
      ...servers("Dev", ["Ray's Lab", "E", "F"]),
    ];
    renderService("discord_app", [discord("Acme"), discord("Dev")]);
    const search = await screen.findByRole("textbox", { name: "Search accounts and servers" });
    fireEvent.change(search, { target: { value: "ray" } });
    expect(rows()).toEqual(["Ray's LabAcmeOff", "Ray's LabDevOn"]);
    fireEvent.click(screen.getByRole("button", { name: /Dev/ }));
    const pane = screen.getByRole("dialog", { name: "Ray's Lab" });
    expect(isOn(within(pane).getByRole("switch", { name: "Rome replies here" }))).toBe(true);
  });

  it("clears the search with Escape before it leaves the page, and keeps it past a place", async () => {
    page.spaces = servers("Acme", ["Ray's Lab", "B", "C", "D", "E", "F", "G", "H"]);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={["/settings/connections"]}>
          <SettingsDialog onClose={rs.fn()}>
            <ConnectionsSection
              kinds={kindsOf([discord("Acme")])}
              connections={[discord("Acme")]}
              loading={false}
              error={null}
              onRefresh={async () => null}
              onFlash={() => {}}
            />
          </SettingsDialog>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open Discord" }));
    const search = await screen.findByRole<HTMLInputElement>("textbox", { name: "Search servers" });
    fireEvent.change(search, { target: { value: "ray" } });
    fireEvent.click(screen.getByRole("button", { name: /^Ray's Lab/ }));
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Ray's Lab" }), { key: "Escape" });
    const again = screen.getByRole<HTMLInputElement>("textbox", { name: "Search servers" });
    expect(again.value).toBe("ray");
    fireEvent.keyDown(again, { key: "Escape" });
    expect(again.value).toBe("");
    expect(screen.getByRole("dialog", { name: "Discord" })).toBeTruthy();
    fireEvent.keyDown(again, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Discord" })).toBeNull();
  });
});
