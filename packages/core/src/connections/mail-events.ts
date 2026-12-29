// New mail as an event of a mailbox's connection. Rome Cloud's gateway for the service
// says in the relay mailbox that a mailbox changed, and not what changed. So each
// request, and each round, reads from where the last read stopped: a request lost or
// sent twice does no harm. Contract: docs/architecture/mail-watch.md.

import { createHmac, timingSafeEqual } from "node:crypto";
import { Data, Effect, Result } from "effect";
import { cloudBearer } from "../instance/instance-identity.js";
import { createLogger } from "../logger.js";
import { CredentialRejected } from "./errors.js";
import { exchange, type NotSent } from "./http-call.js";
import { headerOf } from "./mailbox.js";
import type {
  CloudEndpoint,
  PostedSyncState,
  PostingService,
  ReadWebhookRequest,
} from "./posted-events.js";
import { NoAnswer, type ServiceEventType } from "./service-adapter.js";

const log = createLogger("mail-events");

/** The gateway keeps a watch for a day, so one failed renewal, or two, ends nothing. */
const RENEW_MS = 6 * 60 * 60_000;
/** While the watch is not renewed, nothing may be announced, so mail is read this often. */
const UNRENEWED_MS = 10 * 60_000;
const GATEWAY_TIMEOUT_MS = 30_000;
/** Pages read in one round while they tell of no new mail. */
const MAX_PAGES = 50;

const NEW_MESSAGE = "new_message";
/** One object, since a schema is compiled once for each. */
const NO_ARGS = { type: "object", properties: {}, additionalProperties: false };

/** New mail in an inbox of `service`, by the name a person reads. */
export const newMessageOf = (service: string): ServiceEventType => ({
  name: NEW_MESSAGE,
  description: `A new mail (email) arrived in the ${service} inbox. Its data names the mail in \`messageId\` and holds none of its text, sender or subject.`,
  inputSchema: NO_ARGS,
});

/** The gateway or the service will not announce the mailbox. The words are the person's. */
export class MailRefused extends Data.TaggedError("MailRefused")<{
  readonly message: string;
  /** The account has no mail that Rome may read, so reading on is no use either. */
  readonly unreadable?: true;
}> {}

export type MailFailed = CredentialRejected | NoAnswer | NotSent;

/** What the mailbox's announcements need, as it is kept. */
export interface MailWatch<Place> {
  /** How the gateway names the mailbox, in lower case. */
  mailbox: string;
  emailAddress: string;
  /** Where the gateway posts to. */
  url: string;
  renewBy: number;
  /** Where the mail was read to. */
  place: Place;
  /** What the service needs to renew its part. */
  renewal?: Record<string, string>;
}

/** What is kept of a mailbox's events. */
export interface MailKept<Place> {
  /** What an older Rome had the gateway sign with, as what is still on its way is. It is kept
   *  for good, and a new connection has Rome's one secret here: an older Rome, after a
   *  downgrade, gives it to the gateway. */
  secret: string;
  /** Null while the mailbox is not announced. */
  watch: MailWatch<Place> | null;
}

/** The `syncState` of a mailbox that was watched before Connections brought its events.
 *  The first round then tells the gateway the new URL and reads on. */
export const mailStateOf = <Place>({
  secret,
  ...watch
}: Pick<MailWatch<Place>, "mailbox" | "emailAddress" | "place" | "renewal"> & {
  secret: string;
}): PostedSyncState<MailKept<Place>> => ({
  data: { secret, watch: { ...watch, url: "", renewBy: 0 } },
  syncBy: 0,
  wanted: [],
  url: "",
});

/** New mail that one page of changes told of. */
export interface MailPage<Place> {
  mails: { messageId: string; [field: string]: unknown }[];
  /** Where to read on after it, also after a restart. */
  place: Place;
  /** Where the next page is, for this round only. */
  next?: Place;
}

