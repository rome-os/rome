// LinkedIn connection integration. Channel contract: docs/architecture/channels.md.
//
// LinkedIn has a single grant, and the grant
// is custody-external: the signed-in session lives in the profile of a
// server-side Chrome that opencli drives over CDP (linkedin-browsers.ts says
// which account has which), so the ledger holds only a
// custody marker plus the account identity — there is no secret Rome could
// hold. Grant is therefore observational: the setup opens the LinkedIn
// login page in the server browser, the guardian signs in through the
// dashboard's /desktop view, and the coroutine polls `opencli linkedin whoami`
// until the session reads authenticated.
//
// The same externality shapes renew(): the session may still be perfectly
// valid in Chrome after a transient auth-shaped failure (LinkedIn checkpoint
// interstitials look like auth walls), so renew re-probes whoami — a healthy
// probe keeps the credential, and only a definite signed-out answer is a
// refusal.
//
// The setup keeps the accounts' browsers apart. The first account signs in to
// Rome's own browser, each further one to a browser of its own, and a reconnect
// to the browser its connection has.
//
// The inbox poller mirrors history without delivering inbound agent turns.
// Replies use the same browser session and the shared send to an account.

import { randomUUID } from "node:crypto";
import { Clock, Effect, Schedule } from "effect";
import type { ChatId, OutgoingMessage } from "@rome-os/app-runtime";
import { messagingAdapter, type MessagingAdapter } from "../../messaging/adapter.js";
import {
  askOpencli,
  OpencliAuthError,
  parseLinkedInReply,
  type LinkedInWhoami,
  whoami,
} from "./linkedin-cli.js";
import { type LinkedInBrowser, type LinkedInBrowsers } from "./linkedin-browsers.js";
import { LinkedInInboxPoller } from "./linkedin.js";
import { linkedInMemberIdFromProfileUrl } from "./linkedin-sync.js";
import type { LinkedInSyncSink } from "./linkedin-sync.js";
import { accountNotNamed, CredentialRejected, NotTakenBack } from "../../errors.js";
import { promised } from "../../promised.js";
import { guardianOnly } from "../../schemes.js";
import type { SetupFn } from "../../setup/types.js";
import type { AuthScheme, ConnectionDescriptor, Credential, SecretRecord } from "../../types.js";
import { createLogger } from "../../../logger.js";
import { refuseAttachments, refuseReplies, textToSend } from "../../outbound/send-refusals.js";
import { SESSION_RESET_ONLY_CHAT_RULES } from "@rome/api-types/chat-rules";

const log = createLogger("linkedin-reply");

const LABEL = "LinkedIn";

const LINKEDIN_LOGIN_URL = "https://www.linkedin.com/login";
/** How long the setup waits for the guardian to finish signing in. */
const LOGIN_WAIT_TIMEOUT_MS = 10 * 60_000;
const LOGIN_POLL_INTERVAL_MS = 5_000;

/** `effect` on `clock` when one is given, else on the system's. */
function onClock<A, E>(effect: Effect.Effect<A, E>, clock?: Clock.Clock): Effect.Effect<A, E> {
  return clock ? Effect.provideService(effect, Clock.Clock, clock) : effect;
}

/** `effect` with a signed-out session read as a refused credential. */
function refusing<A, E>(effect: Effect.Effect<A, E>) {
  return Effect.mapError(effect, (error) =>
    error instanceof OpencliAuthError ? new CredentialRejected({ cause: error }) : error,
  );
}

// ── auth scheme ───────────────────────────────────────────────────────────

/** The custody marker the ledger stores in place of a secret: which browser is
 *  signed in, or none named for Rome's own. */
function browserSessionCredential(browser: string | null): Credential {
  return {
    material: { custody: "server-browser", ...(browser ? { browser } : {}) },
    expiresAt: "never",
  };
}

const browserOf = (material: SecretRecord): string | null => material.browser ?? null;

