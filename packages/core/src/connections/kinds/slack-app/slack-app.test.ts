import type { ChannelMessage } from "@rome-os/app-runtime";
import { describe, expect, it, rs } from "@rstest/core";
import { eq } from "drizzle-orm";
import { depositSignature, SLACK_DEPOSIT_HEADER, SLACK_SIGNATURE_HEADER } from "./deposit.js";
import { type MailboxFrame, SlackAppAdapter } from "./slack-app.js";
import { Clock, Effect, Fiber } from "effect";
import type { HttpClientRequest } from "effect/http";
import { TestClock } from "effect/testing";
import { createSlackAppWebApi, type SlackAppWebApi } from "./web-api.js";
import { type SlackMember, slackMessage, type SlackWireMessage } from "./message.js";
import {
  RomeCloudUnavailable,
  SlackCredentialRefused,
  SlackTooSoon,
  SlackUnreachable,
  slackRefusal,
  tooSoon,
} from "./errors.js";
import { SlackReadGate } from "./read-gate.js";
import { runSlackEffect } from "./run.js";
import type { SlackAppCloud } from "./rome-cloud.js";
import { bodyOf, fakeSlackCloud, fakeWorker, onTestClock, testClock } from "./test-fakes.js";
import { channelMessageOf } from "../../../chats/connected-accounts/channel-message.js";
import type { Message } from "../../messaging/message.js";
import { RecordingStopped } from "../../types.js";
import { drainable } from "../../test-fixtures.js";

/**
 * Rome's side of a delivery, as Chats takes it: a message is on record once
 * by its id, and a delivery settles once it is. `refusing` makes deliveries
 * reject, as a record that fails or comes too late does.
 */
function fakeChats() {
  const recorded = new Set<string>();
  const delivered: ChannelMessage[] = [];
  const senders: Message["sender"][] = [];
  const chats = {
    delivered,
    senders,
    refusing: false,
    accept: async (message: Message): Promise<void> => {
      if (chats.refusing) throw new Error("not recorded within 120000ms");
      if (recorded.has(message.id)) return;
      recorded.add(message.id);
      senders.push(message.sender);
      // What apps receive, so the tests read the fields an app reads.
      delivered.push(channelMessageOf(message, "slack_app"));
    },
  };
  return chats;
}

const TEAM = "T_A";
const BOT = "U_BOT";
const DEPOSIT_KEY = "deposit-key-a";

function fakeApi(overrides: Partial<SlackAppWebApi> = {}): SlackAppWebApi {
  return {
    postMessage: rs.fn(() => Effect.succeed({ ts: "2.0" })),
    openDirectMessage: rs.fn(() => Effect.succeed("D_NEW")),
    addReaction: rs.fn(() => Effect.void),
    removeReaction: rs.fn(() => Effect.void),
    postEphemeral: rs.fn(() => Effect.void),
    userName: rs.fn(() =>
      Effect.succeed({
        displayName: "Ouou",
        username: "ouou",
        avatarUrl: "https://avatars.slack-edge.com/ouou_72.png",
        teamId: TEAM,
      }),
    ),
    conversationHistory: rs.fn(() => Effect.succeed({ messages: [], hasMore: false })),
    conversationReplies: rs.fn(() => Effect.succeed({ messages: [] })),
    memberChannels: rs.fn(() => Effect.succeed({ channels: [] })),
    ...overrides,
  };
}

/** Runs `effect` as the connection does, on fibers that fake timers leave
 *  running. */
const run = <A, E>(effect: Effect.Effect<A, E>) => runSlackEffect(effect);

/** Waits until the answers a fake Worker sends have been read. */
const settled = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));

/** Moves `clock` on by `ms` once the connection's fibers have done what they
 *  can without it. */
async function advance(clock: TestClock.TestClock, ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await run(clock.adjust(ms));
}

/** Rome Cloud, holding this workspace for this Rome while `workspaces`
 *  answers it. */
function fakeCloud(
  workspaces: SlackAppCloud["workspaces"] = () =>
    Effect.succeed([{ teamId: TEAM, teamName: "Team", botUserId: BOT, boundAt: 1 }]),
): SlackAppCloud {
  return fakeSlackCloud(workspaces);
}

function dmEvent(i: number, overrides: Record<string, unknown> = {}) {
  return {
    type: "event_callback",
    team_id: TEAM,
    api_app_id: "A_ROME",
    event_id: `Ev${i}`,
    event: {
      type: "message",
      channel_type: "im",
      channel: "D_GUARDIAN",
      user: "U_GUARDIAN",
      text: `message ${i}`,
      ts: `1700000000.${String(i).padStart(6, "0")}`,
    },
    ...overrides,
  };
}

/** A frame as the Slack gateway Worker deposits it, signed with `depositKey`. */
function frame(payload: unknown, depositKey = DEPOSIT_KEY): MailboxFrame {
  const body = new TextEncoder().encode(JSON.stringify(payload));
  return {
    headers: {
      "content-type": "application/json",
      [SLACK_DEPOSIT_HEADER]: "1",
      [SLACK_SIGNATURE_HEADER]: depositSignature(body, depositKey),
    },
    body,
  };
}

type OnFrame = (frame: MailboxFrame) => Promise<{ status: number }>;

/**
 * A relay mailbox: frames deposited while nothing drains it wait, and opening
 * a drain replays every frame not yet acknowledged, in order. A frame whose
 * delivery answered 2xx or a terminal 4xx is acknowledged.
 */
function fakeMailbox() {
  const queue: MailboxFrame[] = [];
  let onFrame: OnFrame | null = null;
  const statuses: number[] = [];
  const pump = async () => {
    while (onFrame && queue.length > 0) {
      const { status } = await onFrame(queue[0]);
      statuses.push(status);
      if (status >= 500) return;
      queue.shift();
    }
  };
  const open = (handler: OnFrame) => {
    onFrame = handler;
    void pump();
    return {
      stop: () => {
        onFrame = null;
      },
      attempts: 4,
    };
  };
  return {
    open,
    statuses,
    async deposit(...frames: MailboxFrame[]) {
      queue.push(...frames);
      await pump();
    },
    /** Deposit without draining: the instance is stopped. */
    hold(...frames: MailboxFrame[]) {
      queue.push(...frames);
    },
    async settle() {
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

function adapter(
  mailbox: ReturnType<typeof fakeMailbox>,
  api = fakeApi(),
  options: {
    chats?: ReturnType<typeof fakeChats>;
    readGate?: SlackReadGate;
    cloud?: SlackAppCloud;
    clock?: TestClock.TestClock;
    accountLinked?: ConstructorParameters<typeof SlackAppAdapter>[0]["accountLinked"];
    /** The connection stops the adapter as soon as it hears a fault. */
    stopOnFault?: boolean;
  } = {},
) {
  const chats = options.chats ?? fakeChats();
  const faults: string[] = [];
  let stop = () => {};
  const a = drainable(
    new SlackAppAdapter({
      channel: "slack_app",
      teamId: TEAM,
      botUserId: BOT,
      depositKey: DEPOSIT_KEY,
      api,
      cloud: options.cloud ?? fakeCloud(),
      onFault: ({ kind }) => {
        faults.push(kind);
        if (options.stopOnFault) stop();
      },
      ...(options.readGate
        ? { gates: { history: options.readGate, replies: options.readGate } }
        : {}),
      ...(options.clock ? { clock: options.clock } : {}),
      ...(options.accountLinked ? { accountLinked: options.accountLinked } : {}),
    }),
  );
  a.onInbound(chats.accept);
  // The instance's drain hands frames to the connection while it runs.
  const start = a.start.bind(a);
  stop = a.stop.bind(a);
  let drain: { stop(): void } | null = null;
  a.start = () => {
    start();
    drain = mailbox.open((f) => a.handleFrame(f));
  };
  a.stop = () => {
    drain?.stop();
    drain = null;
    stop();
  };
  return { adapter: a, delivered: chats.delivered, faults, api, chats };
}

describe("Slack app account links", () => {
  const link = (overrides: Record<string, unknown> = {}) => ({
    type: "rome_account_link",
    team_id: TEAM,
    personId: "person-1",
    account: {
      id: "U1MEI",
      name: "Mei Lin",
      picture: "https://avatars.slack-edge.com/2026/mei_512.png",
    },
    ...overrides,
  });

  it("hands on the account Slack named and tells that account in a direct message", async () => {
    const mailbox = fakeMailbox();
    const linked = rs.fn(async () => "Connected.");
    const { adapter: a, api, delivered } = adapter(mailbox, fakeApi(), { accountLinked: linked });
    await a.start();
    await mailbox.deposit(frame(link()));
    await mailbox.settle();
    expect(mailbox.statuses).toEqual([200]);
    expect(linked).toHaveBeenCalledWith({
      personId: "person-1",
      teamId: TEAM,
      userId: "U1MEI",
      name: "Mei Lin",
      avatarUrl: "https://avatars.slack-edge.com/2026/mei_512.png",
    });
    expect(api.openDirectMessage).toHaveBeenCalledWith(TEAM, "U1MEI");
    expect(api.postMessage).toHaveBeenCalledWith(TEAM, {
      channel: "D_NEW",
      markdown: "Connected.",
    });
    expect(delivered).toHaveLength(0);
  });

  it("acknowledges a link it took even when a stop cuts its answer short", async () => {
    const mailbox = fakeMailbox();
    const linked = rs.fn(async () => "Connected.");
    const api = fakeApi({ openDirectMessage: rs.fn(() => Effect.never) });
    const { adapter: a } = adapter(mailbox, api, { accountLinked: linked });
    await a.start();
    await mailbox.deposit(frame(link()));
    a.stop();
    await mailbox.settle();
    expect(mailbox.statuses).toEqual([200]);
    expect(linked).toHaveBeenCalledTimes(1);
  });

  it("takes a link whose owner is still answering when the adapter stops", async () => {
    const mailbox = fakeMailbox();
    let answer: (text: string) => void = () => {};
    const linked = rs.fn(() => new Promise<string>((resolve) => (answer = resolve)));
    const { adapter: a } = adapter(mailbox, fakeApi(), { accountLinked: linked });
    await a.start();
    const delivered = mailbox.deposit(frame(link()));
    await new Promise((resolve) => setTimeout(resolve, 0));
    a.stop();
    answer("Connected.");
    await delivered;
    await mailbox.settle();
    expect(mailbox.statuses).toEqual([200]);
    expect(linked).toHaveBeenCalledTimes(1);
  });

  it("keeps no picture that Slack does not host, and sends nothing when there is no answer", async () => {
    const mailbox = fakeMailbox();
    const linked = rs.fn(async () => null);
    const { adapter: a, api } = adapter(mailbox, fakeApi(), { accountLinked: linked });
    await a.start();
    await mailbox.deposit(
      frame(link({ account: { id: "U1MEI", picture: "https://evil.test/x" } })),
    );
    expect(linked).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "U1MEI", name: null, avatarUrl: null }),
    );
    expect(api.postMessage).not.toHaveBeenCalled();
  });

  it("refuses a link of another workspace, one it cannot read, and one not signed for this Rome", async () => {
    const mailbox = fakeMailbox();
    const linked = rs.fn(async () => "Connected.");
    const { adapter: a } = adapter(mailbox, fakeApi(), { accountLinked: linked });
    await a.start();
    await mailbox.deposit(
      frame(link({ team_id: "T_OTHER" })),
      frame(link({ personId: "" })),
      frame(link({ account: { id: "not an id" } })),
      frame(link(), "another-key"),
    );
    // Another workspace's link is left to the connection that holds it.
    expect(mailbox.statuses).toEqual([401, 400, 400, 401]);
    expect(linked).not.toHaveBeenCalled();
  });

  it("answers 200 when the direct message fails, so the link is not delivered again", async () => {
    const mailbox = fakeMailbox();
    const api = fakeApi({
      openDirectMessage: rs.fn(() =>
        Effect.fail(new SlackUnreachable({ message: "slack down", cause: null })),
      ),
    });
    const { adapter: a } = adapter(mailbox, api, { accountLinked: async () => "Connected." });
    await a.start();
    await mailbox.deposit(frame(link()));
    expect(mailbox.statuses).toEqual([200]);
  });
});

