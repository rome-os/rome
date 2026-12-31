import { describe, expect, it } from "@rstest/core";
import { reviveDiscordProfile } from "./kinds/discord/descriptor.js";
import { createFeishuDescriptor, type FeishuDescriptorDeps } from "./kinds/feishu/descriptor.js";
import { ownAccountNames, ownAccountsShown } from "./own-account-name.js";
import { fakeKit } from "./test-fixtures.js";
import type { Connection, ProfileDisplay, ProfileRecord } from "./types.js";

function registry(
  profile: Record<string, unknown> | null,
  revive: (record: ProfileRecord) => ProfileDisplay = (record) => ({
    displayName: record.displayName as string | undefined,
    handle: record.handle as string | undefined,
    email: undefined,
    avatarUrl: undefined,
  }),
  client: { mentionedAs?: () => string | null } | null = {},
) {
  return {
    all: () => [
      {
        id: "conn-1",
        connectionKind: "discord",
        isUnlocked: () => client !== null,
        accountStatus: () => client ?? {},
      } as unknown as Connection,
    ],
    grantOf: async () => (profile ? { profile } : null),
    getDescriptor: () => ({ label: "Discord", reviveProfile: revive }),
  } as unknown as Parameters<typeof ownAccountNames>[0];
}

describe("ownAccountNames", () => {
  it("names the account by its handle without the @, by default", async () => {
    expect(
      await ownAccountNames(registry({ displayName: "Scout (Acme)", handle: "@scout" }))("conn-1"),
    ).toBe("scout");
  });

  it("names the account as its client says a mention shows it", async () => {
    const profile = { displayName: "Scout", handle: "id-1" };
    const named = (name: string | null) =>
      ownAccountNames(registry(profile, undefined, { mentionedAs: () => name }))("conn-1");
    expect(await named("Scout")).toBe("Scout");
    // Not by its handle, which the client says is not what a mention shows.
    expect(await named(null)).toBeNull();
  });

  it("names a Feishu account by its bot, not its application id", () => {
    const clientOf = (profile: ProfileRecord) =>
      createFeishuDescriptor({
        createChannel: () => ({}),
      } as unknown as FeishuDescriptorDeps).capabilities.messaging!.createClient(
        { material: { appId: "cli_a1b2", appSecret: "s", domain: "feishu" }, expiresAt: "never" },
        fakeKit({ profile }).kit,
      );
    expect(clientOf({ appId: "cli_a1b2", botName: "Rome" }).status?.mentionedAs?.()).toBe("Rome");
    expect(clientOf({ appId: "cli_a1b2" }).status?.mentionedAs?.()).toBeNull();
  });

  it("names no account whose sign-in is broken", async () => {
    expect(await ownAccountNames(registry({ handle: "Rome" }, undefined, null))("conn-1")).toBe(
      null,
    );
  });

  it("names a Discord account by its bot's username", async () => {
    const profile = { botId: "1", botUsername: "Rome" };
    expect(await ownAccountNames(registry(profile, reviveDiscordProfile))("conn-1")).toBe("Rome");
  });

  it("answers null for an unknown connection or a profile that names nothing", async () => {
    expect(await ownAccountNames(registry({ handle: "Rome" }))("conn-2")).toBeNull();
    expect(await ownAccountNames(registry(null))("conn-1")).toBeNull();
    expect(await ownAccountNames(registry({}))("conn-1")).toBeNull();
  });
});

describe("ownAccountsShown", () => {
  const shown = (profile: Record<string, unknown> | null) =>
    ownAccountsShown(registry(profile))("conn-1");

  it("calls the service and the account what the Connections page does", async () => {
    const both = { service: "Discord", account: "Scout (@scout)" };
    expect(await shown({ displayName: "Scout", handle: "@scout" })).toEqual(both);
    expect(await shown({ handle: "+15550001" })).toEqual({ ...both, account: "+15550001" });
    expect(await shown(null)).toEqual({ ...both, account: null });
  });

  it("answers nothing for a connection it does not know or cannot read", async () => {
    expect(await ownAccountsShown(registry({}))("conn-2")).toBeUndefined();
    const down = {
      ...registry({}),
      grantOf: async () => {
        throw new Error("down");
      },
    };
    expect(await ownAccountsShown(down)("conn-1")).toBeUndefined();
  });
});