/**
 * The `session` scheme. Grant is driven by the setup below. renew()
 * re-probes the browser session: still signed in → the credential is still
 * good verbatim; definitely signed out → refused. A transient probe
 * failure (Chrome restarting, CDP briefly unreachable) also keeps the
 * credential — degrading the grant on a probe blip would demand a pointless
 * re-login, and a genuinely dead session re-faults on the next poll tick.
 */
export function linkedinSessionScheme(browsers: LinkedInBrowsers): AuthScheme {
  return {
    renew: ({ credential }) =>
      whoami(browsers.runOn(browserOf(credential.material))).pipe(
        Effect.as(credential),
        Effect.catch((error) =>
          error instanceof OpencliAuthError ? guardianOnly() : Effect.succeed(credential),
        ),
      ),
  };
}

// ── setup ───────────────────────────────────────────────────────

/**
 * Build the LinkedIn setup. A linear coroutine:
 *   1. choose the browser the account signs in to,
 *   2. `ctx.step("probe-session")` — an already-signed-in browser grants
 *      immediately with no guardian interaction,
 *   3. open the LinkedIn login page in that browser (best-effort) and
 *      show the sign-in walkthrough,
 *   4. `ctx.step("await-login")` — poll `whoami` until the session reads
 *      authenticated (or time out after 10 minutes),
 *   5. on a reconnect that signed in another account, move that sign-in to a
 *      browser of its own, so the connection being fixed never reads it,
 *   6. return the terminal grant: custody marker + whoami identity.
 * Nothing durable exists before the terminal return but LinkedIn's own browser
 * cookie. A browser opened for a sign-in that wrote no grant is removed as the
 * setup ends.
 */
