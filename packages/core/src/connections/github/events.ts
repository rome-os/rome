// What can happen on GitHub, and how a delivery tells of it.
// Contract: docs/architecture/github-watch.md.

import { createHmac, timingSafeEqual } from "node:crypto";
import { headerOf, type MailboxDelivery } from "../mailbox.js";
import type { EventSource, Progress, ServiceEventType } from "../service-adapter.js";

/** The header each of GitHub's deliveries names its event in. */
export const GITHUB_EVENT_HEADER = "x-github-event";

/** Subscribes to every event, also those GitHub adds later. */
export const EVERY_EVENT = "*";

/** When each event of GitHub's webhooks on a repository or an organization happens, the
 *  most used first: https://docs.github.com/webhooks/webhook-events-and-payloads
 *  A person's own words for it, such as PR and CI, are what a search finds it by. Name
 *  GitHub only within a product's name: in every text, it would make the search
 *  `github|merged` rank them all alike. */
const EVENTS = {
  push: "Commits were pushed to a branch, or a branch or tag was pushed or deleted.",
  pull_request:
    "A pull request (PR) was opened, closed, merged, reopened, edited, labeled or assigned, got new commits, or got a review request.",
  pull_request_review:
    "A pull request (PR) review was submitted: approved, changes requested or commented. Also when one is edited or dismissed.",
  pull_request_review_comment:
    "Someone commented on a line of a pull request's (PR) diff, or edited or deleted such a comment.",
  issues:
    "An issue was opened, closed, reopened, edited, labeled, assigned or added to a milestone.",
  issue_comment:
    "Someone commented on an issue, or in the conversation of a pull request (PR), or edited or deleted such a comment.",
  workflow_run:
    "A GitHub Actions workflow run (CI, build) was requested, started or completed, with its result, such as success or failure.",
  workflow_job: "One job of a GitHub Actions workflow run (CI) was queued, started or completed.",
  check_suite: "All the checks (CI) of a commit completed, with their result.",
  check_run: "One check (CI) of a commit was created or completed, with its result.",
  status:
    "The commit status that an outside CI reports changed: pending, success, failure or error.",
  release: "A release was published, created, edited, unpublished or deleted.",
  create: "A branch or a tag was created.",
  delete: "A branch or a tag was deleted.",
  deployment_status:
    "A deployment (deploy) got a new status, such as success or failure of a deploy to production.",
  branch_protection_configuration: "All branch protections of a repository were turned on or off.",
  branch_protection_rule: "A branch protection rule was created, edited or deleted.",
  code_scanning_alert:
    "A code scanning security alert was created, fixed, closed or reopened, or appeared in another branch.",
  commit_comment: "Someone commented on a commit.",
  custom_property: "An organization's custom property was defined, changed or deleted.",
  custom_property_values: "The custom property values of a repository changed.",
  dependabot_alert:
    "A Dependabot security alert on a vulnerable dependency was created, fixed, dismissed or reopened.",
  deploy_key: "A deploy key was added to a repository or removed.",
  deployment: "A deployment (deploy) was created.",
  deployment_protection_rule:
    "A deployment (deploy) waits for a protection rule to let it through.",
  deployment_review: "A deployment (deploy) waits for approval, or was approved or rejected.",
  discussion: "A discussion was created, answered, closed, reopened, labeled or edited.",
  discussion_comment: "Someone commented on a discussion, or edited or deleted such a comment.",
  fork: "Someone forked a repository.",
  gollum: "A wiki page was created or updated.",
  issue_dependencies:
    "An issue was marked as blocked by, or blocking, another issue, or the mark was removed.",
  issue_relates_to: "An issue was linked to a related issue, or the link was removed.",
  label: "A repository's label itself was created, edited, archived or deleted.",
  member: "A collaborator was added to a repository, removed, or given other permissions.",
  membership: "Someone was added to an organization's team, or removed.",
  merge_group:
    "The merge queue asked for checks on a group of pull requests (PRs), or removed the group.",
  meta: "The webhook itself was deleted.",
  milestone: "A milestone was created, closed, opened, edited or deleted.",
  org_block: "An organization blocked or unblocked a user.",
  organization:
    "An organization was renamed or deleted, or a member was invited, added or removed.",
  package: "A package was published or updated in GitHub Packages.",
  page_build: "A GitHub Pages site was built, whether it worked or not.",
  personal_access_token_request:
    "Someone asked an organization to approve a personal access token, or the request was approved, denied or cancelled.",
  project: "A classic project board was created, closed, reopened, edited or deleted.",
  project_card: "A card on a classic project board was created, moved, edited or deleted.",
  project_column: "A column of a classic project board was created, moved, edited or deleted.",
  projects_v2: "An organization's project was created, closed, reopened, edited or deleted.",
  projects_v2_item:
    "An item in an organization's project was added, edited, moved or archived, such as when its status field changes.",
  projects_v2_status_update:
    "A status update on an organization's project was posted, edited or deleted.",
  public: "A private repository was made public.",
  pull_request_review_thread:
    "A review comment thread of a pull request (PR) was resolved or unresolved.",
  registry_package:
    "A package was published or updated in GitHub Packages. The package event tells the same and is newer.",
  repository:
    "A repository was created, deleted, archived, renamed, transferred, or made public or private.",
  repository_advisory: "A security advisory of a repository was reported or published.",
  repository_dispatch: "A custom event that someone sent through the API.",
  repository_import: "The import of a repository succeeded, failed or was cancelled.",
  repository_ruleset: "A repository's ruleset was created, edited or deleted.",
  repository_vulnerability_alert:
    "A vulnerability alert on a dependency. It is being replaced by dependabot_alert.",
  secret_scanning_alert:
    "A leaked secret, such as a key or token, was found in a repository, or its alert was resolved or reopened.",
  secret_scanning_alert_location: "A known leaked secret was found in one more place.",
  secret_scanning_scan: "A secret scan of a repository completed.",
  security_and_analysis:
    "A repository's security features, such as secret scanning, were turned on or off.",
  sponsorship: "Someone started, changed or cancelled a sponsorship.",
  star: "Someone starred a repository, or took the star back.",
  sub_issues: "A sub-issue or a parent issue was added to an issue or removed.",
  team: "An organization's team was created, edited or deleted, or its access to a repository changed.",
  team_add: "A team was given access to a repository.",
  watch: "Someone starred a repository, despite the name. The star event tells the same.",
  workflow_dispatch: "Someone started a GitHub Actions workflow by hand.",
};

