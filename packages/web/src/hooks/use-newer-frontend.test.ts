// @rstest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  NEWER_FRONTEND_CHECK_MS,
  NEWER_FRONTEND_MIN_GAP_MS,
  useNewerFrontend,
} from "./use-newer-frontend";

let served: string;
let fetch: ReturnType<typeof rs.fn>;

async function show() {
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    await rs.advanceTimersByTimeAsync(0);
  });
}

beforeEach(() => {
  rs.useFakeTimers();
  document.head.innerHTML = '<script src="/static/js/index.2b.js"></script>';
  served = '<script src="/static/js/index.2b.js"></script>';
  fetch = rs.fn(async () => new Response(served, { headers: { "content-type": "text/html" } }));
  rs.stubGlobal("fetch", fetch);
});

afterEach(() => {
  cleanup();
  document.head.innerHTML = "";
  rs.useRealTimers();
  rs.unstubAllGlobals();
});

describe("useNewerFrontend", () => {
  it("asks when the page comes back into sight, at most once a minute", async () => {
    const { result } = renderHook(() => useNewerFrontend());
    // The page just loaded what the server serves.
    await show();
    expect(fetch).not.toHaveBeenCalled();

    served = '<script src="/static/js/index.3c.js"></script>';
    rs.advanceTimersByTime(NEWER_FRONTEND_MIN_GAP_MS);
    await show();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.current).toBe("/static/js/index.3c.js");

    await show();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("asks every ten minutes while in sight", async () => {
    const { result } = renderHook(() => useNewerFrontend());
    served = '<script src="/static/js/index.3c.js"></script>';
    await act(async () => {
      await rs.advanceTimersByTimeAsync(NEWER_FRONTEND_CHECK_MS);
    });
    expect(result.current).toBe("/static/js/index.3c.js");
  });

  it("keeps what it knew when the server does not answer", async () => {
    const { result } = renderHook(() => useNewerFrontend());
    served = '<script src="/static/js/index.3c.js"></script>';
    rs.advanceTimersByTime(NEWER_FRONTEND_MIN_GAP_MS);
    await show();
    expect(result.current).toBe("/static/js/index.3c.js");

    fetch.mockImplementation(async () => new Response("", { status: 502 }));
    rs.advanceTimersByTime(NEWER_FRONTEND_MIN_GAP_MS);
    await show();
    expect(result.current).toBe("/static/js/index.3c.js");
  });
});
