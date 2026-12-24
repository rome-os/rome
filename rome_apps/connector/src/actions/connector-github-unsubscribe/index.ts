import {
  defineAction,
  z,
  type Action,
  type ActionConfig,
  type AppActionRuntimeDeps,
} from "@rome-os/app-runtime";

/** Core holds the subscription (see connector-github-subscribe). */
export const GITHUB_UNSUBSCRIBE_ACTION = "core:github_unsubscribe";

const inputSchema = z
  .object({
    repo: z
      .string()
      .trim()
      .regex(/^[^/\s]+\/[^/\s]+$/, "repo must be 'owner/name'")
      .optional()
      .describe("Repository to unsubscribe, as 'owner/name' (e.g. 'acme/widgets')"),
    org: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("Organization to unsubscribe (org-wide hook). Pass either repo OR org."),
    account: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("The GitHub account, by its login. Needed once several are connected.")
      .meta({ "x-account-of": { service: "github" } }),
  })
  .refine((v) => Boolean(v.repo) !== Boolean(v.org), {
    message: "Pass exactly one of `repo` or `org`.",
  });

export function createAction(config: ActionConfig, deps: AppActionRuntimeDeps): Action {
  return defineAction({
    config,
    schema: inputSchema,
    execute: async (input) => deps.appContext.runAction(GITHUB_UNSUBSCRIBE_ACTION, input),
  });
}
