import { dirname } from "node:path";
import {
  createAppLogger,
  type Action,
  type ActionConfig,
  type ActionResult,
  type AppActionRuntimeDeps,
} from "@rome-os/app-runtime";
import { type CheckoutDeps, checkoutOptions, removeCheckout } from "../../lib/checkouts.js";
import { userSkillsCarrierDir } from "../../lib/user-skills-carrier.js";

const log = createAppLogger("dream");

export function createAction(
  config: ActionConfig,
  deps: AppActionRuntimeDeps<CheckoutDeps>,
): Action {
  const options = checkoutOptions(deps, dirname(userSkillsCarrierDir()));
  return {
    config,
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Absolute path of the clone or worktree, as dream:list_checkouts reports it.",
        },
      },
      required: ["path"],
    },
    // A refusal is an answer, not a failure: it reports "ok" with the reasons
    // so the action log does not count kept checkouts as errors.
    async execute(args): Promise<ActionResult> {
      if (typeof args.path !== "string") return { status: "error", error: "path is required" };
      const result = await removeCheckout(args.path, options);
      if (!result.removed)
        return { status: "ok", data: { removed: false, keptBecause: result.reasons } };
      log.info("checkout removed", { path: args.path, freedBytes: result.freedBytes });
      return {
        status: "ok",
        data: {
          removed: true,
          freedMB:
            result.freedBytes === null ? null : Math.round(result.freedBytes / (1024 * 1024)),
        },
      };
    },
  };
}
