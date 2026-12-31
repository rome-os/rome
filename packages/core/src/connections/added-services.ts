// The services the person adds by their address. Each is a connection kind of
// its own, registered while Rome runs and again from its record at each start.
// Vocabulary: docs/design/connections.md.
//
// A record is written with the service's first connection and deleted with its
// last. Until then a try keeps the kind registered, and the last one to end lets
// it go. Each account has its own address and tools in the record.
//
// One fiber for each record reads the service's tools again. It starts with the
// record, or with Rome, and ends when the record is deleted or Rome stops.

import { asc, eq, sql } from "drizzle-orm";
import { Cause, Effect, Fiber, Queue, Schedule, type Scope } from "effect";
import { z } from "zod";
import type { DrizzleDb, DrizzleTx } from "../db/index.js";
import { addedServiceAccounts, addedServices, connections } from "../db/schema/system.js";
import { createLogger } from "../logger.js";
import { makeFiberRuntime } from "./actor/fibers.js";
import { addedServiceId } from "./added-service-id.js";
import type { ConnectionRegistry } from "./registry.js";
import type { Service, ServiceTool } from "./service.js";
import { askUntil } from "./setup/ask-until.js";
import type { Person, SetupGrant, SetupInteraction, SignIn } from "./setup/types.js";
import type { Access, Credential, Held } from "./types.js";

const log = createLogger("connections");

/** How Rome reaches an added service. It knows no name, no account and nothing
 *  of what Rome keeps. */
export interface AddedServiceAccess {
  /** Fails with a message the guardian reads, which leaves out the address. */
  signIn(
    address: string,
    person: Person,
    /** `refused`: the service at `address` refused what Rome had for it. `adding`:
     *  Rome has an account there and this is another, so going without a sign-in
     *  is no choice. */
    on: Pick<SignIn, "again"> & { refused: boolean; adding: boolean },
  ): Effect.Effect<
    {
      credential: Credential;
      /** The service lets Rome in without a sign-in and offers none. */
      open?: true;
    },
    Error,
    Scope.Scope
  >;
  renew: Service["renew"];
  open: NonNullable<Service["open"]>;
}

export interface AddedServices {
  /** Registers the kind of each. Call once, before the registry loads. */
  registerAll(): void;
  /** Gets ready to connect to `address` as `name`, which also names its first
   *  account, as no service says who signed in. `ready` registers the kind, which no
   *  list shows until it is connected. Call `release` once the setup has
   *  started, or did not: a running setup keeps the kind by itself, and the
   *  kind goes with the last try that ends without a connection. */
  prepare(
    address: string,
    name: string,
  ):
    | { status: "ready"; id: string; release: () => void }
    | { status: "already_added"; id: string; name: string }
    | { status: "not_an_address" | "not_a_name"; message: string };
  /** The address a reconnect of the service `id` moves it to, as Rome keeps it,
   *  or why Rome does not. Nothing changes until {@link save}. */
  newAddress(
    id: string,
    address: string,
  ):
    | { status: "ready"; address: string }
    | { status: "already_added"; id: string; name: string }
    | { status: "not_an_address"; message: string };
  /** Joins the transaction that writes `access`: the object a sign-in to the service gave,
   *  not a copy.
   *  Throws when the name or the address is taken by then. Does nothing for the id of a
   *  built-in kind. */
  save(tx: DrizzleTx, id: string, connectionId: string, access: Access): void;
  /** Joins the transaction that deleted a connection of the service. The record goes
   *  with the last one, and the kind once that commits. Does nothing for the id of a
   *  built-in kind. */
  remove(tx: DrizzleTx, id: string): void;
  /** Reads the tools of each now, and from then on every hour. Call once, when
   *  the connections are live. */
  start(): void;
  /** Asks to read the tools of `id` again, which happens at most once a minute.
   *  Does nothing for the id of a built-in kind. */
  refreshTools(id: string): void;
  /** Ends every reading. */
  stop(): Promise<void>;
}

const READ_EVERY_MINUTES = 60;

interface AddedService {
  id: string;
  name: string;
  /** By connection, the oldest first. The next account signs in where that one did. */
  accounts: Map<string, { address: string; tools: readonly ServiceTool[] }>;
}

const storedTools = z.array(
  z.object({
    name: z.string(),
    title: z.string().optional(),
    description: z.string().optional(),
    inputSchema: z.record(z.string(), z.unknown()),
    outputSchema: z.record(z.string(), z.unknown()).optional(),
    annotations: z.object({ readOnlyHint: z.boolean().optional() }).optional(),
    rome: z.object({ timeoutMs: z.number().optional() }).optional(),
  }),
);

