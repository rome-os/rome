import { Deferred, Effect } from "effect";
import { callerOf } from "../built-in-tool.js";
import type { Service } from "../service.js";
import type { Workspace } from "./api.js";
import { call } from "./call.js";
import { write } from "./write.js";

const tools = [call, write];

/** A workspace's token stays in Core, so nothing gets around the approval that
 *  trashing, comments and lossy column changes need. */
export const notion = (signIn: Pick<Service, "connect" | "renew">): Service => ({
  ...signIn,
  tools: () => tools,
  events: [],
  open: ({ address, credential }) => {
    const workspace: Workspace = {
      address,
      token: credential.material.accessToken?.trim() ?? "",
      closed: Deferred.makeUnsafe(),
    };
    return {
      callTool: callerOf(tools, workspace),
      close: Effect.asVoid(Deferred.succeed(workspace.closed, undefined)),
    };
  },
});
