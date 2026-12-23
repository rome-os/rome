import { ownsAccountTools } from "@rome/api-types/connection-kind-entries";

/**
 * Return the app-local part of a runtime artifact id.
 *
 * Runtime references stay canonical (`<app-id>:<local-name>`), while labels
 * shown inside an already identified app context use the local name. A tool of
 * a connected account keeps the whole id: `call` alone does not say of what.
 */
export function artifactLocalName(id: string): string {
  const separator = id.indexOf(":");
  return separator < 0 || ownsAccountTools(id.slice(0, separator)) ? id : id.slice(separator + 1);
}

/** The owning app id carried by a canonical artifact id, when present. */
export function artifactOwnerId(id: string): string | null {
  const separator = id.indexOf(":");
  return separator < 0 ? null : id.slice(0, separator);
}
