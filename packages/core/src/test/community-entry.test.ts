// Requirement 4 of docs/design/between-components.md, across the whole path:
// the Slack app connection reports the installation a sender belongs to,
// Participation's entrance hands that report to Access as the connection
// ports pass it on, and Access lets the account in as a community account
// only while that installation is trusted. Built in test/ because it crosses
// Connections, Participation and Access.

import { slackReadGates } from "../connections/kinds/slack-app/read-gate.js";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import type { InboundEvent } from "@rome-os/app-runtime";
import { platformOf } from "@rome/api-types/platform";
import { memberContext } from "../access/application/members.js";
import { connectionPorts } from "../chats/connected-accounts/connection-ports.js";
import {
  makeSlackAppDescriptor,
  slackAppMessaging,
  SLACK_APP_KIND,
} from "../connections/kinds/slack-app/descriptor.js";
import {
  depositSignature,
  SLACK_DEPOSIT_HEADER,
  SLACK_SIGNATURE_HEADER,
} from "../connections/kinds/slack-app/deposit.js";
import type { MailboxFrame } from "../connections/kinds/slack-app/slack-app.js";
import type { SlackMember } from "../connections/kinds/slack-app/message.js";
import { kindReceiver } from "../connections/mailbox.js";
import { ConnectionRegistry } from "../connections/registry.js";
import { DrizzleConnectionsRepository } from "../connections/repository-db.js";
import { arrivalOf, entrance } from "../participation/entrance.js";
import { accountEntryPort } from "../wiring/entry.js";
import { createTestDb, type TestDb } from "./db.js";
import { Effect } from "effect";
import { portsOver } from "./fake-connections.js";

const TEAM = "T_A";
const BOT = "U_BOT";
const DEPOSIT_KEY = "deposit-key-a";
const BOUND = "installation-bound";
const BOUND_AGAIN = "installation-bound-again";

/** Slack's answer about an account of the workspace `TEAM`. */
const OF_THE_WORKSPACE: SlackMember = {
  displayName: "Tao",
  username: "tao",
  teamId: TEAM,
  guest: false,
  bot: false,
  deleted: false,
};

/** A direct message from `user`, as Rome Cloud deposits it for `installation`. */
function dm(i: number, user: string, installation: string): MailboxFrame {
  const body = new TextEncoder().encode(
    JSON.stringify({
      type: "event_callback",
      team_id: TEAM,
      api_app_id: "A_ROME",
      event_id: `Ev${i}`,
      rome_installation_id: installation,
      event: {
        type: "message",
        channel_type: "im",
        channel: `D_${user}`,
        user,
        text: `message ${i}`,
        ts: `1700000000.${String(i).padStart(6, "0")}`,
      },
    }),
  );
  return {
    headers: {
      "content-type": "application/json",
      [SLACK_DEPOSIT_HEADER]: "1",
      [SLACK_SIGNATURE_HEADER]: depositSignature(body, DEPOSIT_KEY),
    },
    body,
  };
}