describe("Slack app direct messages (R4)", () => {
  it("delivers 20 of 20 direct messages once each, in the direct message they came from", async () => {
    const mailbox = fakeMailbox();
    const { adapter: a, delivered } = adapter(mailbox);
    await a.start();
    for (let i = 0; i < 20; i++) await mailbox.deposit(frame(dmEvent(i)));
    // Slack retries and the relay redelivers: every event arrives again.
    for (let i = 0; i < 20; i++) await mailbox.deposit(frame(dmEvent(i)));

    expect(delivered).toHaveLength(20);
    expect(new Set(delivered.map((m) => m.messageId)).size).toBe(20);
    for (const message of delivered) {
      expect(message).toMatchObject({
        channel: "slack_app",
        chatId: "D_GUARDIAN",
        senderId: "T_A/U_GUARDIAN",
        senderDisplayName: "Ouou",
        senderAvatarUrl: "https://avatars.slack-edge.com/ouou_72.png",
        thread: { kind: "dm" },
        addressing: "direct",
      });
    }
  });

  it("reacts with Slack's name for the emoji, to the message's own timestamp", async () => {
    const mailbox = fakeMailbox();
    const { adapter: a, api } = adapter(mailbox);
    await a.start();
    await a.react("C_TEAM" as never, "1700000000.000100:1700000000.000200", "👍");
    expect(api.addReaction).toHaveBeenCalledWith(TEAM, {
      channel: "C_TEAM",
      timestamp: "1700000000.000200",
      name: "+1",
    });
    await a.react("D_GUARDIAN" as never, "1.0", "👌");
    expect(api.addReaction).toHaveBeenCalledWith(TEAM, {
      channel: "D_GUARDIAN",
      timestamp: "1.0",
      name: "ok_hand",
    });
    await expect(a.react("D_GUARDIAN" as never, "1.0", "🦄")).rejects.toThrow("no emoji name");
    await expect(a.react("D_GUARDIAN" as never, "not-a-ts", "👍")).rejects.toThrow(
      "not a Slack message id",
    );
  });

  it("replies in the same direct message through Slack's Web API", async () => {
    const mailbox = fakeMailbox();
    const { adapter: a, api } = adapter(mailbox);
    await a.start();
    const receipt = await a.send("D_GUARDIAN" as never, { text: "hello" } as never);
    expect(api.postMessage).toHaveBeenCalledWith(TEAM, {
      channel: "D_GUARDIAN",
      markdown: "hello",
      threadTs: undefined,
    });
    expect(receipt).toMatchObject({ chatId: "D_GUARDIAN", messageId: "2.0" });
  });

  it("hears nothing but direct messages someone said", async () => {
    const mailbox = fakeMailbox();
    const { adapter: a, delivered } = adapter(mailbox);
    await a.start();
    const base = dmEvent(1);
    await mailbox.deposit(
      frame({ ...base, event_id: "E1", event: { ...base.event, user: BOT } }),
      frame({ ...base, event_id: "E3", event: { ...base.event, subtype: "message_changed" } }),
      frame({ ...base, event_id: "E5", event: { ...base.event, type: "app_mention" } }),
    );
    expect(delivered).toHaveLength(0);
  });

  it("hands over an author from another workspace under that workspace", async () => {
    const mailbox = fakeMailbox();
    const userName = rs
      .fn<SlackAppWebApi["userName"]>()
      .mockReturnValue(Effect.succeed({ displayName: "Ouou", username: "ouou" }));
    const { adapter: a, delivered } = adapter(mailbox, fakeApi({ userName }));
    await a.start();
    const base = dmEvent(1);
    await mailbox.deposit(
      frame({ ...base, event_id: "E1", event: { ...base.event, user_team: "T_OTHER" } }),
    );
    userName.mockReturnValue(
      Effect.succeed({ displayName: "Ann", username: "ann", teamId: "T_EXTERNAL" }),
    );
    const second = dmEvent(2, {});
    await mailbox.deposit(
      frame({
        ...second,
        event: { ...second.event, user: "U_ANN", team: TEAM, source_team: "T_EXTERNAL" },
      }),
    );
    expect(delivered.map((m) => m.senderId)).toEqual(["T_OTHER/U_GUARDIAN", "T_EXTERNAL/U_ANN"]);
  });

  it("asks Slack's directory again when its answer named no workspace", async () => {
    const mailbox = fakeMailbox();
    const userName = rs
      .fn<SlackAppWebApi["userName"]>()
      .mockReturnValueOnce(Effect.succeed({ displayName: "Ouou", username: "ouou" }))
      .mockReturnValue(Effect.succeed({ displayName: "Ouou", username: "ouou", teamId: "T_GRID" }));
    const { adapter: a, delivered } = adapter(mailbox, fakeApi({ userName }));
    await a.start();
    const base = dmEvent(1);
    await mailbox.deposit(
      frame({ ...base, event_id: "E1", event: { ...base.event, user_team: "E_ORG" } }),
    );
    await mailbox.deposit();
    expect(mailbox.statuses).toEqual([500, 200]);
    expect(delivered.map((m) => m.senderId)).toEqual(["T_GRID/U_GUARDIAN"]);
  });

  it("names a Grid member of the app's workspace there, whatever their home workspace", async () => {
    const mailbox = fakeMailbox();
    const api = fakeApi({
      userName: rs.fn(() =>
        Effect.succeed({
          displayName: "Ouou",
          username: "ouou",
          teamId: "T_HOME",
          teams: ["T_HOME", TEAM],
        }),
      ),
    });
    const { adapter: a, delivered } = adapter(mailbox, api);
    await a.start();
    const base = dmEvent(1);
    await mailbox.deposit(
      frame({ ...base, event_id: "E1" }),
      frame({ ...dmEvent(2), event: { ...dmEvent(2).event, user_team: "T_POSTED_IN" } }),
    );
    expect(delivered.map((m) => m.senderId)).toEqual(["T_A/U_GUARDIAN", "T_POSTED_IN/U_GUARDIAN"]);
  });

  it("holds a message that names another workspace but not its author's", async () => {
    const mailbox = fakeMailbox();
    const userName = rs.fn(() => Effect.succeed({ displayName: "Ouou", username: "ouou" }));
    const { adapter: a, delivered } = adapter(mailbox, fakeApi({ userName }));
    await a.start();
    const base = dmEvent(1);
    await mailbox.deposit(
      frame({ ...base, event: { ...base.event, team: TEAM, source_team: "T_EXTERNAL" } }),
    );
    expect(delivered).toHaveLength(0);
    expect(mailbox.statuses).toEqual([500]);
  });

  it("names an author Slack places only in an Enterprise Grid org under their own workspace", async () => {
    const mailbox = fakeMailbox();
    const api = fakeApi({
      userName: rs.fn(() =>
        Effect.succeed({ displayName: "Ouou", username: "ouou", teamId: "T_GRID" }),
      ),
    });
    const { adapter: a, delivered } = adapter(mailbox, api);
    await a.start();
    const base = dmEvent(1);
    await mailbox.deposit(
      frame({ ...base, event_id: "E1", event: { ...base.event, user_team: "E_ORG" } }),
    );
    expect(delivered.map((m) => m.senderId)).toEqual(["T_GRID/U_GUARDIAN"]);
  });

  it("holds a message from an Enterprise Grid author until Slack's directory names their workspace", async () => {
    const mailbox = fakeMailbox();
    const userName = rs
      .fn<SlackAppWebApi["userName"]>()
      .mockReturnValueOnce(
        Effect.fail(new SlackUnreachable({ message: "users.info timed out", cause: null })),
      )
      .mockReturnValue(Effect.succeed({ displayName: "Ouou", username: "ouou", teamId: "T_GRID" }));
    const { adapter: a, delivered } = adapter(mailbox, fakeApi({ userName }));
    await a.start();
    const base = dmEvent(1);
    const held = frame({ ...base, event_id: "E1", event: { ...base.event, user_team: "E_ORG" } });
    await mailbox.deposit(held);
    expect(delivered).toHaveLength(0);
    await mailbox.deposit();
    expect(mailbox.statuses).toEqual([500, 200]);
    expect(delivered.map((m) => m.senderId)).toEqual(["T_GRID/U_GUARDIAN"]);
  });

  it("reports a removed app as a refused credential once Rome Cloud let go of the workspace", async () => {
    const mailbox = fakeMailbox();
    const { adapter: a, faults } = adapter(mailbox, fakeApi(), {
      cloud: fakeCloud(() => Effect.succeed([])),
    });
    await a.start();
    await mailbox.deposit(frame({ ...dmEvent(1), event: { type: "app_uninstalled" } }));
    expect(faults).toEqual(["credential"]);
  });

  it("takes a removal event whose report stops the adapter", async () => {
    const mailbox = fakeMailbox();
    const { adapter: a, faults } = adapter(mailbox, fakeApi(), {
      cloud: fakeCloud(() => Effect.promise(async () => [])),
      stopOnFault: true,
    });
    await a.start();
    await mailbox.deposit(frame({ ...dmEvent(1), event: { type: "app_uninstalled" } }));
    await mailbox.settle();
    expect(faults).toEqual(["credential"]);
    expect(mailbox.statuses).toEqual([200]);
  });

  it("reports the connection down when Rome Cloud cannot say whether it still holds the workspace", async () => {
    const mailbox = fakeMailbox();
    const { adapter: a, faults } = adapter(mailbox, fakeApi(), {
      cloud: fakeCloud(() =>
        Effect.fail(new SlackUnreachable({ message: "unreachable", cause: null })),
      ),
    });
    await a.start();
    await mailbox.deposit(
      frame({ ...dmEvent(1), event: { type: "tokens_revoked", tokens: { bot: [BOT] } } }),
    );
    expect(faults).toEqual(["transport"]);
  });

  it("keeps a connection whose workspace outlived a removal that waited in the mailbox, and hears what follows", async () => {
    const mailbox = fakeMailbox();
    const { adapter: a, faults, delivered } = adapter(mailbox);
    await a.start();
    await mailbox.deposit(
      frame({ ...dmEvent(1), event_id: "Ev_old1", event: { type: "app_uninstalled" } }),
      frame({
        ...dmEvent(2),
        event_id: "Ev_old2",
        event: { type: "tokens_revoked", tokens: { bot: [BOT] } },
      }),
      frame(dmEvent(3)),
    );
    expect(faults).toEqual([]);
    // The direct message after a repair is heard, as the first one after it.
    expect(delivered.map((m) => m.text)).toEqual(["message 3"]);
  });
});

