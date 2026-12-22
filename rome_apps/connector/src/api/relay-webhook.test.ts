import { describe, expect, it } from "@rstest/core";
import { resolveRelayEndpointUrl } from "./relay-webhook.js";

const settings = (depositUrl: unknown) => ({
  get: async <T>(key: string) => (key === "relay" ? ({ depositUrl } as T) : (null as T)),
});

describe("resolveRelayEndpointUrl", () => {
  it("gives each service its own path below the app's endpoint", async () => {
    const mailbox = settings("https://relay.example/h/abc.sig");

    expect(await resolveRelayEndpointUrl(mailbox, "github")).toBe(
      "https://relay.example/h/abc.sig/apps/connector/github",
    );
    expect(await resolveRelayEndpointUrl(mailbox, "composio")).toBe(
      "https://relay.example/h/abc.sig/apps/connector/composio",
    );
  });

  it("adds no empty segment after a trailing slash", async () => {
    expect(
      await resolveRelayEndpointUrl(settings("https://relay.example/h/abc.sig/"), "github"),
    ).toBe("https://relay.example/h/abc.sig/apps/connector/github");
  });

  it("gives no URL when this Rome has no mailbox", async () => {
    expect(await resolveRelayEndpointUrl(settings(undefined), "github")).toBeNull();
    expect(await resolveRelayEndpointUrl(settings(""), "github")).toBeNull();
  });
});
