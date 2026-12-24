// The instance's half of Rome's own Slack app: the calls it makes, with the
// instance's token, to the Slack gateway Worker that holds the app and every
// workspace's bot token, and to Rome Cloud for the link that adds the app to a
// workspace. Contract: rome-cloud docs/slack-gateway.md.

import { Context, Effect } from "effect";
import { getRomeCloudOrigin } from "../../../instance/rome-cloud-origin.js";
import { type RomeCloudRequest, romeCloudRequest } from "../../../instance/rome-cloud-request.js";
import {
  RomeCloudUnavailable,
  SlackRefused,
  type SlackCloudError,
  SlackUnreachable,
} from "./errors.js";

/** A workspace the Worker holds for this instance. */
export interface SlackAppWorkspace {
  teamId: string;
  teamName: string;
  botUserId: string;
  /** The member who approved the install, when Slack said. */
  installerUserId?: string;
  /** When it was bound, in epoch ms. A reinstall binds it again. */
  boundAt: number;
  /** The id of this binding, an installation, which each bind gives anew;
   *  absent when Rome Cloud gave none. */
  installationId?: string;
}

export interface SlackAppConnected {
  depositKey: string;
  workspaces: SlackAppWorkspace[];
}

/** Stopping a call's fiber stops its request. */
export interface SlackAppCloud {
  /** Tells the Worker where this instance's mailbox is. Idempotent: the
   *  deposit key stays the same across connects. */
  connect(depositUrl: string): Effect.Effect<SlackAppConnected, SlackCloudError>;
  /** Lets go of every workspace of this instance, revoking each token at
   *  Slack, so any Rome may connect them again. Idempotent. */
  disconnect(): Effect.Effect<void, SlackCloudError>;
  /** Lets go of the one workspace, revoking its token at Slack; the others
   *  stay as they are. Idempotent. */
  release(teamId: string): Effect.Effect<void, SlackCloudError>;
  workspaces(): Effect.Effect<SlackAppWorkspace[], SlackCloudError>;
  /** Slack's page where a person approves the app for a workspace. `byAccountId`
   *  is the Rome Cloud account of the person who pressed Connect: only that
   *  person may finish, and Rome Cloud asks anyone but this Rome's owner to
   *  confirm the Rome first. Without it, only the owner may finish. */
  installUrl(byAccountId?: string): Effect.Effect<string, SlackCloudError>;
  /** Slack's page where one person approves Rome reading which account of
   *  workspace `teamId` is theirs. `personId` is this Rome's id for them,
   *  which comes back with the account; `byAccountId` names their Rome Cloud
   *  account, which alone may finish. */
  accountLinkUrl(input: {
    personId: string;
    teamId: string;
    byAccountId?: string;
  }): Effect.Effect<string, SlackCloudError>;
}

/** The Worker and Rome Cloud, as every Slack app connection reaches them. */
export class SlackCloud extends Context.Service<SlackCloud, SlackAppCloud>()("SlackCloud") {}

/** What each refusal means for the guardian. */
function wordsFor(code: string, status: number): string {
  switch (code) {
    case "not_enrolled":
      return "Rome's Slack app needs this Rome linked to Rome Cloud. Link it in Settings, then connect again.";
    case "invalid_deposit_url":
      return "Rome can't receive Slack messages yet. Try again in a minute.";
    case "slack_unavailable":
      return "Slack is unavailable right now. Try again later.";
    default:
      return status === 401
        ? "Rome Cloud did not accept this Rome. Link it again in Settings."
        : `Rome's Slack service answered ${status || "nothing"} (${code}).`;
  }
}

const refuse = (code: string, _message: string | undefined, status: number) =>
  status === 401 || code === "not_enrolled"
    ? new RomeCloudUnavailable({ code, message: wordsFor(code, status) })
    : new SlackRefused({ code, message: wordsFor(code, status) });

/** One request, signed with this Rome's token. */
function request(
  options: Omit<RomeCloudRequest, "signal">,
): Effect.Effect<unknown, SlackCloudError> {
  return Effect.tryPromise({
    try: (signal) => romeCloudRequest({ ...options, signal }, refuse),
    catch: (cause) =>
      cause instanceof SlackRefused || cause instanceof RomeCloudUnavailable
        ? cause
        : new SlackUnreachable({
            message: `Rome's Slack service did not answer (${String(cause)}).`,
            cause,
          }),
  });
}

function isString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function workspacesOf(value: unknown): SlackAppWorkspace[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((row: Record<string, unknown> | null) =>
    isString(row?.teamId) && isString(row.botUserId)
      ? [
          {
            teamId: row.teamId,
            teamName: typeof row.teamName === "string" ? row.teamName : "",
            botUserId: row.botUserId,
            ...(isString(row.installerUserId) ? { installerUserId: row.installerUserId } : {}),
            boundAt: Number(row.boundAt) || 0,
            ...(isString(row.installationId) ? { installationId: row.installationId } : {}),
          },
        ]
      : [],
  );
}

/** The Slack gateway Worker at `workerOrigin`, such as `https://slack.romeos.io`. */
export function romeCloudSlackApp(
  workerOrigin: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): SlackAppCloud {
  const worker = (path: string, method: "GET" | "POST" | "DELETE", body?: unknown) =>
    request({
      url: new URL(path, workerOrigin),
      method,
      fetchImpl,
      ...(body === undefined ? {} : { body }),
    });

  // A Slack page Rome Cloud signs a link to for this instance.
  const slackLink = Effect.fn("SlackCloud.slackLink")(function* (
    path: string,
    body?: Record<string, string>,
  ) {
    const origin = getRomeCloudOrigin();
    if (!origin) return yield* refuse("not_enrolled", undefined, 0);
    const data = (yield* request({
      url: new URL(path, origin),
      method: "POST",
      fetchImpl,
      ...(body ? { body } : {}),
    })) as { url?: unknown } | null;
    if (!isString(data?.url) || !data.url.startsWith("https://slack.com/")) {
      return yield* refuse("invalid_response", undefined, 200);
    }
    return data.url;
  });

  return {
    connect: Effect.fn("SlackCloud.connect")(function* (depositUrl: string) {
      const data = (yield* worker("/v1/connect", "POST", { depositUrl })) as Record<
        string,
        unknown
      > | null;
      if (!isString(data?.depositKey)) return yield* refuse("invalid_response", undefined, 200);
      return { depositKey: data.depositKey, workspaces: workspacesOf(data.workspaces) };
    }),
    disconnect: () => worker("/v1/connect", "DELETE").pipe(Effect.asVoid),
    release: (teamId) =>
      worker(`/v1/workspaces/${encodeURIComponent(teamId)}`, "DELETE").pipe(Effect.asVoid),
    workspaces: () =>
      worker("/v1/workspaces", "GET").pipe(
        Effect.map((data) => workspacesOf((data as { workspaces?: unknown } | null)?.workspaces)),
      ),
    installUrl: (byAccountId) =>
      slackLink("/api/instance/slack/install-url", byAccountId ? { byAccountId } : undefined),
    accountLinkUrl: ({ personId, teamId, byAccountId }) =>
      slackLink("/api/instance/slack/link-url", {
        personId,
        teamId,
        ...(byAccountId ? { byAccountId } : {}),
      }),
  };
}