export function makeLinkedInSetup(deps: {
  browsers: LinkedInBrowsers;
  clock?: Clock.Clock;
}): SetupFn {
  const { browsers } = deps;
  const call = <A, E>(effect: Effect.Effect<A, E>) => refusing(onClock(effect, deps.clock));
  // Who is signed in, or null. A probe that fails is not a verdict: Chrome may
  // still be booting, or hiccup while the guardian signs in.
  const probe = (browser: LinkedInBrowser): Effect.Effect<LinkedInWhoami | null> =>
    whoami(browser.run).pipe(Effect.orElseSucceed(() => null));
  // A probe begun before the deadline counts, however late it is answered.
  const awaitLogin = Effect.fnUntraced(function* (browser: LinkedInBrowser) {
    const deadline = (yield* Clock.currentTimeMillis) + LOGIN_WAIT_TIMEOUT_MS;
    const identity = yield* Effect.repeat(probe(browser), {
      schedule: Schedule.spaced(LOGIN_POLL_INTERVAL_MS),
      while: (found) =>
        Effect.map(Clock.currentTimeMillis, (now) => found === null && now < deadline),
    });
    if (identity) return identity;
    return yield* Effect.fail(
      new Error(
        "Timed out waiting for the LinkedIn login. Open Rome's browser, finish signing in, then connect again.",
      ),
    );
  });

  return Effect.fnUntraced(function* (interact, ctx) {
    const accounts = promised(() => ctx.held());
    const browsersInUse = Effect.map(
      accounts,
      (held) => new Set(held.flatMap(({ credential }) => browserOf(credential.material) ?? [])),
    );
    const signIn = Effect.fnUntraced(function* (browser: LinkedInBrowser) {
      const found = yield* ctx.step("probe-session", call(probe(browser)));
      if (found) return found;
      yield* Effect.ignore(promised(() => browser.openTab(LINKEDIN_LOGIN_URL)));
      interact.show({
        title: "Sign in to LinkedIn in Rome's browser",
        body: [
          "Rome reads your LinkedIn inbox through its own browser, so the sign-in happens there — your password never passes through Rome.",
        ],
        links: [{ label: "Open Rome's browser", url: "/desktop" }],
        steps: [
          { text: "Open Rome's browser — a LinkedIn login tab is already waiting" },
          { text: "Sign in to LinkedIn as usual (approve any verification prompt)" },
          { text: "Leave the tab open; Rome detects the login automatically" },
        ],
        progress: true,
      });
      return yield* ctx.step(
        "await-login",
        call(Effect.raceFirst(awaitLogin(browser), browser.closed)),
      );
    });

    let browserId: string | null = null;
    const held = yield* accounts;
    const fixed = held.find(({ connection }) => connection === ctx.connectionId);
    if (fixed) browserId = browserOf(fixed.credential.material);
    else if (held.length > 0) browserId = randomUUID();
    // Runs after the browsers opened below have closed.
    yield* Effect.addFinalizer(() =>
      browsers
        .removeUnused(browsersInUse)
        .pipe(
          Effect.catch((error) =>
            Effect.sync(() =>
              log.warn("could not remove unused LinkedIn browsers", { error: error.message }),
            ),
          ),
        ),
    );
    // LinkedIn may leave the member id out. A connected account with the same
    // public id is the same account.
    const signInNamed = (browser: LinkedInBrowser) =>
      Effect.map(signIn(browser), (found): LinkedInWhoami => {
        const same =
          found.publicId && held.find(({ account }) => account?.handle === found.publicId);
        const plainId = found.plainId ?? (same && same.account?.id);
        return plainId ? { ...found, plainId } : found;
      });
    const browser = yield* browsers.inFront(browserId);
    let identity = yield* signInNamed(browser);
    const expected = fixed?.account?.id;
    const isAnother =
      identity.plainId !== undefined &&
      (expected
        ? identity.plainId !== expected
        : held.some(({ account }) => account?.id === identity.plainId));
    if (fixed && isAnother) {
      const session = yield* browser.takeSignIn;
      browserId = randomUUID();
      const own = yield* browsers.inFront(browserId);
      // Without it, the person signs in once more, in the new browser.
      yield* Effect.ignore(own.giveSignIn(session));
      identity = yield* signInNamed(own);
    }

    const { plainId, publicId: handle, name: displayName } = identity;
    if (!plainId) return yield* Effect.fail(accountNotNamed(LABEL));
    return {
      credential: browserSessionCredential(browserId),
      account: { id: plainId, name: (handle ?? displayName) || LABEL, handle, displayName },
      summary: {
        title: "LinkedIn connected",
        body: [
          `${identity.name ?? "Your LinkedIn account"} is signed in. Rome now mirrors your LinkedIn inbox periodically.`,
        ],
      },
    };
  });
}

// ── descriptor ────────────────────────────────────────────────────────────

/** Runtime deps threaded from index.ts, where the repos and config exist. */
export interface LinkedInDescriptorDeps {
  /** Where the threads and messages that `accountId` syncs go. Empty for a
   *  grant that names no account. */
  syncSinkOf: (accountId: string) => LinkedInSyncSink;
  /** Jitter bounds for the poll cadence (config `linkedinPoll*Minutes`). */
  minIntervalMs: number;
  maxIntervalMs: number;
  browsers: LinkedInBrowsers;
  /** The clock its waits go by. Defaults to the system's. */
  clock?: Clock.Clock;
}

export function createLinkedInDescriptor(deps: LinkedInDescriptorDeps): ConnectionDescriptor {
  const { browsers } = deps;
  const sessionScheme = linkedinSessionScheme(browsers);
  sessionScheme.setup = makeLinkedInSetup({
    browsers,
    clock: deps.clock,
  });

  return {
    connectionKind: "linkedin",
    label: LABEL,
    needsRomeCloud: false,
    agentSummary:
      "Reads the guardian's LinkedIn inbox and replies there. It cannot publish posts, which the connector's linkedin toolkit can.",
    // Finished on the dashboard: its setup signs in to LinkedIn in Rome's browser.
    finishesOn: "web",
    auth: sessionScheme,
    // Rome's own browser stays as it is, and so does the sign-in in it.
    onDisconnect: ({ credential }) => {
      const browser = browserOf(credential.material);
      return browser === null
        ? Effect.void
        : Effect.mapError(
            browsers.remove(browser),
            (error) => new NotTakenBack({ message: error.message }),
          );
    },
  };
}

