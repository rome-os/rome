import { RomeConnections } from "../connections/connection-layer/connections.js";
import { heldConnections } from "../connections/held-connections.js";
import { ConnectionRegistry } from "../connections/registry.js";
import type { ConnectionsRepository } from "../connections/repository.js";
import {
  type BuiltinConnectionDeps,
  registerBuiltinConnections,
} from "../wiring/connection-kinds.js";
import { NO_EVENTS } from "./no-events.js";

/** The events that the connection layer lists in a Rome that has just started, with nothing
 *  connected. */
export const serviceEvents = () => {
  const registry = new ConnectionRegistry({ repository: {} as ConnectionsRepository });
  registerBuiltinConnections(registry, {
    listAgents: () => [],
    gatewayUrls: {},
    slackApp: { api: {}, cloud: {}, openMailbox: () => ({ stop() {}, attempts: 4 }) },
  } as unknown as BuiltinConnectionDeps);
  return new RomeConnections({
    held: heldConnections(registry),
    events: NO_EVENTS,
  } as ConstructorParameters<typeof RomeConnections>[0]).events();
};
