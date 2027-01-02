import { setOmnio } from "./mode.js";
import { afterEach, expect, it, rs } from "@rstest/core";
import { CLEANUP_SETTING, liveSource } from "./source.js";
afterEach(() => {
  rs.restoreAllMocks();
});
it("retries deletion without trusting a foreign socket", async () => {
  const stored = new Map<string, unknown>();
  const settings = {
    async get<T>(key: string) {
      return (stored.get(key) ?? null) as T | null;
    },
    update<T>(key: string, change: (previous: unknown) => T) {
      const value = change(stored.get(key));
      stored.set(key, value);
      return value;
    },
  };
  const fetcher = rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (init?.method === "DELETE")
      return new Response(null, { status: input.toString().endsWith("/old") ? 204 : 503 });
    return Response.json({ id: "new", token: "temporary", url: "wss://untrusted.example" });
  });
  const source = liveSource(
    () => ({
      credentialId: "fixture",
      origin: "https://cloud.example",
      bearer: async () => "fixture",
    }),
    settings,
  );
  expect(await source.open("guardian")).toBeNull();
  setOmnio(settings, "visitor:one", true);
  expect(await source.open("guardian")).toBeNull();
  // The caller picked Omnio after a Classic line connected.
  expect(await source.open("visitor:one", false)).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
  stored.set(CLEANUP_SETTING, ["old", "../invalid"]);
  expect(await source.open("visitor:one")).toBeNull();
  await rs.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
  expect(stored.get(CLEANUP_SETTING)).toEqual(["new"]);
  expect(
    fetcher.mock.calls.filter((c) => c[1]?.method === "DELETE").map((c) => String(c[0])),
  ).toEqual([
    "https://cloud.example/v1/voice-live/sessions/old",
    "https://cloud.example/v1/voice-live/sessions/new",
  ]);

  fetcher.mockClear();
  stored.set(CLEANUP_SETTING, ["a", "b", "c", "d", "e", "old"]);
  await source.open("guardian");
  await source.open("guardian");
  await rs.waitFor(() => expect(stored.get(CLEANUP_SETTING)).not.toContain("old"));
  expect(fetcher.mock.calls.every((c) => c[1]?.method === "DELETE")).toBe(true);
});
