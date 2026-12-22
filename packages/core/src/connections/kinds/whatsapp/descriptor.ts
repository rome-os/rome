// WhatsApp connection integration. Channel contract: docs/architecture/channels.md.
//
// WhatsApp is a Talker with a single `session` grant: a linked-device session
// (Baileys auth state) that comes from scanning a linking QR on the phone. The
// transport core — the inbound `Message`, address-book sync, media
// download, the generation-gated reconnect loop — is `WhatsAppAdapter`
// (packages/core/src/connections/kinds/whatsapp/whatsapp.ts), wrapped here. The transport already
// speaks the channel's record, so inbound and send pass through without a
// projection.
//
// Two things make WhatsApp the hard channel:
//   1. Custody. Baileys rotates signal keys constantly and must persist them or
//      the session dies on restart. The old adapter owned a directory
//      (`useMultiFileAuthState`); here the grant holds the session as it was
//      paired, and the capability keeps the session as it moves on as its own
//      state (`kit.privateState`), writing every change through — see
//      createWhatsAppAuthState. The link's last act is a `flush`, so the final
//      rotation is never lost.
//   2. Grant is a pairing handshake. The setup coroutine below
//      drives it over a TRANSIENT socket whose mutating auth state lives in
//      setup memory only; the coroutine's return is the one durable write, so
//      an abandoned or cancelled pairing leaves zero durable state. renew() is
//      "needs-fix": a dead session can only be re-linked.
//
// The Talker and the setup each run the link as one fiber, whose scope holds
// the socket, the reconnect wait and the last save: stopping interrupts it.
//
// Fault mapping: the link reopens a dropped socket itself; only its failure
// reaches `fault`. WhatsAppLoggedOut (device unlinked)
// → CredentialRejected{ grant: "session" }; any other → Disconnected.

import { Cause, Deferred, Effect, Exit, Fiber, FiberHandle } from "effect";
import { z } from "zod";
import type { ChatId, TalkFeatures } from "../../types.js";
import { createLogger } from "../../../logger.js";
import {
  describeCause,
  type WhatsAppLinkError,
  WhatsAppLoggedOut,
  WhatsAppSessionUnsaved,
  WhatsAppUnavailable,
} from "./errors.js";
import { whatsappRuntime } from "./run.js";
import type { OpenWhatsAppSocket } from "./socket.js";
import { WhatsAppAdapter } from "./whatsapp.js";
import type { WhatsAppSyncSink } from "./whatsapp-sync.js";
import { CredentialRejected, Disconnected } from "../../errors.js";
import type { SetupFn, SetupView } from "../../setup/types.js";
import type {
  AuthScheme,
  ConnectionDescriptor,
  Credential,
  ProfileDisplay,
  ProfileRecord,
  RuntimeKit,
  SecretRecord,
  Talker,
} from "../../types.js";
import { createWhatsAppAuthState, type WhatsAppAuthMaterial } from "./auth-state.js";
import { SESSION_RESET_ONLY_CHAT_RULES } from "@rome/api-types/chat-rules";

const log = createLogger("whatsapp");

/** Runtime deps the WhatsApp adapter needs that `kit` cannot supply: the
 *  address-book store mirror. Threaded in at
 *  registration time from index.ts, where the repos exist — the descriptor is
 *  otherwise pure. */
export interface WhatsAppDescriptorDeps {
  /** The address-book store mirror (waContacts/waChats/history), fed every
   *  Baileys sync event. `WhatsAppStoreRepository` is the production sink. */
  syncSink: WhatsAppSyncSink;
  /** Opens the sockets (tests). Defaults to WhatsApp's own. */
  openSocket?: OpenWhatsAppSocket;
  /** Injectable QR renderer (content → `data:` image URL); production uses the
   *  `qrcode` package. */
  makeQrDataUrl?: (content: string) => Promise<string>;
}

/** The `session` material shape (two BufferJSON strings). */
export type WhatsAppSessionMaterial = WhatsAppAuthMaterial;

/**
 * The `session` auth scheme: grant is driven by the setup attached
 * in `createWhatsAppDescriptor`. A linked session cannot renew without re-pairing, so renew() is "needs-fix".
 */
export function whatsappSessionScheme(): AuthScheme {
  return {
    async renew(): Promise<Credential | "needs-fix"> {
      return "needs-fix";
    },
  };
}

// ── Grant profile ─────────────────────────────────────────────────────────
// The non-secret grant outcome recorded beside the session credential: the
// linked account's phone number + canonical self JID.

const whatsappGrantProfileSchema = z
  .object({
    phoneNumber: z.string().min(1),
    jid: z.string().min(1),
  })
  .strict();

export type WhatsAppGrantProfile = z.infer<typeof whatsappGrantProfileSchema>;

/** Build the grant profile from the canonical self JID
 *  (`<pn>@s.whatsapp.net`), or null when the JID carries no phone number. */
