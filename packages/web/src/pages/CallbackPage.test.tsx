// @rstest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import * as sonner from "sonner";
import i18n from "@/i18n";
import { rememberLoginReturn } from "@/lib/login-return";
import CallbackPage from "./CallbackPage";

// The /callback screen tries setup resume first (`POST /api/setups/return`,
// correlated by state)
// and falls back to the legacy `/oauth/redeem` — the sign-in mechanic that keeps
// that route shared. What it SHOWS on failure is also a contract: a broker that
// attaches a readable error_description gets relayed verbatim, while a bare RFC
// 6749 code (older broker, deploy skew) is translated instead of leaking
// "invalid_grant" as the only explanation.

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

/** Step the page's clock; the deadlines under test are its own timers. */
async function stepClock(ms: number) {
  await act(() => rs.advanceTimersByTimeAsync(ms));
}

/** A fetch that answers only when aborted, as a hung request would. */
function hangUntilAborted(init?: RequestInit) {
  return new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
  });
}

afterEach(() => {
  rs.useRealTimers();
  cleanup();
  rs.restoreAllMocks();
  rs.unstubAllGlobals();
});

function renderCallback(search: string) {
  return render(
    <MemoryRouter initialEntries={[`/callback${search}`]}>
      <CallbackPage />
    </MemoryRouter>,
  );
}

/** Surfaces wherever the callback navigated to, so a test can assert the
 *  landing path the guardian actually ends up on. */
function LocationProbe() {
  const location = useLocation();
  return <div data-testid="landed-on">{`${location.pathname}${location.search}`}</div>;
}

/** Render the callback inside a router that reports the post-navigation path. */
function renderCallbackAndTrackLanding(search: string) {
  return render(
    <MemoryRouter initialEntries={[`/callback${search}`]}>
      <Routes>
        <Route path="/callback" element={<CallbackPage />} />
        <Route path="*" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

/** Route the fetch mock by URL so the three calls (setup return, legacy redeem,
 *  identity probe) can be stubbed independently. */
function stubFetch(handlers: {
  setupReturn?: () => Response;
  redeem?: () => Response;
  identity?: () => Response;
}) {
  return rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : (input as Request).url;
    if (url.includes("/api/setups/return")) {
      return (
        handlers.setupReturn?.() ??
        new Response(JSON.stringify({ matched: false }), { status: 404 })
      );
    }
    if (url.includes("/api/oauth/redeem")) {
      return handlers.redeem?.() ?? new Response("{}", { status: 200 });
    }
    if (url.includes("/api/auth/me")) {
      // Default to a guardian. The probe only decides where a MATCHED setup
      // lands, and every test written before it existed assumed the dashboard's
      // own browser — an unspecified shape here would silently take that branch
      // for the wrong reason.
      return (
        handlers.identity?.() ?? new Response(JSON.stringify({ kind: "guardian" }), { status: 200 })
      );
    }
    return new Response("{}", { status: 200 });
  });
}

function stubRedeemFailure(error: string) {
  // The realistic sign-in scenario: the setup-return is a DEFINITIVE no-match
  // (404) — no setup owns this state — so the callback falls back to the legacy
  // redeem, which surfaces the broker error. (A 5xx on the return leg would be
  // ambiguous and route to integrations instead; see the routing suite.)
  return stubFetch({
    setupReturn: () => new Response(JSON.stringify({ matched: false }), { status: 404 }),
    // Signing in: this browser has no session yet.
    identity: () => new Response(JSON.stringify({ kind: "anonymous" }), { status: 200 }),
    redeem: () =>
      new Response(JSON.stringify({ error }), {
        status: 502,
        headers: { "Content-Type": "application/json" },
      }),
  });
}

