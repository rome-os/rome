// What Outlook does itself for the event of new mail (../mail-events.ts): Microsoft Graph
// tells Rome Cloud's Microsoft gateway of a change (rome-cloud docs/microsoft-gateway.md),
// and new inbox mail is read from the inbox's delta.
// https://learn.microsoft.com/en-us/graph/delta-query-messages

import { Effect } from "effect";
import { createLogger } from "../../logger.js";
import {
  type MailFailed,
  type MailPage,
  type MailService,
  mailReader,
  notAnnounced,
} from "../mail-events.js";
import { PullFailed } from "../pull.js";
import { NoAnswer } from "../service-adapter.js";
import type { Mailbox } from "./api.js";
import { subscribe } from "./subscription.js";

const log = createLogger("outlook-events");

/** The subscription starts a moment before the place is taken, and mail may arrive between them. */
const START_SLACK_MS = 60_000;
/** Covers clocks that disagree and mail that Graph lists late. */
const FLOOR_SLACK_MS = 60 * 60_000;
/** How far back a new round reads after Graph lost the place. */
const RESTART_REACH_MS = 24 * 60 * 60_000;

/** Where the inbox's delta was read to. A delta also lists an older mail that was
 *  only marked read, so mail received before both `since`, when the watch began,
 *  and `floor`, an hour before the last whole round, is left out. */
export interface OutlookPlace {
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

export const readOutlookRequest = mailReader<OutlookPlace>(
  "x-rome-microsoft-signature",
  "mailboxId",
);

export const outlookMail = (
  mailbox: Mailbox,
  gatewayUrl: string | undefined,
): MailService<OutlookPlace> => ({
  label: "Outlook",
  company: "Microsoft",
  gatewayUrl,
  token: mailbox.token,
  mailboxField: "mailboxId",
  read: readOutlookRequest,

  announce: Effect.fnUntraced(function* (gateway, renewal) {
    const since = new Date(Date.now() - START_SLACK_MS).toISOString();
    const text = (key: string) => (typeof gateway[key] === "string" ? gateway[key] : "");
    const target = {
      notificationUrl: text("notificationUrl"),
      lifecycleNotificationUrl: text("lifecycleNotificationUrl"),
      clientState: text("clientState"),
    };
    if (Object.values(target).includes(""))
      return yield* Effect.fail(
        new NoAnswer({ cause: new Error("The gateway did not say where Graph posts to.") }),
      );
    const subscription = yield* subscribe(mailbox, target, renewal ?? {});
    if ("refused" in subscription)
      return yield* Effect.fail(notAnnounced("Microsoft", subscription.refused.status));
    const { notificationUrl, clientState } = target;
    return {
      place: { link: null, since },
      renewal: { subscriptionId: subscription.id, clientState, notificationUrl },
    };
  }),

  changes: Effect.fnUntraced(function* (place): Effect.fn.Return<
    MailPage<OutlookPlace>,
    MailFailed
  > {
    const { link, since, floor } = place;
    const keptFrom = Math.max(Date.parse(since), Date.parse(floor ?? since));
    const answer = yield* mailbox.read(
      "/v1.0/me/mailFolders/inbox/messages/delta",
      link ?? {
        changeType: "created",
        $select: "id,receivedDateTime",
        // The first round would list the whole inbox otherwise.
        $filter: `receivedDateTime ge ${since}`,
      },
    );
    const { status } = answer;
    const data = (answer.data ?? {}) as Record<string, unknown>;
    if (link && lostPlace(status, data)) {
      log.warn("outlook lost the place in the inbox; reading a new round", { status });
      const from = Math.max(keptFrom, Date.now() - RESTART_REACH_MS);
      const again = { link: null, since: new Date(from).toISOString() };
      return { mails: [], place: again, next: again };
    }
    if (status !== 200)
      return yield* Effect.fail(new NoAnswer({ cause: new PullFailed("Outlook", status) }));
    const mails = ((data.value ?? []) as Record<string, unknown>[]).flatMap((message) =>
      // `@removed` left the inbox.
      typeof message.id === "string" &&
      message["@removed"] === undefined &&
      Date.parse(String(message.receivedDateTime)) >= keptFrom
        ? [{ messageId: message.id }]
        : [],
    );
    const more = tokensOf(data["@odata.nextLink"]);
    if (more) {
      const next = { ...place, link: more };
      return { mails, place: next, next };
    }
    const delta = tokensOf(data["@odata.deltaLink"]);
    if (!delta) {
      log.warn("outlook named nothing to read next");
      return { mails, place };
    }
    const readTo = new Date(Date.now() - FLOOR_SLACK_MS).toISOString();
    return { mails, place: { link: delta, since, floor: readTo } };
  }),
});
