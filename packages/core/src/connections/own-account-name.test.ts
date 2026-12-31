import { describe, expect, it } from "@rstest/core";
import { feishuMessaging, type FeishuDescriptorDeps } from "./kinds/feishu/descriptor.js";
import { ownAccountNames, ownAccountsShown } from "./own-account-name.js";
import { fakeKit, heldAccount } from "./test-fixtures.js";
import type { Account, Connection, ProfileDisplay } from "./types.js";

function registry(
  account: Partial<ProfileDisplay> | null,
  client: { mentionedAs?: () => string | null } | null = {},
) {
  return {
    all: () => [
      {
        id: "conn-1",
        connectionKind: "discord",
        ...(account && { account }),
        isUnlocked: () => client !== null,
        accountStatus: () => client ?? {},
      } as unknown as Connection,
    ],
    getDescriptor: () => ({ label: "Discord" }),
  } as unknown as Parameters<typeof ownAccountNames>[0];
}

describe("ownAccountNames", () => {
  it("names the account by its handle without the @, by default", async () => {
    expect(
      await ownAccountNames(registry({ displayName: "Scout (Acme)", handle: "@scout" }))("conn-1"),
    ).toBe("scout");
  });

  it("names the account as its client says a mention shows it", async () => {
    const account = { displayName: "Scout", handle: "id-1" };
    const named = (name: string | null) =>
      ownAccountNames(registry(account, { mentionedAs: () => name }))("conn-1");
    expect(await named("Scout")).toBe("Scout");
    // Not by its handle, which the client says is not what a mention shows.
    expect(await named(null)).toBeNull();
  });

  it("names a Feishu account by its bot, not its application id", () => {
    const clientOf = (account: Account) =>
      feishuMessaging({
        createChannel: () => ({}),
      } as unknown as FeishuDescriptorDeps).createClient(
        heldAccount(
          {
            material: { appId: "cli_a1b2", appSecret: "s", domain: "feishu" },
            expiresAt: "never",
          },
          { account },
        ),
        fakeKit().kit,
      );
    expect(
      clientOf({
        id: "cli_a1b2",
        name: "Rome (cli_a1b2)",
        displayName: "Rome",
      }).status?.mentionedAs?.(),
    ).toBe("Rome");
    expect(clientOf({ id: "cli_a1b2", name: "cli_a1b2" }).status?.mentionedAs?.()).toBeNull();
  });

  it("names no account whose sign-in is broken", async () => {
    expect(await ownAccountNames(registry({ handle: "Rome" }, null))("conn-1")).toBeNull();
  });

  it("answers null for an unknown connection or an account that names nothing", async () => {
    expect(await ownAccountNames(registry({ handle: "Rome" }))("conn-2")).toBeNull();
    expect(await ownAccountNames(registry(null))("conn-1")).toBeNull();
    expect(await ownAccountNames(registry({}))("conn-1")).toBeNull();
  });
});

describe("ownAccountsShown", () => {
  const shown = (account: Partial<ProfileDisplay> | null) =>
    ownAccountsShown(registry(account))("conn-1");

  it("calls the service and the account what the Connections page does", async () => {
    const both = { service: "Discord", account: "Scout (@scout)" };
    expect(await shown({ displayName: "Scout", handle: "@scout" })).toEqual(both);
    expect(await shown({ handle: "+15550001" })).toEqual({ ...both, account: "+15550001" });
    expect(await shown(null)).toEqual({ ...both, account: null });
  });

  it("answers nothing for a connection it does not know", async () => {
    expect(await ownAccountsShown(registry({}))("conn-2")).toBeUndefined();
  });
});
