// Rome's own Discord bot, hosted by Rome Cloud. Nothing in Connections imports
// it, so leaving it out of the wiring leaves every other kind working.
// Vocabulary: docs/design/connections.md.

import type { KindMount } from "../../kind-mount.js";
import { createDiscordAppDescriptor, type DiscordAppDescriptorDeps } from "./descriptor.js";
import { type DiscordAppRoutesDeps, discordAppRoutes } from "./http/routes.js";

export { deliverDiscordFrame, isDiscordFrame } from "./drain.js";
export { romeCloudDiscordApp } from "./worker.js";
export type { DiscordAppDescriptorDeps } from "./descriptor.js";
export { DISCORD_APP_KIND } from "./descriptor.js";

export type { DiscordAppAccountLink } from "./adapter.js";

export function discordApp(
  deps: DiscordAppDescriptorDeps &
    Pick<DiscordAppRoutesDeps, "requester" | "isOn" | "person" | "accounts">,
): KindMount {
  return {
    descriptor: createDiscordAppDescriptor(deps),
    routes: discordAppRoutes({
      cloud: deps.cloud,
      nameOf: deps.nameOf,
      requester: deps.requester,
      isOn: deps.isOn,
      person: deps.person,
      accounts: deps.accounts,
    }),
  };
}
