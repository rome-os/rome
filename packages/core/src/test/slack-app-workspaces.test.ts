// Two Slack workspaces on one Rome, through everything a message of theirs passes: the mailbox,
// the registry, the channel ports, Chats and the history read. Built in test/ because it crosses
// Connections and Chats.

import type { ChatId } from "@rome-os/app-runtime";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import { chatsWiring } from "../chats-wiring.js";
import type { Channel } from "../chats/connected-accounts/connected-account.js";
import {
  channelList,
  joinLaterChannel,
} from "../chats/connected-accounts/connected-account-list.js";
import { recordedChannelOf } from "../chats/connected-accounts/connection-ports.js";
import { romeAccounts } from "../chats/connected-accounts/rome-accounts.js";
import { ChatEvents } from "../chats/storage/events.js";
import { type InboundRecording, inboundRecording } from "../connections/inbound-recording.js";
import {
  depositSignature,
  SLACK_DEPOSIT_HEADER,
  SLACK_SIGNATURE_HEADER,
} from "../connections/kinds/slack-app/deposit.js";
import { makeSlackAppSetup, SLACK_APP_KIND } from "../connections/kinds/slack-app/descriptor.js";
import { SlackCredentialRefused } from "../connections/kinds/slack-app/errors.js";
import { slackReadGates } from "../connections/kinds/slack-app/read-gate.js";
import type {
  SlackAppCloud,
  SlackAppWorkspace,
} from "../connections/kinds/slack-app/rome-cloud.js";
import type { SlackAppClient } from "../connections/kinds/slack-app/web-api.js";
import { kindReceiver } from "../connections/mailbox.js";
import { ConnectionRegistry } from "../connections/registry.js";
import { DrizzleConnectionsRepository } from "../connections/repository-db.js";
import { runSetup } from "../connections/test-fixtures.js";
import type { ConnectionId } from "../connections/types.js";
import { ChannelRecordsRepository } from "../db/repositories/channel-records.js";
import { chatMessages } from "../db/schema.js";
import { messagesSaid } from "../sessions/messages-said.js";
import { ChatsWebChatRepository } from "../webchat/chats-webchat-repository.js";
import {
  type BuiltinConnectionDeps,
  registerBuiltinConnections,
} from "../wiring/connection-kinds.js";
import { createTestDb, type TestDb, testAccountLinkOf } from "./db.js";
import { portsOver } from "./fake-connections.js";

const KEY = "deposit-key";
/** Slack gives ids per workspace, so two workspaces can use the same ones. */
const DM = "D_SAME" as ChatId;
const TS = "1700000000.000100";

function workspace(teamId: string, boundAt: number, botUserId = "U_BOT"): SlackAppWorkspace {
  return { teamId, teamName: teamId, botUserId, installerUserId: "U_ME", boundAt };
}

/** Rome Cloud's Slack gateway, as rome-cloud's gateway/src/slack answers. */
function gateway() {
  const held = new Map<string, SlackAppWorkspace>();
  let clock = 1;
  let next = { teamId: "", botUserId: "" };
  const cloud: SlackAppCloud = {
    connect: () => Effect.sync(() => ({ depositKey: KEY, workspaces: [...held.values()] })),
    release: (teamId) => Effect.sync(() => void held.delete(teamId)),
    workspaces: () => Effect.sync(() => [...held.values()]),
    installUrl: () =>
      Effect.sync(() => {
        held.set(next.teamId, workspace(next.teamId, ++clock, next.botUserId));
        return "https://slack.com/oauth/v2/authorize";
      }),
    accountLinkUrl: () => Effect.succeed("https://slack.com/openid/connect/authorize"),
  };
  return {
    cloud,
    held,
    approveNext: (teamId: string, botUserId: string) => (next = { teamId, botUserId }),
  };
}

function said(teamId: string, text: string) {
  const body = new TextEncoder().encode(
    JSON.stringify({
      type: "event_callback",
      team_id: teamId,
      event_id: `Ev${teamId}${text}`,
      event: { type: "message", channel_type: "im", channel: DM, user: "U_ANA", text, ts: TS },
    }),
  );
  return {
    path: [teamId],
    headers: {
      [SLACK_DEPOSIT_HEADER]: "1",
      [SLACK_SIGNATURE_HEADER]: depositSignature(body, KEY),
    },
    body,
  };
}

