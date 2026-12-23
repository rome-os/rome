// The connection layer: every connection Rome has to a service with tools, and
// those tools. A service has one set of tools, however many accounts it has, and
// a call names the account beside the arguments. Which connection that reaches is
// decided here and nowhere else, each time a tool is called.
//
// Nothing here is kept: which accounts are connected, and how each stands, is
// asked each time. `HeldConnections` is all this layer knows of how a
// connection is kept.

import { Data, Effect, Result } from "effect";
import { validateActionArgs } from "../../apps/actions/validate-action-args.js";
import { createLogger } from "../../logger.js";
import { connectionRequiredError } from "../connection-required.js";
import { CredentialRejected } from "../errors.js";
import { NoAnswer, type ServiceTool, type ToolResult } from "../service-adapter.js";

const log = createLogger("connections");

/** What names a connection, in words a person knows. */
export interface ConnectionRef {
  /** `gmail`. It leads the name of each of its tools. */
  readonly service: string;
  /** `yu@acme.com`. Unique within the service. For a service without a sign-in,
   *  which has no accounts, it is the service's name. */
  readonly account: string;
}

/** What Rome made to reach one service, with one account where it has them. */
export interface Connection extends ConnectionRef {
  readonly state: "working" | "needs_reconnect";
}

/** One tool of a service. */
export interface Tool extends Pick<ServiceTool, "description" | "annotations"> {
  readonly service: string;
  readonly name: string;
  readonly needsApproval: boolean;
  /** The accounts that have it, each with the schema its service gave, unchanged. */
  readonly accounts: readonly { account: string; inputSchema: ServiceTool["inputSchema"] }[];
  /** Arguments no execution record keeps. */
  readonly secretArgs?: readonly string[];
  /** How long a call may take, when the service says. */
  readonly timeoutMs?: number;
}

/** An agent, a routine and an app write `service:tool` as one action name, with
 *  the account beside it. The API layer splits the name. */
export interface ToolCall {
  readonly service: string;
  /** May be left out while the service has one account. */
  readonly account?: string;
  readonly tool: string;
  /** Goes to the service as it is. */
  readonly args: Record<string, unknown>;
  /** The person's approval of exactly this account, tool and arguments. It is
   *  used up. */
  readonly approval?: string;
}

/** What an approval is asked with. */
export interface ApprovalCard {
  title: string;
  summary: string;
  fields?: { label: string; value: string }[];
}

/** The tool did not run, so nothing happened at the service. */
export class NotRun extends Data.TaggedError("NotRun")<{
  readonly reason:
    | "not_connected"
    | "which_account"
    | "unknown_tool"
    | "bad_arguments"
    | "needs_reconnect"
    | "not_permitted"
    | "needs_approval";
  /** Why, and what to do next. */
  readonly message: string;
  /** With `which_account`: those there are. */
  readonly accounts?: readonly string[];
  /** With `needs_approval`: what to show the person. It names the account. */
  readonly card?: ApprovalCard;
}> {}

export interface Connections {
  /** The built-in services, connected or not, and those the person added. */
  services(): readonly { id: string; label: string }[];
  /** Every connection, as it is now. */
  list(): readonly Connection[];
  /** Every tool there is now, one set for each service. */
  tools(): readonly Tool[];
  /** The account a call means, by the rule `callTool` follows, for whoever keeps
   *  or shows the call before it runs. It fails, as the call would, when that
   *  account has no such tool. */
  accountFor(call: Pick<ToolCall, "service" | "account" | "tool">): Effect.Effect<string, NotRun>;
  /** Runs a tool. It never runs one twice by itself. A caller that stops waiting
   *  is back at once: a read is cancelled, and a write already sent goes on to its
   *  own end, with an outcome the caller does not know. */
  callTool(call: ToolCall): Effect.Effect<ToolResult, NotRun | NoAnswer>;
}

