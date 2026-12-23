// The connector layer: every account Rome is signed in to, and the tools of its
// service. A service has one set of tools, however many accounts it has, and a
// call names the account beside the arguments. Which connection that reaches is
// decided here and nowhere else, each time a tool is called.
//
// Nothing here is kept: which accounts are connected, and how each stands, is
// asked each time. `SignedInAccounts` is all this layer knows of a connection
// or a service.

import { Cause, Data, Effect, Exit } from "effect";
import { validateActionArgs } from "../../apps/actions/validate-action-args.js";
import { createLogger } from "../../logger.js";
import { connectionRequiredError } from "../connection-required.js";
import { CredentialRejected } from "../errors.js";
import { NoAnswer, type ServiceTool, type ToolResult } from "../service.js";

const log = createLogger("connectors");

/** What names a connector, in words a person knows. */
export interface ConnectorRef {
  /** `gmail`. It leads the name of each of its tools. */
  readonly service: string;
  /** `yu@acme.com`. Unique within the service. */
  readonly account: string;
}

/** One account of one service. */
export interface Connector extends ConnectorRef {
  readonly state: "working" | "needs_sign_in";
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
  /** Present, only an app may call it, and no agent or routine sees it. */
  readonly appAccess?: NonNullable<ServiceTool["rome"]>["appAccess"];
}

/** An agent, a routine and an app write `service:tool` as one action name, with
 *  the account beside it. The interface layer splits the name. */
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
    | "needs_sign_in"
    | "not_permitted"
    | "needs_approval";
  /** Why, and what to do next. */
  readonly message: string;
  /** With `which_account`: those there are. */
  readonly accounts?: readonly string[];
  /** With `needs_approval`: what to show the person. It names the account. */
  readonly card?: ApprovalCard;
}> {}

export interface Connectors {
  /** The built-in services. Any other is connected by its address. */
  services(): readonly { id: string; label: string }[];
  /** Every connector, as it is now. */
  list(): readonly Connector[];
  /** Every tool there is now, one set for each service. */
  tools(): readonly Tool[];
  /** The account a call means, by the rule `callTool` follows, for whoever keeps
   *  or shows the call before it runs. */
  accountFor(call: Pick<ToolCall, "service" | "account">): Effect.Effect<string, NotRun>;
  /** Runs a tool. It never runs one twice by itself. */
  callTool(call: ToolCall): Effect.Effect<ToolResult, NotRun | NoAnswer>;
}

/** One account Rome is signed in to. */
export interface SignedInAccount extends ConnectorRef {
  connectionId: string;
  kind: string;
  /** The service's name as Settings shows it. */
  label: string;
  /** What the account granted. */
  scopes: readonly unknown[];
  tools: readonly ServiceTool[];
  /** Absent while the account needs reconnecting. */
  callTool?: (
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<ToolResult>;
}

/** The accounts Rome is signed in to, and the services it knows. */
export interface SignedInAccounts {
  /** Each account as it is now. */
  all(): SignedInAccount[];
  /** Every built-in service, with the kind that connects it. */
  services(): readonly { id: string; label: string; kind: string }[];
}

export interface ConnectorsDeps {
  accounts: SignedInAccounts;
  /** Spends an approval on one exact call, whose card still reads as the guardian
   *  saw it. False when it covers no such call or is spent. */
  claimApproval(
    approvalId: string,
    call: Required<Omit<ToolCall, "approval">>,
    card: ApprovalCard,
  ): Promise<boolean>;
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
  { label, account }: SignedInAccount,
  tool: ServiceTool,
  args: Record<string, unknown>,
): ApprovalCard {
  const card = tool.rome?.approval?.card(args, account) ?? {
    title: `${label}: ${tool.name}`,
    summary: "",
  };
  const shown = [card.title, card.summary, ...(card.fields ?? []).map(({ value }) => value)];
  return shown.some((text) => text.includes(account))
    ? card
    : { ...card, fields: [{ label: "Account", value: account }, ...(card.fields ?? [])] };
}

export class RomeConnectors implements Connectors {
  constructor(private readonly deps: ConnectorsDeps) {}

  services() {
    return this.deps.accounts.services().map(({ id, label }) => ({ id, label }));
  }

  list(): readonly Connector[] {
    return this.deps.accounts.all().map(({ service, account, callTool }) => ({
      service,
      account,
      state: callTool ? "working" : "needs_sign_in",
    }));
  }