const oldestAddress = (service: AddedService | null) =>
  service?.accounts.values().next().value?.address;

const REMOVED = "This service was removed. Add it again.";

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** The URL that `text` is, or why Rome does not connect to it. */
function parseAddress(text: string): URL | string {
  let url: URL;
  const given = text.trim();
  try {
    // People copy an address without its start, as a browser shows it.
    url = new URL(/^[^/:]+\.[^/:]+(:\d+)?(\/|$)/.test(given) ? `https://${given}` : given);
  } catch {
    return "Enter the full URL, starting with https://.";
  }
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && LOCAL_HOSTS.includes(url.hostname))
  )
    return "The URL must start with https://. Only a service on this computer can use http://.";
  if (url.username || url.password) return "Remove the user name and password from the URL.";
  url.hash = "";
  return url;
}

/** Why Rome does not connect one address twice. */
export const alreadyConnectedAs = (name: string) =>
  `This URL is already connected as ${name}. Open ${name} in the list to change or reconnect it.`;

const MAX_NAME = 40;
/** Longer than a service's name, as it is often a mail address. */
const MAX_ACCOUNT = 80;
const UNSEEN = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
const nameKey = (name: string) => name.normalize("NFC").toLowerCase();

/** Why `name` cannot be a name, or null. */
function malformed(name: string, most: number): string | null {
  if (name === "") return "Enter a name.";
  if ([...name].length > most) return `Use at most ${most} characters for the name.`;
  if (UNSEEN.test(name)) return "Remove line breaks and invisible characters from the name.";
  return null;
}

const MAX_LINE = 110;
const SENTENCE_END = /(?<=[.!?])(?<!\b(?:e\.g|i\.e)\.)\s|\n|(?<=[。！？])/i;

/** What a tool does, for the guardian: the first sentence the service says of it,
 *  or its name where that is too long for a line. */
export function whatItDoes({ name, title, description = "" }: ServiceTool): string {
  const [sentence = ""] = description.trim().split(SENTENCE_END);
  const line = sentence.trim().replace(/[.。]$/, "");
  if (line && line.length <= MAX_LINE) return line;
  const words = title?.trim() || name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_\-./]+/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** How many of its tools the sentence for agents names. */
const MOST_NAMED = 5;
/** A name that is an identifier, so no sentence of the service's passes as Rome's. */
const PLAIN_NAME = /^[\w./-]{1,64}$/;

/** What an added service lets Rome do, for agents (`agentSummary`). Every agent turn
 *  reads it, so of the service's own words it holds only plain tool names. */
function summaryOf(tools: readonly ServiceTool[]): string {
  if (tools.length === 0) return "A service the guardian added, which has no tools.";
  const named = tools
    .map(({ name }) => name)
    .filter((name) => PLAIN_NAME.test(name))
    .slice(0, MOST_NAMED);
  const rest = tools.length - named.length;
  const list = [...named, ...(rest > 0 ? [`${rest} ${named.length > 0 ? "more" : "in all"}`] : [])];
  return `A service the guardian added. Tools across its accounts: ${list.join(", ")}.`;
}

/** What `credential` can do at `address`, read before either is saved. */
const toolsAt = (access: AddedServiceAccess, address: string, credential: Credential) => {
  const { host } = new URL(address);
  // No connection has it yet, and the person has not named the account.
  const account: Held = {
    connection: "",
    credential,
    account: { id: null, name: host },
    broken: false,
    address,
  };
  return Effect.acquireUseRelease(
    Effect.sync(() => access.open(account)),
    (client) => client.listTools?.() ?? Effect.succeed([]),
    (client) => client.close,
  ).pipe(
    Effect.tapError((error) =>
      Effect.sync(() => log.warn("a signed-in service did not list its tools", { host, error })),
    ),
    Effect.mapError(
      () => new Error(`${host} let Rome sign in, but did not say what it can do. Try again.`),
    ),
  );
};

export class RomeAddedServices implements AddedServices {
  /** Records as they are kept, null for none. A change drops its entry. */
  readonly #records = new Map<string, AddedService | null>();
  /** What the tries that run now connect to, how many there are, and the name last
   *  given for a new service. */
  readonly #trying = new Map<string, { url: URL; tries: number; name?: string }>();
  /** What a sign-in found beside its access, for when that is saved. A reconnect finds no
   *  name, as the service keeps the one it has. */
  readonly #found = new WeakMap<
    Access,
    { address: string; name?: string; tools: readonly ServiceTool[] }
  >();
  readonly #runtime = makeFiberRuntime();
  /** What reads the tools of each, and what asks it to before the hour is over. */
  readonly #readings = new Map<string, { fiber: Fiber.Fiber<void>; asked: Queue.Queue<void> }>();

