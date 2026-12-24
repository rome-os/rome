import {
  defineAction,
  z,
  type Action,
  type ActionConfig,
  type AppActionRuntimeDeps,
} from "@rome-os/app-runtime";

/** Core subscribes with its GitHub connection and receives the events. */
export const GITHUB_SUBSCRIBE_ACTION = "core:github_subscribe";

const inputSchema = z
  .object({
    repo: z
      .string()
      .trim()
      .regex(/^[^/\s]+\/[^/\s]+$/, "repo must be 'owner/name'")
      .optional()
      .describe("Repository to subscribe to, as 'owner/name' (e.g. 'acme/widgets')"),
    org: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("Organization to subscribe to (org-wide hook). Pass either repo OR org."),
    account: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("The GitHub account, by its login. Needed once several are connected.")
      .meta({ "x-account-of": { service: "github" } }),
    events: z
      .array(z.string().trim().min(1))
      .min(1)
      .describe(
        "GitHub event names to deliver, e.g. ['push', 'pull_request', 'issues']. Use ['*'] for all events.",
      ),
  })
  .refine((v) => Boolean(v.repo) !== Boolean(v.org), {
    message: "Pass exactly one of `repo` or `org`.",
  });

export function createAction(config: ActionConfig, deps: AppActionRuntimeDeps): Action {
  return defineAction({
    config,
    schema: inputSchema,
    execute: async (input) => deps.appContext.runAction(GITHUB_SUBSCRIBE_ACTION, input),
  });
}
