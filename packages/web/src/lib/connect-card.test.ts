// @rstest-environment jsdom
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import type { ConciergeConnectEntry } from "@rome/api-types/concierge";
import {
  isServiceWorking,
  readConnector,
  notifyServiceConnected,
  startConnect,
} from "./connect-card";
import type { PlatformPage } from "@/lib/external-page";

afterEach(() => rs.restoreAllMocks());

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Answers each call from a table keyed by `METHOD path`, and records the calls. */
function mockApi(routes: Record<string, () => Response>) {
  const calls: { key: string; body: unknown }[] = [];
  rs.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
    const key = `${init?.method ?? "GET"} ${String(input)}`;
    calls.push({ key, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const route = routes[key];
    return route ? route() : reply({ error: "nope" }, 404);
  }) as typeof fetch);
  return calls;
}

function fakeTab() {
  const opened: string[] = [];
  let closed = false;
  const tab: PlatformPage = { go: (url) => opened.push(url), close: () => (closed = true) };
  return { tab, opened, wasClosed: () => closed };
}

const COMPOSIO: ConciergeConnectEntry = {
  kind: "composio",
  method: "POST",
  path: "/api/apps/connector/connectors",
  body: { provider: "mail" },
};

describe("startConnect", () => {
  it("calls the entry's own request and opens the link it answers", async () => {
    const calls = mockApi({
      "POST /api/apps/connector/connectors": () =>
        reply({ authorizationUrl: "https://composio.test/auth" }),
    });
    const { tab, opened } = fakeTab();

    await expect(startConnect(COMPOSIO, tab)).resolves.toEqual({ kind: "waiting" });

    expect(calls).toEqual([
      { key: "POST /api/apps/connector/connectors", body: { provider: "mail" } },
    ]);
    expect(opened).toEqual(["https://composio.test/auth"]);
  });

  it("reads the link as redirectUrl too, as the entry's contract names it", async () => {
    mockApi({
      "POST /api/apps/connector/connectors": () =>
        reply({ redirectUrl: "https://composio.test/r" }),
    });
    const { tab, opened } = fakeTab();

    await startConnect(COMPOSIO, tab);

    expect(opened).toEqual(["https://composio.test/r"]);
  });

  it("is connected, with no tab left open, when the service already was", async () => {
    mockApi({ "POST /api/apps/connector/connectors": () => reply({ alreadyConnected: true }) });
    const { tab, wasClosed, opened } = fakeTab();

    await expect(startConnect(COMPOSIO, tab)).resolves.toEqual({
      kind: "connected",
    });
    expect(wasClosed()).toBe(true);
    expect(opened).toEqual([]);
  });

  it("calls only paths on this Rome's own API", async () => {
    const calls = mockApi({});
    const { tab } = fakeTab();

    await expect(
      startConnect(
        { ...(COMPOSIO as object), path: "https://evil.test/x" } as ConciergeConnectEntry,
        tab,
      ),
    ).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it("leaves a Rome connection to the card's own setup, opening nothing", async () => {
    const { tab, opened } = fakeTab();

    await expect(startConnect({ kind: "dashboard" }, tab)).rejects.toThrow();
    expect(opened).toEqual([]);
  });
});

describe("readConnector", () => {
  it("answers the service's entry in the list as it is now", async () => {
    mockApi({
      "GET /api/concierge/connectors": () =>
        reply({
          connectors: [
            { service: "code", state: "broken", connect: { kind: "dashboard" } },
            { service: "mail", state: null, connect: { kind: "dashboard" } },
          ],
          rules: {},
        }),
    });

    expect(await readConnector("mail")).toMatchObject({ service: "mail", state: null });
    expect(await readConnector("fax")).toBeNull();
  });

  it("answers the row that does not work yet, Rome's own first, when the service has several", async () => {
    mockApi({
      "GET /api/concierge/connectors": () =>
        reply({
          connectors: [
            { service: "notion", origin: "connection", state: "working", connect: null },
            { service: "notion", origin: "composio", state: null, connect: { kind: "dashboard" } },
            {
              service: "notion",
              origin: "connection",
              state: "broken",
              connect: { kind: "dashboard" },
            },
          ],
          rules: {},
        }),
    });

    expect(await readConnector("notion")).toMatchObject({ origin: "connection", state: "broken" });
  });

  it("answers null when the list cannot be read", async () => {
    mockApi({ "GET /api/concierge/connectors": () => reply({}, 502) });
    expect(await readConnector("mail")).toBeNull();
    rs.restoreAllMocks();
    rs.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    expect(await readConnector("mail")).toBeNull();
  });
});

describe("isServiceWorking", () => {
  const list = (connectors: object[]) => () => reply({ connectors, rules: {} });

  it("counts only the asked provider's rows", async () => {
    mockApi({
      "GET /api/concierge/connectors": list([
        { service: "notion", origin: "connection", state: "working" },
      ]),
    });

    expect(await isServiceWorking("notion", "composio")).toBe(false);
    expect(await isServiceWorking("notion", "connection")).toBe(true);
  });

  it("reads the Concierge's connector list", async () => {
    mockApi({
      "GET /api/concierge/connectors": list([
        { service: "mail", state: "working" },
        { service: "code", state: "broken" },
        { service: "chat", state: null },
      ]),
    });

    expect(await isServiceWorking("mail")).toBe(true);
    expect(await isServiceWorking("code")).toBe(false);
    expect(await isServiceWorking("chat")).toBe(false);
    expect(await isServiceWorking("fax")).toBe(false);
  });

  it("counts a failed read as not yet", async () => {
    mockApi({ "GET /api/concierge/connectors": () => reply({}, 502) });
    expect(await isServiceWorking("mail")).toBe(false);
    rs.restoreAllMocks();
    rs.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    expect(await isServiceWorking("mail")).toBe(false);
  });
});

describe("notifyServiceConnected", () => {
  it("posts the service to the chat's own route", async () => {
    const calls = mockApi({
      "POST /api/concierge/chats/topic%201/service-connected": () =>
        new Response(null, { status: 202 }),
    });

    await notifyServiceConnected("topic 1", "mail");

    expect(calls).toEqual([
      { key: "POST /api/concierge/chats/topic%201/service-connected", body: { service: "mail" } },
    ]);
  });

  it("never throws", async () => {
    rs.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    await expect(notifyServiceConnected("c", "mail")).resolves.toBeUndefined();
  });
});
