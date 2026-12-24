// @rstest-environment jsdom
import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "@rstest/core";
import { useRememberedCount } from "./use-remembered-count";

describe("useRememberedCount", () => {
  beforeEach(() => localStorage.clear());

  it("uses the fallback until a count is known, then the last known count", () => {
    const first = renderHook(({ count }) => useRememberedCount("list", count, 2), {
      initialProps: { count: undefined as number | undefined },
    });
    expect(first.result.current).toBe(2);
    first.rerender({ count: 7 });
    expect(first.result.current).toBe(7);
    first.unmount();

    expect(renderHook(() => useRememberedCount("list", undefined, 2)).result.current).toBe(7);
  });

  it("remembers an empty list", () => {
    renderHook(() => useRememberedCount("list", 0, 2)).unmount();
    expect(renderHook(() => useRememberedCount("list", undefined, 2)).result.current).toBe(0);
  });

  it("ignores a stored value that is not a count, and caps a large one", () => {
    localStorage.setItem("rome.loading-count.list", '"many"');
    expect(renderHook(() => useRememberedCount("list", undefined, 2)).result.current).toBe(2);
    localStorage.setItem("rome.loading-count.list", "5000");
    expect(renderHook(() => useRememberedCount("list", undefined, 2)).result.current).toBe(40);
  });
});