/** What Gmail and Outlook each do themselves, with one open mailbox. */
export interface MailService<Place> {
  label: string;
  /** Who runs the service, as a refusal names it. */
  company: string;
  /** Where its gateway is. */
  gatewayUrl: string | undefined;
  /** What the gateway learns by whose mailbox it is. It goes there for one profile read
   *  and is not stored (rome-cloud docs/google-gateway.md and docs/microsoft-gateway.md). */
  token: string;
  /** The gateway's name for a mailbox, in what it answers and in an event. */
  mailboxField: "emailAddress" | "mailboxId";
  read: ReadWebhookRequest<MailKept<Place>>;
  /** Has the service announce the inbox to the gateway, whose answer says how, and
   *  answers where a mailbox announced for the first time is read from. */
  announce(
    gateway: Record<string, unknown>,
    renewal: Record<string, string> | undefined,
  ): Effect.Effect<Pick<MailWatch<Place>, "place" | "renewal">, MailRefused | MailFailed>;
  /** One page of what is new in the inbox since `place`. */
  changes(place: Place): Effect.Effect<MailPage<Place>, MailFailed>;
}

/** Why the service did not announce the mailbox, by its answer's status. */
export const notAnnounced = (company: string, status: number): MailRefused | NoAnswer =>
  passes(status)
    ? new NoAnswer({ cause: new Error(`${company} answered ${status}.`) })
    : new MailRefused({
        message: `${company} refused to announce this mailbox (${status}). Try again later.`,
      });

/** Whether the same call may soon work. */
const passes = (status: number) => status === 429 || status >= 500;

/** Reads what the gateway posts, signed in `signatureHeader`. It says in `mailboxField` which
 *  mailbox changed. */
export const mailReader =
  <Place>(
    signatureHeader: string,
    mailboxField: MailService<Place>["mailboxField"],
  ): ReadWebhookRequest<MailKept<Place>> =>
  ({ headers, body }, known, { cloudSecret }) => {
    const { secret, watch } = known.data;
    const bytes = body ?? new Uint8Array(0);
    const signature = headerOf(headers, signatureHeader);
    if (!watch || ![cloudSecret, secret].some((each) => signedWith(each, bytes, signature)))
      return null;
    const request = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown> | null;
    if (String(request?.[mailboxField]).toLowerCase() !== watch.mailbox) return null;
    // Microsoft wants the subscription renewed.
    const renews = request?.resubscribe === true;
    return {
      events: [],
      data: renews ? { secret, watch: { ...watch, renewBy: 0 } } : known.data,
      syncBy: Date.now(),
    };
  };