describe("CallbackPage error display", () => {
  it("translates a bare invalid_grant from the redeem response", async () => {
    stubRedeemFailure("invalid_grant");
    renderCallback("?handoff=h-bare-code&state=s-bare-code");

    expect(await screen.findByText(/Rome Cloud rejected this sign-in link/i)).toBeTruthy();
    expect(screen.queryByText("invalid_grant")).toBeNull();
  });

  it("shows the broker's readable error_description verbatim", async () => {
    stubRedeemFailure(
      "This sign-in link expired before Rome could redeem it. Please try connecting again.",
    );
    renderCallback("?handoff=h-described&state=s-described");

    expect(await screen.findByText(/expired before Rome could redeem it/i)).toBeTruthy();
  });

  it("translates a bare invalid_grant arriving as a provider error param", async () => {
    const fetchSpy = rs.spyOn(globalThis, "fetch");
    renderCallback("?error=invalid_grant");

    expect(await screen.findByText(/Rome Cloud rejected this sign-in link/i)).toBeTruthy();
    // Only the session check, never a redeem: there was no state to redeem.
    expect(fetchSpy.mock.calls.every(([url]) => String(url).includes("/api/auth/me"))).toBe(true);
  });

  it("turns any other bare provider code into a sentence", async () => {
    renderCallback("?error=temporarily_unavailable");

    expect(await screen.findByText("Sign-in did not finish. Try again.")).toBeTruthy();
    expect(screen.queryByText("temporarily_unavailable")).toBeNull();
  });

  it("turns a provider code with digits into a sentence", async () => {
    renderCallback("?error=oauth2_error");

    expect(await screen.findByText("Sign-in did not finish. Try again.")).toBeTruthy();
    expect(screen.queryByText("oauth2_error")).toBeNull();
  });

  it("shows a description without spaces as sent", async () => {
    stubRedeemFailure("此登录链接已过期，请重新登录。");
    renderCallback("?handoff=h-zh&state=s-zh");

    expect(await screen.findByText("此登录链接已过期，请重新登录。")).toBeTruthy();
  });

  it("calls an unclaimed failure in a signed-in browser a connection, not a sign-in", async () => {
    stubFetch({
      setupReturn: () => new Response(JSON.stringify({ matched: false }), { status: 200 }),
      identity: () => new Response(JSON.stringify({ kind: "guardian" }), { status: 200 }),
    });
    renderCallback("?error=access_denied&state=s-direct");

    expect(await screen.findByRole("heading", { name: "Connection failed" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to Rome" }).getAttribute("href")).toBe("/");
    // The account advice is for a sign-in; a declined connect says so instead.
    expect(screen.getByText(/You declined access/i)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Return to sign-in" })).toBeNull();
  });

  it("still shows a known failure when the session check hangs", async () => {
    rs.useFakeTimers({ shouldAdvanceTime: true });
    rs.spyOn(globalThis, "fetch").mockImplementation((_input, init) => hangUntilAborted(init));
    renderCallback("?error=access_denied");

    await stepClock(2900);
    expect(screen.getByText(/You declined access/i)).toBeTruthy();
    await stepClock(200);
    // Can't tell counts as signed out, so the sign-in failure and its way back show.
    expect(await screen.findByText(/Access was denied/i)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Return to sign-in" })).toBeTruthy();
  });

  it("shows a provider failure when the setup lookup hangs", async () => {
    rs.useFakeTimers({ shouldAdvanceTime: true });
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/api/setups/return")) return new Promise<Response>(() => {});
      return new Response(JSON.stringify({ kind: "anonymous" }), { status: 200 });
    });
    renderCallback("?error=access_denied&state=s-hung-lookup");

    await stepClock(2900);
    expect(screen.getByText(/You declined access/i)).toBeTruthy();
    await stepClock(200);
    expect(await screen.findByText(/Access was denied/i)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Return to sign-in" })).toBeTruthy();
  });

  it("calls a visitor's unclaimed failure a sign-in, not a connection", async () => {
    stubFetch({
      setupReturn: () => new Response(JSON.stringify({ matched: false }), { status: 404 }),
      identity: () => new Response(JSON.stringify({ kind: "visitor" }), { status: 200 }),
    });
    renderCallback("?error=access_denied&state=s-visitor");

    expect(await screen.findByRole("heading", { name: "Sign-in failed" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Return to sign-in" })).toBeTruthy();
  });

  it("calls a signed-in callback with no handoff an unfinished connection", async () => {
    stubFetch({
      identity: () => new Response(JSON.stringify({ kind: "guardian" }), { status: 200 }),
    });
    renderCallback("?state=s-no-handoff");

    expect(await screen.findByRole("heading", { name: "Connection failed" })).toBeTruthy();
    expect(screen.getByText("The connection did not finish. Try again.")).toBeTruthy();
    expect(screen.queryByText(/Sign-in did not finish/i)).toBeNull();
  });

  it("keeps sign-in copy for an anonymous callback with no handoff", async () => {
    stubFetch({
      identity: () => new Response(JSON.stringify({ kind: "anonymous" }), { status: 200 }),
    });
    renderCallback("?state=s-no-handoff-anon");

    expect(await screen.findByRole("heading", { name: "Sign-in failed" })).toBeTruthy();
    expect(screen.queryByText("The connection did not finish. Try again.")).toBeNull();
  });

  it("translates a bare access_denied and offers the way back to sign-in", async () => {
    renderCallback("?error=access_denied");

    expect(await screen.findByText(/Access was denied/i)).toBeTruthy();
    expect(screen.queryByText("access_denied")).toBeNull();
    expect(screen.getByRole("link", { name: "Return to sign-in" }).getAttribute("href")).toBe(
      "/login",
    );
  });
});

describe("CallbackPage return-leg routing", () => {
  it("delivers the return leg to a suspended setup and does NOT hit the legacy redeem", async () => {
    const fetchMock = stubFetch({
      setupReturn: () =>
        new Response(
          JSON.stringify({
            matched: true,
            cid: "setup-1",
            accepted: true,
            state: { status: "presenting", view: { progress: true } },
          }),
          { status: 200 },
        ),
    });
    renderCallback("?handoff=h-setup&state=s-setup-live");

    await rs.waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/setups/return"))).toBe(
        true,
      ),
    );
    // A matched setup consumes the leg; the sign-in fallback is never reached.
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/oauth/redeem"))).toBe(
      false,
    );
  });

  it("returns the guardian to the connected service's own page, not the retired Integrations tab", async () => {
    stubFetch({
      setupReturn: () =>
        new Response(
          JSON.stringify({
            matched: true,
            cid: "setup-gh",
            connectionKind: "github",
            accepted: true,
            state: { status: "presenting", view: { progress: true } },
          }),
          { status: 200 },
        ),
    });
    renderCallbackAndTrackLanding("?handoff=h-gh&state=s-gh-live");

    // The connection detail page is the only surface that re-attaches to the
    // still-redeeming setup and settles it to connected.
    const landed = await screen.findByTestId("landed-on");
    expect(landed.textContent).toBe("/settings/connections/github");
  });

  it("tells the guardian a fix ended the connection when it reached another account", async () => {
    const toast = rs.spyOn(sonner, "toast").mockImplementation(() => "t");
    stubFetch({
      setupReturn: () =>
        new Response(
          JSON.stringify({
            matched: true,
            cid: "setup-gh",
            connectionKind: "github",
            accepted: true,
            state: { status: "done", grant: { connectionId: "conn-2", ended: "conn-1" } },
          }),
          { status: 200 },
        ),
    });
    renderCallbackAndTrackLanding("?handoff=h-gh&state=s-gh-ended");

    const landed = await screen.findByTestId("landed-on");
    expect(landed.textContent).toBe("/settings/connections/github");
    expect(toast).toHaveBeenCalledTimes(1);
    expect(String(toast.mock.calls[0]![0])).toContain("Rome ended the connection");
  });

  it("follows a setup still redeeming and tells the guardian once it ended the connection", async () => {
    const toast = rs.spyOn(sonner, "toast").mockImplementation(() => "t");
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/api/setups/return")) {
        return new Response(
          JSON.stringify({
            matched: true,
            cid: "setup-follow",
            connectionKind: "github",
            accepted: true,
            state: { status: "presenting", view: { progress: true } },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/setups/setup-follow")) {
        return new Response(
          JSON.stringify({
            state: { status: "done", grant: { connectionId: "conn-2", ended: "conn-1" } },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/auth/me")) {
        return new Response(JSON.stringify({ kind: "guardian" }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });
    renderCallbackAndTrackLanding("?handoff=h-gh&state=s-gh-follow");

    const landed = await screen.findByTestId("landed-on");
    expect(landed.textContent).toBe("/settings/connections/github");
    expect(toast).not.toHaveBeenCalled();
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(toast.mock.calls[0]![1]).toEqual({ id: "setup-ended:conn-1" });
  });

  it("tells the guardian when a connect through the redeem ended the connection", async () => {
    const toast = rs.spyOn(sonner, "toast").mockImplementation(() => "t");
    stubFetch({
      redeem: () =>
        new Response(
          JSON.stringify({ ok: true, nextPath: "/settings/connections/shopify", ended: true }),
          { status: 200 },
        ),
    });
    renderCallbackAndTrackLanding("?handoff=h-shop&state=s-shop");

    const landed = await screen.findByTestId("landed-on");
    expect(landed.textContent).toBe("/settings/connections/shopify");
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("lands on the connections list when the matched setup names no connection kind", async () => {
    stubFetch({
      setupReturn: () =>
        new Response(
          JSON.stringify({
            matched: true,
            cid: "setup-anon",
            accepted: true,
            state: { status: "presenting", view: { progress: true } },
          }),
          { status: 200 },
        ),
    });
    renderCallbackAndTrackLanding("?handoff=h-anon&state=s-anon-live");

    const landed = await screen.findByTestId("landed-on");
    expect(landed.textContent).toBe("/settings/connections");
  });

  it("falls back to the legacy redeem when no setup awaits the state (definitive 404)", async () => {
    const fetchMock = stubFetch({
      setupReturn: () => new Response(JSON.stringify({ matched: false }), { status: 404 }),
      redeem: () => new Response(JSON.stringify({ nextPath: "/" }), { status: 200 }),
    });
    renderCallback("?handoff=h-signin&state=s-signin");

    await rs.waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/oauth/redeem"))).toBe(
        true,
      ),
    );
  });

  it("lands a sign-in on the page the guardian was sent to /login from", async () => {
    rememberLoginReturn("/full/apps/ttt");
    stubFetch({
      redeem: () => new Response(JSON.stringify({ nextPath: "/" }), { status: 200 }),
    });
    renderCallbackAndTrackLanding("?handoff=h-return&state=s-return");

    const landed = await screen.findByTestId("landed-on");
    expect(landed.textContent).toBe("/full/apps/ttt");
    expect(window.localStorage.getItem("rome-login-return")).toBeNull();
  });

  it("keeps the server's own destination when it names one other than home", async () => {
    rememberLoginReturn("/full/apps/ttt");
    stubFetch({
      redeem: () => new Response(JSON.stringify({ nextPath: "/onboard" }), { status: 200 }),
    });
    renderCallbackAndTrackLanding("?handoff=h-onboard&state=s-onboard");

    const landed = await screen.findByTestId("landed-on");
    expect(landed.textContent).toBe("/onboard");
    window.localStorage.clear();
  });

  it("does not redeem a late return owned by a cancelled setup", async () => {
    const fetchMock = stubFetch({
      setupReturn: () =>
        new Response(
          JSON.stringify({
            matched: true,
            cid: "setup-cancelled",
            connectionKind: "github",
            accepted: false,
            state: { status: "cancelled" },
          }),
          { status: 409 },
        ),
    });
    renderCallback("?handoff=h-cancelled&state=s-cancelled");

    expect(await screen.findByText("Connection cancelled")).toBeTruthy();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/oauth/redeem"))).toBe(
      false,
    );
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/auth/me"))).toBe(false);
  });

  it("does NOT dead-end on redeem when the return leg fails ambiguously (5xx)", async () => {
    const fetchMock = stubFetch({
      setupReturn: () => new Response(JSON.stringify({ error: "boom" }), { status: 500 }),
      redeem: () => new Response(JSON.stringify({ nextPath: "/" }), { status: 200 }),
    });
    renderCallback("?handoff=h-amb&state=s-amb");

    await rs.waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/setups/return"))).toBe(
        true,
      ),
    );
    // Ambiguous → the setup may have connected server-side; route to integrations
    // rather than failing on the already-consumed handoff.
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/oauth/redeem"))).toBe(
      false,
    );
    expect(screen.queryByText("boom")).toBeNull();
  });

  it("shows a failed setup's reason without falling back to redeem", async () => {
    const fetchMock = stubFetch({
      setupReturn: () =>
        new Response(
          JSON.stringify({
            matched: true,
            cid: "setup-2",
            accepted: true,
            state: { status: "failed", reason: "Authorization was declined." },
          }),
          { status: 200 },
        ),
    });
    renderCallback("?handoff=h-failed&state=s-denied");

    expect(await screen.findByText(/Authorization was declined/i)).toBeTruthy();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/oauth/redeem"))).toBe(
      false,
    );
  });

  it("says any other provider code on a matched setup as a connection that did not finish", async () => {
    stubFetch({
      setupReturn: () =>
        new Response(
          JSON.stringify({
            matched: true,
            cid: "setup-4",
            accepted: true,
            state: { status: "failed", reason: "Authorization failed: server_error" },
          }),
          { status: 200 },
        ),
    });
    renderCallback("?error=server_error&state=s-provider");

    expect(await screen.findByText("The connection did not finish. Try again.")).toBeTruthy();
    expect(screen.queryByText(/server_error/)).toBeNull();
  });

  it("says a matched setup's bare failure code as a connection, not a sign-in", async () => {
    stubFetch({
      setupReturn: () =>
        new Response(
          JSON.stringify({
            matched: true,
            cid: "setup-5",
            accepted: true,
            state: { status: "failed", reason: "server_error" },
          }),
          { status: 200 },
        ),
    });
    renderCallback("?handoff=h-bare&state=s-bare");

    expect(await screen.findByText("The connection did not finish. Try again.")).toBeTruthy();
    expect(screen.queryByText("Sign-in did not finish. Try again.")).toBeNull();
  });

  it("says a declined consent on a matched setup in the reader's language", async () => {
    stubFetch({
      setupReturn: () =>
        new Response(
          JSON.stringify({
            matched: true,
            cid: "setup-3",
            accepted: true,
            state: { status: "failed", reason: "Authorization was declined." },
          }),
          { status: 200 },
        ),
      identity: () => new Response(null, { status: 401 }),
    });
    await i18n.changeLanguage("zh-CN");
    try {
      renderCallback("?error=access_denied&state=s-denied-zh");
      expect(await screen.findByText(/你拒绝了授权/)).toBeTruthy();
      expect(screen.queryByText(/有权限的账号/)).toBeNull();
      expect(screen.queryByText(/Authorization was declined/i)).toBeNull();
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("does not replay a failed return leg when the language changes", async () => {
    const fetchMock = stubRedeemFailure("invalid_grant");
    renderCallback("?handoff=h-lang&state=s-lang");
    expect(await screen.findByText(/Rome Cloud rejected this sign-in link/i)).toBeTruthy();
    const callsBefore = fetchMock.mock.calls.length;

    try {
      await act(() => i18n.changeLanguage("zh-CN"));
      expect(await screen.findByText(/Rome Cloud 拒绝了此登录链接/)).toBeTruthy();
      expect(fetchMock.mock.calls.length).toBe(callsBefore);
    } finally {
      await act(() => i18n.changeLanguage("en"));
    }
  });
});

// Where a MATCHED setup's return leg lands depends on whether the browser
// holding it has a dashboard session. The desktop shell hands provider sign-in
// to the SYSTEM browser, which has none: navigating there would put an
// AuthGate-protected route in front of a browser that can only answer it with
// /login — at the end of every successful connect.
describe("CallbackPage identity routing", () => {
  const matchedGithubSetup = () =>
    new Response(
      JSON.stringify({
        matched: true,
        cid: "setup-gh",
        connectionKind: "github",
        accepted: true,
        state: { status: "presenting", view: { progress: true } },
      }),
      { status: 200 },
    );

  const identity = (kind: string) => () => new Response(JSON.stringify({ kind }), { status: 200 });

  it("ends on the page when the browser has no session, claiming only delivery", async () => {
    stubFetch({ setupReturn: matchedGithubSetup, identity: identity("anonymous") });
    renderCallbackAndTrackLanding("?handoff=h-ext&state=s-ext");

    // A matched setup is typically still `presenting` while it redeems, and the
    // redeem or the grant can still fail — so this page must not claim the
    // connection exists. It cannot wait for `done` either: `/api/setups/:cid`
    // stays private, so an anonymous browser has nothing to poll.
    expect(await screen.findByText("Authorization received")).toBeTruthy();
    expect(screen.queryByText(/Connected/)).toBeNull();
    // Nowhere to send it — the page has to be the ending.
    expect(screen.queryByTestId("landed-on")).toBeNull();
  });

  it("waits for a slow session answer before leaving a matched setup", async () => {
    rs.useFakeTimers({ shouldAdvanceTime: true });
    let answer: (response: Response) => void = () => {};
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/api/setups/return")) return matchedGithubSetup();
      if (url.includes("/api/auth/me")) return new Promise<Response>((r) => (answer = r));
      return new Response("{}", { status: 200 });
    });
    renderCallbackAndTrackLanding("?handoff=h-slow&state=s-slow");

    // Past the failure view's 3 s limit the page still waits: nothing decided.
    await stepClock(4000);
    expect(screen.queryByText("Authorization received")).toBeNull();
    expect(screen.queryByTestId("landed-on")).toBeNull();
    // The answer, when it comes, decides: anonymous, so no dashboard.
    answer(new Response(JSON.stringify({ kind: "anonymous" }), { status: 200 }));
    expect(await screen.findByText("Authorization received")).toBeTruthy();
    expect(screen.queryByTestId("landed-on")).toBeNull();
  });

  const matchedFrom = (returnOrigin: string) => () =>
    new Response(
      JSON.stringify({
        matched: true,
        cid: "setup-gh",
        connectionKind: "github",
        returnOrigin,
        accepted: true,
        state: { status: "presenting", view: { progress: true } },
      }),
      { status: 200 },
    );

  it("brings a same-tab connect back to the connection's page on the origin it started from", async () => {
    // The connection page's own Connect navigated this tab away from
    // 127.0.0.1, so the return lands on the public origin with no session.
    stubFetch({
      setupReturn: matchedFrom("http://127.0.0.1:4141"),
      identity: identity("anonymous"),
    });
    const close = rs.spyOn(window, "close");
    const replace = rs.fn();
    rs.stubGlobal("location", { ...window.location, replace });
    renderCallbackAndTrackLanding("?handoff=h-same&state=s-same");

    await waitFor(() =>
      expect(replace).toHaveBeenCalledWith("http://127.0.0.1:4141/settings/connections/github"),
    );
    expect(screen.queryByText("Authorization received")).toBeNull();
    // Never closed: this may be the guardian's only Rome tab.
    expect(close).not.toHaveBeenCalled();
  });

  it("keeps the message when the connect started on this same origin", async () => {
    // The Mac app names no origin, and a start on this origin with no session
    // here has nowhere better to go.
    stubFetch({
      setupReturn: matchedFrom(window.location.origin),
      identity: identity("anonymous"),
    });
    const replace = rs.fn();
    rs.stubGlobal("location", { ...window.location, replace });
    renderCallbackAndTrackLanding("?handoff=h-here&state=s-here");

    expect(await screen.findByText("Authorization received")).toBeTruthy();
    expect(replace).not.toHaveBeenCalled();
  });

  it("still returns a guardian to the connection's own page", async () => {
    stubFetch({ setupReturn: matchedGithubSetup, identity: identity("guardian") });
    renderCallbackAndTrackLanding("?handoff=h-guard&state=s-guard");

    const landed = await screen.findByTestId("landed-on");
    expect(landed.textContent).toBe("/settings/connections/github");
  });

  it("treats a visitor as a dashboard session too", async () => {
    // The check reads `!== "anonymous"` rather than enumerating the kinds that
    // count: a visitor is as much a browser session as a guardian, and an
    // enumeration would strand them on the terminal page.
    stubFetch({ setupReturn: matchedGithubSetup, identity: identity("visitor") });
    renderCallbackAndTrackLanding("?handoff=h-vis&state=s-vis");

    const landed = await screen.findByTestId("landed-on");
    expect(landed.textContent).toBe("/settings/connections/github");
  });

  const failedGithubSetup = () =>
    new Response(
      JSON.stringify({
        matched: true,
        cid: "setup-gh",
        connectionKind: "github",
        accepted: true,
        state: { status: "failed", reason: "Authorization was declined." },
      }),
      { status: 200 },
    );

  it("tells a sessionless browser the CONNECTION failed, with no login link", async () => {
    stubFetch({ setupReturn: failedGithubSetup, identity: identity("anonymous") });
    renderCallbackAndTrackLanding("?handoff=h-denied&state=s-denied-ext");

    // The generic error view offers "Return to sign-in" — the wrong instruction
    // for someone who was connecting an account, in a browser that has no
    // session to return to.
    expect(await screen.findByText("Connection failed")).toBeTruthy();
    expect(screen.getByText(/Authorization was declined/i)).toBeTruthy();
    expect(screen.queryByText("Return to sign-in")).toBeNull();
    expect(screen.queryByTestId("landed-on")).toBeNull();
  });

  it("keeps a claimed connection failure when the session check hangs", async () => {
    rs.useFakeTimers({ shouldAdvanceTime: true });
    rs.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/api/setups/return")) return Promise.resolve(failedGithubSetup());
      return hangUntilAborted(init);
    });
    renderCallbackAndTrackLanding("?error=access_denied&state=s-claimed-hung");

    // The setup answered at once, so the provider-error fallback never fires;
    // past the session check's limit the page still says the connection failed.
    await stepClock(2900);
    expect(screen.queryByRole("heading", { name: "Connection failed" })).toBeNull();
    expect(screen.queryByText("Sign-in failed")).toBeNull();
    await stepClock(200);
    expect(await screen.findByRole("heading", { name: "Connection failed" })).toBeTruthy();
    expect(screen.queryByText("Sign-in failed")).toBeNull();
    expect(screen.queryByText("Return to sign-in")).toBeNull();
    expect(screen.queryByTestId("landed-on")).toBeNull();
  });

  it("tells a signed-in guardian the connection failed and leads back to it", async () => {
    stubFetch({ setupReturn: failedGithubSetup, identity: identity("guardian") });
    renderCallbackAndTrackLanding("?handoff=h-denied&state=s-denied-web");

    // The guardian is still signed in, so "Sign-in failed" and a link to
    // /login would both be wrong.
    expect(await screen.findByText(/Authorization was declined/i)).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Connection failed" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to the connection" })).toBeTruthy();
    expect(screen.queryByText("Return to sign-in")).toBeNull();
  });

  it("never probes identity on the sign-in leg", async () => {
    // Sign-in runs BEFORE its own cookie exists, so the probe would answer
    // "anonymous" for someone who is about to be signed in. It is also why this
    // check is a bare fetch rather than the auth gate's query: seeding that
    // cache here would bounce a successful sign-in straight back to /login.
    const fetchMock = stubFetch({
      setupReturn: () => new Response(JSON.stringify({ matched: false }), { status: 404 }),
      redeem: () => new Response(JSON.stringify({ nextPath: "/dashboard" }), { status: 200 }),
    });
    renderCallbackAndTrackLanding("?handoff=h-signin&state=s-signin-identity");

    const landed = await screen.findByTestId("landed-on");
    expect(landed.textContent).toBe("/dashboard");
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/auth/me"))).toBe(false);
  });
});

describe("CallbackPage after connecting Rome's GitHub App", () => {
  const INSTALL_URL = "https://github.com/apps/rome-os/installations/new";

  /** A github_app connect still redeeming at the return, done at the first
   *  poll, then the connections answering `counts` in turn (the last one
   *  repeats). A count of "fail" is a failed read of the connections. */
  function stubGithubAppConnect(
    counts: (number | null | "fail")[],
    setup: Record<string, unknown> = { status: "done", grant: { connectionId: "conn-app" } },
  ) {
    let reads = 0;
    return rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url.includes("/api/setups/return")) {
        return new Response(
          JSON.stringify({
            matched: true,
            cid: "setup-app",
            connectionKind: "github_app",
            accepted: true,
            state: { status: "presenting", view: { progress: true } },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/setups/setup-app")) {
        return new Response(JSON.stringify({ state: setup }), { status: 200 });
      }
      if (url.includes("/api/auth/me")) {
        return new Response(JSON.stringify({ kind: "guardian" }), { status: 200 });
      }
      if (url.includes("/api/connections")) {
        const count = counts[Math.min(reads, counts.length - 1)];
        reads += 1;
        if (count === "fail") return new Response("{}", { status: 500 });
        return new Response(
          JSON.stringify({
            connections: [
              {
                id: "conn-app",
                connectionKind: "github_app",
                state: "working",
                install: { url: INSTALL_URL, installations: count, accounts: null },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    });
  }

  it("goes on to GitHub's install page without showing the card when no installation is reached", async () => {
    const assign = rs.fn();
    rs.stubGlobal("location", { ...window.location, assign });
    const replaceState = rs.spyOn(window.history, "replaceState");
    // The count is unknown until the connection's token is in place.
    stubGithubAppConnect([null, 0]);
    renderCallbackAndTrackLanding("?handoff=h-app&state=s-app-none");

    await waitFor(() => expect(assign).toHaveBeenCalledWith(INSTALL_URL), { timeout: 3000 });
    expect(assign).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("landed-on")).toBeNull();
    // Back from GitHub lands on the connection's page, not this spent callback.
    expect(replaceState.mock.calls.at(-1)?.[2]).toBe("/settings/connections/github_app");
  });

  it("loads the card when Back restores this page from the back/forward cache", async () => {
    const assign = rs.fn();
    const reload = rs.fn();
    rs.stubGlobal("location", { ...window.location, assign, reload });
    stubGithubAppConnect([0]);
    renderCallbackAndTrackLanding("?handoff=h-app&state=s-app-back");

    await waitFor(() => expect(assign).toHaveBeenCalledWith(INSTALL_URL), { timeout: 3000 });
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    expect(reload).toHaveBeenCalled();
  });

  it("shows a redeem that fails while it waits, which the card could no longer show", async () => {
    const assign = rs.fn();
    rs.stubGlobal("location", { ...window.location, assign });
    stubGithubAppConnect([0], { status: "failed", reason: "GitHub refused the grant." });
    renderCallbackAndTrackLanding("?handoff=h-app&state=s-app-failed");

    expect(await screen.findByText("GitHub refused the grant.")).toBeTruthy();
    expect(screen.queryByTestId("landed-on")).toBeNull();
    expect(assign).not.toHaveBeenCalled();
  });

  it("lands on the card when the account already has the app installed", async () => {
    const assign = rs.fn();
    rs.stubGlobal("location", { ...window.location, assign });
    stubGithubAppConnect([2]);
    renderCallbackAndTrackLanding("?handoff=h-app&state=s-app-some");

    const landed = await screen.findByTestId("landed-on");
    expect(landed.textContent).toBe("/settings/connections/github_app");
    expect(assign).not.toHaveBeenCalled();
  });

  it("lands on the card when the connections cannot be read", async () => {
    const assign = rs.fn();
    rs.stubGlobal("location", { ...window.location, assign });
    stubGithubAppConnect(["fail"]);
    renderCallbackAndTrackLanding("?handoff=h-app&state=s-app-fail");

    const landed = await screen.findByTestId("landed-on");
    expect(landed.textContent).toBe("/settings/connections/github_app");
    expect(assign).not.toHaveBeenCalled();
  });
});
