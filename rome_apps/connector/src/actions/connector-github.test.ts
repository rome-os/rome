import type { ActionConfig, ActionResult, AppActionRuntimeDeps } from "@rome-os/app-runtime";
import { describe, expect, it, rs } from "@rstest/core";
import { createAction as subscribe } from "./connector-github-subscribe/index.js";
import { createAction as unsubscribe } from "./connector-github-unsubscribe/index.js";

const config = { name: "connector_github", type: "custom" } as ActionConfig;

function harness(answer: ActionResult) {
  const runAction = rs.fn(async () => answer);
  const deps = { appContext: { runAction } } as unknown as AppActionRuntimeDeps;
  return { runAction, subscribe: subscribe(config, deps), unsubscribe: unsubscribe(config, deps) };
}

describe("the Connector's GitHub actions", () => {
  it("pass a subscribe on to core and answer what it says", async () => {
    const answer: ActionResult = {
      status: "ok",
      data: { target: "acme/widgets", events: ["push"] },
    };
    const { runAction, subscribe } = harness(answer);
    const input = { repo: "acme/widgets", events: ["push"], account: "octocat" };
    expect(await subscribe.execute(input)).toEqual(answer);
    expect(runAction).toHaveBeenCalledExactlyOnceWith("core:github_subscribe", input);
  });

  it("pass an unsubscribe on to core and answer its error", async () => {
    const answer: ActionResult = { status: "error", error: "github_not_connected: …" };
    const { runAction, unsubscribe } = harness(answer);
    expect(await unsubscribe.execute({ org: "acme" })).toEqual(answer);
    expect(runAction).toHaveBeenCalledExactlyOnceWith("core:github_unsubscribe", { org: "acme" });
  });

  it("refuse a call that names both a repo and an org, or neither", async () => {
    const { runAction, subscribe, unsubscribe } = harness({ status: "ok" });
    const both = { repo: "acme/widgets", org: "acme" };
    expect((await subscribe.execute({ ...both, events: ["push"] })).status).toBe("error");
    expect((await unsubscribe.execute(both)).status).toBe("error");
    expect((await unsubscribe.execute({})).status).toBe("error");
    expect(runAction).not.toHaveBeenCalled();
  });
});
