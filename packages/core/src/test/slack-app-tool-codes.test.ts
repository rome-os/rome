// An account code in Slack that the account's own tools read. Built in test/
// because it crosses the connection and the identity store.

import { expect, it } from "@rstest/core";
import { Effect } from "effect";
import { accountCodeReadBack } from "../chats/connected-accounts/account-code-admission.js";
import { makeSlackAppDescriptor } from "../connections/kinds/slack-app/descriptor.js";
import { fakeSlackCloud, fakeWorker } from "../connections/kinds/slack-app/test-fakes.js";
import { createSlackAppWebApi } from "../connections/kinds/slack-app/web-api.js";
import {
  accountCodeContext,
  accountCodeIssued,
  accountCodeRedeemed,
  AccountCodeUsedError,
} from "../identity/application/account-codes.js";
import { createIdentity } from "../identity/identity.js";
import { createTestDb } from "./db.js";

it.each([
  ["read_channel", {}],
  ["read_thread", { ts: "1700000000.000100" }],
])("%s voids an account code before it answers the message", async (tool, args) => {
  const { db, close } = createTestDb();
  try {
    const codes = accountCodeContext(db);
    const person = await createIdentity(db).createPerson({ accounts: [] });
    const { code } = await accountCodeIssued(codes, person.id);
    const { adapter } = makeSlackAppDescriptor({
      api: createSlackAppWebApi("https://slack.test", {
        http: fakeWorker(({ url }) =>
          url.endsWith("users.info")
            ? Response.json({ ok: true, user: { team_id: "T_A" } })
            : Response.json({
                ok: true,
                messages: [{ type: "message", ts: "1700000000.000100", user: "U1", text: code }],
              }),
        ),
        bearer: async () => "token",
      }),
      cloud: fakeSlackCloud([]),
      depositUrl: async () => null,
      othersConnected: () => false,
      readBack: accountCodeReadBack({ codes }).messages,
    });
    const client = adapter!.createClient(
      "https://slack.com/api",
      {
        material: { teamId: "T_A", botUserId: "U_BOT", depositKey: "key" },
        expiresAt: "never",
      },
      "c1",
    );

    const page = await Effect.runPromise(client.callTool(tool, { channel: "C1", ...args }));

    expect(page.structuredContent).toMatchObject({ messages: [{ text: code }] });
    await expect(
      accountCodeRedeemed(codes, code, { platform: "slack", accountId: "T_A/U2" }),
    ).rejects.toBeInstanceOf(AccountCodeUsedError);
  } finally {
    close();
  }
});