const TARGET_SCHEMA = {
  type: "object",
  properties: {
    repo: {
      type: "string",
      pattern: "^[^/\\s]+/[^/\\s]+$",
      description: "A repository, as owner/name.",
    },
    org: { type: "string", pattern: "^[^/\\s]+$", description: "An organization's login." },
  },
  additionalProperties: false,
  oneOf: [{ required: ["repo"] }, { required: ["org"] }],
};

export const GITHUB_EVENTS: readonly ServiceEventType[] = [
  ...Object.entries(EVENTS).map(([name, happens]) => ({
    name,
    description: `${happens} Its data is the webhook's body.`,
    inputSchema: TARGET_SCHEMA,
    isOf: isOfTarget,
  })),
  {
    name: EVERY_EVENT,
    description:
      "Every event of a repository or an organization. Each is published under its own name.",
    inputSchema: TARGET_SCHEMA,
    isOf: isOfTarget,
  },
];

/** A repository as `owner/name`, or an organization's login. */
export type GithubTarget = { repo: string } | { org: string };

/** Where a source's events come from. Its `args` fit the events' schema. */
export const targetOf = ({ args }: Pick<EventSource, "args">) => args as GithubTarget;

/** As whoever asked spells it. */
export const nameOf = (target: GithubTarget) => ("repo" in target ? target.repo : target.org);

/** One text for each target. GitHub takes a name in any case. */
export const keyOf = (target: GithubTarget): string =>
  ("repo" in target ? `repo:${target.repo}` : `org:${target.org}`).toLowerCase();

/** The target {@link keyOf} was asked of, in lower case. */
export const targetOfKey = (key: string): GithubTarget => {
  const name = key.slice(key.indexOf(":") + 1);
  return key.startsWith("repo:") ? { repo: name } : { org: name };
};

/** Whether a delivery with this body is about the target that `args` names. */
export function isOfTarget(
  { repository, organization }: Readonly<Record<string, unknown>>,
  args: EventSource["args"],
): boolean {
  const { full_name } = (repository ?? {}) as { full_name?: unknown };
  const { login } = (organization ?? {}) as { login?: unknown };
  const target = targetOf({ args });
  if ("repo" in target)
    return typeof full_name === "string" && keyOf(target) === keyOf({ repo: full_name });
  return typeof login === "string" && keyOf(target) === keyOf({ org: login });
}

/** The event a delivery tells of. `"ping"` for GitHub's test of a new webhook, and null
 *  when it was not signed with `secret` or names no event. */
export function readDelivery(
  { headers, body }: MailboxDelivery,
  secret: string,
): Progress["events"][number] | "ping" | null {
  const bytes = body ?? new Uint8Array(0);
  const given = /^sha256=([0-9a-f]{64})$/.exec(headerOf(headers, "x-hub-signature-256") ?? "")?.[1];
  const expected = createHmac("sha256", secret).update(bytes).digest();
  if (!given || !timingSafeEqual(expected, Buffer.from(given, "hex"))) return null;
  const name = headerOf(headers, GITHUB_EVENT_HEADER)?.toLowerCase();
  if (name === "ping") return "ping";
  const id = headerOf(headers, "x-github-delivery");
  if (!name || !id) return null;
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    data = null;
  }
  const isObject = typeof data === "object" && data !== null && !Array.isArray(data);
  return { name, id, data: isObject ? (data as Record<string, unknown>) : {} };
}
