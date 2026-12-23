// Outlook's mail in Microsoft Graph, as one open mailbox. Each call to it goes
// through `Mailbox`, which alone holds the token.

import { Deferred, Effect } from "effect";
import { CredentialRejected } from "../errors.js";
import { exchange, NotSent } from "../http-call.js";
import { NoAnswer } from "../service.js";

// Graph ids are base64; well-known folder names (inbox, sentitems) match too.
// An id's `+`, `/` or `=` may come percent-encoded, so it stays one path
// segment. No `.`, so no segment can climb out of the path.
const id = "(?:[A-Za-z0-9_=-]|%(?:2[BbFf]|3[Dd]))+";

/** What may be read of a mailbox: its profile, messages and folders. No
 *  attachments, MIME (`$value`) or other Graph APIs. */
export const OUTLOOK_READ_PATH = new RegExp(
  `^/v1\\.0/me(?:/messages(?:/${id})?|/mailFolders(?:/${id}(?:/messages(?:/${id})?)?)?)?$`,
);

/** What a read may ask for. No `$expand`, which would bring attachments. */
export const OUTLOOK_QUERY_KEYS = [
  "$select",
  "$filter",
  "$search",
  "$top",
  "$skip",
  "$orderby",
  "$count",
  // A folder's message delta, which is how new mail is caught up.
  "$deltatoken",
  "$skiptoken",
  "changeType",
] as const;

const REQUEST_TIMEOUT_MS = 30_000;

export interface OutlookResponse {
  status: number;
  data: unknown;
  headers: Record<string, string>;
}

type OutlookQuery = Record<string, string | number | boolean | undefined>;

export type OutlookFailure = CredentialRejected | NoAnswer | NotSent;

/** Microsoft reports Graph scopes either bare or with the Graph resource prefix. */
export function hasScope(scopes: unknown, scope: string): boolean {
  return (
    Array.isArray(scopes) &&
    scopes.some(
      (granted) =>
        typeof granted === "string" &&
        [scope, `https://graph.microsoft.com/${scope}`].includes(granted),
    )
  );
}

/** The mailbox Graph sends from. Personal accounts may leave `mail` empty. */
export function outlookSenderAddress(profile: unknown): string | null {
  const me = profile as { mail?: unknown; userPrincipalName?: unknown } | null;
  const address = typeof me?.mail === "string" && me.mail ? me.mail : me?.userPrincipalName;
  return typeof address === "string" && address ? address.toLowerCase() : null;
}

export class Mailbox {
  readonly #closed = Deferred.makeUnsafe<never, NoAnswer>();

  constructor(
    readonly token: string,
    /** The address Rome has for the account, which an approval card shows as the sender. */
    public address?: string,
    private readonly saveAddress: (address: string) => void = () => {},
  ) {}

  /** Has Rome keep the address that Outlook really sends from. */
  correct(address: string): void {
    this.address = address;
    this.saveAddress(address);
  }

  /** Nothing more is sent once this ran. It ends a read that waits for its
   *  answer, so no mail arrives after a disconnect. A send on its way finishes. */
  readonly close = Effect.asVoid(
    Deferred.fail(this.#closed, new NoAnswer({ cause: new Error("Rome closed the mailbox.") })),
  );

  /** One GET of {@link OUTLOOK_READ_PATH}, answered whatever its status. */
  read(path: string, query?: OutlookQuery): Effect.Effect<OutlookResponse, OutlookFailure> {
    // Also for the mail list, whose page token an agent hands in.
    const unknown = Object.keys(query ?? {}).find(
      (key) => !(OUTLOOK_QUERY_KEYS as readonly string[]).includes(key),
    );
    if (unknown !== undefined || !OUTLOOK_READ_PATH.test(path))
      return Effect.fail(
        new NotSent({
          message:
            unknown !== undefined
              ? `"${unknown}" is not a query option`
              : `${path} is not a mail path`,
          cause: null,
        }),
      );
    return this.request(path, { query });
  }

  /** One call to Graph, answered whatever its status. */
  request(
    path: string,
    {
      query = {},
      method = "GET",
      body,
    }: { query?: OutlookQuery; method?: "GET" | "POST" | "PATCH" | "DELETE"; body?: unknown } = {},
  ): Effect.Effect<OutlookResponse, OutlookFailure> {
    return Effect.gen({ self: this }, function* () {
      if (Deferred.isDoneUnsafe(this.#closed) || !this.token)
        return yield* Effect.fail(
          new NotSent({
            message: "Rome renewed or ended Outlook's sign-in before the call",
            cause: null,
          }),
        );
      const url = new URL(`https://graph.microsoft.com${path}`);
      for (const [key, value] of Object.entries(query))
        if (value !== undefined) url.searchParams.set(key, String(value));
      const asked = exchange(
        url,
        { path, method, ...(body === undefined ? {} : { body }) },
        {
          defaults: {},
          fixed: {
            Authorization: `Bearer ${this.token}`,
            // Persisted message references must survive moves within the mailbox.
            ...(method === "GET" && path.includes("/messages")
              ? { Prefer: 'IdType="ImmutableId"' }
              : {}),
            // Graph requires this for $search and for $count on messages.
            ...(query.$search !== undefined || query.$count !== undefined
              ? { ConsistencyLevel: "eventual" }
              : {}),
          },
          timeoutMs: REQUEST_TIMEOUT_MS,
          redirect: "manual",
        },
      );
      const { status, data } = yield* method !== "GET"
        ? asked
        : Effect.raceFirst(asked, Deferred.await(this.#closed));
      if (status === 401)
        return yield* Effect.fail(
          new CredentialRejected({ cause: new Error("Microsoft refused the access token.") }),
        );
      // Text here is no answer of Graph's. A list would read it as no mail and a 404
      // as mail that is gone, and behind a failed gateway a send may have gone out.
      if (
        (method === "GET" || status === 200 || status >= 500) &&
        (data === null || typeof data !== "object")
      )
        return yield* Effect.fail(new NoAnswer({ cause: new Error("The answer is not JSON.") }));
      // sendMail answers 202 with an empty body.
      return {
        status,
        data: data === "" ? null : data,
        headers: { "content-type": "application/json" },
      };
    });
  }
}
