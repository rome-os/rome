// Gmail's API, as one open mailbox. Each call to it goes through `Mailbox`, which
// alone holds the token.

import { Deferred, Effect } from "effect";
import { CredentialRejected } from "../errors.js";
import { exchange, NotSent } from "../http-call.js";
import { NoAnswer } from "../service.js";
import { gmailUnits, GmailUsage } from "./usage.js";

export const GMAIL_READ_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

/** What may be read of a mailbox: its profile, history, messages and threads. */
export const GMAIL_READ_PATH =
  /^\/gmail\/v1\/users\/me\/(?:profile|history|(?:messages|threads)(?:\/(?!send$|import$|batchModify$|batchDelete$)[a-zA-Z0-9_-]+)?)$/;

const REQUEST_TIMEOUT_MS = 30_000;

export interface GmailResponse {
  status: number;
  data: unknown;
  headers: Record<string, string>;
}

type GmailQuery = Record<string, string | number | boolean | string[] | undefined>;

export interface GmailPost {
  /** Text goes as it is, and anything else as JSON. */
  body: unknown;
  contentType?: string;
  timeoutMs?: number;
}

type GmailFailure = CredentialRejected | NoAnswer | NotSent;

export class Mailbox {
  /** How much of the mailbox's limit this session used. */
  readonly usage = new GmailUsage();
  readonly #closed = Deferred.makeUnsafe<never, NoAnswer>();

  constructor(
    readonly token: string,
    /** The address Rome has for the account, which an approval card shows as the sender. */
    public address?: string,
    private readonly saveAddress: (address: string) => void = () => {},
  ) {}

  /** Has Rome keep the address that Gmail really sends from. */
  correct(address: string): void {
    this.address = address;
    this.saveAddress(address);
  }

  /** Nothing more is sent once this ran. It ends a read that waits for its
   *  answer, so no mail arrives after a disconnect. A send on its way finishes. */
  readonly close = Effect.asVoid(
    Deferred.fail(this.#closed, new NoAnswer({ cause: new Error("Rome closed the mailbox.") })),
  );

  /** One GET of {@link GMAIL_READ_PATH}, answered whatever its status. */
  read(
    path: string,
    query?: GmailQuery,
    /** Its units are in `usage` already. */
    counted = false,
  ): Effect.Effect<GmailResponse, GmailFailure> {
    return GMAIL_READ_PATH.test(path)
      ? this.request(path, { query, counted })
      : Effect.fail(new NotSent({ message: `${path} is not a mail path`, cause: null }));
  }

  /** A GET, or a POST of `post`, answered whatever its status. */
  request(
    path: string,
    { query = {}, post, counted }: { query?: GmailQuery; post?: GmailPost; counted?: boolean } = {},
  ): Effect.Effect<GmailResponse, GmailFailure> {
    return Effect.gen({ self: this }, function* () {
      if (Deferred.isDoneUnsafe(this.#closed) || !this.token)
        return yield* Effect.fail(
          new NotSent({
            message: "Rome renewed or ended Gmail's sign-in before the call",
            cause: null,
          }),
        );
      const url = new URL(`https://gmail.googleapis.com${path}`);
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined) continue;
        for (const each of Array.isArray(value) ? value : [value]) {
          url.searchParams.append(key, String(each));
        }
      }
      if (!counted) this.usage.add(gmailUnits(path, query.format));
      const asked = exchange(
        url,
        { path, method: post ? "POST" : "GET", ...(post ? { body: post.body } : {}) },
        {
          defaults: post?.contentType ? { "Content-Type": post.contentType } : {},
          fixed: { Authorization: `Bearer ${this.token}` },
          timeoutMs: post?.timeoutMs ?? REQUEST_TIMEOUT_MS,
          redirect: "manual",
        },
      );
      const { status, data } = yield* post
        ? asked
        : Effect.raceFirst(asked, Deferred.await(this.#closed));
      if (status === 401)
        return yield* Effect.fail(
          new CredentialRejected({ cause: new Error("Google refused the access token.") }),
        );
      // Text here is no answer of Gmail's. A list would read it as no mail and a 404
      // as mail that is gone, and behind a failed gateway a send may have gone out.
      if ((!post || status === 200 || status >= 500) && (data === null || typeof data !== "object"))
        return yield* Effect.fail(new NoAnswer({ cause: new Error("The answer is not JSON.") }));
      return { status, data, headers: { "content-type": "application/json" } };
    });
  }
}