/** LinkedIn's messaging, on the person's own account. */
export function linkedinMessaging({ browsers, ...deps }: LinkedInDescriptorDeps): MessagingAdapter {
  return messagingAdapter({
    whose: "person",
    // Today's behaviour, stated: chats wake on every message the platform
    // delivers, and only the session reset is the guardian's to set.
    chatRules: SESSION_RESET_ONLY_CHAT_RULES,
    features: ["directChats"],
    // The inbox is mirrored into the store by the poller; nothing is
    // delivered as an inbound turn.
    receives: false,
    createClient({ credential, account }) {
      const run = browsers.runOn(browserOf(credential.material));
      const sink = deps.syncSinkOf(account.id ?? "");
      const poller = new LinkedInInboxPoller({
        sink,
        run,
        minIntervalMs: deps.minIntervalMs,
        maxIntervalMs: deps.maxIntervalMs,
      });

      /** The conversation and text of a reply, or a refusal of it. */
      const replyOf = async (chatId: ChatId, msg: OutgoingMessage) => {
        if (msg.kind === "email") throw new Error("LinkedIn replies support plain text only");
        refuseAttachments("linkedin", msg);
        refuseReplies("linkedin", msg);
        const text = textToSend("linkedin", msg);
        const target = await sink.findReplyTarget({ threadId: chatId });
        if (!target) throw new Error("No verified LinkedIn direct conversation for this reply");
        if (
          target.threadId !== chatId ||
          target.threadUrl !== `https://www.linkedin.com/messaging/thread/${chatId}/`
        ) {
          throw new Error("LinkedIn reply target does not match the selected conversation");
        }
        return { target, text };
      };
      return {
        directChats: {
          find: (address) =>
            promised(async () => {
              const participantId = linkedInMemberIdFromProfileUrl(address) ?? address.trim();
              const target = await sink.findReplyTarget({ participantId });
              return target ? (target.threadId as ChatId) : null;
            }),
        },
        // v1 is a mirror: nothing is delivered into the agent pipeline, so
        // `deliver` stays unused until LinkedIn messages join the routed
        // inbound path.
        receive: (_deliver, rejected) =>
          onClock(
            poller.run((cause) => rejected(new CredentialRejected({ cause }))),
            deps.clock,
          ),
        send: (chatId, msg) =>
          Effect.gen(function* () {
            const { target, text } = yield* promised(() => replyOf(chatId, msg));
            const message = yield* onClock(
              askOpencli(
                run,
                [
                  "linkedin",
                  "reply",
                  "--thread-url",
                  target.threadUrl,
                  "--expected-recipient",
                  target.participantId,
                  "--expected-self",
                  target.selfParticipantId,
                  "--message",
                  text,
                  "--send",
                ],
                (result) => parseLinkedInReply(result, chatId),
                { timeoutMs: 180_000 },
              ),
              deps.clock,
            );
            if (message.textMatches === false) {
              // Sent, so never resent. The mirror below holds the text LinkedIn stored.
              log.warn("LinkedIn stored the reply with different text or line breaks", {
                threadId: chatId,
                messageId: message.messageId,
              });
            }
            yield* promised(() => sink.upsertMessages([message])).pipe(
              // Provider acceptance survives a local mirror failure. The next poll repairs it.
              Effect.catch((error) =>
                Effect.sync(() =>
                  log.warn("LinkedIn reply accepted but mirror write failed", {
                    threadId: chatId,
                    messageId: message.messageId,
                    error: error instanceof Error ? error.message : String(error),
                  }),
                ),
              ),
            );
            return { chatId, messageId: message.messageId };
          }).pipe((reply) => refusing(reply)),
        status: { degradation: () => poller.getRuntimeDegradation() },
      };
    },
  });
}
