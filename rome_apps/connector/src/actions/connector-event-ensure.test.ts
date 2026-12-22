import type { ActionConfig, AppActionRuntimeDeps } from "@rome-os/app-runtime";
import { beforeEach, describe, expect, it, rs } from "@rstest/core";
import { createAction } from "./connector-event-ensure/index.js";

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
      runAction: async () => ({
        status: "error",
        error: "composio_unavailable: Rome Cloud is down.",
      }),
    },
  } as unknown as AppActionRuntimeDeps;

  it("refuses an event it does not deliver", async () => {
    const result = await createAction(config, deps).execute({
      eventName: "provider:event:slack.message",
      filter: [],
    });
    expect(result).toEqual({
      status: "error",
      error: expect.stringMatching(
        /^connector_event_ensure handles provider:event:googlecalendar\.googlecalendar_event_starting_soon_trigger and .*provider:event:stripe\.\w+ events only, not "provider:event:slack\.message"$/,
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
      error: "Rome Cloud is down.",
    });
  });
});
