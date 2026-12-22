import { describe, expect, it } from "@rstest/core";
import { createLarkChannel } from "./feishu.js";

// The Lark SDK filters group messages before Rome's adapter sees them. This
// runs the real SDK's filter as Rome configures it.

/** The SDK's own verdict on a group message, from the channel Rome builds. */
function sdkAdmits(message: { mentionedBot: boolean; mentionAll?: boolean }): boolean {
  const channel = createLarkChannel({ appId: "cli_test", appSecret: "secret", domain: "feishu" });
  // The SDK keeps its filter inside the channel's safety pipeline.
  const { policy } = (
    channel as unknown as {
      safety: { policy: { evaluate(m: Record<string, unknown>): { allowed: boolean } } };
    }
  ).safety;
  return policy.evaluate({ chatType: "group", chatId: "oc_1", mentionAll: false, ...message })
    .allowed;
}

describe("the Feishu SDK channel", () => {
  it("hands over a group message that does not mention the bot", () => {
    expect(sdkAdmits({ mentionedBot: false })).toBe(true);
  });

  it("hands over a group message that mentions everyone", () => {
    expect(sdkAdmits({ mentionedBot: false, mentionAll: true })).toBe(true);
  });

  it("limits how long each request of a send may take, and sends a timed-out one once", async () => {
    const channel = createLarkChannel({ appId: "cli_test", appSecret: "secret", domain: "feishu" });
    const asked: Array<{ url?: string; timeout?: number }> = [];
    const http = channel.rawClient.httpInstance as unknown as {
      defaults: { adapter: (config: { url?: string; timeout?: number }) => Promise<unknown> };
    };
    http.defaults.adapter = async (config) => {
      asked.push({ url: config.url, timeout: config.timeout });
      if (config.url?.includes("tenant_access_token")) {
        const data = { code: 0, tenant_access_token: "t", expire: 7200 };
        return { data, status: 200, statusText: "OK", headers: {}, config };
      }
      // What the HTTP client throws once a request is past its limit.
      throw Object.assign(new Error("timeout of 15000ms exceeded"), { code: "ECONNABORTED" });
    };

    await expect(channel.send("oc_1", { markdown: "hi" })).rejects.toMatchObject({
      code: "send_timeout",
    });

    expect(asked.map(({ timeout }) => timeout)).toEqual([15_000, 15_000]);
    expect(asked.filter(({ url }) => url?.includes("/im/v1/messages"))).toHaveLength(1);
  });
});
