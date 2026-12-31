import { describe, expect, it } from "@rstest/core";
import type { GrantRecord } from "./grant.js";
import { domainOfGrant, platformOf } from "./platform.js";

describe("platformOf", () => {
  it("puts a Feishu app on Lark only when its domain is lark", () => {
    expect(platformOf("feishu", "lark")).toBe("lark");
    expect(platformOf("feishu", "feishu")).toBe("feishu");
    expect(platformOf("feishu")).toBe("feishu");
    expect(platformOf("feishu", null)).toBe("feishu");
  });

  it("counts a signed-in user on the platform of its bot, whatever the domain", () => {
    expect(platformOf("telegram_user")).toBe("telegram");
    expect(platformOf("wechat_user", "lark")).toBe("wechat");
    expect(platformOf("telegram", "lark")).toBe("telegram");
    expect(platformOf("discord")).toBe("discord");
  });
});

describe("domainOfGrant", () => {
  const grant = (fields: Partial<GrantRecord>): GrantRecord => ({
    custody: "c1",
    state: "authorized",
    ...fields,
  });
  const inline = (record: Record<string, string>) => ({
    material: { kind: "inline" as const, record },
    expiresAt: "never" as const,
  });

  it("reads the credential", () => {
    expect(domainOfGrant(grant({ credential: inline({ appId: "a", domain: "lark" }) }))).toBe(
      "lark",
    );
    expect(domainOfGrant(null)).toBeUndefined();
  });
});
