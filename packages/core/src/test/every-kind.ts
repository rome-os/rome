import { discordApp } from "../connections/kinds/discord-app/index.js";
import { feishu, type FeishuDescriptorDeps } from "../connections/kinds/feishu/index.js";
import { linkedin, type LinkedInDescriptorDeps } from "../connections/kinds/linkedin/index.js";
import type { ConnectionRegistry } from "../connections/registry.js";
import {
  type BuiltinConnectionDeps,
  registerBuiltinConnections,
} from "../wiring/connection-kinds.js";

/**
 * Registers what boot registers: the built-in kinds, then each kind the wiring
 * mounts on its own. A kind that moves to connections/kinds/ joins the list
 * here too, so the checks over every kind keep covering it.
 */
export function registerEveryKind(registry: Pick<ConnectionRegistry, "register">): void {
  registerBuiltinConnections(
    registry as ConnectionRegistry,
    {
      listAgents: () => [],
      gatewayUrls: {},
      slackApp: {
        api: {},
        cloud: {},
        openMailbox: () => ({ stop() {}, attempts: 4 }),
      },
    } as unknown as BuiltinConnectionDeps,
  );
  const mounted = [
    feishu({ listAgents: () => [] } as unknown as FeishuDescriptorDeps),
    linkedin({} as unknown as LinkedInDescriptorDeps),
    discordApp({} as unknown as Parameters<typeof discordApp>[0]),
  ];
  for (const kind of mounted) {
    if (kind.descriptor) registry.register(kind.descriptor, kind);
  }
}
