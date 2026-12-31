import { Deferred, Effect } from "effect";
import { callerOf } from "../built-in-tool.js";
import { followNothing, type Service } from "../service-adapter.js";
import type { Workspace } from "./api.js";
import { call } from "./call.js";
import { write } from "./write.js";

const tools = [call, write];

/** The renewed token comes without the id Rome knows the account by. */
export const keepingLasting =
  (renew: Service["renew"]): Service["renew"] =>
  (account) =>
    Effect.map(renew(account), (renewed) => {
      const { lasting } = account.credential.material;
      return lasting ? { ...renewed, material: { ...renewed.material, lasting } } : renewed;
    });

/** A workspace's token stays in Core, so nothing gets around the approval that
 *  trashing, comments and lossy column changes need. */
export const notion = (): Pick<Service, "tools" | "open"> => ({
  tools,
  open: ({ credential }) => {
    const workspace: Workspace = {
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
