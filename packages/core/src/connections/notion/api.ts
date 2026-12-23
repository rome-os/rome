// Calls to Notion's API, and what both tools read in its answers.

import { Data, Deferred, Effect } from "effect";
import { z } from "zod";
import { toolData, toolError } from "../built-in-tool.js";
import { CredentialRejected } from "../errors.js";
import { exchange, type HttpCall } from "../http-call.js";
import type { NoAnswer } from "../service.js";

const NOTION_ORIGIN = "https://api.notion.com";
const REQUEST_TIMEOUT_MS = 30_000;

/** The version Rome sends when a caller names none, and for approved writes.
 *  Callers that need newer endpoints (data sources) name their own. */
export const NOTION_DEFAULT_VERSION = "2022-06-28";

// Notion ids are UUIDs, with or without dashes.
export const ID =
  "(?:[0-9a-fA-F]{32}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})";
export const notionId = z.string().regex(new RegExp(`^${ID}$`));

/** An open workspace. */
export interface Workspace {
  readonly token: string;
  /** Done once Notion is disconnected or its sign-in is renewed. */
  readonly closed: Deferred.Deferred<void>;
}

/** Why a call ended with nothing changed at Notion, and what to do next. */
export class Stopped extends Data.TaggedError("Stopped")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export interface NotionResponse {
  status: number;
  data: unknown;
  headers: Record<string, string>;
}

/** Sends one request. Any status but 401 is an answer. Once the workspace is
 *  closed nothing more is sent, and a GET that is out ends. A change that is out
 *  finishes. */
export const request = Effect.fnUntraced(function* (
  { token, closed }: Workspace,
  { version, ...call }: Pick<HttpCall, "method" | "path" | "query" | "body"> & { version?: string },
) {
  const over = new Stopped({
    message: "Notion was disconnected or its sign-in was renewed during this call. Try again.",
  });
  if (yield* Deferred.isDone(closed)) return yield* over;
  if (!token)
    return yield* new Stopped({ message: "The Notion connection has no token. Reconnect Notion." });
  const answer = exchange(new URL(`${NOTION_ORIGIN}${call.path}`), call, {
    defaults: {},
    fixed: {
      Authorization: `Bearer ${token}`,
      "Notion-Version": version ?? NOTION_DEFAULT_VERSION,
    },
    timeoutMs: REQUEST_TIMEOUT_MS,
    redirect: "manual",
  }).pipe(
    Effect.catchTag("NotSent", ({ message, cause }) =>
      Effect.fail(
        new Stopped({ message: `The call was not sent to Notion: ${message}. Try again.`, cause }),
      ),
    ),
  );
  const { status, data } = yield* call.method === "GET"
    ? Effect.raceFirst(answer, Deferred.await(closed).pipe(Effect.andThen(Effect.fail(over))))
    : answer;
  if (status === 401)
    return yield* Effect.fail(new CredentialRejected({ cause: new Error(JSON.stringify(data)) }));
  return { status, data, headers: { "content-type": "application/json" } } as NotionResponse;
});

/** {@link request} for a call that only reads, so no answer leaves no doubt. */
export const read = (...call: Parameters<typeof request>) =>
  request(...call).pipe(
    Effect.catchTag("NoAnswer", ({ cause }) =>
      Effect.fail(new Stopped({ message: "Notion did not answer. Try again.", cause })),
    ),
  );

/** Runs a check of what Notion answered. It throws {@link Stopped} to end the
 *  call, and an answer it can't read ends the call too. */
export const checked = <A>(check: () => A): Effect.Effect<A, Stopped> =>
  Effect.try({
    try: check,
    catch: (cause) =>
      cause instanceof Stopped
        ? cause
        : new Stopped({ message: "Rome could not read Notion's answer. Try again.", cause }),
  });

/** A tool's result from what its call came to. `stopped` ends the words of one
 *  that changed nothing. */
export const resultOf = <E extends CredentialRejected | NoAnswer>(
  call: Effect.Effect<NotionResponse, E | Stopped>,
  stopped = "Nothing was changed.",
) =>
  call.pipe(
    Effect.map((response) => {
      const { status, data } = response;
      if (status >= 200 && status < 300) return toolData(response);
      const message = (data as { message?: unknown } | null)?.message;
      return toolError(
        `Notion returned HTTP ${status}${typeof message === "string" && message ? `: ${message}` : "."}`,
      );
    }),
    Effect.catchTag("Stopped", ({ message }) => Effect.succeed(toolError(`${message} ${stopped}`))),
  );

/** The words of a Notion rich-text array, such as a database's title. */
export function plainText(richText: unknown): string {
  return Array.isArray(richText)
    ? richText
        .map((part) =>
          typeof (part as { plain_text?: unknown })?.plain_text === "string"
            ? (part as { plain_text: string }).plain_text
            : "",
        )
        .join("")
    : "";
}

/** The text a guardian recognizes a block by: a child page's or database's
 *  title, or a text block's words. Other blocks (images, dividers) have none. */
export function notionBlockText(block: unknown): string {
  const value = block as Record<string, unknown> | null;
  const type = typeof value?.type === "string" ? value.type : "";
  const content = value?.[type] as { title?: unknown; rich_text?: unknown } | undefined;
  if (type === "child_page" || type === "child_database") {
    return typeof content?.title === "string" ? content.title : "";
  }
  return plainText(content?.rich_text);
}

/** A page's title: the text of its one `title` property. */
export function notionPageTitle(page: unknown): string {
  const properties = (page as { properties?: Record<string, unknown> } | null)?.properties;
  for (const property of Object.values(properties ?? {})) {
    const typed = property as { type?: unknown; title?: unknown };
    if (typed?.type === "title") return plainText(typed.title);
  }
  return "";
}

interface NotionOption {
  id?: string;
  name?: string;
}

export interface NotionColumn {
  name: string;
  id: string;
  type: string;
  options: NotionOption[];
}

export const optionsOf = (settings: unknown): NotionOption[] | undefined => {
  const options = (settings as { options?: unknown } | null | undefined)?.options;
  return Array.isArray(options) ? options : undefined;
};

/** A database's or data source's columns, or null when the answer lists none. */
export function notionColumns(database: unknown): NotionColumn[] | null {
  const properties = (database as { properties?: unknown } | null)?.properties;
  if (!properties || typeof properties !== "object") return null;
  return Object.entries(properties as Record<string, Record<string, unknown>>).map(
    ([name, property]) => ({
      name,
      id: String(property.id ?? ""),
      type: String(property.type ?? ""),
      options: optionsOf(property[String(property.type)]) ?? [],
    }),
  );
}
