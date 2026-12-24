// Connection public surface. Vocabulary: docs/design/connections.md.
// Promises, and what checks each one: ./AGENTS.md.

export * from "./types.js";
export * from "./errors.js";
export * from "./schemes.js";
export * from "./grant.js";
export * from "./events.js";
export * from "./repository.js";
export { DrizzleConnectionsRepository } from "./repository-db.js";
export { settled } from "./actor/messaging-client.js";
export {
  connectionMessaging,
  type ConnectionMessaging,
  sendOn,
  workingFeature,
} from "./held-messaging.js";
export { ConnectionRegistry, type ConnectionRegistryDeps } from "./registry.js";
export type { ConnectParticipant } from "./setup/types.js";
export type { Command, CommandOptionSpec, CommandSpec, Commands } from "./command.js";
export { reachedAccount } from "./connection.js";
export { disconnectConnection } from "./disconnect.js";
export { startExpiringCredentialRenewal } from "./expiring-renewal.js";
export { SetupManager } from "./setup/manager.js";
export {
  type SetupStartDeps,
  type SetupStarter,
  type SetupStartOutcome,
  startAddedServiceSetup,
  startConnectionSetup,
} from "./setup/start.js";