describe("an account nobody holds, through the Slack app connection", () => {
  let testDb: TestDb;
  beforeEach(() => {
    testDb = createTestDb();
  });
  afterEach(() => testDb.close());

  /** The Slack app connected as Rome runs it, its inbound port asking the
   *  entrance about each sender. `entryFor` deposits a direct message from
   *  `user` for `installation` and answers what the message arrived marked
   *  with. Slack answers about each account from `slack`, else as one of the
   *  workspace. */
  async function connected(slack: Record<string, SlackMember> = {}) {
    const registry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(testDb.db),
    });
    registry.register(
      makeSlackAppDescriptor({
        readBack: async () => {},
        api: {
          readGates: slackReadGates,
          postMessage: () => Effect.succeed({ ts: "9.0" }),
          openDirectMessage: () => Effect.succeed("D_NEW"),
          addReaction: () => Effect.void,
          removeReaction: () => Effect.void,
          postEphemeral: () => Effect.void,
          userName: (_team, user) => Effect.succeed(slack[user] ?? OF_THE_WORKSPACE),
          conversationHistory: () => Effect.succeed({ messages: [], hasMore: false }),
          conversationReplies: () => Effect.succeed({ messages: [] }),
          memberChannels: () => Effect.succeed({ channels: [] }),
        },
        cloud: {} as never,
        depositUrl: async () => null,
      }),
      {
        savedAs: "slack_app",
        messaging: slackAppMessaging({
          readBack: async () => {},
          api: {
            readGates: slackReadGates,
            postMessage: () => Effect.succeed({ ts: "9.0" }),
            openDirectMessage: () => Effect.succeed("D_NEW"),
            addReaction: () => Effect.void,
            removeReaction: () => Effect.void,
            postEphemeral: () => Effect.void,
            userName: (_team, user) => Effect.succeed(slack[user] ?? OF_THE_WORKSPACE),
            conversationHistory: () => Effect.succeed({ messages: [], hasMore: false }),
            conversationReplies: () => Effect.succeed({ messages: [] }),
            memberChannels: () => Effect.succeed({ channels: [] }),
          },
          cloud: {} as never,
          depositUrl: async () => null,
        }),
      },
    );
    const door = entrance(accountEntryPort({ db: testDb.db }));
    const ports = connectionPorts(
      {
        ...portsOver(registry),
        // As index.ts wires it.
        entry: (_connectionId, message, installation) =>
          door.message({
            platform: platformOf(message.channel),
            id: message.senderId,
            installation,
          }),
      },
      SLACK_APP_KIND,
    );
    if (!ports?.inbound) throw new Error("the Slack app has no inbound port");
    let heard: (event: InboundEvent) => void = () => {};
    ports.inbound.subscribe(async (event) => heard(event));
    const connection = await registry.connect(SLACK_APP_KIND);
    await registry.giveGrant(connection.connectionKind, connection.id, {
      credential: {
        material: { teamId: TEAM, botUserId: BOT, depositKey: DEPOSIT_KEY },
        expiresAt: "never",
      },
    });
    let seq = 0;
    return async (user: string, installation: string) => {
      const event = new Promise<InboundEvent>((resolve) => {
        heard = resolve;
      });
      seq += 1;
      expect(
        await kindReceiver(registry, SLACK_APP_KIND).receive(dm(seq, user, installation)),
      ).toBe("taken");
      return arrivalOf(await event)?.entry;
    };
  }

  it("is a community account while its installation is trusted, and unknown from the next message after trust stops", async () => {
    const { access } = memberContext(testDb.db);
    const entryFor = await connected();
    expect((await entryFor("U_TAO", BOUND))?.kind).toBe("unknown");

    await access.trust(BOUND);
    expect(await entryFor("U_TAO", BOUND)).toEqual({
      kind: "entered",
      person: {
        kind: "community",
        account: { platform: platformOf(SLACK_APP_KIND), id: `${TEAM}/U_TAO` },
        installationId: BOUND,
        role: "member",
      },
    });

    await access.stopTrusting(BOUND);
    expect((await entryFor("U_TAO", BOUND))?.kind).toBe("unknown");
  });

  it("is unknown when Rome is bound to the workspace again, as another installation nobody trusted", async () => {
    await memberContext(testDb.db).access.trust(BOUND);
    const entryFor = await connected();
    expect((await entryFor("U_TAO", BOUND_AGAIN))?.kind).toBe("unknown");
  });

  it("is unknown for a guest, an account of another workspace and a bot, though their installation is trusted", async () => {
    await memberContext(testDb.db).access.trust(BOUND);
    const entryFor = await connected({
      U_GUEST: { ...OF_THE_WORKSPACE, guest: true },
      U_OTHER: { ...OF_THE_WORKSPACE, teamId: "T_EXTERNAL" },
      U_BOTLIKE: { ...OF_THE_WORKSPACE, bot: true },
    });
    expect((await entryFor("U_GUEST", BOUND))?.kind).toBe("unknown");
    expect((await entryFor("U_OTHER", BOUND))?.kind).toBe("unknown");
    expect((await entryFor("U_BOTLIKE", BOUND))?.kind).toBe("unknown");
  });
});
