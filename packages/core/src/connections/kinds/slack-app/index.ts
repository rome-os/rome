// The dashboard routes of Rome's own Slack app. Its descriptor is registered
// with the built-in connections (connections/integrations/slack-app.ts), so
// this mount carries routes only.

import type { KindMount } from "../../kind-mount.js";
import { type SlackAppRoutesDeps, slackAppRoutes } from "./http/routes.js";

export type { SlackAppAccountLink } from "./slack-app.js";

export function slackAppTeam(deps: SlackAppRoutesDeps): KindMount {
  return { descriptor: null, routes: slackAppRoutes(deps) };
}
