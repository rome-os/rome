import { describe, expect, it } from "@rstest/core";
import { agentOfKind, isConciergeOnConnection, textLimitIn } from "./on-connection.js";

describe("the Concierge on a connection", () => {
  it("answers an own account as the Concierge only when its kind asks for it, and main otherwise", () => {
    expect(agentOfKind("own_account", true)).toBe("core:concierge");
    expect(agentOfKind("own_account", false)).toBe("core:main");
    expect(agentOfKind("delegate", true)).toBe("core:main");
    expect(agentOfKind("delegate", false)).toBe("core:main");
    expect(agentOfKind(null, true)).toBeNull();
  });

  it("is on a connection in any chat but the dashboard's, and only as the Concierge", () => {
    expect(isConciergeOnConnection("core:concierge", { channel: "discord_app" })).toBe(true);
    expect(isConciergeOnConnection("core:concierge", { channel: "webchat" })).toBe(false);
    expect(isConciergeOnConnection("core:concierge", undefined)).toBe(false);
    expect(isConciergeOnConnection("core:main", { channel: "telegram" })).toBe(false);
  });

  it("reads a chat's text limit from the talker of the connection behind its channel", () => {
    const talking = (textLimit?: number) => ({
      withTalker: <T>(call: (talker: never) => T) => call({ textLimit } as never),
    });
    const limitIn = textLimitIn(
      (channel) =>
        ({ telegram: talking(4096), slack_app: talking(), gone: undefined })[channel] as never,
    );
    expect(limitIn({ channel: "telegram" })).toBe(4096);
    expect(limitIn({ channel: "slack_app" })).toBeUndefined();
    expect(limitIn({ channel: "gone" })).toBeUndefined();
    // A connection that is not live answers no talker.
    expect(textLimitIn(() => ({ withTalker: () => undefined }))({ channel: "x" })).toBeUndefined();
  });
});
