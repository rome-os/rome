import { Deferred, Effect } from "effect";
import { callerOf } from "../built-in-tool.js";
import { followNothing, type ServiceAdapter } from "../service-adapter.js";
import type { Workspace } from "./api.js";
import { call } from "./call.js";
import { write } from "./write.js";

const tools = [call, write];

/** A workspace's token stays in Core, so nothing gets around the approval that
 *  trashing, comments and lossy column changes need. */
export const notion = (
  access: Pick<ServiceAdapter, "requestAccess" | "renewAccess">,
): ServiceAdapter => ({
  ...access,
  // The renewed token comes without the id Rome knows the account by.
  renewAccess: (address, credential) =>
    Effect.map(access.renewAccess(address, credential), (renewed) => {
      const { lasting } = credential.material;
      return lasting ? { ...renewed, material: { ...renewed.material, lasting } } : renewed;
    }),
  tools: () => tools,
  events: () => [],
  createClient: (address, credential) => {
    const workspace: Workspace = {
      address,
      token: credential.material.accessToken?.trim() ?? "",
      closed: Deferred.makeUnsafe(),
    };
    return {
      callTool: callerOf(tools, workspace),
      followEvents: followNothing,
      close: Effect.asVoid(Deferred.succeed(workspace.closed, undefined)),
    };
  },
});
