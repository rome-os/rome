// The services the person adds by their address. Each is a connection kind of
// its own, registered while Rome runs and again from its record at each start.
// Vocabulary: docs/design/connections.md.
//
// A record is written with the service's connection and deleted with it. Until
// then a try keeps the kind registered, and the last one to end lets it go.
//
// One fiber for each record reads the service's tools again. It starts with the
// record, or with Rome, and ends when the record is deleted or Rome stops.

import { eq } from "drizzle-orm";
import { Cause, Effect, Fiber, Queue, Schedule, type Scope } from "effect";
import { z } from "zod";
import type { DrizzleDb, DrizzleTx } from "../db/index.js";
import { addedServices } from "../db/schema/system.js";
import { createLogger } from "../logger.js";
import { makeFiberRuntime } from "./actor/fibers.js";
import { addedServiceId } from "./added-service-id.js";
import type { ConnectionRegistry } from "./registry.js";
import type { ServiceAdapter, ServiceTool } from "./service-adapter.js";
import { askUntil } from "./setup/ask-until.js";
import type { SetupContext, SetupGrant, SetupInteraction } from "./setup/types.js";
import type { ConnectionDescriptor, Credential } from "./types.js";

const log = createLogger("connections");

/** The name of the one grant of every added service. */
export const ADDED_SERVICE_GRANT = "access";

/** How Rome reaches an added service. It knows no name, no account and nothing
 *  of what Rome keeps. */
export interface AddedServiceAccess {
  /** Fails with a message the guardian reads, which leaves out the address. */
  signIn(
    address: string,
    interact: SetupInteraction,
    /** `refused`: the service at `address` refused what Rome had for it. */
    ctx: SetupContext & { refused: boolean },
  ): Effect.Effect<
    {
      credential: Credential;
      tools: readonly ServiceTool[];
      /** The service's name for itself. Nobody checks it, so it only fills in a form. */
      reportedName?: string;
      /** The guardian signed in on a page, so with an account they know of. */
      onPage?: boolean;
    },
    Error,
    Scope.Scope
  >;
  /** The service that connects so and has these tools. */
  adapterOf(its: Pick<ServiceAdapter, "requestAccess" | "tools">): ServiceAdapter;
}