function mentionEvent(i: number, event: Record<string, unknown> = {}) {
  return {
    type: "event_callback",
    team_id: TEAM,
    api_app_id: "A_ROME",
    event_id: `EvM${i}`,
    event: {
      type: "app_mention",
      channel_type: "channel",
      channel: "C_TEAM",
      user: "U_MEMBER",
      text: `<@${BOT}> question ${i}`,
      ts: `1700000100.${String(i).padStart(6, "0")}`,
      ...event,
    },
  };
}

describe("Slack app mentions in a group (R5)", () => {
  it("hands over 10 of 10 mentions once each, as a mention in the group", async () => {
    const mailbox = fakeMailbox();
    const { adapter: a, delivered } = adapter(mailbox);
    await a.start();
    for (let i = 0; i < 10; i++) await mailbox.deposit(frame(mentionEvent(i)));
    for (let i = 0; i < 10; i++) await mailbox.deposit(frame(mentionEvent(i)));

    expect(delivered).toHaveLength(10);
    expect(new Set(delivered.map((m) => m.messageId)).size).toBe(10);
    for (const [i, message] of delivered.entries()) {
      expect(message).toMatchObject({
        chatId: "C_TEAM",
        senderId: "T_A/U_MEMBER",
        text: `question ${i}`,
        thread: { kind: "group" },
        addressing: "mention",
      });
    }
  });

  it("replies in a thread under the mention", async () => {
    const mailbox = fakeMailbox();
    const { adapter: a, delivered, api } = adapter(mailbox);
    await a.start();
    await mailbox.deposit(frame(mentionEvent(1)));
    const mention = delivered[0];

    await a.send(mention.chatId, { text: "answer", replyToMessageId: mention.messageId } as never);
    expect(api.postMessage).toHaveBeenCalledWith(TEAM, {
      channel: "C_TEAM",
      markdown: "answer",
      threadTs: "1700000100.000001",
    });
  });

  it("answers a mention inside an existing thread in that thread", async () => {
    const mailbox = fakeMailbox();
    const { adapter: a, delivered, api } = adapter(mailbox);
    await a.start();
    await mailbox.deposit(frame(mentionEvent(2, { thread_ts: "1700000050.000000" })));
    const mention = delivered[0];
    expect(mention.replyTo).toEqual({ messageId: "1700000050.000000" });

    await a.send(mention.chatId, { text: "answer", replyToMessageId: mention.messageId } as never);
    expect(api.postMessage).toHaveBeenCalledWith(TEAM, {
      channel: "C_TEAM",
      markdown: "answer",
      threadTs: "1700000050.000000",
    });
  });

  it("hears a message that is only its mention, in the group and in a thread", async () => {
    const mailbox = fakeMailbox();
    const { adapter: a, delivered } = adapter(mailbox);
    await a.start();
    await mailbox.deposit(
      frame(mentionEvent(1, { text: `<@${BOT}>` })),
      frame(mentionEvent(2, { text: ` <@${BOT}> `, thread_ts: "1700000100.000001" })),
    );
    expect(delivered.map((m) => m.text)).toEqual(["@Rome", "@Rome"]);
  });

  it("does not answer or hand over a group message that does not mention it", async () => {
    const mailbox = fakeMailbox();
    const { adapter: a, delivered } = adapter(mailbox);
    await a.start();
    const unmentioned = mentionEvent(3, { type: "message", text: "lunch?" });
    await mailbox.deposit(frame(unmentioned));

    expect(mailbox.statuses).toEqual([200]);
    expect(delivered).toHaveLength(0);
  });
});

const INSTALLATION = "6f1c2a9e-3b7d-4e21-9a0f-5c8d7e6b4a31";
/** Slack's whole answer about an account of the workspace `TEAM`. */
const OF_THE_WORKSPACE = {
  displayName: "Tao",
  username: "tao",
  teamId: TEAM,
  guest: false,
  bot: false,
  deleted: false,
} as const;

/** The installation reported for the sender of `payload`, deposited with
 *  the Worker's installation id, when Slack answers `answer` about them. */
async function reportedFor(
  payload: Record<string, unknown>,
  answer: SlackMember | SlackUnreachable,
) {
  const mailbox = fakeMailbox();
  const userName = rs.fn<SlackAppWebApi["userName"]>(() =>
    answer instanceof SlackUnreachable ? Effect.fail(answer) : Effect.succeed(answer),
  );
  const { adapter: a, chats } = adapter(mailbox, fakeApi({ userName }));
  await a.start();
  await mailbox.deposit(frame({ ...payload, rome_installation_id: INSTALLATION }));
  expect(chats.senders).toHaveLength(1);
  return chats.senders[0]?.installation;
}

describe("Slack app reports the installation its sender belongs to", () => {
  it("reports it for an account of the workspace, in a direct message and in a group", async () => {
    expect(await reportedFor(dmEvent(1), OF_THE_WORKSPACE)).toBe(INSTALLATION);
    expect(await reportedFor(mentionEvent(1), OF_THE_WORKSPACE)).toBe(INSTALLATION);
  });

  it("reports it for an Enterprise Grid account that Slack says is of the workspace", async () => {
    const grid = {
      ...OF_THE_WORKSPACE,
      teamId: "E_ORG",
      teams: ["T_HOME", TEAM],
    };
    expect(await reportedFor(dmEvent(1), grid)).toBe(INSTALLATION);
  });

  it("reports none for an Enterprise Grid account whose teams leave out the workspace", async () => {
    const grid = { ...OF_THE_WORKSPACE, teamId: "E_ORG", teams: ["T_OTHER"] };
    expect(await reportedFor(dmEvent(1), grid)).toBeUndefined();
  });

  it("reports none for a guest, a bot or a deleted account of the workspace", async () => {
    expect(await reportedFor(dmEvent(1), { ...OF_THE_WORKSPACE, guest: true })).toBeUndefined();
    expect(await reportedFor(dmEvent(1), { ...OF_THE_WORKSPACE, bot: true })).toBeUndefined();
    expect(await reportedFor(dmEvent(1), { ...OF_THE_WORKSPACE, deleted: true })).toBeUndefined();
  });

  it("reports none for an account of another workspace, in a shared chat or a direct message", async () => {
    const other = { ...OF_THE_WORKSPACE, teamId: "T_EXTERNAL" };
    const shared = mentionEvent(1, { user_team: "T_EXTERNAL", team: TEAM });
    expect(await reportedFor(shared, other)).toBeUndefined();
    expect(await reportedFor(dmEvent(1), other)).toBeUndefined();
  });

  it("reports none, and still hands the message over, while Slack has not answered", async () => {
    expect(
      await reportedFor(
        dmEvent(1),
        new SlackUnreachable({ message: "users.info timed out", cause: null }),
      ),
    ).toBeUndefined();
  });

  it("reports none when Slack's answer leaves out a mark, never the app's own workspace", async () => {
    const { guest: _guest, ...noGuestMark } = OF_THE_WORKSPACE;
    expect(await reportedFor(dmEvent(1), noGuestMark)).toBeUndefined();
    const { deleted: _deleted, ...noDeletedMark } = OF_THE_WORKSPACE;
    expect(await reportedFor(dmEvent(1), noDeletedMark)).toBeUndefined();
    // The message names the app's own workspace; Slack's answer names none.
    const { teamId: _teamId, ...noWorkspace } = OF_THE_WORKSPACE;
    const ownTeam = mentionEvent(1, { user_team: TEAM, team: TEAM });
    expect(await reportedFor(ownTeam, noWorkspace)).toBeUndefined();
  });

  it("reports none for a post made through an app, even as an account of the workspace", async () => {
    expect(
      await reportedFor(mentionEvent(1, { bot_id: "B_WORKFLOW" }), OF_THE_WORKSPACE),
    ).toBeUndefined();
    const botMessage = mentionEvent(2, {
      user: undefined,
      bot_id: "B_WORKFLOW",
      subtype: "bot_message",
      team: TEAM,
    });
    expect(await reportedFor(botMessage, OF_THE_WORKSPACE)).toBeUndefined();
  });

  it("reports none when the Worker names no installation", async () => {
    const mailbox = fakeMailbox();
    const userName = rs.fn<SlackAppWebApi["userName"]>(() => Effect.succeed(OF_THE_WORKSPACE));
    const { adapter: a, chats } = adapter(mailbox, fakeApi({ userName }));
    await a.start();
    await mailbox.deposit(frame(dmEvent(1)), frame({ ...dmEvent(2), rome_installation_id: "" }));
    expect(chats.senders.map((sender) => sender.installation)).toEqual([undefined, undefined]);
  });
});

describe("Slack app events for its own posts", () => {
  it("hands over no event for its own post in a direct message, and sends nothing", async () => {
    const mailbox = fakeMailbox();
    const { adapter: a, delivered, api } = adapter(mailbox);
    await a.start();
    const own = dmEvent(5, {});
    await mailbox.deposit(
      frame({ ...own, event: { ...own.event, user: BOT, bot_id: "B_ROME", text: "Rome's reply" } }),
    );

    expect(mailbox.statuses).toEqual([200]);
    expect(delivered).toHaveLength(0);
    expect(api.postMessage).not.toHaveBeenCalled();
  });

  it("drops its own post in a group, and still hears another bot that mentions it", async () => {
    const mailbox = fakeMailbox();
    const { adapter: a, chats } = adapter(mailbox);
    await a.start();
    await mailbox.deposit(
      frame(mentionEvent(7, { user: BOT, bot_id: "B_ROME" })),
      frame(mentionEvent(8, { user: "U_OTHER_BOT", bot_id: "B_OTHER" })),
      frame(mentionEvent(9)),
    );
    expect(chats.senders).toMatchObject([
      { accountId: "T_A/U_OTHER_BOT", viaApp: true },
      { accountId: expect.not.stringContaining("BOT") },
    ]);
    expect(chats.senders[1]).not.toHaveProperty("viaApp");
  });

  it("hears a workflow's mention, which Slack sends as a bot_message with no user", async () => {
    const mailbox = fakeMailbox();
    const { adapter: a, delivered } = adapter(mailbox);
    await a.start();
    const event = mentionEvent(9, { subtype: "bot_message", bot_id: "B_WORKFLOW" });
    delete (event.event as { user?: string }).user;
    await mailbox.deposit(frame(event));
    expect(delivered.map((m) => m.senderId)).toEqual(["T_A/B_WORKFLOW"]);
  });
});