export function whatsappProfileFromJid(selfJid: string): WhatsAppGrantProfile | null {
  const phoneNumber = selfJid.split("@")[0]?.split(":")[0] ?? "";
  if (!/^\d+$/.test(phoneNumber)) return null;
  return { phoneNumber, jid: selfJid };
}

function toWhatsAppDisplay(profile: WhatsAppGrantProfile): ProfileDisplay {
  return {
    displayName: undefined,
    handle: `+${profile.phoneNumber}`,
    email: undefined,
    avatarUrl: undefined,
  };
}

export function reviveWhatsAppProfile(record: ProfileRecord): ProfileDisplay {
  return toWhatsAppDisplay(whatsappGrantProfileSchema.parse(record));
}

// ── setup ───────────────────────────────────────────────

const LINK_STEPS = [
  { text: "Open WhatsApp on your phone" },
  { text: "Go to Settings → Linked Devices → Link a Device" },
  { text: "Point your phone at this QR code" },
];

/** The working view shown until WhatsApp issues the first QR. */
function whatsappPreparingView(): SetupView {
  return {
    title: "Link WhatsApp",
    body: ["Preparing the QR code…"],
    steps: LINK_STEPS,
    progress: true,
  };
}

/** The scan view. WhatsApp rotates the QR every ~20 s; each one repaints this
 *  view. The raw QR content is not a URL, so there is no link fallback. */
function whatsappQrView(qr: string): SetupView {
  return {
    title: "Scan with WhatsApp",
    body: ["Scan this QR code with WhatsApp on your phone. It refreshes automatically."],
    qr,
    steps: LINK_STEPS,
    progress: true,
  };
}

async function defaultQrDataUrl(content: string): Promise<string> {
  const QRCode = await import("qrcode");
  return QRCode.default.toDataURL(content, { margin: 1, width: 320 });
}

/**
 * Links a new device over a TRANSIENT socket, calling `show` with each linking
 * QR WhatsApp issues as a scannable `data:` image. The session lives in memory
 * only, so an interrupted pairing leaves nothing behind. The store sink still
 * mirrors contacts and history, so the address book fills during pairing.
 *
 * It answers once the socket has ended: WhatsApp rejects a second concurrent
 * socket on the same session, and the registry builds the real Talker the
 * moment the grant lands.
 */
const pairDevice = Effect.fn("WhatsApp.pair")(function* (
  deps: WhatsAppDescriptorDeps,
  show: (view: SetupView) => void,
) {
  const makeQrDataUrl = deps.makeQrDataUrl ?? defaultQrDataUrl;
  const auth = createWhatsAppAuthState(null, () => Effect.void);
  const selfJid = yield* Effect.gen(function* () {
    const linked = yield* Deferred.make<string, WhatsAppLinkError>();
    // Holds the latest QR's render: a newer QR, or the end, interrupts it.
    const rendering = yield* FiberHandle.makeRuntime<never>();
    yield* new WhatsAppAdapter(deps)
      .run(auth, {
        onQr: (qr) => {
          rendering(
            Effect.tryPromise(() => makeQrDataUrl(qr)).pipe(
              Effect.map((dataUrl) => show(whatsappQrView(dataUrl))),
              Effect.ignore,
            ),
          );
        },
        onLinked: (jid) => {
          Deferred.doneUnsafe(linked, Effect.succeed(jid));
        },
      })
      .pipe(Deferred.into(linked), Effect.forkScoped);
    return yield* Deferred.await(linked);
  }).pipe(Effect.scoped);
  return { selfJid, material: auth.serialize() };
});

/**
 * Build the WhatsApp setup: show the linking QR until a phone scans it, then
 * return the terminal grant: the in-memory session material + whatsapp
 * profile, naming the paired account. The runtime performs the single durable
 * write from the returned grant; cancel/abandon ends the socket and writes
 * nothing.
 */
export function makeWhatsAppSetup(deps: WhatsAppDescriptorDeps): SetupFn {
  return async (interact, ctx) => {
    interact.show(whatsappPreparingView());
    const { selfJid, material } = await ctx.step("paired", (signal) =>
      whatsappRuntime.runPromise(
        pairDevice(deps, (view) => interact.show(view)).pipe(
          Effect.mapError(
            (error) =>
              new Error(
                error instanceof WhatsAppLoggedOut
                  ? "WhatsApp rejected the pairing. Start over and try again."
                  : "WhatsApp connection failed during pairing.",
                { cause: error },
              ),
          ),
        ),
        { signal },
      ),
    );
    const profile = whatsappProfileFromJid(selfJid) ?? undefined;
    return {
      credential: { material, expiresAt: "never" },
      profile,
      connectedBy: { id: selfJid },
      summary: {
        title: "WhatsApp connected",
        body: [`${profile ? `+${profile.phoneNumber}` : "Your WhatsApp"} is linked.`],
      },
    };
  };
}