describe("two Slack workspaces on one Rome", () => {
  let testDb: TestDb;
  beforeEach(() => {
    testDb = createTestDb();
  });
  afterEach(() => testDb.close());

  async function rome() {
    const { db } = testDb;
    const { cloud, held, approveNext } = gateway();
    const sent: Array<{ teamId: string; channel: string }> = [];
    /** Workspaces whose sign-in Slack refuses. */
    const refused = new Set<string>();
    const api: SlackAppClient = {
      readGates: slackReadGates,
      postMessage: (teamId, { channel }) =>
        Effect.suspend(() => {
          if (refused.has(teamId))
            return Effect.fail(
              new SlackCredentialRefused({ code: "token_revoked", message: "token_revoked" }),
            );
          sent.push({ teamId, channel });
          return Effect.succeed({ ts: "1700000001.000100" });
        }),
      openDirectMessage: () => Effect.succeed(DM),
      addReaction: () => Effect.void,
      removeReaction: () => Effect.void,
      postEphemeral: () => Effect.void,
      userName: (teamId) => Effect.succeed({ displayName: "Ana", teamId }),
      conversationHistory: (teamId) =>
        Effect.succeed({
          messages: [{ ts: TS, user: "U_ANA", text: `kept in ${teamId}` }],
          hasMore: false,
        }),
      conversationReplies: () => Effect.succeed({ messages: [] }),
      memberChannels: () => Effect.succeed({ channels: [] }),
    };
    const deps = {
      readBack: async () => {},
      api,
      cloud,
      depositUrl: async () => "https://ingest.test/h/a/slack_app",
      approval: { pollMs: 1, limitMs: 1_000 },
    };
    const records = new ChannelRecordsRepository(db, testAccountLinkOf);
    const repository = new DrizzleConnectionsRepository(db);
    let firstChannel: string | undefined = SLACK_APP_KIND;
    const registry: ConnectionRegistry = new ConnectionRegistry({
      repository,
      onEvent: (tx, event) => {
        if (event.kind === "connected") {
          // The first is on the kind's name, as one connected by an older Rome is.
          records.claim(
            tx,
            { ...event.connection, account: event.reaches },
            event.connection.createdAt,
            { id: firstChannel },
          );
          firstChannel = undefined;
        }
        if (event.kind === "disconnected") records.vacate(tx, event.connection.id);
      },
    });
    registerBuiltinConnections(registry, {
      listAgents: () => [],
      gatewayUrls: {},
      slackApp: deps,
    } as unknown as BuiltinConnectionDeps);
    const accounts = romeAccounts(repository);
    let recording: InboundRecording | undefined;
    const ports = {
      ...portsOver(
        registry,
        recordedChannelOf(records, () => true),
        (id) => accounts.accountOf(id),
      ),
      accepted: (on: string, ref: { connectionId: string; chatId: string; messageId: string }) =>
        recording?.accepted(on, ref) ?? Promise.resolve(),
    };
    const channels: Channel[] = channelList({
      db,
      whatsAppAccounts: null as never,
      linkedInAccounts: null as never,
      connections: ports,
    });
    const wiring = chatsWiring(db, {
      accountOf: (channel) => records.accountOf(channel),
      platformOfChannel: (channel) => records.platformOfChannel(channel),
      channelsOn: (platform) => records.namesOn(platform),
    });
    const events = new ChatEvents();
    const recorder = inboundRecording(
      {
        chats: wiring.chats,
        messages: wiring.messages,
        events,
        adapters: wiring.adapters,
        hold: (messageId) => {
          wiring.links.wakeUndecided(messageId);
          return () => wiring.links.wakeDecided(messageId);
        },
      },
      channels.filter((channel) => channel.name === SLACK_APP_KIND),
    );
    recording = recorder;
    // Rome records what it hears while something listens.
    messagesSaid({
      chats: wiring.chats,
      sessions: new ChatsWebChatRepository(db),
      recording: recorder,
      events,
      wakes: wiring.links,
    }).subscribe(async () => {});
    registry.onUnlocked("chat", (connection) => {
      const later = joinLaterChannel({ ...ports, db, channels }, connection);
      if (later) recorder.addChannels([later]);
    });
    return {
      sent,
      refused,
      held,
      registry,
      records,
      channels,
      /** Runs a setup in which `teamId` is approved: Add, or the reconnect of
       *  a connection. */
      connect: async (
        teamId: string,
        {
          reconnecting,
          botUserId = "U_BOT",
        }: { reconnecting?: ConnectionId; botUserId?: string } = {},
      ) => {
        approveNext(teamId, botUserId);
        const { credential, account } = await runSetup(
          makeSlackAppSetup(deps),
          { show() {} },
          { held: () => registry.grantsOf(SLACK_APP_KIND) },
        );
        const conn = await registry.giveGrant(SLACK_APP_KIND, reconnecting, credential, account, {
          newConnection: !reconnecting,
        });
        const channel = channels.find(({ name }) => name === records.idOf(conn.id));
        if (!channel) throw new Error(`no channel for ${teamId}`);
        return { id: conn.id, channel };
      },
      hear: (teamId: string, text: string) =>
        // The mailbox hands a message over again while its connection starts.
        rs.waitFor(async () => {
          const answer = await kindReceiver(registry, SLACK_APP_KIND).receive(said(teamId, text));
          expect(answer).toBe("taken");
        }),
    };
  }

  it("keeps their chats, their history and their sends apart", async () => {
    const { connect, hear, sent } = await rome();
    const acme = await connect("T_ACME");
    const home = await connect("T_HOME");
    expect(acme.id).not.toBe(home.id);
    expect(acme.channel.name).toBe(SLACK_APP_KIND);

    await hear("T_ACME", "from acme");
    await hear("T_HOME", "from home");
    const rows = testDb.db.select().from(chatMessages).all();
    expect(rows.map((row) => row.text).sort()).toEqual(["from acme", "from home"]);
    expect(new Set(rows.map((row) => row.chatId)).size).toBe(2);

    for (const [{ channel }, teamId] of [
      [acme, "T_ACME"],
      [home, "T_HOME"],
    ] as const) {
      const page = await channel.messages!.query({ chatId: DM, limit: 10 });
      expect(page).toMatchObject([
        { channel: channel.name, senderId: `${teamId}/U_ANA`, text: `kept in ${teamId}` },
      ]);
      await channel.send!.send(DM, { text: "hi" });
      expect(sent.at(-1)).toEqual({ teamId, channel: DM });
    }
  });

  it("answers in one after the other is disconnected", async () => {
    const { connect, hear, held, registry, sent } = await rome();
    const acme = await connect("T_ACME");
    const home = await connect("T_HOME");
    await registry.disconnect(home.id);
    expect([...held.keys()]).toEqual(["T_ACME"]);
    await hear("T_ACME", "still here");
    await acme.channel.send!.send(DM, { text: "hi" });
    expect(sent.at(-1)?.teamId).toBe("T_ACME");
  });

  it("keeps a broken one's workspace while the other is disconnected", async () => {
    const { connect, held, refused, registry } = await rome();
    const acme = await connect("T_ACME");
    const home = await connect("T_HOME");
    refused.add("T_HOME");
    await home.channel.send!.send(DM, { text: "hi" }).catch(() => {});
    await rs.waitFor(() => expect(registry.get(home.id)?.state()).toBe("broken"));
    await registry.disconnect(acme.id);
    expect([...held.keys()]).toEqual(["T_HOME"]);
  });

  it("keeps a workspace still being connected while the last one is disconnected", async () => {
    const { connect, held, registry } = await rome();
    const acme = await connect("T_ACME");
    // Approved in Slack, and its setup has not seen it yet.
    held.set("T_HOME", workspace("T_HOME", 9));
    await registry.disconnect(acme.id);
    expect([...held.keys()]).toEqual(["T_HOME"]);
  });

  it("adds the workspace approved while reconnecting another, which stays", async () => {
    const { connect, hear, registry } = await rome();
    const acme = await connect("T_ACME");
    const home = await connect("T_HOME", { reconnecting: acme.id });
    expect(home.id).not.toBe(acme.id);
    expect(registry.find(SLACK_APP_KIND)).toHaveLength(2);
    await hear("T_ACME", "to the first");
    await hear("T_HOME", "to the second");
  });

  it("keeps one connection for a workspace that a reinstall gave another bot user", async () => {
    const { connect, registry } = await rome();
    const acme = await connect("T_ACME");
    const again = await connect("T_ACME", { botUserId: "U_BOT_2" });
    expect(again.id).toBe(acme.id);
    expect(registry.find(SLACK_APP_KIND)).toHaveLength(1);
  });
});
