import { describe, expect, it } from "@rstest/core";
import { composioGateway, ComposioGatewayError, RomeCloudUnlinkedError } from "./gateway.js";

describe("composioGateway", () => {
  it("signs each call with the instance's token and reads the answer", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const gateway = composioGateway(
      "https://composio.example/ignored",
      async (url, init) => {
        seen.push({ url: String(url), init: init! });
        return Response.json({ accounts: [] });
      },
      async () => "jwt",
    );
    expect(await gateway.call("POST", "/v1/connections", { toolkit: "linear" })).toEqual({
      accounts: [],
    });
    expect(seen[0]?.url).toBe("https://composio.example/v1/connections");
    expect(seen[0]?.init.headers).toMatchObject({ Authorization: "Bearer jwt" });
    expect(seen[0]?.init.body).toBe('{"toolkit":"linear"}');
  });

  it("refuses without a token, and turns a refusal into its status and code", async () => {
    const unlinked = composioGateway("https://composio.example", fetch, async () => null);
    await expect(unlinked.call("GET", "/v1/connections")).rejects.toBeInstanceOf(
      RomeCloudUnlinkedError,
    );
    const refused = composioGateway(
      "https://composio.example",
      async () => Response.json({ error: "not_found" }, { status: 404 }),
      async () => "jwt",
    );
    const error = await refused.call("GET", "/v1/tools/X").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ComposioGatewayError);
    expect(error).toMatchObject({ status: 404, code: "not_found" });
  });
});
