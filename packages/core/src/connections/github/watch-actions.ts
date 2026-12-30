// Subscribing to GitHub's events, as core actions, for apps installed from outside Rome.
// Agents are not shown them (apps/actions/older-actions.ts). The Connector app's
// `connector_github_subscribe` and `connector_github_unsubscribe` forward here.

import { z } from "zod";
import type { ActionRegistry, ActionResult } from "../../apps/actions/types.js";
import type { GithubTarget } from "./events.js";
import type { GithubSubscriptions } from "./subscriptions.js";

export const GITHUB_SUBSCRIBE_ACTION = "core:github_subscribe";
export const GITHUB_UNSUBSCRIBE_ACTION = "core:github_unsubscribe";

const target = {
  repo: z
    .string()
    .trim()
    .regex(/^[^/\s]+\/[^/\s]+$/, "repo must be 'owner/name'")
    .optional(),
  org: z.string().trim().min(1).optional(),
  account: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("The GitHub account, by its login. Needed once several are connected.")
    .meta({ "x-account-of": { service: "github" } }),
};
const oneTarget = [
  (value: { repo?: string; org?: string }) => Boolean(value.repo) !== Boolean(value.org),
  { message: "Pass exactly one of `repo` or `org`." },
] as const;
const subscribeSchema = z
  .object({ ...target, events: z.array(z.string().trim().min(1)).min(1) })
  .refine(...oneTarget);
const unsubscribeSchema = z.object(target).refine(...oneTarget);

const targetOf = ({ repo, org }: { repo?: string; org?: string }): GithubTarget =>
  repo ? { repo } : { org: org as string };

/** Registers both actions. In a worker, `run` hands each call to main, which alone holds the GitHub connection. */
export function registerGithubWatchActions(
  actions: Pick<ActionRegistry, "register">,
  run:
    | Pick<GithubSubscriptions, "subscribe" | "unsubscribe">
    | ((name: string, args: Record<string, unknown>) => Promise<ActionResult>),
): void {
  const register = <Schema extends z.ZodType>(
    name: string,
    description: string,
    schema: Schema,
    execute: (
      github: Pick<GithubSubscriptions, "subscribe" | "unsubscribe">,
      input: z.infer<Schema>,
    ) => Promise<ActionResult>,
  ) =>
    actions.register({
      config: {
        name,
        type: "system",
        description,
        complexity: "simple",
        speed: "moderate",
        reliability: "medium",
        sideEffects: "write",
      },
      inputSchema: z.toJSONSchema(schema),
      async execute(args) {
        if (typeof run === "function") return run(name, args as Record<string, unknown>);
        const parsed = schema.safeParse(args);
        return parsed.success
          ? execute(run, parsed.data)
          : { status: "error", error: parsed.error.issues[0].message };
      },
    });

  register(
    GITHUB_SUBSCRIBE_ACTION,
    "Have a GitHub repository's or organization's events, such as push, pull_request and issues, reach Rome's event bus. Pass exactly one of repo ('owner/name') and org, and the events, or ['*'] for all. Answers with topics, one provider:event:github.<event> for each event, which a routine binds to. With ['*'] topics is null: bind to the one event you need, such as provider:event:github.push. Rome makes a webhook there. On GitHub by repository the events of a repo come through Rome's GitHub App instead, with no webhook and no admin access, but only where the app is installed: github_app_not_installed names the page where the guardian installs it.",
    subscribeSchema,
    (github, input) => github.subscribe(targetOf(input), input.events, input.account),
  );
  register(
    GITHUB_UNSUBSCRIBE_ACTION,
    "End what core:github_subscribe subscribed to of a GitHub repository or organization, named by the same repo or org. What others in Rome subscribed to goes on.",
    unsubscribeSchema,
    (github, input) => github.unsubscribe(targetOf(input), input.account),
  );
}
