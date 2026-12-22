// Email connection integration. Channel contract: docs/architecture/channels.md.
//
// Email is a Talker with a single `inbox` grant: the Rome Cloud-provisioned
// `<slug>@romeos.cc` address, its inbound-HMAC secret, and the guardian's
// resolved address. The transport core — outbound send, inbound HMAC verify +
// gate + body-pull + the inbound `Message`, attachment download — is
// `EmailAdapter` (packages/core/src/connections/kinds/email/email.ts), wrapped here so the
// runtime's grant-epoch lifecycle and fault→grant-state mapping (registry.ts)
// drive it. The transport already speaks the channel's record, so inbound and
// send pass through without a projection.
//
// Unlike the polling/gateway channels, email is PUSH-driven: there is no live
// transport loop to report a terminal failure from. One signal reaches `fault`:
//   - `adapter.start()` rejects → Disconnected → runtime backs off and
//     rebuilds. start() does NOT provision: the registry only ever
//     builds this adapter from complete grant material, so a start-time failure
//     is a transport/connectivity problem, never a grant problem — the `inbox`
//     credential is left untouched and the registry's own backoff loop retries
//     automatically.
// A deposit whose HMAC does not verify says nothing about the grant, since the
// deposit is not known to be Rome Cloud's. It is refused and changes nothing.
//
// Provisioning is setup-driven: the `inbox` grant carries a
// near-degenerate setup — the guardian's Connect click confirms, the
// coroutine provisions the `<slug>@romeos.cc` inbox via
// `MailProvider.provision()` (get-or-create) inside `ctx.step`, and the
// terminal grant is the single ledger write. The first
// Rome Cloud sign-in, and the first boot of an older seat that never had email,
// make the same write without the click (`autoConnectEmail`).

import { Effect } from "effect";
import type { TalkFeatures } from "../../types.js";
import { EMAIL_SETTINGS_KEY, EmailAdapter, type EmailInboxCoordinates } from "./email.js";
import type { SettingsRepository } from "../../../db/repositories/settings.js";
import type { MailProvider } from "./rome-cloud-mail.js";
import { z } from "zod";
import type { SetupFn } from "../../setup/types.js";
import { CredentialRejected, Disconnected, GrantNotWanted } from "../../errors.js";
import { promised, promisedTransport } from "../../promised.js";
import { guardianOnly } from "../../schemes.js";
import type {
  AuthScheme,
  ConnectionDescriptor,
  Credential,
  ProfileDisplay,
  ProfileRecord,
  Talker,
} from "../../types.js";
import { EMAIL_CHAT_RULES } from "@rome/api-types/chat-rules";

// The `inbox` grant's profile — the non-secret provisioned identity (the
// `<slug>@romeos.cc` address Rome Cloud minted). Declared next to the material
// shape; parse-then-store, same schema re-runs on revive (fail-closed). The
// address is the display email; the inbound HMAC secret is credential material,
// never profile. Optional so a not-yet-provisioned grant stays sparse-but-valid.
export const emailGrantProfileSchema = z
  .object({
    address: z.string().min(1).optional(),
  })
  .strict();
export type EmailGrantProfile = z.infer<typeof emailGrantProfileSchema>;

/** Pure display projection: the provisioned address IS the identity — it reads as
 *  both the display email and the handle. */
export function toEmailDisplay(profile: EmailGrantProfile): ProfileDisplay {
  return Object.freeze({
    displayName: undefined,
    handle: profile.address,
    email: profile.address,
    avatarUrl: undefined,
  });
}

/** Revive a stored email profile: re-parse with the schema, then map through the
 *  pure display function (fail-closed on a record that no longer matches). */
export function reviveEmailProfile(record: ProfileRecord): ProfileDisplay {
  return toEmailDisplay(emailGrantProfileSchema.parse(record));
}

/** Parse the provisioned address into the `inbox` grant profile — the pure
 *  non-secret identity recorded alongside the credential in the SAME
 *  grant write. The connect route calls this with the
 *  freshly provisioned address; a wrong-typed value throws (fail-closed). */
export function emailGrantProfile(address: string): EmailGrantProfile {
  return emailGrantProfileSchema.parse({ address });
}

/** The `inbox` grant material (grant table): exactly the
 *  Rome Cloud-provisioned coordinates the connect route grants. `guardianEmail`
 *  is NOT here — it is durable settings config that survives revoke, sourced
 *  by the adapter from the settings row. */
export interface EmailInboxMaterial {
  address: string;
  inboundSecret: string;
}

/**
 * Runtime deps the Email adapter needs, threaded from index.ts at descriptor
 * registration time (the registry/bridge have no repo or Rome Cloud-client
 * access). Mirrors what index.ts passes to `new EmailAdapter(...)` today.
 */