export function newMail<Place>(own: MailService<Place>): PostingService<MailKept<Place>> {
  const { label, company, gatewayUrl, mailboxField } = own;

  const askGateway = (method: "POST" | "DELETE", body: Record<string, unknown>) =>
    Effect.gen(function* () {
      const bearer = yield* Effect.tryPromise({
        try: cloudBearer,
        catch: (cause) => new NoAnswer({ cause }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: GATEWAY_TIMEOUT_MS,
          orElse: () => Effect.fail(new NoAnswer({})),
        }),
      );
      if (!bearer || !gatewayUrl)
        return yield* new MailRefused({ message: "This Rome is not linked to Rome Cloud." });
      return yield* exchange(
        new URL("/v1/watch", gatewayUrl),
        { path: "/v1/watch", method, body },
        {
          defaults: { Authorization: `Bearer ${bearer}`, "Cache-Control": "no-store" },
          timeoutMs: GATEWAY_TIMEOUT_MS,
          redirect: "manual",
        },
      );
    });

  /** What a refusal of the gateway means, in words an agent can act on. */
  const refusalOf = (
    status: number,
    { error = `http_${status}` }: Record<string, unknown>,
  ): MailRefused | CredentialRejected | NoAnswer => {
    switch (error) {
      case "bad_user_token":
        return new CredentialRejected({ cause: new Error(`${company} refused this token.`) });
      case "no_gmail_access":
      case "no_mail_access":
        return new MailRefused({
          message: `This ${company} account has no mailbox this connection can read. Ask the guardian to reconnect ${label} to grant it.`,
          unreadable: true,
        });
      case "invalid_token":
        return new MailRefused({
          message: "Rome Cloud did not accept this Rome. Link it again in Settings.",
        });
      case "gateway_unconfigured":
        return new MailRefused({
          message: `Rome Cloud has not set up ${label} announcements yet. New mail cannot be followed until it does.`,
        });
      default: {
        const message = `Rome's ${company} service answered ${status} (${error}). Try again later.`;
        return passes(status)
          ? new NoAnswer({ cause: new Error(message) })
          : new MailRefused({ message });
      }
    }
  };

  /** Starts the announcements, or renews them. */
  const renew = Effect.fnUntraced(function* (
    { url, secret }: CloudEndpoint,
    before: MailWatch<Place> | null,
  ): Effect.fn.Return<MailWatch<Place>, MailRefused | MailFailed> {
    const { status, data } = yield* askGateway("POST", {
      depositUrl: url,
      depositSecret: secret,
      userToken: own.token,
    });
    const answer = (data !== null && typeof data === "object" ? data : {}) as Record<
      string,
      unknown
    >;
    const { [mailboxField]: mailbox, emailAddress } = answer;
    if (status !== 200 || typeof mailbox !== "string" || typeof emailAddress !== "string")
      return yield* Effect.fail(refusalOf(status, answer));
    const { place, renewal } = yield* own.announce(answer, before?.renewal);
    return {
      mailbox: mailbox.toLowerCase(),
      emailAddress: emailAddress.toLowerCase(),
      url,
      renewBy: Date.now() + RENEW_MS,
      place: before ? before.place : place,
      ...(renewal ? { renewal } : {}),
    };
  });

  /** Has the gateway pass the mailbox's changes on no more. The service's own part lapses
   *  by itself: another Rome on the same mailbox may share it. */
  const stop = (mailbox: string) =>
    askGateway("DELETE", { [mailboxField]: mailbox }).pipe(
      Effect.flatMap(({ status }) =>
        passes(status)
          ? Effect.fail(new NoAnswer({ cause: new Error(`The gateway answered ${status}.`) }))
          : Effect.void,
      ),
      // A Rome that is not linked cannot ask, and the gateway forgets it within a day.
      Effect.catchTag("MailRefused", () => Effect.void),
    );

  /** Reads on from `from` until there is new mail, or no more to read. */
  const readOn = Effect.fnUntraced(function* (from: Place) {
    let page = yield* own.changes(from);
    for (let read = 1; page.mails.length === 0 && page.next !== undefined; read++) {
      if (read === MAX_PAGES) break;
      page = yield* own.changes(page.next);
    }
    return page;
  });

  return {
    read: own.read,

    sync: Effect.fnUntraced(function* ({ wanted, cloud, known }) {
      const { url } = cloud;
      const { secret, watch: before } = known?.data ?? { secret: cloud.secret, watch: null };
      const nothing = { events: [], refused: [], syncBy: Date.now() + RENEW_MS };
      if (wanted.length === 0) {
        if (before) yield* stop(before.mailbox);
        return { ...nothing, data: { secret, watch: null } };
      }

      let watch = before;
      let renewed = true;
      if (!before || before.url !== url || before.renewBy <= Date.now()) {
        const answer = yield* Effect.result(renew(cloud, before));
        if (Result.isSuccess(answer)) watch = answer.success;
        else {
          const why = answer.failure;
          if (why instanceof MailRefused) {
            if (!before || why.unreadable) {
              const refused = wanted.map((source) => ({ source, message: why.message }));
              return { ...nothing, refused, data: { secret, watch: before } };
            }
          } else if (!before || why instanceof CredentialRejected) return yield* Effect.fail(why);
          log.warn("mail announcements not renewed; reading on", {
            label,
            error: String((why instanceof NoAnswer && why.cause) || why),
          });
          renewed = false;
        }
      }
      // Mail that came before the service began to announce is read a little later: a read
      // that fails now would say that nothing was subscribed to.
      if (!before || !watch) return { ...nothing, data: { secret, watch }, syncBy: Date.now() };

      const { mails, place, next } = yield* readOn(watch.place);
      const { mailbox, emailAddress, renewBy } = watch;
      if (mails.length > 0) log.info("new mail", { label, mails: mails.length });
      return {
        events: mails.map((mail) => ({
          name: NEW_MESSAGE,
          id: mail.messageId,
          data: { [mailboxField]: mailbox, emailAddress, ...mail },
        })),
        refused: [],
        data: { secret, watch: { ...watch, place } },
        syncBy: next !== undefined ? Date.now() : renewed ? renewBy : Date.now() + UNRENEWED_MS,
      };
    }),
  };
}

function signedWith(secret: string, body: Uint8Array, signature: string | undefined): boolean {
  if (!signature || !/^[0-9a-f]{64}$/.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}
