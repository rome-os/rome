import type { AppActionRuntimeDeps } from "@rome-os/app-runtime";
import { describe, expect, it } from "@rstest/core";
import type { ActiveTrigger } from "../../api/composio-client.js";
import {
  CALENDAR_EVENT_SYNC,
  CALENDAR_RSVP,
  CALENDAR_STARTING_SOON,
  calendarAdapter,
} from "../adapters/googlecalendar/index.js";
import { LINEAR_COMMENT_CREATED } from "../adapters/linear/index.js";
import { stripeAdapter } from "../adapters/stripe/index.js";
import type { WatchEnv } from "../types.js";
import { armsWatch } from "./composio.js";

// A trigger this app arms for one label, as a mail trigger is.
const inbox = { toolkit: "mail", slug: "MAIL_NEW_MESSAGE", config: { labelIds: "INBOX" } };
const armsInboxWatch = (t: ActiveTrigger, id: string) => armsWatch(t, inbox, id);

const trigger = (over: Partial<ActiveTrigger> = {}): ActiveTrigger => ({
  triggerInstanceId: "ti_1",
  triggerName: "MAIL_NEW_MESSAGE",
  connectedAccountIds: ["ca_me", "uuid-me"],
  triggerConfig: { ...inbox.config, interval: 1 },
  updatedAt: "2026-11-04T00:00:00Z",
  ...over,
});

describe("armsWatch", () => {
  it("counts the trigger for the connected account with this app's labels", () => {
    expect(armsInboxWatch(trigger(), "ca_me")).toBe(true);
    expect(armsInboxWatch(trigger(), "uuid-me")).toBe(true);
  });

  it("does not count one for another account, another label, or another trigger", () => {
    expect(armsInboxWatch(trigger(), "ca_other")).toBe(false);
    expect(armsInboxWatch(trigger({ triggerConfig: { labelIds: "SENT" } }), "ca_me")).toBe(false);
    expect(armsInboxWatch(trigger({ triggerConfig: {} }), "ca_me")).toBe(false);
    expect(armsInboxWatch(trigger({ triggerName: "MAIL_MESSAGE_SENT" }), "ca_me")).toBe(false);
  });
});

describe("armsWatch for Google Calendar", () => {
  const soon = trigger({
    triggerName: CALENDAR_STARTING_SOON.slug,
    triggerConfig: { ...CALENDAR_STARTING_SOON.config, interval: 1 },
  });

  it("counts the starting-soon trigger armed with this app's lead time", () => {
    expect(armsWatch(soon, CALENDAR_STARTING_SOON, "ca_me")).toBe(true);
  });

  it("does not count one with another lead time, or another Calendar trigger", () => {
    const later = { ...soon, triggerConfig: { ...soon.triggerConfig, minutesBeforeStart: 30 } };
    expect(armsWatch(later, CALENDAR_STARTING_SOON, "ca_me")).toBe(false);
    const other = [CALENDAR_EVENT_SYNC, CALENDAR_RSVP].find(
      (spec) => spec.toolkit === calendarAdapter.source && spec !== CALENDAR_STARTING_SOON,
    );
    expect(other && armsWatch(soon, other, "ca_me")).toBe(false);
  });
});

describe("armsWatch for a workspace-wide trigger", () => {
  const comments = trigger({ triggerName: LINEAR_COMMENT_CREATED.slug, triggerConfig: {} });

  it("counts one with no team set", () => {
    expect(armsWatch(comments, LINEAR_COMMENT_CREATED, "ca_me")).toBe(true);
    expect(
      armsWatch({ ...comments, triggerConfig: { team_id: "" } }, LINEAR_COMMENT_CREATED, "ca_me"),
    ).toBe(true);
  });

  it("does not count one narrowed to a team", () => {
    expect(
      armsWatch(
        { ...comments, triggerConfig: { team_id: "team-1" } },
        LINEAR_COMMENT_CREATED,
        "ca_me",
      ),
    ).toBe(false);
  });
});

describe("Composio adapters", () => {
  const env = (active: () => Promise<ActiveTrigger[]>): WatchEnv => ({
    app: {} as AppActionRuntimeDeps,
    relayDepositUrl: async () => "https://relay.example/h/mbox",
    relayEndpointUrl: async () => null,
    composio: {
      signedIn: async () => true,
      accounts: async () => [],
      accountId: async () => "ca_me",
      read: async () => ({}),
      activeTriggers: active,
      webhookTarget: async () => "ours",
      ensureTriggers: async () => ({ ok: true, subscription: "active" }),
    },
  });

  it("arms only the requested Stripe trigger in preview and live modes", async () => {
    const context = env(async () => []);
    const calls: unknown[] = [];
    context.composio.ensureTriggers = async (...args) => {
      calls.push(args);
      return { ok: true, subscription: "active" };
    };
    for (const dryRun of [true, false]) {
      await stripeAdapter.ensureEvent(context, {
        eventName: "provider:event:stripe.stripe_charge_failed",
        filter: [],
        dryRun,
      });
    }
    expect(calls).toEqual(
      [true, false].map((dryRun) => [
        { toolkit: "stripe", label: "Stripe" },
        [{ toolkit: "stripe", slug: "STRIPE_CHARGE_FAILED", config: {} }],
        dryRun,
      ]),
    );
  });

  // Each Calendar trigger, armed for the connected account with this app's config.
  const calendarTriggers = [CALENDAR_STARTING_SOON, CALENDAR_EVENT_SYNC, CALENDAR_RSVP].map(
    (spec, index) =>
      trigger({
        triggerInstanceId: `ti_${index}`,
        triggerName: spec.slug,
        triggerConfig: { ...spec.config },
      }),
  );

  it("names no kind when every trigger is armed for the connected account", async () => {
    await expect(
      calendarAdapter.unarmedKinds?.(env(async () => calendarTriggers)),
    ).resolves.toEqual([]);
  });

  it("names a kind whose trigger is missing, or armed only for another account", async () => {
    await expect(
      calendarAdapter.unarmedKinds?.(env(async () => calendarTriggers.slice(1))),
    ).resolves.toEqual(["meeting_starting_soon"]);
    await expect(
      calendarAdapter.unarmedKinds?.(
        env(async () => [
          { ...calendarTriggers[0], connectedAccountIds: ["ca_other"] },
          ...calendarTriggers.slice(1),
        ]),
      ),
    ).resolves.toEqual(["meeting_starting_soon"]);
  });

  it("throws when Composio cannot list the triggers", async () => {
    await expect(
      calendarAdapter.unarmedKinds?.(env(async () => Promise.reject(new Error("fetch failed")))),
    ).rejects.toThrow("fetch failed");
  });
});
