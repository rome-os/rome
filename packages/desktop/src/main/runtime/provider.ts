export type RuntimePhase =
  | "starting_rome"
  | "waiting_for_health"
  | "ready"
  // A hosted Rome that cannot open until the user acts: sign in, pick one,
  // or start or create it in Rome Cloud. `primaryAction` says which.
  | "waiting_for_user"
  | "failed";

export type RuntimeAction =
  | "retry"
  | "open_dashboard"
  | "sign_in"
  | "choose_instance"
  | "open_cloud"
  | "none";

/**
 * Which screen the sign-in guide shows for this status. The guide words it in
 * the app's language; `title` and `detail` stay English for logs.
 */
export type RuntimeView =
  | "connecting"
  | "sign_in"
  | "sign_in_ended"
  | "no_rome"
  | "choose"
  | "provisioning"
  | "starting"
  | "stopped"
  | "unreachable"
  | "failed"
  | "ready";

export interface RuntimeStatus {
  phase: RuntimePhase;
  title: string;
  detail: string;
  primaryAction: RuntimeAction;
  dashboardUrl: string;
  lastError: string | null;
  macSetup?: true;
  view?: RuntimeView;
  /** The Rome this status is about, once one is picked. */
  instanceName?: string;
}