describe("Slack app while the instance is stopped (R6)", () => {
  it("answers each of 20 messages sent during a stop once, after restart", async () => {
    const mailbox = fakeMailbox();
    const first = adapter(mailbox);
    await first.adapter.start();
    await first.adapter.stop();

    for (let i = 0; i < 20; i++) mailbox.hold(frame(dmEvent(i)));
    // A Slack retry of the same events lands in the mailbox too.
    for (let i = 0; i < 5; i++) mailbox.hold(frame(dmEvent(i)));

    const restarted = adapter(mailbox);
    await restarted.adapter.start();
    await mailbox.settle();
    expect(restarted.delivered.map((m) => m.text)).toEqual(
      Array.from({ length: 20 }, (_, i) => `message ${i}`),
    );
  });
});

describe("Slack app acknowledging its mailbox", () => {
  it("tells the mailbox a message arrived only once Chats has it on record", async () => {
    const mailbox = fakeMailbox();
    const chats = fakeChats();
    chats.refusing = true;
    const { adapter: a, delivered, faults } = adapter(mailbox, fakeApi(), { chats });
    await a.start();

    await mailbox.deposit(frame(dmEvent(1)));
    expect(mailbox.statuses).toEqual([500]);
    expect(delivered).toHaveLength(0);
    expect(faults).toEqual([]);

    // The mailbox kept the frame and delivers it again.
    chats.refusing = false;
    await mailbox.deposit();
    expect(mailbox.statuses).toEqual([500, 200]);
    expect(delivered.map((m) => m.text)).toEqual(["message 1"]);
  });

  it("lets the mailbox deliver again a message refused while recording stopped, without reporting the connection down", async () => {
    const mailbox = fakeMailbox();
    const chats = fakeChats();
    const { adapter: a, delivered, faults } = adapter(mailbox, fakeApi(), { chats });
    let swapping = true;
    a.onInbound(async (message) => {
      if (swapping) throw new RecordingStopped();
      await chats.accept(message);
    });
    await a.start();

    await mailbox.deposit(frame(dmEvent(1)));
    expect(mailbox.statuses).toEqual([503]);
    expect(faults).toEqual([]);

    swapping = false;
    await mailbox.deposit();
    expect(mailbox.statuses).toEqual([503, 200]);
    expect(delivered.map((m) => m.text)).toEqual(["message 1"]);
  });

  it("answers the mailbox only after the delivery settles", async () => {
    const mailbox = fakeMailbox();
    let settle = () => {};
    const { adapter: a } = adapter(mailbox);
    a.onInbound(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
    );
    await a.start();
    const answered = a.handleFrame(frame(dmEvent(1)));
    let status: number | undefined;
    void answered.then((answer) => {
      status = answer.status;
    });
    await mailbox.settle();
    expect(status).toBeUndefined();
    settle();
    await expect(answered).resolves.toEqual({ status: 200 });
  });

  it("hands a message Slack delivers again to Chats, which has it once", async () => {
    const mailbox = fakeMailbox();
    const chats = fakeChats();
    const first = adapter(mailbox, fakeApi(), { chats });
    await first.adapter.start();
    await mailbox.deposit(frame(dmEvent(1)));
    await first.adapter.stop();

    const restarted = adapter(mailbox, fakeApi(), { chats });
    await restarted.adapter.start();
    await mailbox.deposit(frame(dmEvent(1)));
    expect(mailbox.statuses).toEqual([200, 200]);
    expect(chats.delivered.map((m) => m.text)).toEqual(["message 1"]);
  });
});

describe("Slack app frames the Worker did not deposit for this Rome (R7)", () => {
  it("drops 10 of 10 frames not signed with this Rome's deposit key", async () => {
    const mailbox = fakeMailbox();
    const { adapter: a, delivered } = adapter(mailbox);
    await a.start();
    for (let i = 0; i < 10; i++) await mailbox.deposit(frame(dmEvent(i), `wrong-${i}`));
    expect(delivered).toHaveLength(0);
    expect(mailbox.statuses).toEqual(Array(10).fill(401));
  });

  it("drops 20 of 20 frames of another workspace", async () => {
    const mailbox = fakeMailbox();
    const { adapter: a, delivered } = adapter(mailbox);
    await a.start();
    for (let i = 0; i < 10; i++) {
      // Signed with another Rome's key, for its workspace.
      await mailbox.deposit(frame({ ...dmEvent(i), team_id: "T_B" }, "deposit-key-b"));
      // Signed with this Rome's key, for a workspace this connection does not hold.
      await mailbox.deposit(frame({ ...dmEvent(100 + i), team_id: "T_B" }));
    }
    expect(delivered).toHaveLength(0);
    // Neither is this connection's, so the next connection is asked.
    expect(mailbox.statuses).toEqual(Array(20).fill(401));
  });

  it("drops a frame with no signature", async () => {
    const mailbox = fakeMailbox();
    const { adapter: a, delivered } = adapter(mailbox);
    await a.start();
    const signed = frame(dmEvent(1));
    await mailbox.deposit({ headers: { [SLACK_DEPOSIT_HEADER]: "1" }, body: signed.body });
    expect(mailbox.statuses).toEqual([401]);
    expect(delivered).toHaveLength(0);
  });
});

describe("Slack app Web API", () => {
  /** The Worker's client, its requests going to `worker`. */
  const workerApi = (
    worker: Parameters<typeof fakeWorker>[0],
    bearer: () => Promise<string | null> = async () => "instance-jwt",
  ) => createSlackAppWebApi("http://slack-gateway.test", { http: fakeWorker(worker), bearer });

  it("sends every method to the Worker, naming the workspace, with the instance's token and no Slack token", async () => {
    const calls: HttpClientRequest.HttpClientRequest[] = [];
    const api = createSlackAppWebApi("http://slack-gateway.test:8787/ignored", {
      http: fakeWorker((request) => {
        calls.push(request);
        return Response.json({ ok: true, ts: "1.0", channel: { id: "D1" }, user: { name: "n" } });
      }),
      bearer: async () => "instance-jwt",
    });
    await run(
      Effect.all([
        api.postMessage(TEAM, { channel: "D1", markdown: "hi" }),
        api.openDirectMessage(TEAM, "U1"),
        api.userName(TEAM, "U1"),
        api.conversationHistory(TEAM, { channel: "C1", limit: 15 }),
        api.conversationReplies(TEAM, { channel: "C1", ts: "1.0", limit: 15 }),
        api.memberChannels(TEAM, { limit: 200 }),
      ]),
    );
    expect(calls.map((call) => call.url)).toEqual(
      [
        "chat.postMessage",
        "conversations.open",
        "users.info",
        "conversations.history",
        "conversations.replies",
        "users.conversations",
      ].map((method) => `http://slack-gateway.test:8787/v1/slack/${method}`),
    );
    for (const call of calls) {
      expect(call.headers.authorization).toBe("Bearer instance-jwt");
      expect(call.headers["x-slack-team"]).toBe(TEAM);
    }
    expect(bodyOf(calls[0] as HttpClientRequest.HttpClientRequest)).toEqual({
      channel: "D1",
      markdown_text: "hi",
    });
  });

  it("reads a member's workspace and the marks Slack gives them alongside their name", async () => {
    const member = (user: Record<string, unknown>) =>
      run(workerApi(() => Response.json({ ok: true, user })).userName(TEAM, "U1"));
    expect(
      await member({
        name: "ann",
        real_name: "Ann Lee",
        team_id: "T_HOME",
        enterprise_user: { teams: ["T_HOME", "T_OTHER"] },
        is_restricted: false,
        is_ultra_restricted: false,
        is_bot: false,
        deleted: false,
      }),
    ).toEqual({
      displayName: "Ann Lee",
      username: "ann",
      teamId: "T_HOME",
      teams: ["T_HOME", "T_OTHER"],
      guest: false,
      bot: false,
      deleted: false,
    });
    // Only a picture Slack hosts.
    const pictured = "https://avatars.slack-edge.com/2026-01-01/ann_72.png";
    expect(await member({ name: "ann", profile: { image_72: pictured } })).toEqual(
      expect.objectContaining({ avatarUrl: pictured }),
    );
    expect(
      (await member({ name: "ann", profile: { image_72: "https://evil.example/ann.png" } }))
        .avatarUrl,
    ).toBeUndefined();
    expect(await member({ name: "g", is_restricted: true, is_ultra_restricted: false })).toEqual(
      expect.objectContaining({ guest: true }),
    );
    expect(await member({ name: "g", is_ultra_restricted: true })).toEqual(
      expect.objectContaining({ guest: true }),
    );
    expect(await member({ name: "x", is_bot: true, deleted: true })).toEqual(
      expect.objectContaining({ bot: true, deleted: true }),
    );
    expect(await member({ name: "g", is_restricted: false, is_ultra_restricted: false })).toEqual(
      expect.objectContaining({ guest: false }),
    );
    expect(await member({ name: "g", is_restricted: false })).not.toHaveProperty("guest");
    expect(
      await member({ name: "g", is_restricted: "yes", is_ultra_restricted: false }),
    ).not.toHaveProperty("guest");
  });

  it("leaves a mark out when Slack's answer does not carry it", async () => {
    const api = workerApi(() => Response.json({ ok: true, user: { name: "ann", is_bot: "yes" } }));
    expect(await run(api.userName(TEAM, "U1"))).toEqual({ username: "ann" });
  });

  it("reads a workspace the Worker no longer holds for this Rome as a refused credential", async () => {
    const api = workerApi(() => Response.json({ error: "not_bound" }, { status: 403 }));
    const refused = await run(
      Effect.flip(api.postMessage(TEAM, { channel: "D1", markdown: "hi" })),
    );
    expect(refused).toBeInstanceOf(SlackCredentialRefused);
  });

  it("reads this Rome not signed in to Rome Cloud as a passing fault, never a refused Slack credential", async () => {
    const asked: unknown[] = [];
    const noBearer = workerApi(
      () => {
        asked.push(1);
        return Response.json({ ok: true });
      },
      async () => null,
    );
    const workerRefused = workerApi(() =>
      Response.json({ error: "unauthorized" }, { status: 401 }),
    );
    for (const api of [noBearer, workerRefused]) {
      const refused = await run(
        Effect.flip(api.postMessage(TEAM, { channel: "D1", markdown: "hi" })),
      );
      expect(refused).toBeInstanceOf(RomeCloudUnavailable);
    }
    expect(asked).toEqual([]);
  });

  it("passes on Slack's own refusal", async () => {
    const api = workerApi(() => Response.json({ ok: false, error: "channel_not_found" }));
    const refused = await run(
      Effect.flip(api.postMessage(TEAM, { channel: "C_GONE", markdown: "hi" })),
    );
    expect(refused).toMatchObject({ code: "channel_not_found" });
  });

  it("reads a Worker that does not answer, or does not finish its answer, in 15 seconds as unreachable", async () => {
    const stalled = () => new Response(new ReadableStream({ start() {} }), { status: 200 });
    for (const api of [workerApi(() => Effect.never), workerApi(stalled)]) {
      const refused = await onTestClock(
        Effect.gen(function* () {
          const posting = yield* Effect.forkChild(
            Effect.flip(api.postMessage(TEAM, { channel: "D1", markdown: "hi" })),
          );
          yield* TestClock.adjust(15_000);
          return yield* Fiber.join(posting);
        }),
      );
      expect(refused).toBeInstanceOf(SlackUnreachable);
    }
  });

  it("waits out one wait Slack asks of a post, up to 30 seconds", async () => {
    const asked: number[] = [];
    const answers = [
      new Response(null, { status: 429, headers: { "retry-after": "2" } }),
      Response.json({ ok: true, ts: "1.0" }),
    ];
    const api = workerApi(() =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        asked.push(now);
        return answers.shift() as Response;
      }),
    );
    const posted = await onTestClock(
      Effect.gen(function* () {
        const posting = yield* Effect.forkChild(
          api.postMessage(TEAM, { channel: "D1", markdown: "hi" }),
        );
        yield* settled;
        yield* TestClock.adjust(2_000);
        return yield* Fiber.join(posting);
      }),
    );
    expect(posted).toEqual({ ts: "1.0" });
    expect(asked).toEqual([0, 2_000]);

    // Slack's wait is taken from the headers, whatever its body does.
    const stalled = workerApi(
      () =>
        new Response(new ReadableStream({ start() {} }), {
          status: 429,
          headers: { "retry-after": "120" },
        }),
    );
    const stalledRefusal = await run(
      Effect.flip(stalled.conversationHistory(TEAM, { channel: "C1", limit: 15 })),
    );
    expect(stalledRefusal).toBeInstanceOf(SlackTooSoon);

    const tooLong = workerApi(
      () => new Response(null, { status: 429, headers: { "retry-after": "31" } }),
    );
    const refused = await run(
      Effect.flip(tooLong.postMessage(TEAM, { channel: "D1", markdown: "hi" })),
    );
    expect(refused).toMatchObject({ code: "ratelimited" });
  });
});

