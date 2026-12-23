import type { ActionConfig, AppActionRuntimeDeps } from "@rome-os/app-runtime";
import { describe, expect, it } from "@rstest/core";
import { fakeCoreComposio } from "../testing/core-composio.js";
import { createAction } from "./connector-connect/index.js";

const config: ActionConfig = {
  name: "connector_connect",
  type: "custom",
  description: "Connect a toolkit",
  complexity: "simple",
  speed: "fast",
  reliability: "medium",
  sideEffects: "read-only",
};

function connect(toolkit: string, accounts: { toolkit: string; status: string }[]) {
  const deps = {
    appContext: { runAction: fakeCoreComposio({ accounts: () => ({ ready: true, accounts }) }) },
  } as unknown as AppActionRuntimeDeps;
  return createAction(config, deps).execute({ toolkit });
}

describe("connector_connect", () => {
  it("reports a toolkit with its one active account as connected", async () => {
    const result = await connect("linear", [
      { toolkit: "linear", status: "ACTIVE" },
      { toolkit: "stripe", status: "ACTIVE" },
    ]);
    expect(result).toEqual({ status: "ok", data: { toolkit: "linear", status: "connected" } });
  });

  it("shows the connect card for a toolkit with no active account", async () => {
    const result = await connect("linear", [{ toolkit: "linear", status: "EXPIRED" }]);
    expect(result).toMatchObject({ status: "show_widget" });
  });

  it("refuses a toolkit with two active accounts", async () => {
    const result = await connect("linear", [
      { toolkit: "linear", status: "ACTIVE" },
      { toolkit: "linear", status: "ACTIVE" },
    ]);
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringContaining("2 connected accounts"),
    });
  });
});
