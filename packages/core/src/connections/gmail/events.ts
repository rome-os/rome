// What Gmail does itself for the event of new mail (../mail-events.ts): Pub/Sub tells
// Rome Cloud's Google gateway of a change (rome-cloud docs/google-gateway.md), and new
// inbox mail is read from the mailbox's history.

import { Effect } from "effect";
import { createLogger } from "../../logger.js";
import { type MailFailed, type MailPage, newMail, notAnnounced } from "../mail-events.js";
import { PullFailed } from "../pull.js";
import { NoAnswer } from "../service-adapter.js";
import type { Mailbox } from "./api.js";

const log = createLogger("gmail-events");

const BASE = "/gmail/v1/users/me";
/** As many as Gmail gives at once. */
const PAGE = 500;

/** Where the mailbox's history was read to. */
export interface GmailPlace {
  historyId: string;
  /** Gmail's token for a later page of the history since `historyId`. */
  pageToken?: string;
}

interface HistoryRecord {
  id?: string | number;
  messagesAdded?: { message?: { id?: string; threadId?: string; labelIds?: string[] } }[];
}

const unread = (status: number) => new NoAnswer({ cause: new PullFailed("Gmail", status) });

export const gmailNewMail = (mailbox: Mailbox, gatewayUrl: string | undefined) =>
  newMail<GmailPlace>({
    label: "Gmail",
    company: "Google",
    gatewayUrl,
    token: mailbox.token,
    mailboxField: "emailAddress",
    signatureHeader: "x-rome-google-signature",

    announce: Effect.fnUntraced(function* ({ topicName }) {
      // https://developers.google.com/workspace/gmail/api/reference/rest/v1/users/watch
      const { status, data } = yield* mailbox.request(`${BASE}/watch`, {
        post: { body: { topicName, labelIds: ["INBOX"], labelFilterBehavior: "include" } },
      });
      const { historyId } = (data ?? {}) as { historyId?: string | number };
      if (status !== 200 || !historyId) return yield* Effect.fail(notAnnounced("Google", status));
      return { place: { historyId: String(historyId) } };
    }),

    changes: Effect.fnUntraced(function* ({
      historyId,
      pageToken,
    }): Effect.fn.Return<MailPage<GmailPlace>, MailFailed> {
      const { status, data } = yield* mailbox.read(`${BASE}/history`, {
        startHistoryId: historyId,
        historyTypes: "messageAdded",
        labelId: "INBOX",
        maxResults: PAGE,
        pageToken,
      });
      if (status === 404) {
        // Gmail keeps about a week of history. Nothing older can be read, so reading goes on from now:
        // https://developers.google.com/workspace/gmail/api/guides/sync#limitations
        const profile = yield* mailbox.read(`${BASE}/profile`);
        const now = (profile.data as { historyId?: string | number } | null)?.historyId;
        if (!now) return yield* Effect.fail(unread(profile.status));
        log.warn("gmail history too old to read; reading from now on");
        return { mails: [], place: { historyId: String(now) } };
      }
      if (status !== 200) return yield* Effect.fail(unread(status));
      const answer = data as {
        history?: HistoryRecord[];
        historyId?: string | number;
        nextPageToken?: string;
      };
      const records = answer.history ?? [];
      const mails = records.flatMap(({ id: at, messagesAdded = [] }) =>
        messagesAdded.flatMap(({ message: { id, threadId, labelIds = [] } = {} }) =>
          id && labelIds.includes("INBOX")
            ? [
                {
                  messageId: id,
                  ...(threadId ? { threadId } : {}),
                  labelIds,
                  historyId: String(at),
                },
              ]
            : [],
        ),
      );
      const next = answer.nextPageToken;
      // The answer's own id is the mailbox's newest, so it counts only once every page is read.
      const readTo = next ? records.at(-1)?.id : answer.historyId;
      return {
        mails,
        place: { historyId: String(readTo ?? historyId) },
        ...(next ? { next: { historyId, pageToken: next } } : {}),
      };
    }),
  });
