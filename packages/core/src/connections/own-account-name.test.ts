import { describe, expect, it } from "@rstest/core";
import { ownAccountNames, ownAccountsShown } from "./own-account-name.js";
import type { ProfileDisplay } from "./types.js";

function registry(account: Partial<ProfileDisplay> | null, mentionedBy?: "handle" | "displayName") {
  return {
    all: () => [{ id: "conn-1", connectionKind: "discord", ...(account && { account }) }],
    getDescriptor: () => ({ label: "Discord", mentionedBy }),
  } as unknown as Parameters<typeof ownAccountNames>[0];
}

describe("ownAccountNames", () => {
  it("names the account by its handle without the @, by default", async () => {
    expect(
      await ownAccountNames(registry({ displayName: "Scout (Acme)", handle: "@scout" }))("conn-1"),
    ).toBe("scout");
  });

  it("names the account by its display name where its kind's mention shows that", async () => {
    const account = { displayName: "Scout", handle: "id-1" };
    expect(await ownAccountNames(registry(account, "displayName"))("conn-1")).toBe("Scout");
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
