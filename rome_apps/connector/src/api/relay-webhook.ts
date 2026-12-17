import type { AppSettingsRepository } from "@rome-os/app-runtime";

type RelaySetting = {
  depositUrl?: unknown;
};

/**
 * Resolve the public relay mailbox address upstream webhook providers post to.
 * Core owns provisioning this setting; connector consumers only ever read the
 * deposit face, never derive an instance URL or configure a second transport.
 */
export async function resolveRelayDepositUrl(
  settings: Pick<AppSettingsRepository, "get">,
): Promise<string | null> {
  const relay = await settings.get<RelaySetting>("relay");
  return typeof relay?.depositUrl === "string" && relay.depositUrl.length > 0
    ? relay.depositUrl
    : null;
}

/** The services that post to this app through the mailbox, each on its own
 *  path so one service's trouble holds up no other (design issue #3322, W5). */
export const RELAY_SERVICES = ["github", "composio", "google", "microsoft"] as const;
export type RelayService = (typeof RELAY_SERVICES)[number];

export function isRelayService(name: string | undefined): name is RelayService {
  return (RELAY_SERVICES as readonly (string | undefined)[]).includes(name);
}

/**
 * The URL `service` posts to: this app's endpoint in the relay mailbox,
 * `…/h/abc/apps/connector/<service>`. Null when this Rome has no mailbox.
 */
export async function resolveRelayEndpointUrl(
  settings: Pick<AppSettingsRepository, "get">,
  service: RelayService,
): Promise<string | null> {
  const depositUrl = await resolveRelayDepositUrl(settings);
  return depositUrl ? `${depositUrl.replace(/\/+$/, "")}/apps/connector/${service}` : null;
}
