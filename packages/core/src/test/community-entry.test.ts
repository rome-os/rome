// Requirement 4 of docs/design/between-components.md, across the whole path:
// the Slack app connection reports the installation a sender belongs to,
// Participation's entrance hands that report to Access, and Access lets the
// account in as a community account only while that installation is trusted.
// Built in test/ because it crosses Connections, Participation and Access.

import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { platformOf } from "@rome/api-types/platform";
import { memberContext } from "../access/application/members.js";
import { SLACK_APP_KIND } from "../connections/kinds/slack-app/descriptor.js";
import {
  depositSignature,
  SLACK_DEPOSIT_HEADER,
  SLACK_SIGNATURE_HEADER,
} from "../connections/kinds/slack-app/deposit.js";
import { type MailboxFrame, SlackAppAdapter } from "../connections/kinds/slack-app/slack-app.js";
import type { SlackAppWebApi } from "../connections/kinds/slack-app/web-api.js";
import { drainable } from "../connections/test-fixtures.js";
import { entrance } from "../participation/entrance.js";
import { accountEntryPort } from "../wiring/entry.js";
import { createTestDb, type TestDb } from "./db.js";

const TEAM = "T_A";
const BOT = "U_BOT";
const DEPOSIT_KEY = "deposit-key-a";
const BOUND = "installation-bound";
const BOUND_AGAIN = "installation-bound-again";

/** Slack's answer about an account of the workspace `TEAM`. */
const OF_THE_WORKSPACE = {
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
      [SLACK_DEPOSIT_HEADER]: "1",
      [SLACK_SIGNATURE_HEADER]: depositSignature(body, DEPOSIT_KEY),
    },
    body,
  };
}

describe("an account nobody holds, through the Slack app connection", () => {
  let testDb: TestDb;
  let seq = 0;
  beforeEach(() => {
    testDb = createTestDb();
    seq = 0;
  });
  afterEach(() => testDb.close());

  /** What entry answers for a direct message from `user`, deposited for
   *  `installation`, when Slack says `answer` about the account. */
  async function entryFor(
    user: string,
    installation: string,
    answer: Awaited<ReturnType<SlackAppWebApi["userName"]>> = OF_THE_WORKSPACE,
  ) {
    const adapter = drainable(
      new SlackAppAdapter({
        channel: SLACK_APP_KIND,
        teamId: TEAM,
        botUserId: BOT,
        depositKey: DEPOSIT_KEY,
        bound: async () => true,
        api: {
          postMessage: async () => ({ ts: "9.0" }),
          openDirectMessage: async () => "D_NEW",
          addReaction: async () => {},
          removeReaction: async () => {},
          postEphemeral: async () => {},
          userName: async () => answer,
          conversationHistory: async () => ({ messages: [], hasMore: false }),
          conversationReplies: async () => ({ messages: [] }),
          memberChannels: async () => ({ channels: [] }),
        },
      }),
    );
    const senders: { accountId: string; installation?: string }[] = [];
    adapter.onInbound((message) => void senders.push(message.sender));
    await adapter.start();
    seq += 1;
    await adapter.handleFrame(dm(seq, user, installation));
    expect(senders).toHaveLength(1);
    const [sender] = senders;
    const door = entrance(accountEntryPort({ db: testDb.db }));
    return door.message({
      platform: platformOf(SLACK_APP_KIND),
      id: sender!.accountId,
      installation: sender!.installation,
    });
  }

  it("is a community account while its installation is trusted, and unknown from the next message after trust stops", async () => {
    const { access } = memberContext(testDb.db);
    expect((await entryFor("U_TAO", BOUND)).kind).toBe("unknown");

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
    expect((await entryFor("U_TAO", BOUND)).kind).toBe("unknown");
  });

  it("is unknown when Rome is bound to the workspace again, as another installation nobody trusted", async () => {
    await memberContext(testDb.db).access.trust(BOUND);
    expect((await entryFor("U_TAO", BOUND_AGAIN)).kind).toBe("unknown");
  });

  it("is unknown for a guest, an account of another workspace and a bot, though their installation is trusted", async () => {
    await memberContext(testDb.db).access.trust(BOUND);
    expect((await entryFor("U_GUEST", BOUND, { ...OF_THE_WORKSPACE, guest: true })).kind).toBe(
      "unknown",
    );
    expect(
      (await entryFor("U_OTHER", BOUND, { ...OF_THE_WORKSPACE, teamId: "T_EXTERNAL" })).kind,
    ).toBe("unknown");
    expect((await entryFor("U_BOTLIKE", BOUND, { ...OF_THE_WORKSPACE, bot: true })).kind).toBe(
      "unknown",
    );
  });
});
