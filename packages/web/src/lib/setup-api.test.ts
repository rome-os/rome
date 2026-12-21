// Node-env logic tests for the setup client fetchers. Fetch is
// stubbed; we pin the request shapes (routes, method, body) and the non-throwing
// result mapping (start error, 404 poll, 409 late input).

import { afterEach, describe, expect, it, rs } from "@rstest/core";
import {
  cancelSetup,
  readSetupState,
  getSetupState,
  isTerminalSetup,
  startSetup,
  submitSetupInput,
  type SetupState,
} from "@/lib/setup-api";

afterEach(() => rs.restoreAllMocks());

function stubFetch(handler: (url: string, init?: RequestInit) => Response) {
  return rs
    .spyOn(globalThis, "fetch")
    .mockImplementation((input: RequestInfo | URL, init?: RequestInit) =>
      Promise.resolve(handler(typeof input === "string" ? input : input.toString(), init)),
    );
}

describe("startSetup", () => {
  it("POSTs to the per-grant setup route and returns the start payload", async () => {
    const body = {
      cid: "c1",
      state: { status: "awaiting-input", form: { fields: [] }, step: 1 },
      reattached: false,
    };
    const fetchMock = stubFetch(() => new Response(JSON.stringify(body), { status: 200 }));
    const result = await startSetup("discord", "bot", { force: true });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/connections/discord/grants/bot/setup",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ force: true }) }),
    );
    expect(result).toEqual({ ok: true, start: body });
  });

  it("names the dashboard origin it starts from, for the OAuth return", async () => {
    rs.stubGlobal("location", { origin: "http://127.0.0.1:4141" });
    const fetchMock = stubFetch(
      () => new Response(JSON.stringify({ cid: "c1", state: {}, reattached: false })),
    );
    await startSetup("microsoft", "user");
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      force: false,
      returnOrigin: "http://127.0.0.1:4141",
    });
    rs.unstubAllGlobals();
  });

  it("returns a non-throwing error when the route 404s", async () => {
    stubFetch(
      () =>
        new Response(JSON.stringify({ error: "No setup for this grant." }), {
          status: 404,
        }),
    );
    const result = await startSetup("discord", "nope");
    expect(result).toEqual({ ok: false, error: "No setup for this grant." });
  });
});

describe("getSetupState", () => {
  it("returns the polled state", async () => {
    const state: SetupState = { status: "presenting", view: { title: "Working" } };
    stubFetch(() => new Response(JSON.stringify({ state }), { status: 200 }));
    expect(await getSetupState("c1")).toEqual(state);
  });

  it("returns null for an unknown setup", async () => {
    stubFetch(() => new Response("{}", { status: 404 }));
    expect(await getSetupState("gone")).toBeNull();
  });
});

describe("submitSetupInput", () => {
  it("POSTs answers and returns the outcome", async () => {
    const outcome = { accepted: true, state: { status: "done", grant: {} } };
    const fetchMock = stubFetch(() => new Response(JSON.stringify(outcome), { status: 200 }));
    const result = await submitSetupInput("c1", { token: "abc" }, 2);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/setups/c1/input",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ answers: { token: "abc" }, step: 2 }),
      }),
    );
    expect(result).toEqual({ ok: true, outcome });
  });

  it("reads a refused request other than a late answer as an error", async () => {
    stubFetch(
      () =>
        new Response(JSON.stringify({ error: "step must be a whole number." }), { status: 400 }),
    );
    const result = await submitSetupInput("c1", {}, 1);
    expect(result).toEqual({ ok: false, error: "step must be a whole number." });
  });

  it("surfaces a 409 late delivery as ok:true with accepted:false (caller re-polls)", async () => {
    const outcome = {
      accepted: false,
      reason: "Not awaiting input.",
      state: { status: "done", grant: {} },
    };
    stubFetch(() => new Response(JSON.stringify(outcome), { status: 409 }));
    const result = await submitSetupInput("c1", {}, 1);
    expect(result).toEqual({ ok: true, outcome });
  });

  it("treats a 404 as a hard error (setup gone)", async () => {
    stubFetch(() => new Response("{}", { status: 404 }));
    const result = await submitSetupInput("gone", {}, 1);
    expect(result.ok).toBe(false);
  });
});

describe("cancelSetup", () => {
  it("keeps the cancel POST alive and returns the terminal state", async () => {
    const fetchMock = stubFetch(
      () => new Response(JSON.stringify({ state: { status: "cancelled" } }), { status: 200 }),
    );
    expect(await cancelSetup("c1")).toEqual({ status: "cancelled" });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/setups/c1/cancel",
      expect.objectContaining({ method: "POST", keepalive: true }),
    );
  });
});

describe("readSetupState", () => {
  it("tells a setup the server has not from one it could not read", async () => {
    stubFetch(() => new Response("{}", { status: 404 }));
    expect(await readSetupState("gone")).toBeNull();
    stubFetch(() => new Response("{}", { status: 502 }));
    expect(await readSetupState("unknown")).toBeUndefined();
    stubFetch(() => new Response(JSON.stringify({ state: { status: "cancelled" } })));
    expect(await readSetupState("c1")).toEqual({ status: "cancelled" });
  });
});

describe("isTerminalSetup", () => {
  it.each([
    [{ status: "done", grant: {} }, true],
    [{ status: "failed", reason: "x" }, true],
    [{ status: "cancelled" }, true],
    [{ status: "awaiting-input", form: { fields: [] }, step: 1 }, false],
    [{ status: "presenting", view: {} }, false],
  ] as Array<[SetupState, boolean]>)("%o → %s", (state, expected) => {
    expect(isTerminalSetup(state)).toBe(expected);
  });
});