  tools(): readonly Tool[] {
    const tools = new Map<string, Tool & { accounts: Tool["accounts"][number][] }>();
    for (const connector of this.deps.accounts.all()) {
      const { service, account } = connector;
      for (const { name, description, annotations, inputSchema, rome } of connector.tools) {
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
          ...(rome?.appAccess ? { appAccess: rome.appAccess } : {}),
        });
      }
    }
    return [...tools.values()];
  }

  accountFor(call: Pick<ToolCall, "service" | "account">): Effect.Effect<string, NotRun> {
    return Effect.map(this.#meant(call), ({ account }) => account);
  }

  callTool({
    approval,
    tool,
    args,
    ...ref
  }: ToolCall): Effect.Effect<ToolResult, NotRun | NoAnswer> {
    return Effect.flatMap(this.#meant(ref), (account) => {
      const found = account.tools.find(({ name }) => name === tool);
      if (!found) return Effect.fail(this.#unknownTool(account, tool));
      return this.#run(account, found, args, approval).pipe(
        Effect.mapError((error) =>
          error instanceof CredentialRejected
            ? // It was refused before it ran. The connection renews its sign-in now, or breaks.
              refusal(
                found,
                "needs_sign_in",
                `${account.label} refused its sign-in, so ${account.service}:${tool} did not run. Call it once more: Rome renews the sign-in when it can, and otherwise the next error says how to reconnect.`,
              )
            : error,
        ),
      );
    });
  }

  /** Runs a tool on the connection an app names by its id, which the App SDK does
   *  until milestone 5 of rome-os/rome#4034. It rejects with `NotRun`,
   *  `CredentialRejected` or `NoAnswer`, or with the reason of the `signal` that
   *  stopped it. The service decides what that does to a write already sent. */
  async callToolOn(
    connectionId: string,
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const account = this.deps.accounts.all().find((each) => each.connectionId === connectionId);
    if (!account)
      throw new NotRun({ reason: "not_connected", message: "This account is not connected." });
    const tool = account.tools.find((each) => each.name === name);
    if (!tool) throw this.#unknownTool(account, name);
    const exit = await Effect.runPromiseExit(this.#run(account, tool, args, undefined, signal));
    if (Exit.isSuccess(exit)) return exit.value;
    const error = Cause.squash(exit.cause);
    throw signal?.aborted && error instanceof NoAnswer && error.cause === signal.reason
      ? signal.reason
      : error;
  }

  /** The one account a call means. It never picks: none and several are refused. */
  #meant({ service, account }: Pick<ToolCall, "service" | "account">) {
    return Effect.suspend((): Effect.Effect<SignedInAccount, NotRun> => {
      const there = this.deps.accounts.all().filter((each) => each.service === service);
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
    const { kind, label } = this.deps.accounts.services().find(({ id }) => id === service) ?? {
      kind: service,
      label: service,
    };
    return new NotRun({
      reason: "not_connected",
      message: connectionRequiredError(codeOf(service, "not_connected"), {
        kind,
        service: account === undefined ? label : named(label, account),
        state: "not_connected",
        connect: this.#connects(kind),
      }),
    });
  }

  #unknownTool({ label, account }: SignedInAccount, tool: string): NotRun {
    return new NotRun({
      reason: "unknown_tool",
      message: `${named(label, account)} has no tool "${tool}".`,
    });
  }

  /** What connects a kind that is not connected. */
  #connects(kind: string) {
    return this.deps.offersCard(kind) ? "connect_service" : "settings";
  }

  /** The one way to a service: checks the state, the arguments, the permission
   *  and the approval, then calls. */
  #run(
    account: SignedInAccount,
    tool: ServiceTool,
    args: Record<string, unknown>,
    approval: string | undefined,
    signal?: AbortSignal,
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
    const broken = () => required("needs_sign_in", "connection_broken", "broken");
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
      const live = deps.accounts.all().find((each) => each.connectionId === connectionId);
      return yield* live?.callTool ? sent(live.callTool) : Effect.fail(broken());
    });

    function sent(callTool: NonNullable<SignedInAccount["callTool"]>) {
      return Effect.tryPromise({
        try: (own) => callTool(tool.name, args, signal ?? own),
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
  tool: ServiceTool,
  reason: NotRun["reason"],
  why: string,
  card?: ApprovalCard,
): NotRun {
  return new NotRun({
    reason,
    message: [why, tool.rome?.approval?.untouched].filter(Boolean).join(" "),
    ...(card ? { card } : {}),
  });
}