describe("Slack app messages only one member sees", () => {
  it("asks the Worker for chat.postEphemeral naming the chat, the thread and the member", async () => {
    const calls: HttpClientRequest.HttpClientRequest[] = [];
    const api = createSlackAppWebApi("http://slack-gateway.test", {
      http: fakeWorker((request) => {
        calls.push(request);
        return Response.json({ ok: true, message_ts: "1.0" });
      }),
      bearer: async () => "jwt",
    });

    await run(
      api.postEphemeral(TEAM, {
        channel: "C1",
        user: "U_ALICE",
        markdown: "Sign in here",
        threadTs: "1700000000.000001",
      }),
    );

    expect(calls.map((call) => ({ url: call.url, body: bodyOf(call) }))).toEqual([
      {
        url: "http://slack-gateway.test/v1/slack/chat.postEphemeral",
        body: {
          channel: "C1",
          user: "U_ALICE",
          markdown_text: "Sign in here",
          thread_ts: "1700000000.000001",
        },
      },
    ]);
  });

  it("posts it in the thread of the message it answers, to the member the sender id names, and nothing in the chat", async () => {
    const api = fakeApi();
    const { adapter: a } = adapter(fakeMailbox(), api);
    await a.start();

    await a.sendOnlyTo("C1" as never, `${TEAM}/U_ALICE`, "Sign in here", {
      replyToMessageId: "1700000000.000001:1700000000.000002",
    });

    expect(api.postEphemeral).toHaveBeenCalledWith(TEAM, {
      channel: "C1",
      user: "U_ALICE",
      markdown: "Sign in here",
      threadTs: "1700000000.000001",
    });
    expect(api.postMessage).not.toHaveBeenCalled();
  });

  it("posts an answer to a message at the top of the chat in the chat, starting no thread", async () => {
    const api = fakeApi();
    const { adapter: a } = adapter(fakeMailbox(), api);
    await a.start();

    await a.sendOnlyTo("C1" as never, `${TEAM}/U_ALICE`, "Sign in here", {
      replyToMessageId: "1700000000.000001",
    });

    expect(api.postEphemeral).toHaveBeenCalledWith(TEAM, {
      channel: "C1",
      user: "U_ALICE",
      markdown: "Sign in here",
      threadTs: undefined,
    });
  });

  it("refuses a member who is not in the chat as a refused private message", async () => {
    const api = fakeApi({
      postEphemeral: rs.fn(() => Effect.fail(slackRefusal("user_not_in_channel"))),
    });
    const { adapter: a } = adapter(fakeMailbox(), api);
    await a.start();

    await expect(
      a.sendOnlyTo("C1" as never, `${TEAM}/U_ALICE`, "Sign in here"),
    ).rejects.toMatchObject({ name: "PrivateMessageRefused", accountId: `${TEAM}/U_ALICE` });
    expect(api.postMessage).not.toHaveBeenCalled();
  });
});

/**
 * Slack's side of one direct message: every message said there, whether or
 * not the instance heard it, answered as conversations.history pages are,
 * newest first, at most `limit` before `latest`.
 */
function fakeSlackHistory() {
  const said: SlackWireMessage[] = [];
  const calls: Array<{ channel: string; latest?: string }> = [];
  const conversationHistory = rs.fn(
    (_teamId: string, input: { channel: string; latest?: string; limit: number }) =>
      Effect.sync(() => {
        calls.push({ channel: input.channel, ...(input.latest ? { latest: input.latest } : {}) });
        const older = said
          .filter((m) => input.latest === undefined || Number(m.ts) < Number(input.latest))
          .sort((a, b) => Number(b.ts) - Number(a.ts));
        return { messages: older.slice(0, input.limit), hasMore: older.length > input.limit };
      }),
  );
  return {
    calls,
    said,
    conversationHistory,
    /** A message said in Slack, by the member or by Rome's bot. */
    say(i: number, by: "member" | "bot" = "member", ts?: string): SlackWireMessage {
      const message = {
        ts: ts ?? `1700000000.${String(i).padStart(6, "0")}`,
        user: by === "bot" ? BOT : "U_GUARDIAN",
        ...(by === "bot" ? { bot_id: "B_ROME" } : {}),
        text: `message ${i}`,
      };
      said.push(message);
      return message;
    },
  };
}

/** A gate that never waits, so a test reads as often as it likes. */
function openGate(): SlackReadGate {
  return new SlackReadGate({ intervalMs: 0, maxWaitMs: 0 });
}

function historyAdapter(
  mailbox: ReturnType<typeof fakeMailbox>,
  slack: ReturnType<typeof fakeSlackHistory>,
  options: {
    gate?: SlackReadGate;
    userName?: SlackAppWebApi["userName"];
    clock?: TestClock.TestClock;
  } = {},
) {
  const api = fakeApi({
    conversationHistory: slack.conversationHistory,
    ...(options.userName ? { userName: options.userName } : {}),
  });
  return adapter(mailbox, api, {
    readGate: options.gate ?? openGate(),
    ...(options.clock ? { clock: options.clock } : {}),
  });
}

const texts = (messages: ChannelMessage[]) => messages.map((m) => m.text);

