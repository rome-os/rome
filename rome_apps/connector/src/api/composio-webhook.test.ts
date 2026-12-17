import { describe, expect, it, rs } from "@rstest/core";

import {
  composioWebhookTarget,
  ensureComposioWebhookRegistered,
  RelayWebhookUnavailableError,
} from "./composio-webhook.js";

describe("ensureComposioWebhookRegistered", () => {
  it("registers Composio at the app's Composio path and stores fresh signing material", async () => {
    const setWebhookUrl = rs.fn().mockResolvedValue({ id: "wh_1", secret: "whsec_1" });
    const set = rs.fn().mockResolvedValue(undefined);

    await expect(
      ensureComposioWebhookRegistered({
        client: { setWebhookUrl },
        appSettings: { set },
        settings: { get: async () => ({ depositUrl: "https://relay.example/h/mailbox" }) },
      }),
    ).resolves.toEqual({ webhookUrl: "https://relay.example/h/mailbox/apps/connector/composio" });

    expect(setWebhookUrl).toHaveBeenCalledExactlyOnceWith(
      "https://relay.example/h/mailbox/apps/connector/composio",
    );
    expect(set).toHaveBeenNthCalledWith(1, "webhookSecret", "whsec_1");
    expect(set).toHaveBeenNthCalledWith(2, "webhookEndpointId", "wh_1");
  });

  it("moves a webhook on the mailbox's URL with no name to the app's Composio path", async () => {
    // Composio keeps one webhook per project; setting the URL changes that one.
    let current: string | null = "https://relay.example/h/mailbox";
    const client = {
      getWebhookUrl: async () => current,
      setWebhookUrl: async (url: string) => {
        current = url;
        return { id: "wh_1", secret: "whsec_1" };
      },
    };
    const settings = { get: async () => ({ depositUrl: "https://relay.example/h/mailbox" }) };
    await expect(composioWebhookTarget({ client, settings })).resolves.toBe("ours");

    await ensureComposioWebhookRegistered({ client, appSettings: { set: rs.fn() }, settings });

    expect(current).toBe("https://relay.example/h/mailbox/apps/connector/composio");
    await expect(composioWebhookTarget({ client, settings })).resolves.toBe("ours");
  });

  it("does not call Composio or mutate local state when Relay is unavailable", async () => {
    const setWebhookUrl = rs.fn();
    const set = rs.fn();

    await expect(
      ensureComposioWebhookRegistered({
        client: { setWebhookUrl },
        appSettings: { set },
        settings: { get: async () => null },
      }),
    ).rejects.toBeInstanceOf(RelayWebhookUnavailableError);

    expect(setWebhookUrl).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });

  it("rejects a non-HTTPS relay deposit URL before registering it with Composio", async () => {
    const setWebhookUrl = rs.fn();

    await expect(
      ensureComposioWebhookRegistered({
        client: { setWebhookUrl },
        appSettings: { set: rs.fn() },
        settings: { get: async () => ({ depositUrl: "http://relay.example/h/mailbox" }) },
      }),
    ).rejects.toThrow("must use HTTPS");

    expect(setWebhookUrl).not.toHaveBeenCalled();
  });
});

describe("composioWebhookTarget", () => {
  const relay = (mailbox: string) => ({
    get: async () => ({ depositUrl: `https://relay.example/h/${mailbox}` }),
  });

  it("answers ours on the app's Composio path and on the mailbox's URL with no name", async () => {
    for (const url of [
      "https://relay.example/h/ours/apps/connector/composio",
      "https://relay.example/h/ours",
    ]) {
      const getWebhookUrl = rs.fn().mockResolvedValue(url);
      await expect(
        composioWebhookTarget({ client: { getWebhookUrl }, settings: relay("ours") }),
      ).resolves.toBe("ours");
    }
  });

  it("answers elsewhere for another Rome's Composio path", async () => {
    const getWebhookUrl = rs
      .fn()
      .mockResolvedValue("https://relay.example/h/other-rome/apps/connector/composio");
    await expect(
      composioWebhookTarget({ client: { getWebhookUrl }, settings: relay("mine") }),
    ).resolves.toBe("elsewhere");
  });

  it("answers elsewhere when another URL holds the project's webhook", async () => {
    const getWebhookUrl = rs.fn().mockResolvedValue("https://relay.example/h/other-rome");
    await expect(
      composioWebhookTarget({ client: { getWebhookUrl }, settings: relay("mine") }),
    ).resolves.toBe("elsewhere");
  });

  it("answers none when the project has no webhook", async () => {
    const getWebhookUrl = rs.fn().mockResolvedValue(null);
    await expect(
      composioWebhookTarget({ client: { getWebhookUrl }, settings: relay("none") }),
    ).resolves.toBe("none");
  });

  it("answers unknown when Composio or the URL cannot be read", async () => {
    const getWebhookUrl = rs
      .fn()
      .mockRejectedValueOnce(new Error("fetch failed"))
      .mockResolvedValueOnce(undefined);
    const input = { client: { getWebhookUrl }, settings: relay("unknown") };
    await expect(composioWebhookTarget(input)).resolves.toBe("unknown");

    await expect(composioWebhookTarget({ client: null, settings: relay("unknown") })).resolves.toBe(
      "unknown",
    );
  });
});
