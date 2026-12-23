/**
 * Slack's Web API methods, answered by the tools of Rome's own Slack app
 * account instead of a token. The connection keeps its token to itself, so
 * this app never holds one: it names the tool each method is. Only the methods
 * below are offered; any other is refused, naming them.
 */

/** What an agent is told when Rome's Slack app is not connected. */
export const SLACK_APP_CONNECT_HINT =
  "Slack is connected by Rome itself, not by this app. Ask the guardian to connect Rome's Slack app in Settings → Connections, then retry.";

const OFFERED =
  "It offers chat.postMessage (send), conversations.history and conversations.replies (read), and conversations.list (the channels the app is a member of). A channel can be named by its id or as #name.";

type Args = Record<string, unknown>;

/** The method a Slack Web API path names: `/api/chat.postMessage` names
 *  `chat.postMessage`. */
function methodOf(path: string): string {
  return path.replace(/^\/api\//, "").replace(/\/+$/, "");
}

function stringArg(args: Args, name: string): string | undefined {
  const value = args[name];
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  if (typeof value === "number") return String(value);
  return undefined;
}

function limitArg({ limit }: Args): number | undefined {
  const parsed =
    typeof limit === "number" ? limit : typeof limit === "string" ? Number(limit) : NaN;
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : undefined;
}

/** `oldest` as a Slack time. One that is no time bounds nothing. */
function oldestArg(args: Args): string | undefined {
  const seconds = Number(stringArg(args, "oldest") ?? NaN);
  if (!(seconds >= 0 && Number.isFinite(seconds))) return undefined;
  const given = stringArg(args, "oldest") as string;
  // Cut to the microsecond, since rounding up would leave out a newer message.
  return /^\d+(\.\d+)?$/.test(given) ? given.replace(/(\.\d{6})\d+$/, "$1") : seconds.toFixed(6);
}

interface SlackMethod {
  tool: string;
  /** The HTTP verbs it takes, as Slack's own Web API takes them. */
  verbs: readonly string[];
  /** The tool's arguments, from what the method was given. */
  args(given: Args): Args;
}

const READ = ["GET", "POST"];

const METHODS: Record<string, SlackMethod> = {
  "chat.postMessage": {
    tool: "send_message",
    verbs: ["POST"],
    args: (given) => ({
      channel: stringArg(given, "channel"),
      text: stringArg(given, "text") ?? stringArg(given, "markdown_text"),
      thread_ts: stringArg(given, "thread_ts"),
    }),
  },
  "conversations.history": {
    tool: "read_channel",
    verbs: READ,
    args: (given) => ({
      channel: stringArg(given, "channel"),
      limit: limitArg(given),
      latest: stringArg(given, "latest"),
      oldest: oldestArg(given),
    }),
  },
  "conversations.replies": {
    tool: "read_thread",
    verbs: READ,
    args: (given) => ({
      channel: stringArg(given, "channel"),
      ts: stringArg(given, "ts"),
      limit: limitArg(given),
      cursor: stringArg(given, "cursor") ?? stringArg(given, "oldest"),
    }),
  },
  "conversations.list": {
    tool: "list_channels",
    verbs: READ,
    args: (given) => ({
      query: stringArg(given, "query"),
      limit: limitArg(given),
      cursor: stringArg(given, "cursor"),
    }),
  },
};

/** The tool that answers one Slack Web API call, or why none does. Arguments
 *  are read from the body and the query alike, as Slack reads them. */
export function slackToolCall(call: {
  method: string;
  path: string;
  body?: unknown;
  query?: Args;
}): { tool: string; args: Args } | { refused: string } {
  const name = methodOf(call.path);
  const method = Object.hasOwn(METHODS, name) ? METHODS[name] : undefined;
  if (!method) {
    return {
      refused: `Slack method "${name}" isn't offered on Rome's Slack app connection. ${OFFERED}`,
    };
  }
  if (!method.verbs.includes(call.method)) {
    return {
      refused: `Slack "${name}" takes ${method.verbs.join(" or ")}, not ${call.method}. Nothing was sent or read.`,
    };
  }
  const args = method.args({
    ...call.query,
    ...(call.body && typeof call.body === "object" ? (call.body as Args) : {}),
  });
  return {
    tool: method.tool,
    args: Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined)),
  };
}
