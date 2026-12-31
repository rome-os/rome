// Shared test fixtures. No Rstest imports here so all three
// test agents (registry, ledger, rehydration) can import from this one file.
//
// Fake descriptors mirror the canonical connection kinds. Each holds one grant:
//   pasteTalk       — telegram-like: one pasted grant → Talker
//   botAll          — discord-like: one pasted grant → talker+actor
//   renewableAct    — github-like: one renewable grant → Actor (N renewals, then fix)
//
// All factories produce plain objects — no singletons, safe to call per test.

import { SESSION_RESET_ONLY_CHAT_RULES } from "@rome/api-types/chat-rules";
import type { Attachment, ChannelMessage, ChatId, MessageReceipt } from "@rome-os/app-runtime";
import type * as connections from "./messaging/message.js";
import { CredentialRejected, Disconnected, NotTakenBack, RenewalUnavailable } from "./errors.js";
import { Deferred, Effect, type Scope } from "effect";
import { followNothing, type ServiceAdapter, type ServiceClient } from "./service-adapter.js";
import { actOf } from "./actor/act.js";
import { type CredentialCopies, keepCopies } from "./credential-copies.js";
import type { ConnectionRegistry } from "./registry.js";
import type {
  AnyMessagingClient,
  MessagingAdapter,
  MessagingFeatures,
  ReceiveFault,
} from "./messaging/adapter.js";
import { receiveOn, settled } from "./actor/messaging-client.js";
import type {
  Account,
  Act,
  AuthScheme,
  ConnectionDescriptor,
  Credential,
  LiveMessagingClient,
  MailboxDelivery,
  MailboxRead,
  OutgoingMessage,
  ProfileRecord,
  RuntimeKit,
  SecretRecord,
} from "./types.js";
import { DeliveryRefused } from "./types.js";
import type { SetupContext, SetupFn, SetupGrant, SetupInteraction } from "./setup/types.js";
import { accessOf } from "./access.js";
import { guardianOnly, pasted } from "./schemes.js";
import type { GrantValue } from "./grant.js";
import type { ConnectionsRepository } from "./repository.js";

// recordingSleep — replaces the registry's sleep(ms) in backoff tests.

export interface RecordingSleep {
  /** The durations (ms) that have been requested, in order. */
  readonly durations: number[];
  /** Drop-in replacement for (ms: number) => Promise<void>. */
  fn: (ms: number) => Promise<void>;
}

export function makeRecordingSleep(): RecordingSleep {
  const durations: number[] = [];
  return {
    durations,
    fn: (ms: number) => {
      durations.push(ms);
      return Promise.resolve();
    },
  };
}

/** A kind that connects by its own `auth`, with no service. */
type OwnKind = ConnectionDescriptor & { auth: AuthScheme };

// Fake Talker

export interface FakeTalkerState {
  /** Delivers a message. Null until the talker runs. */
  deliver: ((msg: connections.Message) => void) | null;
  /** Tells a fault. Null until the talker runs. A `Disconnected` ends it. */
  fault: ((err: CredentialRejected | Disconnected) => void) | null;
  /** Every run is recorded here with the credential at the time. */
  starts: Array<{ cred: Credential }>;
  stopCount: number;
  sends: Array<{ address: ChatId; msg: OutgoingMessage }>;
  /** If set, the next send() call will throw this error (then clear). */
  nextSendError: Error | null;
  /** If set, the talker delivers these messages as soon as it runs — models a
   *  Talker flushing buffered inbound. Used to prove onUnlocked fires before the
   *  talker runs so a handler registered synchronously in the callback catches
   *  the first delivery. */
  flushOnStart: connections.Message[] | null;
  /** Number of stops awaited to completion. */
  stopResolved: number;
}

/** A fake Talker that records all interactions and exposes the captured
 *  deliver/fault callbacks so tests can push messages and faults in. */
export interface FakeTalker extends AnyMessagingClient {
  readonly state: FakeTalkerState;
}