/**
 * Coerce grant material into the serialized WhatsApp session shape, or null when
 * it carries no creds yet (a transient/placeholder session) — createWhatsAppAuthState
 * then starts from a fresh `initAuthCreds()`.
 */
function asSessionMaterial(material: SecretRecord): WhatsAppAuthMaterial | null {
  if (!material.creds) return null;
  return { creds: material.creds, keys: material.keys ?? "{}" };
}

/** The fault a link that ended by `cause` is reported as, or null when it was
 *  stopped. */
function faultOf(cause: Cause.Cause<WhatsAppLinkError>): CredentialRejected | Disconnected | null {
  if (Cause.hasInterruptsOnly(cause)) return null;
  const error = Cause.squash(cause);
  return error instanceof WhatsAppLoggedOut
    ? new CredentialRejected({ grant: "session", cause: error.cause })
    : new Disconnected(error);
}

/**
 * Build the WhatsApp descriptor. `deps` carries the store sink + guardian-map
 * callback (kit has no store access), threaded from index.ts at registration.
 */
export function createWhatsAppDescriptor(deps: WhatsAppDescriptorDeps): ConnectionDescriptor {
  const sessionScheme = whatsappSessionScheme();
  sessionScheme.setup = makeWhatsAppSetup(deps);

  return {
    connectionKind: "whatsapp",
    label: "WhatsApp",
    // Finished on a computer: its setup shows a QR code that WhatsApp on the
    // guardian's phone scans, which that phone cannot do from its own screen.
    finishesOn: "computer",
    // What the guardian can say once connected. Every example rests on
    // something Rome does today (wiring/connection-kinds.test.ts names it).
    intro: {
      examples: [
        { en: "Who messaged me on WhatsApp today?", "zh-CN": "WhatsApp 里今天谁找过我？" },
        {
          en: "Sum up my recent WhatsApp chat with Alex",
          "zh-CN": "把我和 Alex 最近的 WhatsApp 聊天总结一下",
        },
      ],
    },
    reviveProfile: (record) => reviveWhatsAppProfile(record),
    accountIdOf: (record) => (typeof record.jid === "string" && record.jid) || null,
    grant: "session",
    // Today's behaviour, stated: chats wake on every message the platform
    // delivers, and only the session reset is the guardian's to set.
    chatRules: SESSION_RESET_ONLY_CHAT_RULES,
    auth: sessionScheme,
    capabilities: {
      talker: {
        build(cred, kit: RuntimeKit): Talker {
          const material = asSessionMaterial(cred.material as SecretRecord);
          const adapter = new WhatsAppAdapter(deps);
          // One auth state for the whole link: every socket (initial + each
          // reconnect) reads the SAME live record. It starts from the session
          // this grant's capability last saved as its own state, else from the
          // one the grant was given, and every mutation is written through to
          // that state; the grant never changes with it.
          const link = Effect.gen(function* () {
            const saved = yield* Effect.tryPromise({
              try: () => kit.privateState.load(),
              catch: (cause) => new WhatsAppUnavailable({ message: describeCause(cause), cause }),
            });
            const auth = createWhatsAppAuthState(
              (saved && asSessionMaterial(saved)) ?? material,
              (next) =>
                Effect.tryPromise({
                  try: () => kit.privateState.save(next),
                  catch: (cause) =>
                    new WhatsAppSessionUnsaved({ message: describeCause(cause), cause }),
                }),
            );
            // Once the socket has ended, so no key changes after it.
            return yield* Effect.ensuring(
              adapter.run(auth),
              Effect.catch(auth.flush, (error) =>
                Effect.sync(() =>
                  log.error("failed to save the session on stop", { error: error.message }),
                ),
              ),
            );
          });
          let linking: Fiber.Fiber<never, WhatsAppLinkError> | null = null;

          const features: TalkFeatures = {
            inboundMedia: {
              materialize: (message) =>
                whatsappRuntime.runPromise(adapter.saveIncomingAttachments(message)),
            },
            // A WhatsApp direct chat is addressed by the contact's own JID,
            // so the address is already the conversation.
            directMessaging: {
              async chatFor(address: string) {
                const trimmed = address.trim();
                return trimmed === "" ? null : (trimmed as ChatId);
              },
            },
          };
          return {
            start(deliver, fault): void {
              adapter.onInbound(deliver);
              linking = whatsappRuntime.runFork(link);
              // Told once the link has ended, never from inside it: the
              // registry answers a fault by stopping this Talker, which waits
              // for the link.
              linking.addObserver((exit) => {
                const failed = Exit.isFailure(exit) ? faultOf(exit.cause) : null;
                if (failed) fault(failed);
              });
            },
            async stop(): Promise<void> {
              if (linking) await whatsappRuntime.runPromise(Fiber.interrupt(linking));
            },
            send: (chatId, message) => whatsappRuntime.runPromise(adapter.send(chatId, message)),
            ...features,
          };
        },
      },
    },
  };
}
