import type { ActionConfig, AppActionRuntimeDeps } from "@rome-os/app-runtime";
import { beforeEach, describe, expect, it, rs } from "@rstest/core";

// The lock needs a database; github-hook-lock.test.ts covers it.
rs.mock("./github-hook-lock.js", () => ({
  withGithubHookLock: (_db: unknown, _target: unknown, task: () => Promise<unknown>) => task(),
}));

const { createAction } = await import("./connector-event-ensure/index.js");
const { SettingsStore } = await import("../api/settings-store.js");

const RELAY_URL = "https://relay.example/h/mbox";

const config: ActionConfig = {
  name: "connector_event_ensure",
  type: "custom",
  description: "connector_event_ensure",
  complexity: "simple",
  speed: "moderate",
  reliability: "medium",
  sideEffects: "write",
};

beforeEach(() => {
  rs.clearAllMocks();
});

describe("connector_event_ensure action", () => {
  const deps = {
    appContext: {
      repositories: {
        settings: { get: async () => ({ depositUrl: RELAY_URL }), set: async () => {} },
      },
      // Core's answers while GitHub is not connected.
      runAction: async (name: string) => ({
        status: "error",
        error:
          name === "system:call_github"
            ? "github_not_connected: connection_required {} GitHub is not connected."
            : "github_app_not_connected: GitHub is not connected by repository.",
      }),
    },
  } as unknown as AppActionRuntimeDeps;
  const repoFilter = [{ field: "repository.full_name", equals: "acme/widgets" }];

  it("refuses an event it does not deliver", async () => {
    const result = await createAction(config, deps).execute({
      eventName: "provider:event:slack.message",
      filter: [],
    });
    expect(result).toEqual({
      status: "error",
      error: expect.stringMatching(
        /^connector_event_ensure handles provider:event:github\.\* and provider:event:googlecalendar\.googlecalendar_event_starting_soon_trigger, .*provider:event:google\.gmail_new_message, provider:event:microsoft\.outlook_new_message events only, not "provider:event:slack\.message"$/,
      ),
    });
  });

  it("says why a Google Calendar event cannot be subscribed when core cannot list the accounts", async () => {
    const result = await createAction(config, deps).execute({
      eventName: "provider:event:googlecalendar.googlecalendar_event_starting_soon_trigger",
      filter: [],
    });
    // Core answers this deps' Composio call with an error, so no trigger is
    // armed, and the result says what core said rather than that no account
    // is connected.
    expect(result).toEqual({
      status: "error",
      error: "github_app_not_connected: GitHub is not connected by repository.",
    });
  });

  it("refuses a filter without a repo or org before calling GitHub", async () => {
    const result = await createAction(config, deps).execute({
      eventName: "provider:event:github.workflow_run",
      filter: [{ field: "action", equals: "completed" }],
    });
    expect(result).toEqual({
      status: "error",
      error:
        "provider:event:github.workflow_run needs a filter on repository.full_name (owner/name) or organization.login",
    });
  });

  it("says GitHub is not connected", async () => {
    const secret = rs.spyOn(SettingsStore.prototype, "get").mockResolvedValue("s3cret");
    const result = await createAction(config, deps).execute({
      eventName: "provider:event:github.workflow_run",
      filter: repoFilter,
    });
    secret.mockRestore();
    expect(result).toEqual({
      status: "error",
      error: "github_not_connected: connection_required {} GitHub is not connected.",
    });
  });
});