describe("Slack app reads a direct message (R13)", () => {
  it("reads a Grid member under the workspace they were heard under", async () => {
    const slack = fakeSlackHistory();
    slack.say(1);
    const userName = rs.fn(() =>
      Effect.succeed({
        displayName: "Ouou",
        username: "ouou",
        teamId: "T_HOME",
        teams: ["T_HOME", TEAM],
      }),
    );
    const mailbox = fakeMailbox();
    const { adapter: a, delivered } = historyAdapter(mailbox, slack, { userName });
    await a.start();
    const base = dmEvent(1);
    await mailbox.deposit(frame({ ...base, event: { ...base.event, user_team: "T_HOME" } }));

    const read = await a.readHistory("D_GUARDIAN" as never, { limit: 10 });
    expect([...delivered, ...read].map((m) => m.senderId)).toEqual([
      "T_HOME/U_GUARDIAN",
      "T_HOME/U_GUARDIAN",
    ]);
  });

  it("names an author from another workspace the same when read as when heard, while the directory fails", async () => {
    const slack = fakeSlackHistory();
    Object.assign(slack.say(1), { user: "U_EXTERNAL" });
    const userName = rs
      .fn<SlackAppWebApi["userName"]>()
      .mockReturnValue(Effect.fail(new SlackUnreachable({ message: "timed out", cause: null })));
    const mailbox = fakeMailbox();
    const { adapter: a, delivered } = historyAdapter(mailbox, slack, { userName });
    await a.start();
    const base = dmEvent(1);
    await mailbox.deposit(
      frame({ ...base, event: { ...base.event, user: "U_EXTERNAL", user_team: "T_OTHER" } }),
    );

    const read = await a.readHistory("D_GUARDIAN" as never, { limit: 10 });
    expect([...delivered, ...read].map((m) => m.senderId)).toEqual([
      "T_OTHER/U_EXTERNAL",
      "T_OTHER/U_EXTERNAL",
    ]);
  });

  it("names an author from another workspace the same when read as when heard", async () => {
    const slack = fakeSlackHistory();
    Object.assign(slack.say(1), { user: "U_EXTERNAL" });
    const userName = rs.fn(() =>
      Effect.succeed({
        displayName: "Ann",
        username: "ann",
        teamId: "T_OTHER",
      }),
    );
    const mailbox = fakeMailbox();
    const { adapter: a, delivered } = historyAdapter(mailbox, slack, { userName });
    await a.start();
    const base = dmEvent(1);
    await mailbox.deposit(
      frame({ ...base, event: { ...base.event, user: "U_EXTERNAL", user_team: "T_OTHER" } }),
    );

    const read = await a.readHistory("D_GUARDIAN" as never, { limit: 10 });
    expect([...delivered, ...read].map((m) => m.senderId)).toEqual([
      "T_OTHER/U_EXTERNAL",
      "T_OTHER/U_EXTERNAL",
    ]);
  });

  it("reads Rome's own post in the app's workspace when Slack names only an org on it", async () => {
    const slack = fakeSlackHistory();
    Object.assign(slack.say(1, "bot"), { user_team: "E_ORG" });
    const { adapter: a } = historyAdapter(fakeMailbox(), slack);
    await a.start();

    const read = await a.readHistory("D_GUARDIAN" as never, { limit: 10 });
    expect(read.map((m) => m.senderId)).toEqual(["T_A/U_BOT"]);
  });

  it("reads from Slack on every read, since the connection keeps no copy of the chat", async () => {
    const slack = fakeSlackHistory();
    for (let i = 1; i <= 10; i++) slack.say(i, i % 2 === 0 ? "bot" : "member");
    const mailbox = fakeMailbox();
    const { adapter: a } = historyAdapter(mailbox, slack);
    await a.start();

    const first = await a.readHistory("D_GUARDIAN" as never, { limit: 10 });
    expect(texts(first)).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((i) => `message ${i}`));
    expect(first[0]).toMatchObject({ direction: "outbound", senderId: "T_A/U_BOT" });
    expect(first[1]).toMatchObject({
      direction: "inbound",
      senderId: "T_A/U_GUARDIAN",
      senderDisplayName: "Ouou",
      thread: { kind: "dm" },
    });
    expect(slack.calls).toHaveLength(1);

    const again = await a.readHistory("D_GUARDIAN" as never, { limit: 10 });
    expect(again).toEqual(first);
    expect(slack.calls).toHaveLength(2);
  });

  it("pages back from the oldest message a read answered", async () => {
    const slack = fakeSlackHistory();
    for (let i = 1; i <= 12; i++) slack.say(i, i % 3 === 0 ? "bot" : "member");
    const mailbox = fakeMailbox();
    const { adapter: a } = historyAdapter(mailbox, slack);
    await a.start();
    const older = await a.readHistory("D_GUARDIAN" as never, {
      olderThan: "1700000000.000007",
      limit: 3,
    });
    expect(texts(older)).toEqual(["message 6", "message 5", "message 4"]);
  });

  it("answers a read without the names Slack is slow to give, asking once per author", async () => {
    const clock = testClock();
    const slack = fakeSlackHistory();
    for (let i = 1; i <= 7; i++) slack.say(i);
    const userName = rs.fn(() => Effect.never);
    const { adapter: a } = historyAdapter(fakeMailbox(), slack, { userName, clock });
    await a.start();
    const reading = a.readHistory("D_GUARDIAN" as never, { limit: 7 });
    await advance(clock, 3_000);
    const read = await reading;
    expect(read).toHaveLength(7);
    expect(read[0]?.senderDisplayName).toBeUndefined();
    expect(userName).toHaveBeenCalledTimes(1);
  });

  it("keeps a name Slack gives after a read stopped waiting for it", async () => {
    const clock = testClock();
    const slack = fakeSlackHistory();
    slack.say(1);
    const userName = rs.fn<SlackAppWebApi["userName"]>(() =>
      Effect.succeed({ displayName: "Ouou", username: "ouou", teamId: TEAM }).pipe(
        Effect.delay(5_000),
      ),
    );
    const { adapter: a } = historyAdapter(fakeMailbox(), slack, { userName, clock });
    await a.start();
    const first = a.readHistory("D_GUARDIAN" as never, { limit: 1 });
    await advance(clock, 3_000);
    expect((await first)[0]?.senderDisplayName).toBeUndefined();
    await advance(clock, 2_000);
    const again = await a.readHistory("D_GUARDIAN" as never, { limit: 1 });
    expect(again[0]?.senderDisplayName).toBe("Ouou");
    expect(userName).toHaveBeenCalledTimes(1);
  });

  it("reports nothing Slack answers about an account after the connection stopped", async () => {
    const clock = testClock();
    const slack = fakeSlackHistory();
    slack.say(1);
    const userName = rs.fn<SlackAppWebApi["userName"]>(() =>
      Effect.fail(slackRefusal("token_revoked")).pipe(Effect.delay(5_000)),
    );
    const { adapter: a, faults } = historyAdapter(fakeMailbox(), slack, { userName, clock });
    await a.start();
    const read = a.readHistory("D_GUARDIAN" as never, { limit: 1 });
    await advance(clock, 3_000);
    await read;
    a.stop();
    await advance(clock, 2_000);
    expect(faults).toEqual([]);
  });

  it("keeps Slack's answer about an account for five minutes, then asks again", async () => {
    const clock = testClock();
    const slack = fakeSlackHistory();
    slack.say(1);
    const userName = rs
      .fn<SlackAppWebApi["userName"]>()
      .mockReturnValueOnce(Effect.succeed({ displayName: "Ouou", username: "ouou", teamId: TEAM }))
      .mockReturnValue(Effect.succeed({ displayName: "Ann", username: "ann", teamId: TEAM }));
    const { adapter: a } = historyAdapter(fakeMailbox(), slack, { userName, clock });
    await a.start();
    const nameRead = async () =>
      (await a.readHistory("D_GUARDIAN" as never, { limit: 1 }))[0]?.senderDisplayName;

    expect(await nameRead()).toBe("Ouou");
    await advance(clock, 5 * 60 * 1000 - 1);
    expect(await nameRead()).toBe("Ouou");
    await advance(clock, 1);
    expect(await nameRead()).toBe("Ann");
    expect(userName).toHaveBeenCalledTimes(2);
  });

  it("hears an account that left the workspace as still in it for five minutes, then as gone", async () => {
    const clock = testClock();
    const userName = rs
      .fn<SlackAppWebApi["userName"]>()
      .mockReturnValueOnce(Effect.succeed({ displayName: "Ouou", username: "ouou", teamId: TEAM }))
      .mockReturnValue(
        Effect.succeed({ displayName: "Ouou", username: "ouou", teamId: "T_OTHER" }),
      );
    const mailbox = fakeMailbox();
    const { adapter: a, delivered } = adapter(mailbox, fakeApi({ userName }), { clock });
    await a.start();

    await mailbox.deposit(frame(dmEvent(1)));
    await advance(clock, 5 * 60 * 1000 - 1);
    await mailbox.deposit(frame(dmEvent(2)));
    await advance(clock, 1);
    await mailbox.deposit(frame(dmEvent(3)));
    expect(delivered.map((m) => m.senderId)).toEqual([
      `${TEAM}/U_GUARDIAN`,
      `${TEAM}/U_GUARDIAN`,
      "T_OTHER/U_GUARDIAN",
    ]);
    expect(userName).toHaveBeenCalledTimes(2);
  });

  it("asks Slack once about an account that a read and a message need at the same time", async () => {
    const slack = fakeSlackHistory();
    slack.say(1);
    let answer: (member: { displayName: string; username: string; teamId: string }) => void =
      () => {};
    const userName = rs.fn<SlackAppWebApi["userName"]>(() =>
      Effect.promise(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      ),
    );
    const mailbox = fakeMailbox();
    const { adapter: a, delivered } = historyAdapter(mailbox, slack, { userName });
    await a.start();

    const read = a.readHistory("D_GUARDIAN" as never, { limit: 1 });
    await rs.waitFor(() => expect(userName).toHaveBeenCalled());
    const heard = mailbox.deposit(frame(dmEvent(2)));
    await mailbox.settle();
    answer({ displayName: "Ouou", username: "ouou", teamId: TEAM });
    const [page] = await Promise.all([read, heard]);
    expect([page[0]?.senderDisplayName, delivered[0]?.senderDisplayName]).toEqual(["Ouou", "Ouou"]);
    expect(userName).toHaveBeenCalledTimes(1);
  });

  it("says where to read on when a page holds only messages it does not read", async () => {
    const slack = fakeSlackHistory();
    const mailbox = fakeMailbox();
    const { adapter: a } = historyAdapter(mailbox, slack);
    await a.start();
    slack.say(1);
    // Sixteen joins above it: a page of 15 keeps none.
    for (let i = 2; i <= 17; i++) {
      (slack.say(i) as { subtype?: string }).subtype = "channel_join";
    }

    await expect(a.readHistory("D_GUARDIAN" as never, { limit: 15 })).rejects.toThrow(
      "Read on with olderThan=1700000000.000003",
    );
  });

  it("counts toward a forward read's limit only messages within its time bound", async () => {
    const slack = fakeSlackHistory();
    const mailbox = fakeMailbox();
    const { adapter: a } = historyAdapter(mailbox, slack);
    await a.start();
    const said = Array.from({ length: 10 }, (_, i) =>
      slack.say(i + 1, "member", `${1700000000 + i + 1}.000000`),
    );
    for (let i = 1; i <= 10; i++) {
      const event = dmEvent(i);
      await mailbox.deposit(frame({ ...event, event: { ...event.event, ts: said[i - 1].ts } }));
    }

    const read = await a.readHistory("D_GUARDIAN" as never, {
      newerThan: said[0].ts,
      since: new Date((1700000000 + 5) * 1000),
      limit: 2,
    });
    expect(texts(read)).toEqual(["message 6", "message 5"]);
  });

  it("reads forward when one page reaches the read's time bound", async () => {
    const slack = fakeSlackHistory();
    const mailbox = fakeMailbox();
    const { adapter: a } = historyAdapter(mailbox, slack);
    await a.start();
    const said = Array.from({ length: 30 }, (_, i) =>
      slack.say(i + 1, "member", `${1700000000 + i + 1}.000000`),
    );

    const read = await a.readHistory("D_GUARDIAN" as never, {
      newerThan: said[0].ts,
      since: new Date((1700000000 + 25) * 1000),
      limit: 2,
    });
    expect(texts(read)).toEqual(["message 26", "message 25"]);
  });

  it("reads on from a broadcast reply's id, which names its thread too", async () => {
    const slack = fakeSlackHistory();
    const mailbox = fakeMailbox();
    const { adapter: a } = historyAdapter(mailbox, slack);
    await a.start();
    const said = Array.from({ length: 5 }, (_, i) => slack.say(i + 1));
    Object.assign(said[2], { subtype: "thread_broadcast", thread_ts: said[0].ts });

    const all = await a.readHistory("D_GUARDIAN" as never, { limit: 10 });
    const broadcast = all.find((message) => message.text === "message 3");
    expect(broadcast?.messageId).toBe(`${said[0].ts}:${said[2].ts}`);

    const older = await a.readHistory("D_GUARDIAN" as never, {
      olderThan: broadcast?.messageId,
      limit: 10,
    });
    expect(texts(older)).toEqual(["message 2", "message 1"]);
    const newer = await a.readHistory("D_GUARDIAN" as never, {
      newerThan: broadcast?.messageId,
      limit: 10,
    });
    expect(texts(newer)).toEqual(["message 5", "message 4"]);
  });

  it("reads below its own upper bound when a newer message was heard", async () => {
    const slack = fakeSlackHistory();
    const mailbox = fakeMailbox();
    const { adapter: a } = historyAdapter(mailbox, slack);
    await a.start();
    // One message a second, the newest heard live with nothing known before it.
    for (let i = 1; i <= 20; i++) slack.say(i, "member", `${1700000000 + i}.000000`);
    await mailbox.deposit(
      frame({ ...dmEvent(20), event: { ...dmEvent(20).event, ts: "1700000020.000000" } }),
    );

    const read = await a.readHistory("D_GUARDIAN" as never, {
      until: new Date(1_700_000_005_000),
      limit: 3,
    });
    expect(texts(read)).toEqual(["message 5", "message 4", "message 3"]);
  });

  it("refuses a read of a chat the app may not read, naming it", async () => {
    const mailbox = fakeMailbox();
    const api = fakeApi({
      conversationHistory: rs.fn(() => Effect.fail(slackRefusal("missing_scope"))),
    });
    const { adapter: a } = adapter(mailbox, api, { readGate: openGate() });
    await a.start();
    await expect(a.readHistory("D_GONE" as never, { limit: 5 })).rejects.toThrow(
      /may not read chat D_GONE \(missing_scope\)/,
    );
  });
});

