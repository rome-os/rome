// Fakes of the Worker and Rome Cloud for tests of the Slack app connection.

import { Effect } from "effect";
import type { SlackAppCloud, SlackAppWorkspace } from "./rome-cloud.js";

/** Rome Cloud holding `held` for this Rome; any other call is a test bug. */
export function fakeSlackCloud(
  held: SlackAppWorkspace[] | SlackAppCloud["workspaces"],
  overrides: Partial<SlackAppCloud> = {},
): SlackAppCloud {
  const unused = () => Effect.die(new Error("not asked in this test"));
  return {
    connect: unused,
    disconnect: unused,
    workspaces: typeof held === "function" ? held : () => Effect.succeed(held),
    installUrl: unused,
    accountLinkUrl: unused,
    ...overrides,
  };
}
