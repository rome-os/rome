// @rstest-environment jsdom
//
// The useSetup polling runner drops local state on reset so the card can offer
// a fresh Connect, and a
// polled setup that has vanished (404) clears itself rather than sticking on a
// stale terminal view.

import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useSetup } from "@/components/setup/use-setup";
import type { SetupState } from "@/lib/setup-api";

const START = "/api/connections/feishu/start";
const PRESENTING: SetupState = { status: "presenting", view: { title: "x" } };

/** Starts the hook's setup, which the server answers as `cid` at `state`;
 *  every other request goes to `rest`. */
async function startAs(
  result: { current: ReturnType<typeof useSetup> },
  cid: string,
  state: SetupState,
  rest: (url: string) => Response,
) {
  const fetchMock = rs.spyOn(globalThis, "fetch");
  fetchMock.mockImplementation(async (input, init) =>
    String(input) === START && init?.method === "POST"
      ? Response.json({ cid, state, reattached: false })
      : rest(String(input)),
  );
  await act(async () => {
    result.current.start();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(result.current.cid).toBe(cid);
  return fetchMock;
}

afterEach(() => {
  rs.useRealTimers();
  rs.restoreAllMocks();
});

describe("useSetup stale-state handling", () => {
  it("reset() drops cid and state so a fresh Connect is possible", async () => {
    const { result } = renderHook(() => useSetup({ startAt: START }));
    await startAs(result, "cid-1", PRESENTING, () => Response.json({ state: PRESENTING }));
    expect(result.current.state?.status).toBe("presenting");

    act(() => result.current.reset());
    expect(result.current.cid).toBeNull();
    expect(result.current.state).toBeNull();
  });

  it("clears itself when the polled setup has vanished (404)", async () => {
    rs.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { result } = renderHook(() => useSetup({ startAt: START }));
    await startAs(result, "gone", PRESENTING, () => new Response("{}", { status: 404 }));
    // The next poll 404s → the hook resets so the card is not stuck.
    await act(() => rs.advanceTimersByTimeAsync(2000));
    expect(result.current.cid).toBeNull();
    expect(result.current.state).toBeNull();
  });

  it("keeps polling while parked at the broker hand-off", async () => {
    // The desktop shell hands the redirect to the SYSTEM browser and this window
    // stays put, so the return leg resumes the coroutine somewhere else
    // entirely. Asking again is the only way this card ever learns it connected
    // — without it the guardian stares at an unchanged card until the
    // connections page's own refresh interval comes round.
    rs.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let polls = 0;
    const onDone = rs.fn();
    const { result } = renderHook(() => useSetup({ startAt: START, onDone }));
    await startAs(
      result,
      "cid-parked",
      { status: "awaiting-redirect", url: "https://broker/authorize?state=xyz" },
      () => {
        polls += 1;
        return Response.json({ state: { status: "done" } });
      },
    );
    expect(result.current.state?.status).toBe("awaiting-redirect");
    // Reaching `done` with no further input IS the proof: before this polled
    // `awaiting-redirect`, the hook settled on the parked state and stopped
    // asking, so the second answer could never arrive.
    await act(() => rs.advanceTimersByTimeAsync(2000));
    expect(result.current.state?.status).toBe("done");
    expect(polls).toBeGreaterThan(0);
    expect(onDone).toHaveBeenCalled();
  });

  it("follows a form another tab answers, and leaves the same form as it is", async () => {
    rs.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const first = { status: "awaiting-input", form: { fields: [] }, step: 1 } as SetupState;
    let polled: SetupState = { ...first };
    const { result } = renderHook(() => useSetup({ startAt: START }));
    await startAs(result, "cid-1", first, () => Response.json({ state: polled }));
    const shown = result.current.state;

    await act(() => rs.advanceTimersByTimeAsync(2000));
    // The same form read again: what the guardian typed stays.
    expect(result.current.state).toBe(shown);

    polled = { status: "cancelled" };
    await act(() => rs.advanceTimersByTimeAsync(2000));
    expect(result.current.state?.status).toBe("cancelled");
  });

  it("keeps a form open through a read the server could not answer", async () => {
    rs.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const form = { status: "awaiting-input", form: { fields: [] }, step: 1 } as SetupState;
    const { result } = renderHook(() => useSetup({ startAt: START }));
    await startAs(result, "cid-1", form, () => new Response("{}", { status: 502 }));

    await act(() => rs.advanceTimersByTimeAsync(2000));

    expect(result.current.cid).toBe("cid-1");
    expect(result.current.state?.status).toBe("awaiting-input");
  });

  it("sends answers with the form they answer", async () => {
    const form = { status: "awaiting-input", form: { fields: [] }, step: 3 };
    const { result } = renderHook(() => useSetup({ startAt: START }));
    const fetchMock = await startAs(result, "cid-1", form as SetupState, () =>
      Response.json({ accepted: true, state: { status: "cancelled" } }),
    );

    act(() => result.current.submit({ token: "t" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/setups/cid-1/input",
        expect.objectContaining({ body: JSON.stringify({ answers: { token: "t" }, step: 3 }) }),
      ),
    );
  });

  it("cancels a new account's live setup when the card goes away", async () => {
    const started = JSON.stringify({
      cid: "cid-new",
      state: { status: "presenting", view: { title: "x" } },
    });
    const fetchMock = rs.spyOn(globalThis, "fetch");
    fetchMock.mockImplementation(async () => new Response(started, { status: 200 }));
    const { result, unmount } = renderHook(() => useSetup({ startAt: START, cancelOnLeave: true }));
    act(() => result.current.start());
    await waitFor(() => expect(result.current.cid).toBe("cid-new"));

    unmount();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/setups/cid-new/cancel",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("leaves an existing connection's setup running when the card goes away", async () => {
    const { result, unmount } = renderHook(() => useSetup({ startAt: START }));
    const fetchMock = await startAs(result, "cid-1", PRESENTING, () =>
      Response.json({ state: PRESENTING }),
    );

    unmount();

    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/cancel"))).toBe(false);
  });

  it("cancels a new account's setup that starts after the card went away", async () => {
    let answerStart: (response: Response) => void = () => {};
    const fetchMock = rs.spyOn(globalThis, "fetch");
    fetchMock.mockImplementation(async (input) => {
      if (String(input).endsWith("/cancel")) return new Response("{}", { status: 200 });
      return new Promise<Response>((resolve) => {
        answerStart = resolve;
      });
    });
    const { result, unmount } = renderHook(() => useSetup({ startAt: START, cancelOnLeave: true }));
    act(() => result.current.start());

    unmount();
    const state = { status: "presenting", view: { title: "x" } };
    answerStart(new Response(JSON.stringify({ cid: "cid-late", state }), { status: 200 }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/setups/cid-late/cancel",
        expect.objectContaining({ method: "POST" }),
      ),
    );
  });

  it("leaves running a new account's setup the server rejoined, when the card goes away", async () => {
    const started = JSON.stringify({
      cid: "cid-other",
      reattached: true,
      state: { status: "presenting", view: { title: "x" } },
    });
    const fetchMock = rs.spyOn(globalThis, "fetch");
    fetchMock.mockImplementation(async () => new Response(started, { status: 200 }));
    const { result, unmount } = renderHook(() => useSetup({ startAt: START, cancelOnLeave: true }));
    act(() => result.current.start());
    await waitFor(() => expect(result.current.cid).toBe("cid-other"));

    unmount();

    // Another page started it, and may still be finishing it.
    expect(fetchMock).not.toHaveBeenCalledWith(
      "/api/setups/cid-other/cancel",
      expect.objectContaining({ method: "POST" }),
    );
  });
});