describe("Slack app reads take turns with Slack's allowance (R13)", () => {
  it("holds a read up to a minute for Slack's next turn, hearing messages meanwhile, and refuses one that would wait longer", async () => {
    const clock = testClock();
    const slack = fakeSlackHistory();
    slack.say(1);
    const mailbox = fakeMailbox();
    const gate = new SlackReadGate({ intervalMs: 60_000, maxWaitMs: 60_000 });
    const { adapter: a, delivered } = historyAdapter(mailbox, slack, { gate, clock });
    await a.start();
    await a.readHistory("D_GUARDIAN" as never, { limit: 5 });

    const waiting = a.readHistory("D_GUARDIAN" as never, {
      olderThan: "1700000000.000050",
      limit: 5,
    });
    await advance(clock, 0);
    expect(slack.calls).toHaveLength(1);
    await expect(a.readHistory("D_OTHER" as never, { limit: 5 })).rejects.toThrow(
      /Try again in 120 seconds/,
    );

    // A message arrives while the read waits, and is handed over once.
    slack.say(2);
    await mailbox.deposit(frame(dmEvent(2)));
    expect(texts(delivered)).toEqual(["message 2"]);

    await advance(clock, 60_000);
    expect(texts(await waiting)).toEqual(["message 2", "message 1"]);
    expect(texts(delivered)).toEqual(["message 2"]);

    // The refused read booked no turn: the next read waits one turn, not two.
    const next = a.readHistory("D_OTHER" as never, { limit: 5 });
    await advance(clock, 60_000);
    await expect(next).resolves.toBeDefined();
  });
});

describe("Slack app reads Slack refused as too soon", () => {
  /** A page that answers `answers` in turn, each an Effect, noting when it
   *  was asked. */
  function pages<A, E>(asked: number[], ...answers: Array<Effect.Effect<A, E>>) {
    return Effect.flatMap(Clock.currentTimeMillis, (now) => {
      asked.push(now);
      return (answers.length > 1 ? answers.shift() : answers[0]) as Effect.Effect<A, E>;
    });
  }

  /** The time the next `ms` of `fiber`'s life ends at. */
  const after = <A, E>(ms: number, fiber: Fiber.Fiber<A, E>) =>
    Effect.andThen(TestClock.adjust(ms), Fiber.join(fiber));

  it("waits out Slack's Retry-After and asks again", async () => {
    const asked: number[] = [];
    const answers = [
      new Response(null, { status: 429, headers: { "retry-after": "1" } }),
      Response.json({ ok: true, messages: [{ ts: "1.0", text: "root", user: "U1" }] }),
    ];
    const api = createSlackAppWebApi("http://fake-slack.test", {
      http: fakeWorker(() =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          asked.push(now);
          return answers.shift() as Response;
        }),
      ),
      bearer: async () => "instance-jwt",
    });
    const gate = new SlackReadGate({ intervalMs: 300, maxWaitMs: 60_000 });

    const read = await onTestClock(
      Effect.gen(function* () {
        const reading = yield* Effect.forkChild(
          gate.run(api.conversationReplies("t", { channel: "C1", ts: "1.0", limit: 15 })),
        );
        yield* settled;
        return yield* after(1_000, reading);
      }),
    );
    expect(read.messages.map((m) => m.text)).toEqual(["root"]);
    expect(asked).toEqual([0, 1_000]);
  });

  it("asks for a read that waited its turn a turn after the one before", async () => {
    const asked: number[] = [];
    const gate = new SlackReadGate({ intervalMs: 300, maxWaitMs: 300 });
    const page = pages(asked, Effect.succeed("page"));

    const read = await onTestClock(
      Effect.gen(function* () {
        const both = yield* Effect.forkChild(
          Effect.all([gate.run(page), gate.run(page)], { concurrency: "unbounded" }),
        );
        return yield* after(300, both);
      }),
    );
    expect(read).toEqual(["page", "page"]);
    expect(asked).toEqual([0, 300]);
  });

  it("books the next read a turn after a retry Slack asked for, not after the first ask", async () => {
    const asked: number[] = [];
    const page = pages(asked, Effect.fail(tooSoon(5_000)), Effect.succeed("page"));
    const gate = new SlackReadGate({ intervalMs: 60_000, maxWaitMs: 60_000 });

    await onTestClock(
      Effect.gen(function* () {
        expect(yield* after(10_000, yield* Effect.forkChild(gate.run(page)))).toBe("page");
        expect(yield* after(60_000, yield* Effect.forkChild(gate.run(page)))).toBe("page");
      }),
    );
    expect(asked).toEqual([0, 5_000, 65_000]);
  });

  it("holds a read booked before Slack asked for a wait until the retry's turn has passed", async () => {
    const asked: number[] = [];
    const page = pages(
      asked,
      Effect.fail(tooSoon(5_000)).pipe(Effect.delay(1_000)),
      Effect.succeed("page"),
    );
    const gate = new SlackReadGate({ intervalMs: 60_000, maxWaitMs: 60_000 });

    await onTestClock(
      Effect.gen(function* () {
        const both = yield* Effect.forkChild(
          Effect.all([gate.run(page), gate.run(page)], { concurrency: "unbounded" }),
        );
        expect(yield* after(70_000, both)).toEqual(["page", "page"]);
        // A read after them waits a turn after the held read's ask.
        expect(yield* after(60_000, yield* Effect.forkChild(gate.run(page)))).toBe("page");
      }),
    );
    expect(asked).toEqual([0, 6_000, 66_000, 126_000]);
  });

  it("books no turn for a retry it refuses, so the next read waits only Slack's cooldown", async () => {
    const gate = new SlackReadGate({ intervalMs: 60_000, maxWaitMs: 60_000 });
    const [refused, next] = await onTestClock(
      Effect.all([
        Effect.flip(gate.run(Effect.fail(tooSoon(90_000)))),
        Effect.flip(gate.run(Effect.succeed("page"))),
      ]),
    );
    expect(refused.message).toMatch(/Try again in 90 seconds/);
    expect(next.message).toMatch(/Try again in 90 seconds/);
  });

  it("keeps Slack's cooldown when the retry is refused too", async () => {
    const asked: number[] = [];
    const busy = pages(
      asked,
      Effect.fail(tooSoon(5_000)).pipe(Effect.delay(4_000)),
      Effect.fail(tooSoon(60_000)).pipe(Effect.delay(4_000)),
      Effect.succeed("page"),
    );
    const gate = new SlackReadGate({ intervalMs: 60_000, maxWaitMs: 60_000 });

    await onTestClock(
      Effect.gen(function* () {
        const refused = yield* after(13_000, yield* Effect.forkChild(Effect.flip(gate.run(busy))));
        expect(refused.message).toMatch(/Try again in 60 seconds/);
        expect(yield* after(60_000, yield* Effect.forkChild(gate.run(busy)))).toBe("page");
      }),
    );
    expect(asked).toEqual([0, 9_000, 73_000]);
  });

  it("refuses at once a read that arrives while a retry waits and would wait too long", async () => {
    const page = pages([], Effect.fail(tooSoon(60_000)), Effect.succeed("page"));
    const gate = new SlackReadGate({ intervalMs: 60_000, maxWaitMs: 90_000 });

    await onTestClock(
      Effect.gen(function* () {
        const first = yield* Effect.forkChild(gate.run(page));
        yield* TestClock.adjust(1_000);
        const refused = yield* Effect.flip(gate.run(page));
        expect(refused.message).toMatch(/Try again in 119 seconds/);
        expect(yield* after(60_000, first)).toBe("page");
      }),
    );
  });

  it("refuses a read whose Retry-After would take it past its limit, without asking Slack again", async () => {
    const asked: unknown[] = [];
    const api = createSlackAppWebApi("http://fake-slack.test", {
      http: fakeWorker(() => {
        asked.push(1);
        return new Response(null, { status: 429, headers: { "retry-after": "20" } });
      }),
      bearer: async () => "instance-jwt",
    });
    const gate = new SlackReadGate({ intervalMs: 300, maxWaitMs: 500 });

    const refused = await onTestClock(
      Effect.flip(gate.run(api.conversationReplies("t", { channel: "C1", ts: "1.0", limit: 15 }))),
    );
    expect(refused.message).toMatch(/Try again in 20 seconds/);
    expect(asked).toHaveLength(1);
  });
});

