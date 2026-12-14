import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { composioRestApi } from "./rest.js";

const account = (id: string) => ({ id, alias: "rome-managed", status: "ACTIVE" });

afterEach(() => {
  rs.restoreAllMocks();
});

describe("composioRestApi", () => {
  it("reads every page of the connected accounts", async () => {
    const pages: Record<string, { items: unknown[]; next_cursor: string | null }> = {
      "": { items: [account("ca_1")], next_cursor: "page-2" },
      "page-2": { items: [account("ca_2")], next_cursor: null },
    };
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const page = pages[url.searchParams.get("cursor") ?? ""];
      return new Response(JSON.stringify(page), {
        headers: { "content-type": "application/json" },
      });
    });

    const api = composioRestApi("ak_test");
    const found = await api.listByToolkit("rome-guardian", "notion");

    expect(found.map((entry) => entry.id)).toEqual(["ca_1", "ca_2"]);
  });
});