export interface AddedServices {
  /** Registers the kind of each. Call once, before the registry loads. */
  registerAll(): void;
  /** Gets ready to connect to `address`. `ready` registers the kind, which no
   *  list shows until it is connected. Call `release` once the setup has
   *  started, or did not: a running setup keeps the kind by itself, and the
   *  kind goes with the last try that ends without a connection. */
  prepare(
    address: string,
  ):
    | { status: "ready"; id: string; release: () => void }
    | { status: "already_added"; id: string; name: string }
    | { status: "not_an_address"; message: string };
  /** The address a reconnect of the service `id` moves it to, as Rome keeps it,
   *  or why Rome does not. Nothing changes until {@link save}. */
  newAddress(
    id: string,
    address: string,
  ):
    | { status: "ready"; address: string }
    | { status: "already_added"; id: string; name: string }
    | { status: "not_an_address"; message: string };
  /** Joins the transaction that writes the credential. Throws when the name or
   *  the address is taken by then. */
  save(tx: DrizzleTx, id: string, added: NonNullable<SetupGrant["added"]>): void;
  /** Joins the transaction that deletes the service's last connection. The kind
   *  goes once it commits. Does nothing for the id of a built-in kind. */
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
  address: string;
  tools: readonly ServiceTool[];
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

const profileSchema = z.object({ account: z.string() });

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** The URL that `text` is, or why Rome does not connect to it. */
function parseAddress(text: string): URL | string {
  let url: URL;
  const given = text.trim();
  try {
    // People copy an address without its start, as a browser shows it.
    url = new URL(/^[^/:]+\.[^/:]+(\/|$)/.test(given) ? `https://${given}` : given);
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
/** Longer than a name's, as an account can be an email address. */
const MAX_ACCOUNT = 100;
const UNSEEN = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
const nameKey = (name: string) => name.normalize("NFC").toLowerCase();

/** Why `text` cannot be `what`, a name or an account, or null. */
function malformed(text: string, what: "name" | "account", max: number): string | null {
  if (text === "") return `Enter the ${what}.`;
  if ([...text].length > max) return `Use at most ${max} characters for the ${what}.`;
  if (UNSEEN.test(text)) return `Remove line breaks and invisible characters from the ${what}.`;
  return null;
}

const MAX_LINE = 110;
const SENTENCE_END = /(?<=[.!?])(?<!\b(?:e\.g|i\.e)\.)\s|\n|(?<=[。！？])/i;

/** What a tool does, for the guardian: the first sentence the service says of it,
 *  or its name where that is too long for a line. */
function whatItDoes({ name, title, description = "" }: ServiceTool): string {
  const [sentence = ""] = description.trim().split(SENTENCE_END);
  const line = sentence.trim().replace(/[.。]$/, "");
  if (line && line.length <= MAX_LINE) return line;
  const words = title?.trim() || name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_\-./]+/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export class RomeAddedServices implements AddedServices {
  /** Records as they are kept, null for none. A change drops its entry. */
  readonly #records = new Map<string, AddedService | null>();
  /** What the tries that run now connect to, and how many there are. */
  readonly #trying = new Map<string, { url: URL; tries: number }>();
  readonly #runtime = makeFiberRuntime();
  /** What reads the tools of each, and what asks it to before the hour is over. */
  readonly #readings = new Map<string, { fiber: Fiber.Fiber<void>; asked: Queue.Queue<void> }>();

  constructor(
    private readonly deps: {
      db: DrizzleDb;
      registry: Pick<
        ConnectionRegistry,
        "register" | "unregister" | "isRegistered" | "registeredKinds" | "getDescriptor" | "find"
      >;
      access: AddedServiceAccess;
    },
  ) {}

  registerAll(): void {
    const { id, address } = addedServices;
    for (const each of this.deps.db.select({ id, address }).from(addedServices).all())
      this.deps.registry.register(this.#describe(each.id, new URL(each.address)));
  }

  prepare(address: string): ReturnType<AddedServices["prepare"]> {
    const url = parseAddress(address);
    if (typeof url === "string") return { status: "not_an_address", message: url };
    const added = this.#at(this.deps.db, url.href);
    if (added) return { status: "already_added", ...added };
    let turn = 1;
    while (![undefined, url.href].includes(this.#addressOf(addedServiceId(url, turn)))) turn++;
    const id = addedServiceId(url, turn);
    return { status: "ready", id, release: this.#try(id, url) };
  }

  newAddress(id: string, address: string): ReturnType<AddedServices["newAddress"]> {
    const url = parseAddress(address);
    if (typeof url === "string") return { status: "not_an_address", message: url };
    const holder = this.#at(this.deps.db, url.href);
    return holder && holder.id !== id
      ? { status: "already_added", ...holder }
      : { status: "ready", address: url.href };
  }

  save(tx: DrizzleTx, id: string, added: NonNullable<SetupGrant["added"]>): void {
    const name = added.name ?? this.#read(tx, id)?.name;
    if (name === undefined) throw new Error("This service was removed. Add it again.");
    // A name kept from before stays, even when Rome now has a service named so.
    const refused = added.name === undefined ? null : this.#refusal(name, id, tx);
    if (refused) throw new Error(refused);
    const { address } = added;
    // Another try can have connected this address since this one started.
    const holder = this.#at(tx, address);
    if (holder && holder.id !== id) throw new Error(alreadyConnectedAs(holder.name));
    const tools = storedTools.parse(added.tools);
    const row = { name, address, tools, toolsReadAt: new Date() };
    try {
      tx.insert(addedServices)
        .values({ id, ...row })
        .onConflictDoUpdate({ target: addedServices.id, set: row })
        .run();
    } catch (error) {
      // The database's own error quotes the row, and so the address.
      log.error("could not save an added service", { id, code: (error as { code?: string }).code });
      throw new Error("Rome could not save this service. Try again.");
    }
    this.#changed(id);
  }

  remove(tx: DrizzleTx, id: string): void {
    if (!this.deps.registry.getDescriptor(id)?.added) return;
    tx.delete(addedServices).where(eq(addedServices.id, id)).run();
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
    const read = this.#readTools(id).pipe(
      // Once more, as a sign-in that was over is renewed by then.
      Effect.retry({ times: 1, schedule: Schedule.spaced("1 minute") }),
      Effect.catchCause((cause) =>
        Effect.sync(() =>
          log.warn("could not read the tools of an added service", {
            id,
            error: Cause.squash(cause),
          }),
        ),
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

  /** Reads the tools of `id` and keeps them. A failed read keeps those there are,
   *  and a refused sign-in is the connection's to handle, as in a call. */
  #readTools(id: string): Effect.Effect<void, unknown> {
    return Effect.gen({ self: this }, function* () {
      const before = this.#record(id);
      const listTools = this.deps.registry.find(id)[0]?.act?.listTools;
      // Absent while the connection waits for a new sign-in, which reads them.
      if (!before || !listTools) return;
      const listed = yield* Effect.tryPromise({
        try: (signal) => listTools(signal),
        catch: (error) => error,
      });
      // A reconnect or a removal came first, and its record is newer.
      if (this.#record(id) !== before) return;
      yield* Effect.try({
        try: () =>
          this.deps.db
            .update(addedServices)
            .set({ tools: storedTools.parse(listed), toolsReadAt: new Date() })
            .where(eq(addedServices.id, id))
            .run(),
        catch: (error) => error,
      });
      this.#records.delete(id);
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
  #try(id: string, url: URL): () => void {
    const trying = this.#trying.get(id) ?? { url, tries: 0 };
    trying.tries++;
    this.#trying.set(id, trying);
    if (!this.deps.registry.isRegistered(id)) this.deps.registry.register(this.#describe(id, url));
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
    const tools = storedTools.safeParse(row.tools);
    if (!tools.success) log.warn("the stored tools of an added service do not read", { id });
    return { id, name: row.name, address: row.address, tools: tools.data ?? [] };
  }

  /** The service that is connected at the address `href`. */
  #at(exec: DrizzleDb | DrizzleTx, href: string): { id: string; name: string } | undefined {
    return exec
      .select({ id: addedServices.id, name: addedServices.name })
      .from(addedServices)
      .where(eq(addedServices.address, href))
      .get();
  }

  #addressOf(id: string): string | undefined {
    return this.#record(id)?.address ?? this.#trying.get(id)?.url.href;
  }

  /** Why `name` cannot be the name of the service `id`, or null. */
  #refusal(name: string, id: string, exec: DrizzleDb | DrizzleTx): string | null {
    const refused = malformed(name, "name", MAX_NAME);
    if (refused) return refused;
    const { registry } = this.deps;
    const builtIn = registry.registeredKinds().flatMap((kind) => {
      const descriptor = registry.getDescriptor(kind);
      return descriptor?.added ? [] : [descriptor?.label ?? kind];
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

  /** Asks what to call the service, starting from what it calls itself, and which
   *  account the guardian signed in to when they did so on a page. No service
   *  says who signed in. An account they leave out is named as the service is. */
  #askNames(
    interact: SetupInteraction,
    id: string,
    host: string,
    { reportedName = "", onPage = false }: { reportedName?: string; onPage?: boolean },
  ) {
    const refusal = (name: string) => this.#refusal(name, id, this.deps.db);
    const value = [reportedName.trim(), host].find((name) => refusal(name) === null);
    return askUntil(
      interact,
      {
        ...(onPage
          ? {
              id: "added_service_name_and_account",
              instructions:
                "Rome can reach it. Choose what to call it here. Rome shows the account when you have to sign in again.",
            }
          : {
              id: "added_service_name",
              instructions: "Rome can reach it. Choose what to call it here.",
            }),
        instructionsNeeded: true,
        fields: [
          { name: "name", label: "Name", secret: false, ...(value ? { value } : {}) },
          ...(onPage
            ? [
                {
                  name: "account",
                  label: "Account you signed in with (optional)",
                  secret: false,
                  optional: true,
                  value: "",
                },
              ]
            : []),
        ],
      },
      (answers) => {
        const name = String(answers.name ?? "").trim();
        const account = (onPage && String(answers.account ?? "").trim()) || name;
        const refused = refusal(name) ?? malformed(account, "account", MAX_ACCOUNT);
        return refused ? Effect.fail(new Error(refused)) : Effect.succeed({ name, account });
      },
    );
  }

  /** The kind of `id`, which reaches `url` until its record says otherwise. */
  #describe(id: string, url: URL): ConnectionDescriptor {
    const { access, registry } = this.deps;
    const record = () => this.#record(id);
    const addressOf = () => record()?.address ?? url.href;
    const connect = Effect.fnUntraced(
      { self: this },
      function* (interact: SetupInteraction, ctx: SetupContext) {
        const address = ctx.address ?? addressOf();
        yield* Effect.acquireRelease(
          Effect.sync(() => this.#try(id, new URL(address))),
          (release) => Effect.sync(release),
        );
        const signedIn = yield* access.signIn(address, interact, {
          ...ctx,
          refused: address === addressOf() && registry.find(id)[0]?.state() === "broken",
        });
        const { credential, tools } = signedIn;
        const kept = record();
        const grant = (account: string, name?: string): SetupGrant => ({
          credential,
          profile: { account },
          added: { address, tools, ...(name === undefined ? {} : { name }) },
          summary: { title: `${name ?? kept?.name} connected` },
        });
        const connected = registry.find(id)[0];
        if (kept && connected) return grant(profileSchema.parse(connected.profile).account);
        const { host } = new URL(address);
        const { name, account } = yield* this.#askNames(interact, id, host, signedIn);
        return grant(account, name);
      },
    );
    return {
      connectionKind: id,
      serviceId: id,
      added: {
        get host() {
          return new URL(addressOf()).host;
        },
        get lets() {
          return (record()?.tools ?? []).map(whatItDoes);
        },
      },
      get label() {
        return record()?.name ?? url.host;
      },
      grant: ADDED_SERVICE_GRANT,
      finishesOn: "web",
      reviveProfile: (profile) => ({
        displayName: profileSchema.parse(profile).account,
        handle: undefined,
        email: undefined,
        avatarUrl: undefined,
      }),
      address: addressOf,
      adapter: access.adapterOf({ requestAccess: connect, tools: () => record()?.tools ?? [] }),
      capabilities: {},
    };
  }
}