describe("Slack app in the channels it is a member of", () => {
  const NEWS = { id: "C_NEWS", name: "news", isPrivate: false };
  const OPS = { id: "G_OPS", name: "ops", isPrivate: true };

  function channelApi(overrides: Partial<SlackAppWebApi> = {}) {
    const history = fakeSlackHistory();
    return fakeApi({
      memberChannels: rs.fn(() => Effect.succeed({ channels: [OPS, NEWS] })),
      conversationHistory: history.conversationHistory,
      ...overrides,
    });
  }

  it("sends to a channel by the name people use for it", async () => {
    const api = channelApi();
    const { adapter: a } = adapter(fakeMailbox(), api, { readGate: openGate() });
    await a.start();

    const receipt = await a.send("#news" as never, { text: "hello" });
    await a.send("#News:1700000000.000001" as never, { text: "in thread" });

    expect(api.postMessage).toHaveBeenNthCalledWith(1, TEAM, {
      channel: "C_NEWS",
      markdown: "hello",
      threadTs: undefined,
    });
    expect(api.postMessage).toHaveBeenNthCalledWith(2, TEAM, {
      channel: "C_NEWS",
      markdown: "in thread",
      threadTs: "1700000000.000001",
    });
    expect(receipt.chatId).toBe("C_NEWS");
    // Each send by name reads the listing again.
    expect(api.memberChannels).toHaveBeenCalledTimes(2);
  });

  it("sends by a name to the channel that holds it now, after a rename gave it to another", async () => {
    let channels = [OPS, NEWS];
    const api = channelApi({ memberChannels: rs.fn(() => Effect.succeed({ channels })) });
    const { adapter: a } = adapter(fakeMailbox(), api, { readGate: openGate() });
    await a.start();
    await a.send("#news" as never, { text: "first" });

    // #news is renamed #general, and #ops takes the name #news.
    channels = [
      { ...NEWS, name: "general" },
      { ...OPS, name: "news" },
    ];
    await a.send("#news" as never, { text: "second" });

    expect(api.postMessage).toHaveBeenNthCalledWith(2, TEAM, {
      channel: "G_OPS",
      markdown: "second",
      threadTs: undefined,
    });
  });

  it("refuses a name no channel it is a member of has, saying so", async () => {
    const api = channelApi();
    const { adapter: a } = adapter(fakeMailbox(), api, { readGate: openGate() });
    await a.start();

    await expect(a.send("#random" as never, { text: "hi" })).rejects.toThrow(
      "Rome's Slack app is not a member of a channel named #random",
    );
    expect(api.postMessage).not.toHaveBeenCalled();
  });

  it("reads a channel it is a member of from Slack, newest first, by name or id", async () => {
    const said: SlackWireMessage[] = [1, 2, 3].map((i) => ({
      ts: `1700000000.00000${i}`,
      user: "U_MEMBER",
      text: `news ${i}`,
    }));
    const api = channelApi({
      conversationHistory: rs.fn(() =>
        Effect.succeed({ messages: [...said].reverse(), hasMore: false }),
      ),
    });
    const { adapter: a } = adapter(fakeMailbox(), api, { readGate: openGate() });
    await a.start();

    const byName = await a.readHistory("#news" as never, { limit: 10 });

    expect(texts(byName)).toEqual(["news 3", "news 2", "news 1"]);
    expect(byName[0]).toMatchObject({ chatId: "C_NEWS", thread: { kind: "group" } });
    expect(api.conversationHistory).toHaveBeenCalledWith(
      TEAM,
      expect.objectContaining({ channel: "C_NEWS" }),
    );
  });

  it("reads a thread from Slack's replies, its root included, newest first", async () => {
    const api = channelApi({
      conversationReplies: rs.fn(() =>
        Effect.succeed({
          messages: [
            {
              ts: "1700000000.000001",
              user: "U_MEMBER",
              text: "root",
              thread_ts: "1700000000.000001",
            },
            {
              ts: "1700000000.000002",
              user: "U_GUARDIAN",
              text: "reply",
              thread_ts: "1700000000.000001",
            },
            {
              ts: "1700000000.000003",
              user: BOT,
              text: "rome says",
              thread_ts: "1700000000.000001",
            },
          ],
        }),
      ),
    });
    const { adapter: a } = adapter(fakeMailbox(), api, { readGate: openGate() });
    await a.start();

    const thread = await a.readHistory("C_NEWS:1700000000.000001" as never, { limit: 10 });
    const older = await a.readHistory("C_NEWS:1700000000.000001" as never, {
      olderThan: "1700000000.000001:1700000000.000003",
      limit: 10,
    });

    expect(texts(thread)).toEqual(["rome says", "reply", "root"]);
    expect(thread[0]).toMatchObject({ direction: "outbound" });
    expect(thread[1]?.messageId).toBe("1700000000.000001:1700000000.000002");
    expect(texts(older)).toEqual(["reply", "root"]);
  });

  it("reads a thread longer than Slack's page of 15 on from newerThan, each page asking Slack from there", async () => {
    const root = "1700000000.000100";
    // 20 replies after the root: Slack answers 15 a page, oldest first, from
    // `oldest` when it names one.
    const all = Array.from({ length: 21 }, (_, i) => ({
      ts: `1700000000.${String(100 + i).padStart(6, "0")}`,
      user: "U_MEMBER",
      text: `message ${i}`,
      thread_ts: root,
    }));
    const conversationReplies = rs.fn(
      (_token: string, input: { oldest?: string; limit: number }) => {
        const after = all.filter((wire) => !input.oldest || wire.ts > input.oldest);
        // Slack always answers the root first.
        const page = [all[0], ...after.filter((wire) => wire.ts !== root)].slice(0, input.limit);
        return Effect.succeed({
          messages: page as typeof all,
          ...(after.length > input.limit ? { nextCursor: "more" } : {}),
        });
      },
    );
    const api = channelApi({ conversationReplies });
    const { adapter: a } = adapter(fakeMailbox(), api, { readGate: openGate() });
    await a.start();

    const first = await a.readHistory(`C_NEWS:${root}` as never, { limit: 100 });
    const newest = first[0]?.messageId as string;
    const second = await a.readHistory(`C_NEWS:${root}` as never, {
      newerThan: newest,
      limit: 100,
    });
    const last = await a.readHistory(`C_NEWS:${root}` as never, {
      newerThan: second[0]?.messageId as string,
      limit: 100,
    });
    const fromStart = await a.readHistory(`C_NEWS:${root}` as never, { limit: 3 });
    // A read on from a message, bounded above too, still answers the messages
    // just after it, so reading on from its newest skips none.
    const onUntil = await a.readHistory(`C_NEWS:${root}` as never, {
      newerThan: root,
      until: new Date(1_800_000_000_000),
      limit: 3,
    });

    expect(texts(first)).toHaveLength(15);
    expect(texts(first).at(-1)).toBe("message 0");
    expect(texts(second)).toEqual(
      [
        "message 15",
        "message 16",
        "message 17",
        "message 18",
        "message 19",
        "message 20",
      ].reverse(),
    );
    expect(last).toEqual([]);
    expect(conversationReplies).toHaveBeenNthCalledWith(
      2,
      TEAM,
      expect.objectContaining({ oldest: "1700000000.000114" }),
    );
    // With no bound, a thread is read from its start, as Slack reads it.
    expect(texts(fromStart)).toEqual(["message 2", "message 1", "message 0"]);
    expect(texts(onUntil)).toEqual(["message 3", "message 2", "message 1"]);
  });

  it("says where to read on when a page of a thread held nothing Rome reads, rather than end the thread", async () => {
    const root = "1700000000.000100";
    const files = Array.from({ length: 15 }, (_, i) => ({
      ts: `1700000000.${String(101 + i).padStart(6, "0")}`,
      user: "U_MEMBER",
      text: "",
      subtype: "file_share",
      thread_ts: root,
    }));
    const api = channelApi({
      conversationReplies: rs.fn(() => Effect.succeed({ messages: files, nextCursor: "more" })),
    });
    const { adapter: a } = adapter(fakeMailbox(), api, { readGate: openGate() });
    await a.start();

    await expect(
      a.readHistory(`C_NEWS:${root}` as never, { newerThan: root, limit: 100 }),
    ).rejects.toThrow("Read on with newerThan=1700000000.000115");
  });

  it("reads a thread in the same minute as a page of history, since Slack paces each method on its own", async () => {
    const root = "1700000000.000005";
    const api = channelApi({
      conversationHistory: rs.fn(() =>
        Effect.succeed({
          messages: [{ ts: "1700000000.000004", user: "U_MEMBER", text: "in the channel" }],
          hasMore: false,
        }),
      ),
      conversationReplies: rs.fn(() =>
        Effect.succeed({
          messages: [{ ts: root, user: "U_MEMBER", text: "root", thread_ts: root }],
        }),
      ),
    });
    const pace = () => new SlackReadGate({ intervalMs: 60_000, maxWaitMs: 0 });
    const a = drainable(
      new SlackAppAdapter({
        channel: "slack_app",
        teamId: TEAM,
        botUserId: BOT,
        depositKey: DEPOSIT_KEY,
        api,
        cloud: fakeCloud(),
        gates: { history: pace(), replies: pace() },
      }),
    );
    await a.start();

    const history = await a.readHistory("C_NEWS" as never, { limit: 10 });
    const thread = await a.readHistory(`C_NEWS:${root}` as never, { limit: 10 });

    expect(texts(history)).toEqual(["in the channel"]);
    expect(texts(thread)).toEqual(["root"]);
  });

  it("reads a thread and a page of history ending at its root as two calls to Slack", async () => {
    const root = "1700000000.000005";
    const api = channelApi({
      conversationHistory: rs.fn(() =>
        Effect.succeed({
          messages: [{ ts: "1700000000.000004", user: "U_MEMBER", text: "before the root" }],
          hasMore: false,
        }),
      ),
      conversationReplies: rs.fn(() =>
        Effect.succeed({
          messages: [{ ts: root, user: "U_MEMBER", text: "root", thread_ts: root }],
        }),
      ),
    });
    const { adapter: a } = adapter(fakeMailbox(), api, { readGate: openGate() });
    await a.start();

    const [thread, history] = await Promise.all([
      a.readHistory(`C_NEWS:${root}` as never, { limit: 10 }),
      a.readHistory("C_NEWS" as never, { olderThan: root, limit: 10 }),
    ]);

    expect(texts(thread)).toEqual(["root"]);
    expect(texts(history)).toEqual(["before the root"]);
    expect(api.conversationReplies).toHaveBeenCalledTimes(1);
    expect(api.conversationHistory).toHaveBeenCalledTimes(1);
  });

  it("keeps direct messages and mentions working in a workspace connected with the old scopes, and asks for approval for the rest", async () => {
    const missing = () => Effect.fail(slackRefusal("missing_scope"));
    const api = channelApi({ memberChannels: rs.fn(missing), conversationHistory: rs.fn(missing) });
    const { adapter: a, delivered } = adapter(fakeMailbox(), api, { readGate: openGate() });
    await a.start();

    await a.handleFrame(frame(dmEvent(1)));
    await a.handleFrame(frame(mentionEvent(2)));
    await a.send("D_GUARDIAN" as never, { text: "still here" });

    expect(texts(delivered)).toEqual(["message 1", "question 2"]);
    expect(api.postMessage).toHaveBeenCalledTimes(1);
    await expect(a.send("#news" as never, { text: "hi" })).rejects.toThrow(
      "approve the app again from Slack in Settings › Connections",
    );
    await expect(a.readHistory("C_NEWS" as never, { limit: 5 })).rejects.toThrow(
      "approve the app again from Slack in Settings › Connections",
    );
    await expect(a.channels({ limit: 10 })).rejects.toThrow("approve the app again");
  });

  it("refuses a read of a channel it is not a member of, saying how to add it", async () => {
    const api = channelApi({
      conversationHistory: rs.fn(() => Effect.fail(slackRefusal("not_in_channel"))),
    });
    const { adapter: a } = adapter(fakeMailbox(), api, { readGate: openGate() });
    await a.start();

    await expect(a.readHistory("C_ELSE" as never, { limit: 5 })).rejects.toThrow(
      "Rome's Slack app is not a member of chat C_ELSE",
    );
  });
});
