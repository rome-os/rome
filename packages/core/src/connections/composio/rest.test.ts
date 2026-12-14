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

    const api = composioRestApi("ak_test", null);
    const found = await api.listByToolkit("rome-guardian", "notion");

    expect(found.map((entry) => entry.id)).toEqual(["ca_1", "ca_2"]);
  });

  it("names the pinned project for a personal key", async () => {
    const headers: Headers[] = [];
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      headers.push(new Headers(input instanceof Request ? input.headers : init?.headers));
      return new Response(JSON.stringify({ items: [], next_cursor: null }), {
        headers: { "content-type": "application/json" },
      });
    });

    await composioRestApi("uak_test", { orgId: "ok_org", projectId: "pr_pinned" }).listAccounts(
      "rome-guardian",
    );

    expect(headers[0]?.get("x-user-api-key")).toBe("uak_test");
    expect(headers[0]?.get("x-project-id")).toBe("pr_pinned");
    expect(headers[0]?.get("x-org-id")).toBe("ok_org");
  });

  it("makes one sign-in setup when two connects of a service run at once", async () => {
    let lists = 0;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/auth_configs")) lists += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return new Response(
        JSON.stringify({ items: [{ id: "ac_1", toolkit: { slug: "notion" }, status: "ENABLED" }] }),
        { headers: { "content-type": "application/json" } },
      );
    });

    const ids = await Promise.all([
      composioRestApi("ak_test", null).ensureAuthConfig("notion"),
      composioRestApi("ak_test", null).ensureAuthConfig("notion"),
    ]);

    expect(lists).toBe(1);
    expect(ids[0]).toBe(ids[1]);
  });
});
