// @rstest-environment jsdom
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { useAutoModelName } from "./use-default-provider";

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

describe("useAutoModelName for a draft", () => {
  it("names a new chat's model, and none on another agent", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation((async () =>
      Response.json({
        defaultProvider: {
          provider: "anthropic",
          signedIn: { anthropic: true, openai: false, rome_credits: false },
          autoModel: "claude-opus-5-5[1m]",
        },
      })) as typeof fetch);
    const { result, rerender } = renderHook(
      ({ onAgent }: { onAgent: boolean }) => useAutoModelName(undefined, onAgent),
      { wrapper, initialProps: { onAgent: false } },
    );
    await waitFor(() => expect(result.current).toBe("Opus 5.5"));
    // An agent such as @coding runs its own tier, which Rome does not preview.
    rerender({ onAgent: true });
    expect(result.current).toBeNull();
  });
});
