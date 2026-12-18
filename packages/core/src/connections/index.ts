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
  RemoteMcpTools,
  type McpEndpoint as RemoteMcpEndpoint,
  type Selection as RemoteMcpSelection,
} from "./remote-mcp/tools.js";
export { loadRemoteMcpEndpoints } from "./remote-mcp/endpoints.js";