/** Options for makeFakeTalker. */
export interface FakeTalkerOptions {
  /** If true, stopping settles on the next microtask AND
   *  bumps state.stopResolved when it resolves — models grammy's async drain so
   *  awaitable-shutdown tests can prove stopAll() waits for it. */
  asyncStop?: boolean;
  /** What stopping the talker waits for. */
  stop?: () => Promise<void>;
}

export function makeFakeTalker(cred: Credential, opts?: FakeTalkerOptions): FakeTalker {
  const state: FakeTalkerState = {
    deliver: null,
    fault: null,
    starts: [],
    stopCount: 0,
    sends: [],
    nextSendError: null,
    flushOnStart: null,
    stopResolved: 0,
  };

  const talker: FakeTalker = {
    state,
    receive: (deliver, rejected) =>
      Effect.gen(function* () {
        const lost = yield* Deferred.make<never, Disconnected>();
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            state.deliver = deliver;
            state.fault = (fault) => {
              if (fault instanceof CredentialRejected) rejected(fault);
              else Deferred.doneUnsafe(lost, Effect.fail(fault));
            };
            state.starts.push({ cred });
            // Flush any buffered inbound (models a Talker that delivers as
            // soon as it runs). This is AFTER onUnlocked fired, so a handler
            // registered synchronously in the callback is already wired.
            for (const msg of state.flushOnStart ?? []) deliver(msg);
          }),
          () =>
            Effect.promise(async () => {
              state.stopCount++;
              await opts?.stop?.();
              if (!opts?.asyncStop) return;
              await Promise.resolve();
              state.stopResolved++;
            }),
        );
        return yield* Deferred.await(lost);
      }),
    send: (address, msg) =>
      Effect.suspend(() => {
        if (state.nextSendError !== null) {
          const err = state.nextSendError;
          state.nextSendError = null;
          return Effect.fail(err);
        }
        state.sends.push({ address, msg });
        return Effect.succeed<MessageReceipt>({ chatId: address });
      }),
  };

  return talker;
}

// A talker, driven from outside Effect

type Answering<T> = T extends (...args: infer A) => Effect.Effect<infer R, infer _E>
  ? (...args: A) => Promise<R>
  : T extends (...args: never) => unknown
    ? T
    : T extends object
      ? { [K in keyof T]: Answering<T[K]> }
      : T;

/** A talker whose calls answer promises, as `settled` gives them. */
export type AnsweringTalker = Answering<LiveMessagingClient>;

/** A talker a test starts and stops, whose calls answer promises. */
export type DrivenTalker = AnsweringTalker & {
  start(deliver: (msg: connections.Message) => void, fault: (fault: ReceiveFault) => void): void;
  stop(): Promise<void>;
};

/** An adapter whose features need not agree with its client, for a test whose
 *  client changes under it. A kind uses `messagingAdapter`. */
export const uncheckedAdapter = (
  adapter: Pick<MessagingAdapter, "features" | "receives" | "createClient"> &
    Partial<Pick<MessagingAdapter, "whose" | "chatRules">>,
): MessagingAdapter =>
  ({ whose: "rome", chatRules: SESSION_RESET_ONLY_CHAT_RULES, ...adapter }) as MessagingAdapter;

/** `talker` as the registry drives it. */
export function driven(talker: AnyMessagingClient): DrivenTalker {
  let stop: (() => Promise<void>) | undefined;
  const lifecycle: Pick<DrivenTalker, "start" | "stop"> = {
    start(deliver, fault) {
      stop = receiveOn(talker, deliver, fault);
    },
    stop: async () => stop?.(),
  };
  return new Proxy(answering(talker) as unknown as DrivenTalker, {
    get: (target, key) => Reflect.get(key in lifecycle ? lifecycle : target, key),
  });
}

/** A kind's transport on Effect. */
interface RunningAdapter {
  run(deliver: (message: connections.Message) => void): Effect.Effect<never, Error, Scope.Scope>;
}

