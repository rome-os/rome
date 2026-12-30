/** The older actions that subscribe Rome to a service's events. Apps installed from outside
 *  Rome call them, so they work for whoever names them. No list or search shows them to an
 *  agent, which waits for an event by its source: Rome subscribes for it.
 *  lint/agent-event-texts.ts holds what may be here. */
export const OLDER_ACTIONS: ReadonlySet<string> = new Set([
  "core:github_subscribe",
  "core:github_unsubscribe",
  "connector:connector_github_subscribe",
  "connector:connector_github_unsubscribe",
]);
