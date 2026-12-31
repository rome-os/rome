// Rome's own Discord bot, hosted by Rome Cloud. Nothing in Connections imports
// it, so leaving it out of the wiring leaves every other kind working.
// Vocabulary: docs/design/connections.md.

import type { KindMount } from "../../kind-mount.js";
import {
  discordAppService,
  DISCORD_APP_KIND,
  type DiscordAppDeps,
  discordAppMessaging,
} from "./service.js";
import { runDiscordApp } from "./run.js";
import { type DiscordAppRoutesDeps, discordAppRoutes } from "./http/routes.js";

export { romeCloudDiscordApp } from "./worker.js";
export type { DiscordAppDeps } from "./service.js";
export { DISCORD_APP_KIND };

export { isDiscordFrame, type DiscordAppAccountLink } from "./adapter.js";

export function discordApp(
  deps: DiscordAppDeps &
    Pick<
      DiscordAppRoutesDeps,
      "requester" | "isOn" | "isTrusted" | "serverRemoved" | "person" | "accounts"
    >,
): KindMount {
  return {
    service: discordAppService(deps),
    savedAs: DISCORD_APP_KIND,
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