  constructor(
    private readonly deps: {
      db: DrizzleDb;
      registry: Pick<
        ConnectionRegistry,
        | "register"
        | "unregister"
        | "isRegistered"
        | "isAdded"
        | "registeredKinds"
        | "wholeConnection"
        | "serviceOf"
        | "find"
      >;
      access: AddedServiceAccess;
    },
  ) {}

  registerAll(): void {
    for (const { id } of this.deps.db.select({ id: addedServices.id }).from(addedServices).all()) {
      const address = oldestAddress(this.#record(id));
      if (address) this.#register(id, new URL(address));
    }
  }

  prepare(address: string, givenName: string): ReturnType<AddedServices["prepare"]> {
    const url = parseAddress(address);
    if (typeof url === "string") return { status: "not_an_address", message: url };
    const added = this.#at(this.deps.db, url.href);
    if (added) return { status: "already_added", ...added };
    let turn = 1;
    while (![undefined, url.href].includes(this.#addressOf(addedServiceId(url, turn)))) turn++;
    const id = addedServiceId(url, turn);
    const name = givenName.trim();
    const refused = this.#refusal(name, id, this.deps.db);
    if (refused) return { status: "not_a_name", message: refused };
    return { status: "ready", id, release: this.#try(id, url, name) };
  }

  newAddress(id: string, address: string): ReturnType<AddedServices["newAddress"]> {
    const url = parseAddress(address);
    if (typeof url === "string") return { status: "not_an_address", message: url };
    const holder = this.#at(this.deps.db, url.href);
    return holder && holder.id !== id
      ? { status: "already_added", ...holder }
      : { status: "ready", address: url.href };
  }

  save(tx: DrizzleTx, id: string, connectionId: string, access: Access): void {
    if (!this.deps.registry.isAdded(id)) return;
    const added = this.#found.get(access);
    if (!added) throw new Error("Rome could not save this service. Try again.");
    const name = added.name ?? this.#read(tx, id)?.name;
    if (name === undefined) throw new Error(REMOVED);
    // A name kept from before stays, even when Rome now has a service named so.
    const refused = added.name === undefined ? null : this.#refusal(name, id, tx);
    if (refused) throw new Error(refused);
    const { address } = added;
    // Another try can have connected this address since this one started.
    const holder = this.#at(tx, address);
    if (holder && holder.id !== id) throw new Error(alreadyConnectedAs(holder.name));
    const account = { address, tools: storedTools.parse(added.tools), toolsReadAt: new Date() };
    try {
      tx.insert(addedServices)
        .values({ id, name })
        .onConflictDoUpdate({ target: addedServices.id, set: { name } })
        .run();
      tx.insert(addedServiceAccounts)
        .values({ connectionId, ...account })
        .onConflictDoUpdate({ target: addedServiceAccounts.connectionId, set: account })
        .run();
    } catch (error) {
      // The database's own error quotes the row, and so the address.
      log.error("could not save an added service", { id, code: (error as { code?: string }).code });
      throw new Error("Rome could not save this service. Try again.");
    }
    this.#changed(id);
  }

  remove(tx: DrizzleTx, id: string): void {
    if (!this.deps.registry.isAdded(id)) return;
    const left = tx.select().from(connections).where(eq(connections.connectionKind, id)).get();
    if (!left) tx.delete(addedServices).where(eq(addedServices.id, id)).run();
    this.#changed(id);
  }

  start(): void {
    for (const { id } of this.deps.db.select({ id: addedServices.id }).from(addedServices).all())
      this.#startReading(id, "now");
  }

  refreshTools(id: string): void {
    const reading = this.#readings.get(id);
    if (reading) Queue.offerUnsafe(reading.asked, undefined);
  }

  async stop(): Promise<void> {
    const fibers = [...this.#readings.values()].map(({ fiber }) => fiber);
    this.#readings.clear();
    await this.#runtime.runPromise(Fiber.interruptAll(fibers));
  }

  #startReading(id: string, first: "now" | "later"): void {
    if (this.#readings.has(id)) return;
    // One place: whatever is asked during a read or the minute after it makes
    // one more read.
    const asked = this.#runtime.runSync(Queue.sliding<void>(1));
    const aMinute = Effect.sleep("1 minute");
    const readOne = (connectionId: string) =>
      this.#readTools(id, connectionId).pipe(
        // Once more, as a sign-in that was over is renewed by then.
        Effect.retry({ times: 1, schedule: Schedule.spaced("1 minute") }),
        Effect.catchCause((cause) =>
          Effect.sync(() =>
            log.warn("could not read the tools of an added service", {
              id,
              connectionId,
              error: Cause.squash(cause),
            }),
          ),
        ),
      );
    const read = Effect.suspend(() =>
      Effect.forEach(
        this.deps.registry.find(id).map((connection) => connection.id),
        readOne,
        { concurrency: "unbounded", discard: true },
      ),
    );
    const next = Effect.raceFirst(
      Queue.take(asked),
      Effect.sleep(`${READ_EVERY_MINUTES - 1} minutes`),
    );
    const later = Effect.forever(aMinute.pipe(Effect.andThen(next), Effect.andThen(read)));
    const fiber = this.#runtime.runFork(first === "now" ? Effect.andThen(read, later) : later);
    this.#readings.set(id, { fiber, asked });
  }

  #stopReading(id: string): void {
    this.#readings.get(id)?.fiber.interruptUnsafe();
    this.#readings.delete(id);
  }

  /** Reads the tools of one account of `id` and keeps them. A failed read keeps
   *  those there are, and a refused sign-in is the connection's to handle, as in a
   *  call. */
  #readTools(id: string, connectionId: string): Effect.Effect<void, unknown> {
    return Effect.gen({ self: this }, function* () {
      const account = () => this.#record(id)?.accounts.get(connectionId);
      const before = account();
      const listTools = this.deps.registry.find(id).some((each) => each.id === connectionId)
        ? this.deps.registry.wholeConnection(connectionId).act?.listTools
        : undefined;
      // Absent while the connection waits for a new sign-in, which reads them.
      if (!before || !listTools) return;
      const listed = yield* Effect.tryPromise({
        try: (signal) => listTools(signal),
        catch: (error) => error,
      });
      // A reconnect or a removal came first, and its record is newer.
      if (account() !== before) return;
      yield* Effect.try({
        try: () => {
          const tools = storedTools.parse(listed);
          this.deps.db
            .update(addedServiceAccounts)
            .set({ tools, toolsReadAt: new Date() })
            .where(eq(addedServiceAccounts.connectionId, connectionId))
            .run();
          // In place, so that a read of another account that runs now still counts.
          before.tools = tools;
        },
        catch: (error) => error,
      });
    });
  }

  /** Called inside the transaction that changed the record of `id`. */
  #changed(id: string): void {
    this.#records.delete(id);
    // Transactions are synchronous, so by then it has committed or rolled back,
    // and a read made inside it is dropped.
    queueMicrotask(() => {
      this.#records.delete(id);
      // The connect that saved the record has just read the tools.
      if (this.#record(id)) this.#startReading(id, "later");
      else this.#stopReading(id);
      this.#letGo(id);
    });
  }

  /** Keeps the kind of `id` registered until what it answers is called. */
  #try(id: string, url: URL, name?: string): () => void {
    const trying = this.#trying.get(id) ?? { url, tries: 0 };
    trying.tries++;
    if (name !== undefined) trying.name = name;
    this.#trying.set(id, trying);
    if (!this.deps.registry.isRegistered(id)) this.#register(id, url);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--trying.tries > 0) return;
      this.#trying.delete(id);
      this.#letGo(id);
    };
  }

