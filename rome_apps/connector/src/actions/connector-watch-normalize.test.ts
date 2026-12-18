import type { ActionConfig, AppActionRuntimeDeps } from "@rome-os/app-runtime";
import { describe, expect, it } from "@rstest/core";
import { createAction } from "./connector-watch-normalize/index.js";

const config: ActionConfig = {
  name: "connector_watch_normalize",
  type: "custom",
  description: "connector_watch_normalize",
  complexity: "simple",
  speed: "moderate",
  reliability: "medium",
  sideEffects: "read-only",
};
const deps = {
  appContext: {
    repositories: { settings: { get: async () => null, set: async () => {} } },
    // Gmail does not answer the read the event needs.
    runAction: async () => ({ status: "error", error: "Gmail answered 503" }),
  },
} as unknown as AppActionRuntimeDeps;

describe("connector_watch_normalize action", () => {
  it("drops a Gmail-shaped payload on the Outlook topic before reading Graph", async () => {
    expect(
      await createAction(config, deps).execute({
        source: "microsoft",
        eventName: "provider:event:microsoft.outlook_new_message",
        payload: { messageId: "m1", emailAddress: "me@example.com" },
        account: "me@example.com",
        kinds: ["new_mail"],
      }),
    ).toEqual({ status: "ok", data: { keep: false, reason: "invalid mail payload" } });
  });

  it("throws when a read the event needs fails, so the routine retries it", async () => {
    await expect(
      createAction(config, deps).execute({
        source: "google",
        eventName: "provider:event:google.gmail_new_message",
        payload: { messageId: "m1", emailAddress: "me@example.com" },
        account: "me@example.com",
        kinds: ["new_mail"],
      }),
    ).rejects.toThrow("Gmail message could not be read: Gmail answered 503");
  });

  it("drops every event of a retired source, whatever routine still fires", async () => {
    expect(
      await createAction(config, deps).execute({
        source: "notion",
        eventName: "provider:event:notion.notion_comment_created",
        payload: { event_id: "ev-1", page_id: "page-1" },
        account: "me@example.com",
        kinds: ["comment_or_mention"],
      }),
    ).toEqual({ status: "ok", data: { keep: false, reason: "not followed" } });
  });

  it("answers an error, without throwing, for an event no adapter reads", async () => {
    expect(
      await createAction(config, deps).execute({
        source: "nowhere",
        eventName: "provider:event:nowhere.x",
        payload: {},
        account: "me",
        kinds: [],
      }),
    ).toEqual({
      status: "error",
      error: 'Rome cannot read provider:event:nowhere.x for "nowhere".',
    });
  });
});
