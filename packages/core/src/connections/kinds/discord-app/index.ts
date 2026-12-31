// Rome's own Discord bot, hosted by Rome Cloud. Nothing in Connections imports
// it, so leaving it out of the wiring leaves every other kind working.
// Vocabulary: docs/design/connections.md.

import type { KindMount } from "../../kind-mount.js";
import {
  createDiscordAppDescriptor,
  type DiscordAppDescriptorDeps,
  discordAppMessaging,
} from "./descriptor.js";
import { runDiscordApp } from "./run.js";
import { type DiscordAppRoutesDeps, discordAppRoutes } from "./http/routes.js";

export { romeCloudDiscordApp } from "./worker.js";
export type { DiscordAppDescriptorDeps } from "./descriptor.js";
export { DISCORD_APP_KIND } from "./descriptor.js";

export { isDiscordFrame, type DiscordAppAccountLink } from "./adapter.js";

export function discordApp(
  deps: DiscordAppDescriptorDeps &
    Pick<
      DiscordAppRoutesDeps,
      "requester" | "isOn" | "isTrusted" | "serverRemoved" | "person" | "accounts"
    >,
): KindMount {
  return {
    descriptor: createDiscordAppDescriptor(deps),
    messaging: discordAppMessaging(deps),
    routes: discordAppRoutes({
      cloud: deps.cloud,
      nameOf: deps.nameOf,
      requester: deps.requester,
      isOn: deps.isOn,
      isTrusted: deps.isTrusted,
      serverRemoved: deps.serverRemoved,
      person: deps.person,
      accounts: deps.accounts,
    }),
    installations: async () =>
      deps.isOn()
        ? (await runDiscordApp(deps.cloud.bindings())).servers.flatMap((server) =>
            server.installationId ? [{ id: server.installationId, name: server.serverName }] : [],
          )
        : [],
  };
}
