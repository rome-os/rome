import type { KindAbout } from "@rome/api-types/connection-kinds";

export interface ComposioCliStatus {
  /** What the Composio account lets the agent do, as core writes it beside
   *  the status, in the language the dashboard shows. */
  about?: KindAbout;
  installed: boolean;
  loggedIn: boolean;
  loginPending: boolean;
  webUrl: string | null;
  orgId: string | null;
  testUserId: string | null;
  error: string | null;
}
