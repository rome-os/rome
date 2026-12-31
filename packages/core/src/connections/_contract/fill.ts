import { Effect } from "effect";
import { callerOf } from "../built-in-tool.js";
import { GMAIL_READ_SCOPE, Mailbox } from "../gmail/api.js";
import { gmailMail, readGmailRequest } from "../gmail/events.js";
import { gmailPull } from "../gmail/pull.js";
import { gmailTools } from "../gmail/tools.js";
import { NEW_MESSAGE, newMail } from "../mail-events.js";
import type { PostedEvents } from "../posted-events.js";
import { guardianOnly } from "../schemes.js";
import { slackTools } from "../kinds/slack-app/tools.js";
import { askUntil } from "../setup/ask-until.js";
import { promised } from "../promised.js";
import { NotTakenBack } from "../errors.js";
import type { MailReader } from "./mail-reader.js";
import type { Credential, Held, Person, Service, ServiceClient, SignIn } from "./service.js";

/** Rome Cloud's sign-in, shared by the services it brokers. */
interface Brokered {
  signIn(person: Person, on: SignIn): Effect.Effect<{ credential: Credential; raw: Record<string, string> }, Error>;
  renew(credential: Credential): ReturnType<Service["renew"]>;
}
/** One for each account, so that its calls, events and reading see what the others use of Gmail's limit. */
export type Mailboxes = (account: Held) => Mailbox;
export const gmailMailReader = (mailboxOf: Mailboxes): MailReader => ({
  open: (account) => (account.credential.scopes?.includes(GMAIL_READ_SCOPE) ? gmailPull(mailboxOf(account)) : null),
});
export const gmail = (cloud: Brokered, posted: PostedEvents, mailboxOf: Mailboxes, gateway?: string): Service => {
  return {
    id: "gmail", name: "Gmail", agentSummary: "Reads and sends mail.", needsRomeCloud: true,
    signIn: Effect.fnUntraced(function* (person, on) {
      const { credential, raw } = yield* cloud.signIn(person, on);
      if (!raw.subject || !raw.email) return yield* Effect.fail(new Error("Google did not say which account signed in. Connect it again."));
      return { access: { credential, account: { id: raw.subject, name: raw.email, email: raw.email, displayName: raw.name, avatarUrl: raw.avatarUrl } } };
    }),
    renew: ({ credential }) => cloud.renew(credential),
    tools: gmailTools, events: [NEW_MESSAGE],
    open(account) {
      const { connection, broken } = account;
      const inbox = mailboxOf(account);
      return {
        callTool: callerOf(gmailTools, inbox),
        followEvents: broken ? posted.followWhileBroken(connection, readGmailRequest) : posted.follow("gmail", connection, newMail(gmailMail(inbox, gateway))),
        close: inbox.close,
      };
    },
  };
};

export const slack = (cloud: {
  approved(person: Person, on: SignIn): Effect.Effect<{ teamId: string; botUserId: string; teamName: string; depositKey: string }, Error>;
  release(teamId: string): Effect.Effect<void, Error>;
}, open: (account: Held) => ServiceClient): Service => ({
  id: "slack", name: "Slack", agentSummary: "Answers in Slack.", needsRomeCloud: true,
  signIn: Effect.fnUntraced(function* (person, on) {
    const { teamName, ...w } = yield* cloud.approved(person, on);
    return {
      access: {
        credential: { material: { ...w }, expiresAt: "never" as const },
        account: { id: `${w.teamId}/${w.botUserId}`, name: teamName ? `${teamName} (${w.teamId})` : w.teamId },
      },
      summary: { title: "Slack connected" },
    };
  }),
  renew: ({ credential }) => guardianOnly(credential),
  revoke: ({ credential }) => cloud.release(credential.material.teamId!).pipe(Effect.mapError((e) => new NotTakenBack({ message: e.message }))),
  tools: slackTools, open,
});

export const line = (api: { bot(id: string, secret: string): Promise<{ userId: string; basicId: string; displayName: string }> }): Service => ({
  id: "line", name: "LINE", agentSummary: "Answers in LINE.", needsRomeCloud: false,
  signIn: (person) => askUntil(person, { fields: [{ name: "channelId", label: "Channel ID", secret: false }, { name: "channelSecret", label: "Channel secret", secret: true }] },
    ({ channelId = "", channelSecret = "" }) => promised(() => api.bot(channelId, channelSecret)).pipe(Effect.map((bot) => ({ access: {
      credential: { material: { channelId, channelSecret, botUserId: bot.userId, basicId: bot.basicId }, expiresAt: "never" as const },
      account: { id: bot.userId, name: `${bot.displayName} (${bot.basicId})` },
    } })))),
  renew: ({ credential }) => guardianOnly(credential),
});