/** One connection, as the rest of Connections keeps it. */
export interface HeldConnection extends ConnectionRef {
  connectionId: string;
  kind: string;
  /** The service's name as Settings shows it. */
  label: string;
  /** What the account granted. */
  scopes: readonly unknown[];
  tools: readonly ServiceTool[];
  /** Absent while it needs reconnecting. */
  callTool?: (
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<ToolResult>;
}

/** The connections Rome has, and the services it knows. */
export interface HeldConnections {
  /** Each connection as it is now. */
  all(): HeldConnection[];
  /** Every built-in service and every one the person added, with its kind. */
  services(): readonly { id: string; label: string; kind: string }[];
  /** The host of `service` when it is one the person added, connected or not. */
  addedAt?(service: string): string | undefined;
}

export interface ConnectionsDeps {
  held: HeldConnections;
  /** Spends an approval on one exact call, whose card still reads as the guardian
   *  saw it. False when it covers no such call or is spent. */
  claimApproval(
    approvalId: string,
    call: Required<Omit<ToolCall, "approval">>,
    card: ApprovalCard,
  ): Promise<boolean>;
  /** Hears that a call failed as it does when the tools of `service` are no
   *  longer those Rome lists. */
  toolsDoubted?(service: string): void;
  /** Whether the agent tool `connect_service` connects accounts of the kind. */
  offersCard(kind: string): boolean;
}

/** The code an error starts with, such as `gmail_not_connected`. */
const codeOf = (service: string, what: string) => `${service.replaceAll("-", "_")}_${what}`;

/** The service with its account, said once when the service names no account. */
const named = (label: string, account: string) =>
  account.startsWith(label) ? account : `${label} (${account})`;

const sameAccount = (one: string, other: string) => one.toLowerCase() === other.toLowerCase();

/** The approval card of a call. It always names the account. */
function cardOf(
  { label, account }: HeldConnection,
  tool: ServiceTool,
  args: Record<string, unknown>,
): ApprovalCard {
  const card = tool.rome?.approval?.card(args, account) ?? {
    title: `${label}: ${tool.name}`,
    summary: "",
  };
  // Only a field that is the account says it: the same text elsewhere may be
  // someone the call writes to.
  return card.fields?.some(({ value }) => value === account)
    ? card
    : { ...card, fields: [{ label: "Account", value: account }, ...(card.fields ?? [])] };
}

export class RomeConnections implements Connections {
  constructor(private readonly deps: ConnectionsDeps) {}

  services() {
    return this.deps.held.services().map(({ id, label }) => ({ id, label }));
  }

  list(): readonly Connection[] {
    return this.deps.held.all().map(({ service, account, callTool }) => ({
      service,
      account,
      state: callTool ? "working" : "needs_reconnect",
    }));
  }

  tools(): readonly Tool[] {
    const tools = new Map<string, Tool & { accounts: Tool["accounts"][number][] }>();
    for (const connection of this.deps.held.all()) {
      const { service, account } = connection;
      for (const { name, description, annotations, inputSchema, rome } of connection.tools) {
        const key = `${service}:${name}`;
        const known = tools.get(key);
        if (known) {
          known.accounts.push({ account, inputSchema });
          continue;
        }
        tools.set(key, {
          service,
          name,
          ...(description === undefined ? {} : { description }),
          ...(annotations ? { annotations } : {}),
          needsApproval: rome?.approval !== undefined,
          accounts: [{ account, inputSchema }],
          ...(rome?.secretArgs ? { secretArgs: rome.secretArgs } : {}),
          ...(rome?.timeoutMs ? { timeoutMs: rome.timeoutMs } : {}),
        });
      }
    }
    return [...tools.values()];
  }

  accountFor(call: Pick<ToolCall, "service" | "account" | "tool">): Effect.Effect<string, NotRun> {
    return this.#meant(call).pipe(
      Effect.tap((account) => this.#toolOf(account, call.tool)),
      Effect.map(({ account }) => account),
    );
  }