/** Runs `adapter` as its talker does, until the returned stop is called. */
export function ran(
  adapter: RunningAdapter,
  deliver: (message: connections.Message) => void,
): () => Promise<void> {
  const receive: AnyMessagingClient["receive"] = (deliver) =>
    Effect.mapError(adapter.run(deliver), (error) => new Disconnected(error));
  return receiveOn({ receive }, deliver, () => {});
}

/** `adapter` with the start, stop and promises that the kinds not yet on Effect
 *  have, for the tests that drive every kind's adapter alike. */
export function startable(adapter: RunningAdapter & Pick<AnyMessagingClient, "send">) {
  let deliver: (message: connections.Message) => void = () => {};
  let stop: (() => Promise<void>) | undefined;
  return {
    onInbound(handler: (message: connections.Message) => Promise<void>): void {
      deliver = (message) => void handler(message);
    },
    start: async () => {
      stop = ran(adapter, (message) => deliver(message));
    },
    stop: async () => stop?.(),
    send: (chatId: ChatId, message: OutgoingMessage) => settled(adapter.send(chatId, message)),
  };
}

function answering<T extends object>(target: T): Answering<T> {
  return new Proxy(target, {
    get(_target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value === "function") {
        return (...args: unknown[]) => settled(value.apply(target, args) as unknown);
      }
      return typeof value === "object" && value !== null ? answering(value) : value;
    },
  }) as Answering<T>;
}

/** `client` as its callers use it, with its stop, for a test without a registry. */
export function acting(client: ServiceClient): Act & { stop(): Promise<void> } {
  return { ...actOf(client, (call) => call()), stop: async () => settled(client.close) };
}

// Fake Actor

export interface FakeActorState {
  calls: Array<{ name: string; cred: Credential }>;
  /** If set, the next call will throw this error (then clear). */
  nextCallError: CredentialRejected | null;
  stopCount: number;
}

export interface FakeActor extends ServiceClient {
  readonly state: FakeActorState;
}

export function makeFakeActor(cred: Credential): FakeActor {
  const state: FakeActorState = {
    calls: [],
    nextCallError: null,
    stopCount: 0,
  };

  const actor: FakeActor = {
    state,
    callTool: (name) =>
      Effect.suspend(() => {
        if (state.nextCallError !== null) {
          const err = state.nextCallError;
          state.nextCallError = null;
          return Effect.fail(err);
        }
        state.calls.push({ name, cred });
        return Effect.succeed({ content: [] });
      }),
    followEvents: followNothing,
    close: Effect.sync(() => {
      state.stopCount++;
    }),
  };

  return actor;
}

// FakeTalkerFactory / FakeActorFactory

// Factories that remember every instance built so tests can reach into them.
// Each factory.instances[n] is the nth fake created (in build() call order).

export interface FakeTalkerFactory {
  readonly instances: FakeTalker[];
  build(cred: Credential): FakeTalker;
}

export function makeFakeTalkerFactory(opts?: FakeTalkerOptions): FakeTalkerFactory {
  const instances: FakeTalker[] = [];
  return {
    instances,
    build(cred) {
      const t = makeFakeTalker(cred, opts);
      instances.push(t);
      return t;
    },
  };
}

export interface FakeActorFactory {
  readonly instances: FakeActor[];
  build(cred: Credential): FakeActor;
}

export function makeFakeActorFactory(): FakeActorFactory {
  const instances: FakeActor[] = [];
  return {
    instances,
    build(cred) {
      const a = makeFakeActor(cred);
      instances.push(a);
      return a;
    },
  };
}

// A kind's calls, faked by a promise

/** The renewal of a platform that answers as `answer` does: a rejection with
 *  `CredentialRejected` refuses, any other gives no answer. */
export function renewsWith(answer: (cred: Credential) => Promise<Credential>): AuthScheme["renew"] {
  return (cred) =>
    Effect.tryPromise({
      try: () => answer(cred),
      catch: (error) =>
        error instanceof CredentialRejected
          ? error
          : new RenewalUnavailable({ message: messageOf(error) }),
    });
}

/** The disconnect operation of a platform that lets go once `answer`
 *  resolves. */
