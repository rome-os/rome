import { describe, expect, it } from "@rstest/core";
import { getCurrentActionContext } from "@rome-os/app-runtime";
import { actionExecutionContext } from "./context.js";

describe("the action context apps read", () => {
  it("names a community account's chain as a visitor's, the member kind apps know", () => {
    const actorKind = actionExecutionContext.run(
      {
        executionId: "e1",
        rootExecutionId: "e1",
        initiator: "agent",
        actor: {
          kind: "community",
          account: { platform: "discord", id: "tao" },
          installationId: "inst-1",
          role: "member",
        },
      },
      () => getCurrentActionContext()?.actorKind,
    );
    expect(actorKind).toBe("visitor");
  });
});