  callTool({
    approval,
    tool,
    args,
    ...ref
  }: ToolCall): Effect.Effect<ToolResult, NotRun | NoAnswer> {
    return Effect.flatMap(this.#meant(ref), (account) => {
      return this.#run(account, tool, args, approval).pipe(
        Effect.mapError((error) =>
          error instanceof CredentialRejected
            ? // It was refused before it ran. The connection renews its sign-in now, or breaks.
              refusal(
                account.tools.find(({ name }) => name === tool),
                "needs_reconnect",
                `${account.label} refused its sign-in, so ${account.service}:${tool} did not run. Call it once more: Rome renews the sign-in when it can, and otherwise the next error says how to reconnect.`,
              )
            : error,
        ),
      );
    });
  }

  /** Runs a tool on the connection an app names by its id, which the App SDK does
   *  until milestone 5 of rome-os/rome#4034. It rejects with `NotRun`,
   *  `CredentialRejected` or `NoAnswer`. */
  async callToolOn(
    connectionId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const account = this.deps.held.all().find((each) => each.connectionId === connectionId);
    if (!account)
      throw new NotRun({ reason: "not_connected", message: "This account is not connected." });
    const answer = await Effect.runPromise(
      Effect.result(this.#run(account, name, args, undefined)),
    );
    if (Result.isFailure(answer)) throw answer.failure;
    return answer.success;
  }

  /** The one account a call means. It never picks: none and several are refused. */
  #meant({ service, account }: Pick<ToolCall, "service" | "account">) {
    return Effect.suspend((): Effect.Effect<HeldConnection, NotRun> => {
      const there = this.deps.held.all().filter((each) => each.service === service);
      const meant =
        account === undefined ? there : there.filter((each) => sameAccount(each.account, account));
      if (meant.length === 1) return Effect.succeed(meant[0]);
      if (meant.length === 0) return Effect.fail(this.#notConnected(service, account));
      const accounts = meant.map((each) => each.account);
      const [{ label }] = meant;
      return Effect.fail(
        new NotRun({
          reason: "which_account",
          message:
            account === undefined
              ? `${label} has more than one account, so say which one in account, beside the arguments: ${accounts.join(", ")}. Nothing was run.`
              : `More than one ${label} connection is named ${account}, so Rome cannot tell which is meant. Disconnect one in Settings → Connections. Nothing was run.`,
          accounts,
        }),
      );
    });
  }

  #notConnected(service: string, account?: string): NotRun {
    const known = this.deps.held.services().find(({ id }) => id === service);
    const host = known ? undefined : this.deps.held.addedAt?.(service);
    if (host !== undefined)
      return new NotRun({
        reason: "not_connected",
        message: connectionRequiredError(
          codeOf(service, "not_connected"),
          { kind: service, service: host, state: "not_connected", connect: "settings" },
          `It is a service the guardian added by its URL, and it is no longer connected. Added again with the URL it was first added with${account === undefined ? "" : `, as "${account}"`}, it answers this call again.`,
        ),
      });
    const { kind, label } = known ?? { kind: service, label: service };
    return new NotRun({
      reason: "not_connected",
      message: connectionRequiredError(
        codeOf(service, "not_connected"),
        {
          kind,
          service: account === undefined ? label : named(label, account),
          state: "not_connected",
          connect: this.#connects(kind),
        },
        account === undefined
          ? undefined
          : "If the account is connected under a new name, choose it again in what names it, such as a saved routine.",
      ),
    });
  }

  #doubted({ service }: HeldConnection) {
    return Effect.sync(() => this.deps.toolsDoubted?.(service));
  }

  #toolOf(account: HeldConnection, name: string): Effect.Effect<ServiceTool, NotRun> {
    const tool = account.tools.find((each) => each.name === name);
    if (tool) return Effect.succeed(tool);
    return Effect.andThen(
      this.#doubted(account),
      Effect.fail(
        new NotRun({
          reason: "unknown_tool",
          message: `${named(account.label, account.account)} has no tool "${name}".`,
        }),
      ),
    );
  }

  /** What connects a kind that is not connected. */
  #connects(kind: string) {
    return this.deps.offersCard(kind) ? "connect_service" : "settings";
  }

  /** Runs the tool `name`. When the call fails as it does once the tools changed,
   *  it says so. A result does not tell that from the tool's own failure, so
   *  either counts. */
  #run(
    account: HeldConnection,
    name: string,
    args: Record<string, unknown>,
    approval: string | undefined,
  ): Effect.Effect<ToolResult, NotRun | NoAnswer | CredentialRejected> {
    const doubted = this.#doubted(account);
    return this.#toolOf(account, name).pipe(
      Effect.flatMap((tool) => this.#checkAndSend(account, tool, args, approval)),
      Effect.tap(({ isError }) => (isError ? doubted : Effect.void)),
      Effect.tapError((error) =>
        error instanceof NoAnswer || (error instanceof NotRun && error.reason === "bad_arguments")
          ? doubted
          : Effect.void,
      ),
    );
  }

  /** The one way to a service: checks the state, the arguments, the permission
   *  and the approval, then calls. */
  #checkAndSend(
    account: HeldConnection,
    tool: ServiceTool,
    args: Record<string, unknown>,
    approval: string | undefined,
  ): Effect.Effect<ToolResult, NotRun | NoAnswer | CredentialRejected> {
    const { kind, label, service, connectionId, scopes } = account;
    const required = (
      reason: NotRun["reason"],
      code: string,
      state: "broken" | "missing_scope",
      detail?: string,
    ) =>
      refusal(
        tool,
        reason,
        connectionRequiredError(
          codeOf(service, code),
          { kind, service: named(label, account.account), state, connect: "settings" },
          detail,
        ),
      );
    const broken = () => required("needs_reconnect", "connection_broken", "broken");
    const { permission } = tool.rome ?? {};
    const deps = this.deps;
    return Effect.gen(function* () {
      if (!account.callTool) return yield* Effect.fail(broken());
      const invalid = validateActionArgs(`${service}:${tool.name}`, args, tool.inputSchema);
      if (invalid) return yield* Effect.fail(refusal(tool, "bad_arguments", invalid));
      if (permission && !permission.granted(scopes))
        return yield* Effect.fail(
          required("not_permitted", "permission_missing", "missing_scope", permission.detail),
        );
      if (!tool.rome?.approval) return yield* sent(account.callTool);

      const card = cardOf(account, tool, args);
      const unapproved = (why: string) => Effect.fail(refusal(tool, "needs_approval", why, card));
      if (approval === undefined)
        return yield* unapproved("This call needs the guardian's approval.");
      const claimed = yield* Effect.tryPromise(() =>
        deps.claimApproval(
          approval,
          { service, account: account.account, tool: tool.name, args },
          card,
        ),
      ).pipe(
        Effect.catch((error) => {
          log.error("could not check an approval", { service, tool: tool.name, error });
          return unapproved("Rome could not check the approval.");
        }),
      );
      if (!claimed) return yield* unapproved("This exact call has no unused guardian approval.");
      // Read again: a renewal while the approval was claimed replaces the handle.
      const live = deps.held.all().find((each) => each.connectionId === connectionId);
      return yield* live?.callTool ? sent(live.callTool) : Effect.fail(broken());
    });

    function sent(callTool: NonNullable<HeldConnection["callTool"]>) {
      return Effect.tryPromise({
        try: (signal) => callTool(tool.name, args, signal),
        catch: (error) =>
          error instanceof NoAnswer || error instanceof CredentialRejected
            ? error
            : new NoAnswer({ cause: error }),
      });
    }
  }
}

/** Why `tool` did not run, with what the service says of a call that did not. */
function refusal(
  tool: ServiceTool | undefined,
  reason: NotRun["reason"],
  why: string,
  card?: ApprovalCard,
): NotRun {
  return new NotRun({
    reason,
    message: [/[.!?]$/.test(why) ? why : `${why}.`, tool?.rome?.approval?.untouched]
      .filter(Boolean)
      .join(" "),
    ...(card ? { card } : {}),
  });
}
