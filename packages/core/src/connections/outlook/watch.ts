// What watching Outlook adds to the shared watch (../mail-watch.ts): its scope, the
// Graph subscription to renew, and new inbox mail read from the inbox's delta.
// Graph notifies Rome Cloud's Microsoft gateway (rome-cloud docs/microsoft-gateway.md).
// https://learn.microsoft.com/en-us/graph/delta-query-messages

import { createLogger } from "../../logger.js";
import type { MailChanges, MailWatchKind } from "../mail-watch.js";
import { PullFailed } from "../pull.js";
import { hasScope } from "./actions.js";
import { outlookSenderAddress } from "./api.js";

const log = createLogger("outlook-watch");

/** The subscription starts a moment before the watch does, and mail may arrive between them. */
const START_SLACK_MS = 60_000;
/** Covers clocks that disagree and mail that Graph lists late. */
const FLOOR_SLACK_MS = 60 * 60_000;
/** How far back a new round reads after Graph lost the place. */
const RESTART_REACH_MS = 24 * 60 * 60_000;

/** Where the inbox's delta was read to. A delta also lists an older mail that was
 *  only marked read, so mail received before both `since`, when the watch began,
 *  and `floor`, an hour before the last whole round, is left out. */
interface Position {
  /** The tokens of Graph's link to what comes next, or null for a first round. */
  link: Record<string, string> | null;
  since: string;
  floor?: string;
}

/** Graph's tokens in one of its own links. The path is always the inbox's, and
 *  the tokens hold every other option. */
function tokensOf(link: unknown): Record<string, string> | null {
  if (typeof link !== "string" || !URL.canParse(link)) return null;
  const { origin, searchParams } = new URL(link);
  if (origin !== "https://graph.microsoft.com") return null;
  const tokens = ["$deltatoken", "$skiptoken"].flatMap((key) => {
    const value = searchParams.get(key);
    return value ? [[key, value]] : [];
  });
  return tokens.length > 0 ? Object.fromEntries(tokens) : null;
}

/** Outlook answers an expired token with one of several statuses:
 *  https://learn.microsoft.com/en-us/graph/delta-query-overview#synchronization-reset */
const lostPlace = (status: number, data: Record<string, unknown>) =>
  [400, 404, 410].includes(status) ||
  /syncState/i.test((data.error as { code?: string } | undefined)?.code ?? "");

export const outlookWatch: MailWatchKind<Position> = {
  kind: "microsoft",
  label: "Outlook",
  company: "Microsoft",
  code: "outlook",
  mailboxField: "mailboxId",
  signatureHeader: "x-rome-microsoft-signature",
  granted: (scopes) => hasScope(scopes, "Mail.Read"),
  profile: { path: "/v1.0/me", address: outlookSenderAddress },
  start: (_watched, now) => ({ link: null, since: new Date(now - START_SLACK_MS).toISOString() }),
  renewal: (watched) =>
    Object.fromEntries(
      ["subscriptionId", "clientState", "notificationUrl"].flatMap((key) =>
        typeof watched[key] === "string" ? [[key, watched[key]]] : [],
      ),
    ),

  async *changes(read, position, now): AsyncGenerator<MailChanges<Position>> {
    let { link, since, floor } = position;
    const keptFrom = () => Math.max(Date.parse(since), Date.parse(floor ?? since));
    for (;;) {
      const { status, data } = await read(
        "/v1.0/me/mailFolders/inbox/messages/delta",
        link ?? {
          changeType: "created",
          $select: "id,receivedDateTime",
          // The first round would list the whole inbox otherwise.
          $filter: `receivedDateTime ge ${since}`,
        },
      );
      if (link && lostPlace(status, data)) {
        log.warn("outlook lost the place in the inbox; reading a new round", { status });
        since = new Date(Math.max(keptFrom(), now - RESTART_REACH_MS)).toISOString();
        link = null;
        floor = undefined;
        continue;
      }
      if (status !== 200) throw new PullFailed("Outlook", status);
      const from = keptFrom();
      const mails = ((data.value ?? []) as Record<string, unknown>[]).flatMap((message) =>
        // `@removed` left the inbox.
        typeof message.id === "string" &&
        message["@removed"] === undefined &&
        Date.parse(String(message.receivedDateTime)) >= from
          ? [{ messageId: message.id }]
          : [],
      );
      const next = tokensOf(data["@odata.nextLink"]);
      const delta = tokensOf(data["@odata.deltaLink"]);
      if (next) link = next;
      else if (delta) {
        link = delta;
        floor = new Date(now - FLOOR_SLACK_MS).toISOString();
      } else log.warn("outlook named nothing to read next");
      yield { mails, position: { link, since, ...(floor ? { floor } : {}) } };
      if (!next) return;
    }
  },
};