export interface EmailDescriptorDeps {
  provider: MailProvider;
  settingsRepo: SettingsRepository;
  /** Defaults to the whoami lookup (see EmailAdapter). Injectable for
   *  tests and for the descriptor-factory call site to share one resolver. */
  ownerEmailResolver?: () => Promise<string | undefined>;
  /**
   * Called synchronously right after each fresh `EmailAdapter` is built (every
   * epoch — birth, relock/re-authorize, and Disconnected backoff rebuild).
   * index.ts uses this to keep its `emailAdapterRef` (the system prompt's "our
   * own inbox address" lookup) pointed at the CURRENT instance — the same role
   * the old `emailAdapterRef = email` assignment played. Optional so tests don't
   * need to supply it.
   */
  onAdapterBuilt?: (adapter: EmailAdapter) => void;
}

/**
 * The `inbox` grant scheme. Grant is setup-driven: the generic
 * setup surface pumps `makeEmailSetup` and performs the terminal
 * grant. A refused or rotated secret needs fresh provisioning, not a
 * headless renewal.
 */
function emailInboxScheme(): AuthScheme {
  return {
    renew: guardianOnly,
  };
}

/** The narrow settings surface the email setup writes its pure-config row
 *  through (structurally satisfied by SettingsRepository; tests fake it). */
export interface EmailSetupSettings {
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown): Promise<void>;
}

/** Write the pure-config settings row `{ enabled: true }` for a freshly
 *  provisioned inbox. Call it BEFORE the grant is committed: the epoch build
 *  that commit triggers starts the adapter, which reads this row.
 *  `guardianEmail` survives (amendment 2), and stale pre-4c credential fields
 *  are stripped so the row never carries a credential. */
async function enableEmail(settings: EmailSetupSettings): Promise<void> {
  const existing = (await settings.get<Record<string, unknown>>(EMAIL_SETTINGS_KEY)) ?? {};
  const { address: _address, inboundSecret: _inboundSecret, ...config } = existing;
  await settings.set(EMAIL_SETTINGS_KEY, { ...config, enabled: true });
}

/** The terminal grant of a provisioned inbox. */
function inboxGrant(inbox: EmailInboxMaterial): {
  credential: Credential;
  profile: EmailGrantProfile;
} {
  return {
    credential: {
      material: { address: inbox.address, inboundSecret: inbox.inboundSecret },
      expiresAt: "never",
    },
    profile: emailGrantProfile(inbox.address),
  };
}

/**
 * Build the Email setup. Near-degenerate: the
 * guardian's Connect click is the confirmation, so the coroutine is linear:
 *   1. show the provisioning progress view,
 *   2. `ctx.step("provision")` — the Rome Cloud mail provision (get-or-create;
 *      a cancel interrupts the wait and leaves zero durable state),
 *   3. persist the pure-config settings row (see `emailGrant`),
 *   4. return the terminal grant: the provisioned coordinates as the
 *      `inbox` material + the address as the grant profile.
 *
 * The old connect route compensated the config write when its grant threw;
 * this setup deliberately doesn't. `enabled: true` over no grant is benign and
 * ordinary post-cutover (the registry-native teardown never touches the row
 * either): pure-config rows hydrate nothing at boot, adapters start only from
 * grant epochs, and retrying the failed setup converges.
 */
export function makeEmailSetup(deps: {
  provision: () => Promise<EmailInboxMaterial>;
  settings: EmailSetupSettings;
}): SetupFn {
  return Effect.fnUntraced(function* (interact, ctx) {
    interact.show({
      title: "Setting up your Rome Email",
      body: ["Provisioning your Rome email address…"],
      progress: true,
    });
    const inbox = yield* ctx.step(
      "provision",
      promised(() => deps.provision()),
    );
    yield* promised(() => enableEmail(deps.settings));
    const { credential, profile } = inboxGrant(inbox);
    return {
      credential,
      profile,
      summary: {
        title: "Your Rome Email is connected",
        body: [`Your agent's address is ${inbox.address}.`],
      },
    };
  });
}

/** The narrow registry surface `autoConnectEmail` drives. Every
 *  `ConnectionRegistry` satisfies it structurally. */
export interface EmailAutoConnectRegistry {
  find(connectionKind: string): readonly unknown[];
  giveGrant(
    connectionKind: string,
    connectionId: string | undefined,
    grant: string,
    credential: Credential,
    profile: ProfileRecord | undefined,
    opts: { wanted: () => Promise<boolean> },
  ): Promise<unknown>;
}

