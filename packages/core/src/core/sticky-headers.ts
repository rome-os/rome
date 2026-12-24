// The header blocks an input opens with that a thread reads again only when
// they change: the services Rome is connected to (core/connections-header.ts),
// the apps a Concierge may use (core/installed-apps.ts), the Concierge chat a turn runs in, whose chat it is, a topic chat's working
// folders, a Concierge chat's memory, in it and in its tasks, and, in an app
// chat, its app (concierge/service.ts `turnHeader`), and the dashboard's open
// workspace (agent/domain/prompt.ts `buildWorkspaceContextSection`).
export const STICKY_HEADERS: readonly string[] = [
  "connections",
  "installed_apps",
  "concierge_chat",
  "concierge_owner",
  "working_folders",
  "chat_memory",
  "app_context",
  "workspace_context",
];

/** The headers a turn opens with, one after the other, or null for none. */
export function joinHeaders(headers: readonly (string | null)[]): string | null {
  return headers.filter((header) => header !== null).join("\n") || null;
}

/** The workspace header of an input sent with nothing open in the workspace. */
export const EMPTY_WORKSPACE_CONTEXT = "<workspace_context/>";