  /** Unregisters the kind of `id` when nothing needs it. */
  #letGo(id: string): void {
    const { registry } = this.deps;
    if (this.#trying.has(id) || this.#record(id) || registry.find(id).length > 0) return;
    registry.unregister(id);
  }

  #record(id: string): AddedService | null {
    let record = this.#records.get(id);
    if (record === undefined) {
      record = this.#read(this.deps.db, id);
      this.#records.set(id, record);
    }
    return record;
  }

  #read(exec: DrizzleDb | DrizzleTx, id: string): AddedService | null {
    const row = exec.select().from(addedServices).where(eq(addedServices.id, id)).get();
    if (!row) return null;
    const { connectionId, address, tools } = addedServiceAccounts;
    const accounts = exec
      .select({ connectionId, address, tools })
      .from(addedServiceAccounts)
      .innerJoin(connections, eq(connections.id, connectionId))
      .where(eq(connections.connectionKind, id))
      .orderBy(asc(connections.createdAt), asc(sql`${connections}.rowid`))
      .all()
      .map((each) => {
        const stored = storedTools.safeParse(each.tools);
        if (!stored.success) log.warn("the stored tools of an added service do not read", { id });
        return [each.connectionId, { address: each.address, tools: stored.data ?? [] }] as const;
      });
    return { ...row, accounts: new Map(accounts) };
  }

  /** The service that has an account at the address `href`. */
  #at(exec: DrizzleDb | DrizzleTx, href: string): { id: string; name: string } | undefined {
    return exec
      .select({ id: addedServices.id, name: addedServices.name })
      .from(addedServices)
      .innerJoin(connections, eq(connections.connectionKind, addedServices.id))
      .innerJoin(addedServiceAccounts, eq(addedServiceAccounts.connectionId, connections.id))
      .where(eq(addedServiceAccounts.address, href))
      .get();
  }

  #addressOf(id: string): string | undefined {
    return oldestAddress(this.#record(id)) ?? this.#trying.get(id)?.url.href;
  }

  /** Why `name` cannot be the name of the service `id`, or null. */
  #refusal(name: string, id: string, exec: DrizzleDb | DrizzleTx): string | null {
    const refused = malformed(name, MAX_NAME);
    if (refused) return refused;
    const { registry } = this.deps;
    const builtIn = registry.registeredKinds().flatMap((kind) => {
      return registry.isAdded(kind) ? [] : [registry.serviceOf(kind)?.name ?? kind];
    });
    const others = exec
      .select({ id: addedServices.id, name: addedServices.name })
      .from(addedServices)
      .all()
      .filter((each) => each.id !== id);
    const taken = [...builtIn, ...others.map((each) => each.name)];
    return taken.some((each) => nameKey(each) === nameKey(name))
      ? `Another service is already named ${name}. Choose another name.`
      : null;
  }

  /** What the guardian calls another account of the service `id`. */
  #askAccount(id: string, interact: SetupInteraction): Effect.Effect<string> {
    return askUntil(
      interact,
      {
        id: "added_service_account",
        instructions:
          "This service does not tell Rome which account you signed in to. Give the account a name, such as the email address you signed in with. You cannot change it later.",
        instructionsNeeded: true,
        fields: [{ name: "account", label: "Account name", secret: false }],
      },
      (answers) => {
        const account = (answers.account ?? "").trim();
        const taken = this.deps.registry
          .find(id)
          .some((other) => nameKey(other.account?.name ?? "") === nameKey(account));
        const refused =
          malformed(account, MAX_ACCOUNT) ??
          (taken ? `Another account here is already named ${account}. Choose another name.` : null);
        return refused ? Effect.fail(new Error(refused)) : Effect.succeed(account);
      },
    );
  }

  #register(id: string, url: URL): void {
    this.deps.registry.register(this.#describe(id, url), {
      kept: (connectionId) => this.#record(id)?.accounts.get(connectionId),
    });
  }

  /** The kind of `id`, which reaches `url` until its record says otherwise. */
  #describe(id: string, url: URL): Service {
    const { access } = this.deps;
    const record = () => this.#record(id);
    const firstAddress = () => oldestAddress(record()) ?? url.href;
    const connect = Effect.fnUntraced({ self: this }, function* (person: Person, on: SignIn) {
      const { again } = on;
      const kept = again?.address ?? firstAddress();
      const address = on.address ?? kept;
      yield* Effect.acquireRelease(
        Effect.sync(() => this.#try(id, new URL(address))),
        (release) => Effect.sync(release),
      );
      const { credential, open } = yield* access.signIn(address, person, {
        ...(again && { again }),
        refused: address === kept && again?.broken === true,
        adding: !again && record() !== null,
      });
      const tools = yield* person.step(toolsAt(access, address, credential));
      const grant = (account: string, name?: string): SetupGrant => {
        const given: Access = {
          credential,
          // The service never says whose it is, so the person names it.
          account: { id: null, name: account, displayName: account },
          ...(open && { noSignIn: true }),
        };
        this.#found.set(given, { address, tools, ...(name === undefined ? {} : { name }) });
        return { access: given, summary: { title: `${name ?? record()?.name} connected` } };
      };
      if (again && record()) return grant(again.account.name);
      if (record() && !again) return grant(yield* this.#askAccount(id, person));
      const name = this.#trying.get(id)?.name;
      // A reconnect gives none, and its service was removed meanwhile.
      return name === undefined ? yield* Effect.fail(new Error(REMOVED)) : grant(name, name);
    });
    const toolsOfAll = () => {
      const accounts = [...(record()?.accounts.values() ?? [])];
      // Once for a tool that several accounts have.
      const byName = new Map(accounts.flatMap(({ tools }) => tools.map((t) => [t.name, t])));
      return [...byName.values()];
    };
    return {
      id,
      needsRomeCloud: false,
      get agentSummary() {
        return summaryOf(toolsOfAll());
      },
      get name() {
        return record()?.name ?? url.host;
      },
      finishesOn: "web",
      signIn: connect,
      renew: access.renew,
      open: access.open,
    };
  }
}