/**
 * Connect email without the guardian's Connect click: provision the inbox and
 * grant the `inbox` grant, the same terminal write the setup makes.
 *
 * Resolves `false` and provisions nothing when the instance has ever had email:
 * an email connection exists in any grant state, or the email settings row
 * exists. Every grant writes that row and nothing deletes it, so it outlives
 * a connection the guardian disconnected, and a disconnected one is never
 * reconnected. Resolves `true` once the grant is granted. Rejects when
 * the provision or the grant fails. A failed provision writes nothing, so a
 * later call retries; a failed grant has already written the row, so only
 * the guardian's Connect click retries it.
 */
export async function autoConnectEmail(deps: {
  registry: EmailAutoConnectRegistry;
  provision: () => Promise<EmailInboxMaterial>;
  settings: EmailSetupSettings;
}): Promise<boolean> {
  const hasHadEmail = async () =>
    deps.registry.find("email").length > 0 ||
    (await deps.settings.get(EMAIL_SETTINGS_KEY)) !== null;
  if (await hasHadEmail()) return false;
  const inbox = await deps.provision();
  const { credential, profile } = inboxGrant(inbox);
  try {
    // The provision ran outside the grant's turn, so the guardian can have
    // connected, and even removed, email meanwhile: checked again in the turn
    // the setup's grant runs in, which writes the settings row only then.
    await deps.registry.giveGrant("email", undefined, "inbox", credential, profile, {
      wanted: async () => {
        if (await hasHadEmail()) return false;
        await enableEmail(deps.settings);
        return true;
      },
    });
  } catch (err) {
    if (err instanceof GrantNotWanted) return false;
    throw err;
  }
  return true;
}

/**
 * Build the Email descriptor. `deps` carries the adapter's runtime
 * dependencies (Rome Cloud mail client, settings repo) so the
 * wire stage can thread them from index.ts where they're constructed.
 */
export function makeEmailDescriptor(deps: EmailDescriptorDeps): ConnectionDescriptor {
  const inboxScheme = emailInboxScheme();
  // The one-click provision setup: confirm (the Connect click) →
  // provision the Rome Cloud inbox → single terminal write of the provisioned
  // coordinates + address profile.
  inboxScheme.setup = makeEmailSetup({
    provision: () => deps.provider.provision(),
    settings: deps.settingsRepo,
  });

  return {
    connectionKind: "email",
    needsRomeCloud: true,
    label: "Rome Email",
    reviveProfile: (record) => reviveEmailProfile(record),
    accountIdOf: (record) => (typeof record.address === "string" && record.address) || null,
    grant: "inbox",
    // Every email wakes the agent, and no rule is the guardian's to set.
    chatRules: EMAIL_CHAT_RULES,
    auth: inboxScheme,
    capabilities: {
      talker: {
        build(cred, kit): Talker {
          const material = cred.material as unknown as EmailInboxMaterial;
          const config: EmailInboxCoordinates = {
            address: material.address,
            inboundSecret: material.inboundSecret,
          };
          const adapter = new EmailAdapter({
            provider: deps.provider,
            settingsRepo: deps.settingsRepo,
            config,
            ownerEmailResolver: deps.ownerEmailResolver,
          });
          deps.onAdapterBuilt?.(adapter);

          let faultSink: ((err: CredentialRejected | Disconnected) => void) | null = null;
          let unregisterIngress: (() => void) | null = null;

          const features: TalkFeatures = {
            inboundMedia: {
              materialize: (message) => promised(() => adapter.saveIncomingAttachments(message)),
            },
          };
          return {
            run: ({ deliver, rejected }) =>
              promisedTransport({
                rejected,
                start(fault) {
                  faultSink = fault;
                  adapter.onInbound(async (msg) => deliver(msg));
                  unregisterIngress = kit.registerIngress(async (input) => {
                    const deposit = input as { rawBody?: unknown; signature?: unknown };
                    if (
                      typeof deposit.rawBody !== "string" ||
                      typeof deposit.signature !== "string"
                    ) {
                      throw new Error("Invalid email ingress payload");
                    }
                    return adapter.ingestInbound(deposit.rawBody, deposit.signature);
                  });
                  // start() only touches the network for the guardian-email best-
                  // effort resolve (already try/catch'd inside EmailAdapter — never
                  // rejects) and — defensively, should the grant material ever be
                  // incomplete — the provisioning fallback. Either way, a rejection
                  // here is a Rome Cloud connectivity problem, never a credential
                  // problem: route it to Disconnected so the registry backs off and
                  // retries instead of degrading the (perfectly valid) inbox grant.
                  adapter.start().catch((err) => faultSink?.(new Disconnected(err)));
                },
                stop() {
                  unregisterIngress?.();
                  unregisterIngress = null;
                  return adapter.stop();
                },
              }),
            send: (chatId, msg) => promised(() => adapter.send(chatId, msg)),
            ...features,
          };
        },
      },
    },
  };
}
