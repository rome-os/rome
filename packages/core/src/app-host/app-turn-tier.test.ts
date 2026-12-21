import { describe, expect, it } from "@rstest/core";
import type { AgentRunnerInterface } from "@rome-os/app-runtime";
import { appTurnRunner, appTurnTierSource } from "./app-turn-tier.js";

describe("the tier of a turn an app starts", () => {
  it("is the person's behind it, else an outside event's for the Concierge and the app's own work for another agent", () => {
    expect(appTurnTierSource({ kind: "community" }, "core:concierge")).toBe("actor");
    expect(appTurnTierSource({ kind: "guardian" }, "main")).toBe("actor");
    expect(appTurnTierSource(undefined, "core:concierge")).toBe("event");
    expect(appTurnTierSource({ kind: "anonymous" }, "concierge")).toBe("event");
    expect(appTurnTierSource({ kind: "anonymous" }, "main")).toBe("event");
    expect(appTurnTierSource(undefined, "dream")).toBe("rome");
  });

  it("is named on every turn an app's runner starts", async () => {
    const seen: unknown[] = [];
    const runner: AgentRunnerInterface = {
      async *run(params) {
        seen.push((params as { tierSource?: unknown }).tierSource);
      },
      hasAgent: () => true,
    };
    const app = appTurnRunner(runner);
    for await (const _ of app.run({ agentName: "core:concierge", prompt: "mail said hi" })) {
      // drain
    }
    for await (const _ of app.run({ agentName: "dream", prompt: "review" })) {
      // drain
    }
    expect(seen).toEqual(["event", "rome"]);
    expect(await app.hasAgent?.("dream")).toBe(true);
  });
});
