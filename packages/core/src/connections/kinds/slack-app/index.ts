// The dashboard routes of Rome's own Slack app, and the installations it is in.
// Its descriptor is registered with the built-in connections
// (connections/kinds/slack-app/descriptor.ts), so this mount carries none.

import type { KindMount } from "../../kind-mount.js";
import { type SlackAppRoutesDeps, slackAppRoutes } from "./http/routes.js";
import { runSlackEffect } from "./run.js";

export type { SlackAppAccountLink } from "./slack-app.js";

export function slackAppTeam(deps: SlackAppRoutesDeps): KindMount {
  return {
    descriptor: null,
    routes: slackAppRoutes(deps),
    installations: async () => {
      const connected = await deps.connected();
      if (connected.size === 0) return [];
      return (await runSlackEffect(deps.cloud.workspaces())).flatMap((workspace) =>
        workspace.installationId && connected.has(workspace.teamId)
          ? [{ id: workspace.installationId, name: workspace.teamName }]
          : [],
      );
    },
  };
}
