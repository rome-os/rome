import { describe, expect, it } from "@rstest/core";
import { makePasteTalk } from "../connections/test-fixtures.js";
import { agentOfKindIn, isConciergeOnConnection } from "./on-connection.js";

describe("the Concierge on a connection", () => {
  it("answers on Rome's Slack and Discord apps, and main on any other kind that takes an agent", () => {
    const { descriptor } = makePasteTalk();
    const agentOf = agentOfKindIn({ getDescriptor: () => descriptor });
    expect(agentOf("slack_app")).toBe("core:concierge");
    expect(agentOf("discord_app")).toBe("core:concierge");
    expect(agentOf("telegram")).toBe("core:main");
    expect(agentOf("email")).toBeNull();
  });

  it("is on a connection in any chat but the dashboard's, and only as the Concierge", () => {
    expect(isConciergeOnConnection("core:concierge", { channel: "discord_app" })).toBe(true);
    expect(isConciergeOnConnection("core:concierge", { channel: "webchat" })).toBe(false);
    expect(isConciergeOnConnection("core:concierge", undefined)).toBe(false);
    expect(isConciergeOnConnection("core:main", { channel: "telegram" })).toBe(false);
  });
});
