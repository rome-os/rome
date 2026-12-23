// What can happen on GitHub, and how a delivery tells of it.
// Contract: docs/architecture/github-watch.md.

import { createHmac, timingSafeEqual } from "node:crypto";
import { headerOf, type MailboxDelivery } from "../mailbox.js";
import type { EventSource, Progress, ServiceEventType } from "../service-adapter.js";

/** The header each of GitHub's deliveries names its event in. */
export const GITHUB_EVENT_HEADER = "x-github-event";

/** Subscribes to every event, also those GitHub adds later. */
export const EVERY_EVENT = "*";

/** The events of GitHub's webhooks on a repository or an organization, the most used
 *  first: https://docs.github.com/webhooks/webhook-events-and-payloads */
const EVENT_NAMES = [
  "push",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "issues",
  "issue_comment",
  "workflow_run",
  "workflow_job",
  "check_suite",
  "check_run",
  "status",
  "release",
  "create",
  "delete",
  "deployment_status",
  "branch_protection_configuration",
  "branch_protection_rule",
  "code_scanning_alert",
  "commit_comment",
  "custom_property",
  "custom_property_values",
  "dependabot_alert",
  "deploy_key",
  "deployment",
  "deployment_protection_rule",
  "deployment_review",
  "discussion",
  "discussion_comment",
  "fork",
  "gollum",
  "issue_dependencies",
  "issue_relates_to",
  "label",
  "member",
  "membership",
  "merge_group",
  "meta",
  "milestone",
  "org_block",
  "organization",
  "package",
  "page_build",
  "personal_access_token_request",
  "project",
  "project_card",
  "project_column",
  "projects_v2",
  "projects_v2_item",
  "projects_v2_status_update",
  "public",
  "pull_request_review_thread",
  "registry_package",
  "repository",
  "repository_advisory",
  "repository_dispatch",
  "repository_import",
  "repository_ruleset",
  "repository_vulnerability_alert",
  "secret_scanning_alert",
  "secret_scanning_alert_location",
  "secret_scanning_scan",
  "security_and_analysis",
  "sponsorship",
  "star",
  "sub_issues",
  "team",
  "team_add",
  "watch",
  "workflow_dispatch",
];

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
  ...EVENT_NAMES.map((name) => ({
    name,
    description: `GitHub's \`${name}\` webhook event, on a repository or an organization. Its data is the webhook's payload.`,
    inputSchema: TARGET_SCHEMA,
  })),
  {
    name: EVERY_EVENT,
    description:
      "Every event of a repository or an organization. Each is published under its own name.",
    inputSchema: TARGET_SCHEMA,
  },
];

/** A repository as `owner/name`, or an organization's login. */
export type GithubTarget = { repo: string } | { org: string };

/** Where a source's events come from. Its `args` fit the events' schema. */
export const targetOf = ({ args }: EventSource) => args as GithubTarget;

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