export function takesBackWith(
  answer: (grant: { material: SecretRecord }, signal: AbortSignal) => Promise<void>,
): NonNullable<ConnectionDescriptor["onDisconnect"]> {
  return (grant) =>
    Effect.tryPromise({
      try: (signal) => answer(grant, signal),
      catch: (error) => new NotTakenBack({ message: messageOf(error) }),
    });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Fake renewable AuthScheme

/**
 * A headless AuthScheme that:
 * - renew(): returns fresh credentials `successCount` times (decrements each
 *   call), then is refused forever. Pass Infinity to always renew.
 */
export interface FakeRenewableScheme extends AuthScheme {
  /** Number of remaining successful renewals (starts at the configured value). */
  renewsRemaining: number;
  /** Materials handed out by each successful renew(). */
  readonly materialHistory: SecretRecord[];
}

export function makeFakeRenewableScheme(opts?: { successCount?: number }): FakeRenewableScheme {
  let successCount = opts?.successCount ?? Number.POSITIVE_INFINITY;
  const materialHistory: SecretRecord[] = [];

  const scheme: FakeRenewableScheme = {
    materialHistory,
    get renewsRemaining() {
      return successCount;
    },
    set renewsRemaining(n: number) {
      successCount = n;
    },

    renew: (cred) =>
      Effect.suspend(() => {
        if (successCount <= 0) return guardianOnly(cred);
        successCount--;
        const material: SecretRecord = { token: `renewed-${materialHistory.length}` };
        materialHistory.push(material);
        return Effect.succeed<Credential>({ material, expiresAt: "never" });
      }),
  };

  return scheme;
}

// Helpers for building a Connections message in tests

export function makeInboundMessage(overrides?: Partial<connections.Message>): connections.Message {
  const attachments: Attachment[] = [];
  return {
    id: "msg-1",
    where: { chatId: "thread-1" as ChatId, kind: "direct" },
    sender: { accountId: "sender-1", name: "Sender" },
    content: { text: "hello", attachments },
    receivedBy: TEST_ROME_ACCOUNT,
    saidAt: new Date(0),
    ...overrides,
  };
}

/** The account a test's Connections messages are received by. */
export const TEST_ROME_ACCOUNT = "rome-1";

/**
 * A Connections message from the fields a test once wrote as a
 * `ChannelMessage`, with the facts that make apps receive those same fields
 * again: its `addressing`, `fromBot` and `mentionsOthers` become the mention,
 * reply, thread and bot facts they are worked out from. A message with no
 * thread, or a `dm` one, is direct.
 */
export function legacyMessage(
  fields: Omit<ChannelMessage, "channel" | "direction" | "attachments"> & {
    attachments?: Attachment[];
  },
): connections.Message {
  const thread = fields.thread;
  const me = TEST_ROME_ACCOUNT;
  const parentChatId =
    fields.parentChatId ?? (fields.addressing === "bot_thread" ? fields.chatId : undefined);
  const mentions =
    fields.addressing === undefined
      ? undefined
      : [
          ...(fields.addressing === "mention" ? [me] : []),
          ...(fields.mentionsOthers ? ["someone-else"] : []),
        ];
  return {
    id: fields.messageId,
    where: {
      chatId: fields.chatId,
      kind: !thread || thread.kind === "dm" ? "direct" : "group",
      ...(thread?.name !== undefined ? { name: thread.name } : {}),
      ...(parentChatId
        ? {
            thread: {
              parentChatId,
              ...(fields.addressing === "bot_thread" ? { startedBy: me } : {}),
            },
          }
        : {}),
    },
    sender: {
      accountId: fields.senderId,
      ...(fields.senderDisplayName !== undefined ? { name: fields.senderDisplayName } : {}),
      ...(fields.senderUsername !== undefined ? { handle: fields.senderUsername } : {}),
      ...(fields.fromBot ? { isBot: true } : {}),
    },
    content: { text: fields.text, attachments: fields.attachments ?? [] },
    receivedBy: me,
    ...(mentions ? { mentions } : {}),
    ...(fields.replyTo
      ? {
          replyTo: {
            messageId: fields.replyTo.messageId,
            ...(fields.addressing === "reply" ? { senderAccountId: me } : {}),
            ...(fields.replyTo.content !== undefined ? { text: fields.replyTo.content } : {}),
            ...(fields.replyTo.senderName !== undefined
              ? { senderName: fields.replyTo.senderName }
              : {}),
          },
        }
      : {}),
    saidAt: fields.timestamp,
    ...(fields.raw !== undefined ? { raw: fields.raw } : {}),
  };
}

// Descriptor: pasteTalk (telegram-like)
//
// One pasted grant "bot" → Talker.

export interface PasteTalkFixture {
  descriptor: OwnKind;
  /** Registered with the descriptor. */
  messaging: MessagingAdapter;
  talkerFactory: FakeTalkerFactory;
  /** A valid credential for the "bot" grant. */
  validCredential: () => Credential;
}

export function makePasteTalk(
  opts?: FakeTalkerOptions & {
    features?: readonly (keyof MessagingFeatures)[];
    whose?: MessagingAdapter["whose"];
  },
): PasteTalkFixture {
  const talkerFactory = makeFakeTalkerFactory(opts);

  const descriptor: OwnKind = {
    connectionKind: "fake-telegram",
    agentSummary: "A service for tests.",
    needsRomeCloud: false,
    // Names its account by the profile's `botId`, as Telegram does.
    accountIdOf: (profile) => (typeof profile.botId === "string" ? profile.botId : null),
    auth: pasted(),
  };
  const messaging = uncheckedAdapter({
    ...(opts?.whose ? { whose: opts.whose } : {}),
    features: opts?.features ?? [],
    createClient: (cred) => talkerFactory.build(cred),
  });

  const validCredential = (): Credential => ({
    material: { token: "fake-bot-token" },
    expiresAt: "never",
  });

  return { descriptor, messaging, talkerFactory, validCredential };
}

/** A service with no tools, whose clients are `actors`' and whose access is `scheme`'s. */
export const fakeService = (
  actors: Pick<FakeActorFactory, "build">,
  scheme: AuthScheme,
): Pick<
  Extract<ConnectionDescriptor, { adapter: ServiceAdapter }>,
  "adapter" | "serviceId" | "address"
> => ({
  serviceId: "fake-service",
  address: "https://service.example",
  adapter: {
    requestAccess: scheme.setup ?? (() => Effect.die("no setup")),
    renewAccess: (_address, credential) => scheme.renew(credential),
    tools: () => [],
    events: () => [],
    createClient: (_address, credential) => actors.build(credential),
  },
});

// Descriptor: botAll (discord-like)
//
// One pasted grant "bot" → talker + actor.

export interface BotAllFixture {
  descriptor: ConnectionDescriptor;
  /** Registered with the descriptor. */
  messaging: MessagingAdapter;
  talkerFactory: FakeTalkerFactory;
  actorFactory: FakeActorFactory;
  botScheme: AuthScheme; // pasted — only the guardian renews it
  /** Valid credential for the "bot" grant. */
  botCredential: () => Credential;
}

export function makeBotAll(): BotAllFixture {
  const talkerFactory = makeFakeTalkerFactory();
  const actorFactory = makeFakeActorFactory();

  const botScheme = pasted();

  const descriptor: ConnectionDescriptor = {
    connectionKind: "fake-discord",
    agentSummary: "A service for tests.",
    needsRomeCloud: false,
    ...fakeService(actorFactory, botScheme),
  };

  const botCredential = (): Credential => ({
    material: { token: "fake-discord-bot-token" },
    expiresAt: "never",
  });

  const messaging = uncheckedAdapter({
    features: [],
    createClient: (cred) => talkerFactory.build(cred),
  });

  return { descriptor, messaging, talkerFactory, actorFactory, botScheme, botCredential };
}

// Descriptor: renewableAct (github-like)
//
// One grant "user" whose scheme renews N times, then is refused.
// Used to test: renew-once-then-degrade, and re-authorize after degrade.

export interface RenewableActFixture {
  descriptor: ConnectionDescriptor;
  actorFactory: FakeActorFactory;
  userScheme: FakeRenewableScheme;
  /** Valid credential for the "user" grant. */
  userCredential: () => Credential;
}

export function makeRenewableAct(opts?: { successCount?: number }): RenewableActFixture {
  const actorFactory = makeFakeActorFactory();
  const userScheme = makeFakeRenewableScheme({
    successCount: opts?.successCount ?? 1,
  });

  const descriptor: ConnectionDescriptor = {
    connectionKind: "fake-github",
    agentSummary: "A service for tests.",
    needsRomeCloud: false,
    ...fakeService(actorFactory, userScheme),
  };

  const userCredential = (): Credential => ({
    material: { token: "initial-user-token" },
    expiresAt: "never",
  });

  return { descriptor, actorFactory, userScheme, userCredential };
}

/** Has `descriptor` give access without a sign-in, as to an account of Rome's own, or with
 *  one. */
export function signsIn(descriptor: ConnectionDescriptor, does: boolean): void {
  const access = descriptor.auth ?? descriptor.adapter;
  const ask = accessOf(descriptor).requestAccess!;
  const setup: SetupFn = (interact, ctx) =>
    Effect.map(ask(interact, ctx), (given) => ({ ...given, noSignIn: does ? undefined : true }));
  Object.assign(access, descriptor.auth ? { setup } : { requestAccess: setup });
}

// Descriptor: copiedGrant (github-like OAuth provider)
//
// One renewable grant "user" and NO capabilities, plus recording copies of its
// credential, which `copying` keeps in step.

export interface CopiesRecorder extends CredentialCopies {
  readonly syncs: Array<{ material: SecretRecord; account?: Account }>;
  /** How many times clear() ran. */
  clears: number;
  /** If set, the NEXT sync() throws this (then clears) — models a disk error. */
  nextSyncError: Error | null;
}

export function makeCopiesRecorder(): CopiesRecorder {
  const syncs: CopiesRecorder["syncs"] = [];
  return {
    syncs,
    clears: 0,
    nextSyncError: null,
    async sync([{ material = {}, account }]) {
      if (this.nextSyncError !== null) {
        const err = this.nextSyncError;
        this.nextSyncError = null;
        throw err;
      }
      syncs.push({ material, account });
    },
    async clear() {
      this.clears++;
    },
  };
}

/** Has `copies` follow the connections of `kinds`, as boot does for GitHub's. */
export const copying = (
  registry: ConnectionRegistry,
  copies: CredentialCopies,
  kinds = ["fake-oauth-provider", "fake-telegram"],
) => keepCopies(registry, registry.getRepository(), new Set(kinds), copies);

export interface CopiedGrantFixture {
  descriptor: OwnKind;
  copies: CopiesRecorder;
  userScheme: FakeRenewableScheme;
  /** Valid credential for the "user" grant. */
  userCredential: () => Credential;
}

export function makeCopiedGrant(opts?: { successCount?: number }): CopiedGrantFixture {
  const copies = makeCopiesRecorder();
  const userScheme = makeFakeRenewableScheme({
    successCount: opts?.successCount ?? 0,
  });

  const descriptor: OwnKind = {
    connectionKind: "fake-oauth-provider",
    agentSummary: "A service for tests.",
    needsRomeCloud: false,
    auth: userScheme,
    reviveProfile: ({ login }) => ({
      displayName: undefined,
      handle: typeof login === "string" ? login : undefined,
      email: undefined,
      avatarUrl: undefined,
    }),
  };

  const userCredential = (): Credential => ({
    material: { accessToken: "initial-user-token" },
    expiresAt: "never",
  });

  return { descriptor, copies, userScheme, userCredential };
}

// Re-exports used by test files

export { CredentialRejected, Disconnected };

/** Replace connection `id`'s kept grant with `next` of it, as a test sets up
 *  a state no command reaches, such as a degraded grant. */
export function updateGrant(
  repository: Pick<ConnectionsRepository, "update">,
  id: string,
  next: (current: GrantValue) => GrantValue,
): Promise<void> {
  return repository.update(id, (current) => ({ ...current, grant: next(current.grant) }));
}

// A setup, run without a session

/** Runs `setup` to its grant, for a guardian who answers as `interact` does.
 *  `signal` cancels it. */
export function runSetup(
  setup: SetupFn,
  interact: Partial<SetupInteraction> = {},
  { signal, ...ctx }: Omit<SetupContext, "step"> & { signal?: AbortSignal } = {},
): Promise<SetupGrant> {
  const effect = setup(interact as SetupInteraction, { ...ctx, step: (_label, wait) => wait });
  return Effect.runPromise(Effect.scoped(effect), { signal });
}

/**
 * A kit for a capability built without Connections. `reader` and `ingress`
 * give what the capability registered, for as long as it is registered, and
 * `saved` what it kept in its private state, where it finds `kept`.
 */
export function fakeKit({
  kept = null,
  ...over
}: Partial<RuntimeKit> & { kept?: SecretRecord | null } = {}): {
  kit: RuntimeKit;
  saved: SecretRecord[];
  reader(): ((request: MailboxDelivery) => Promise<MailboxRead>) | undefined;
  ingress(): ((input: unknown) => Promise<unknown>) | undefined;
} {
  const saved: SecretRecord[] = [];
  const held: {
    reader?: Parameters<RuntimeKit["registerMailboxReader"]>[0];
    ingress?: Parameters<RuntimeKit["registerIngress"]>[0];
  } = {};
  const holds = (
    taken: typeof held,
    released: typeof held,
  ): Effect.Effect<void, never, Scope.Scope> =>
    Effect.acquireRelease(
      Effect.sync(() => void Object.assign(held, taken)),
      () => Effect.sync(() => void Object.assign(held, released)),
    );
  return {
    kit: {
      connectionId: "conn-1",
      privateState: {
        load: Effect.succeed(kept),
        save: (state) => Effect.sync(() => void saved.push(state)),
      },
      registerMailboxReader: (reader) => holds({ reader }, { reader: undefined }),
      registerIngress: (ingress) => holds({ ingress }, { ingress: undefined }),
      ...over,
    },
    saved,
    reader: () => {
      const { reader } = held;
      return reader && ((request) => settled(reader(request)));
    },
    ingress: () => {
      const { ingress } = held;
      return ingress && ((input) => settled(ingress(input)));
    },
  };
}

// A kind that reads its mailbox requests, driven as Connections drives it.

/** A reader of mailbox frames, as a kind's adapter is. */
interface FrameReader<F> {
  read(frame: F): Promise<MailboxRead>;
}

/**
 * Gives `adapter` the old drain's face for its tests: `onInbound` names where
 * its messages go, and `handleFrame` takes a frame as Connections does (runs
 * its events, then delivers its messages and waits for each) and answers the
 * status a drain acts on: 200 taken, 400 rejected, 401 not this connection's,
 * 503 when a delivery was refused for now, and 500 when anything else failed.
 */
export function drainable<F, A extends FrameReader<F>>(
  adapter: A,
): A & {
  onInbound(deliver: (message: connections.Message) => void | Promise<void>): void;
  handleFrame(frame: F): Promise<{ status: number }>;
} {
  let deliver: (message: connections.Message) => void | Promise<void> = () => {};
  return Object.assign(adapter, {
    onInbound(next: (message: connections.Message) => void | Promise<void>) {
      deliver = next;
    },
    async handleFrame(frame: F): Promise<{ status: number }> {
      try {
        const read = await adapter.read(frame);
        if (read === "not_mine") return { status: 401 };
        if (read === "rejected") return { status: 400 };
        for (const event of read.events ?? []) await settled(event);
        await Promise.all(read.messages.map(async (message) => deliver(message)));
        return { status: 200 };
      } catch (error) {
        return { status: error instanceof DeliveryRefused ? 503 : 500 };
      }
    },
  });
}
