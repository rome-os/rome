// What watching Gmail adds to the shared watch (../mail-watch.ts): its scope, and
// new inbox mail read from the mailbox's history. Rome Cloud's Google gateway is
// told of a change by Pub/Sub (rome-cloud docs/google-gateway.md).

import { createLogger } from "../../logger.js";
import type { MailChanges, MailWatchKind } from "../mail-watch.js";
import { PullFailed } from "../pull.js";
import { GMAIL_READ_SCOPE } from "./schemas.js";

const log = createLogger("gmail-watch");

const BASE = "/gmail/v1/users/me";
/** As many as Gmail gives at once. */
const PAGE = 500;

/** Where the mailbox's history was read to. */
interface Position {
  historyId: string;
}

interface HistoryRecord {
  id?: string | number;
  messagesAdded?: { message?: { id?: string; threadId?: string; labelIds?: string[] } }[];
}

export const gmailWatch: MailWatchKind<Position> = {
  kind: "google",
  label: "Gmail",
  company: "Google",
  code: "gmail",
  mailboxField: "emailAddress",
  signatureHeader: "x-rome-google-signature",
  granted: (scopes) => Array.isArray(scopes) && scopes.includes(GMAIL_READ_SCOPE),
  profile: {
    path: `${BASE}/profile`,
    address: (data) => (data as { emailAddress?: string } | null)?.emailAddress ?? null,
  },
  start: ({ historyId }) => ({ historyId: String(historyId) }),

  async *changes(read, { historyId }): AsyncGenerator<MailChanges<Position>> {
    let position: Position = { historyId };
    let pageToken: unknown;
    do {
      const { status, data } = await read(`${BASE}/history`, {
        startHistoryId: historyId,
        historyTypes: "messageAdded",
        labelId: "INBOX",
        maxResults: PAGE,
        ...(pageToken ? { pageToken: String(pageToken) } : {}),
      });
      if (status === 404) {
        // Gmail keeps about a week of history. Nothing older can be read, so reading goes on from now:
        // https://developers.google.com/workspace/gmail/api/guides/sync#limitations
        const profile = await read(`${BASE}/profile`);
        if (!profile.data.historyId) throw new PullFailed("Gmail", profile.status);
        log.warn("gmail history too old to read; reading from now on");
        yield { mails: [], position: { historyId: String(profile.data.historyId) } };
        return;
      }
      if (status !== 200) throw new PullFailed("Gmail", status);
      const records = (data.history ?? []) as HistoryRecord[];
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
      pageToken = data.nextPageToken;
      // The answer's own id is the mailbox's newest, so it counts only once every page is read.
      const readTo = pageToken ? records.at(-1)?.id : data.historyId;
      if (readTo) position = { historyId: String(readTo) };
      yield { mails, position };
    } while (pageToken);
  },
};
