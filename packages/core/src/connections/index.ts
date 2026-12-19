// Connection public surface. Vocabulary: docs/design/connections.md.
// Promises, and what checks each one: ./AGENTS.md.

export * from "./types.js";
export * from "./errors.js";
export * from "./schemes.js";
export * from "./grant.js";
export * from "./events.js";
export * from "./repository.js";
export { DrizzleConnectionsRepository } from "./repository-db.js";
export { ConnectionRegistry, type ConnectionRegistryDeps } from "./registry.js";
export type { ConnectParticipant } from "./setup/types.js";
export type { Command, CommandOptionSpec, CommandSpec, Commands } from "./command.js";
export {
  activeExchange,
  boundMcpResponse,
  isPublicHttpsEndpoint,
  isPublicIpv4,
  remoteMcpFetch,
} from "./mcp/network.js";
export {
  compileOutputSchema,
  createRemoteMcpClient,
  createRemoteMcpTransport,
} from "./mcp/protocol.js";
export { discoverMcpCatalog } from "./mcp/catalog.js";
