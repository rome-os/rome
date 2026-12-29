// What an agent finds when it looks for an event to wait for, over what Rome's services
// declare. A service that gets events adds its rows to WANTED.

import { describe, expect, it } from "@rstest/core";
import { RomeConnections } from "../connections/connection-layer/connections.js";
import { heldConnections } from "../connections/held-connections.js";
import { ConnectionRegistry } from "../connections/registry.js";
import type { ConnectionsRepository } from "../connections/repository.js";
import { NO_EVENTS } from "../test/no-events.js";
import {
  type BuiltinConnectionDeps,
  registerBuiltinConnections,
} from "../wiring/connection-kinds.js";
import { type CatalogEvent, searchEventCatalog } from "./event-search.js";

/** What someone waits for, a query an agent may write for it, and the right event. */
const WANTED = [
  ["a PR was merged", "pull.?request|merge", "github.pull_request"],
  ["a PR was merged", "pull_request", "github.pull_request"],
  ["a PR on GitHub", "github|pull_request", "github.pull_request"],
  ["a release on GitHub", "github|release", "github.release"],
  ["a merge on GitHub", "github|merged", "github.pull_request"],
  ["an approval on GitHub", "github|approv", "github.pull_request_review"],
  ["a review request on GitHub", "github|review.?request", "github.pull_request"],
  ["CI finished", "workflow|ci|check", "github.workflow_run"],
  ["CI failed", "workflow_run|check_suite", "github.workflow_run"],
  ["a build is done", "actions|build|workflow", "github.workflow_run"],
  ["a PR was approved", "review|approv", "github.pull_request_review"],
  ["a review was requested", "review.?request", "github.pull_request"],
  ["a comment on a PR", "comment", "github.issue_comment"],
  ["a push to main", "push", "github.push"],
  ["a new release", "release", "github.release"],
  ["an issue was closed", "issue", "github.issues"],
  ["an issue was labeled", "issue|label", "github.issues"],
  ["a deploy succeeded", "deploy", "github.deployment_status"],
  ["a Dependabot alert", "dependabot", "github.dependabot_alert"],
  ["a new tag", "tag", "github.create"],
  ["a leaked secret", "secret", "github.secret_scanning_alert"],
  ["a repository was starred", "star", "github.star"],
  ["new mail in Gmail", "gmail|mail", "gmail.new_message"],
  ["new mail in Outlook", "outlook", "outlook.new_message"],
  ["new mail", "email|mail|message", "gmail.new_message"],
] as const;

/** What the connection layer lists in a Rome that has just started, with nothing connected. */
const declared = () => {
  const registry = new ConnectionRegistry({ repository: {} as ConnectionsRepository });
  registerBuiltinConnections(registry, {
    listAgents: () => [],
    gatewayUrls: {},
    slackApp: { api: {}, cloud: {}, openMailbox: () => ({ stop() {}, attempts: 4 }) },
  } as unknown as BuiltinConnectionDeps);
  return new RomeConnections({
    held: heldConnections(registry),
    events: NO_EVENTS,
  } as ConstructorParameters<typeof RomeConnections>[0]).events();
};
const idOf = ({ service, name }: CatalogEvent) => `${service}.${name}`;
const found = (query: string, limit?: number) => searchEventCatalog(declared(), query, limit);

/** A stand-in service's event. */
const event = (service: string, name: string, description = "It happened."): CatalogEvent => ({
  service,
  name,
  description,
  inputSchema: { type: "object" },
});

describe("searching what the services declare", () => {
  it.each(WANTED)("finds %s with /%s/", (_intent, query, right) => {
    expect(found(query).map(idOf)).toContain(right);
  });

  it.each(["stripe|payment", "calendar"])("finds nothing with /%s/, which Rome lacks", (query) => {
    expect(found(query)).toEqual([]);
  });

  it("says whose event each one is, since a query may name a service Rome lacks", () => {
    const services = found("linear|issue").map(({ service }) => service);
    expect(new Set(services)).toEqual(new Set(["github"]));
  });

  it("keeps each description within 200 characters and each record within 600", () => {
    const events = declared().filter(({ name }) => name !== "*");
    expect(new Set(events.map(({ service }) => service))).toEqual(
      new Set(["github", "gmail", "outlook"]),
    );
    for (const each of events) {
      const [record] = searchEventCatalog([each], "");
      expect([idOf(each), each.description.length <= 200]).toEqual([idOf(each), true]);
      expect([idOf(each), JSON.stringify(record).length <= 600]).toEqual([idOf(each), true]);
    }
  });

  it("takes a query with ^ or $ on an event's name, with its service or without", () => {
    expect(found("^github\\.pull_request$").map(idOf)).toEqual(["github.pull_request"]);
    expect(found("^pull_request$").map(idOf)).toEqual(["github.pull_request"]);
    expect(found("^gmail\\.").map(idOf)).toEqual(["gmail.new_message"]);
  });

  it("leaves out the subscription to every event, which is no event", () => {
    expect(declared().some(({ name }) => name === "*")).toBe(true);
    expect(found("every event")).toEqual([]);
    expect(found("\\*")).toEqual([]);
  });
});

describe("the event catalog's answer", () => {
  it("is the same whoever is connected, in one shape", () => {
    const push = event("forge", "push");
    const connected = { ...push, accounts: ["yu", "li"] };
    expect(searchEventCatalog([connected], "push")).toEqual([push]);
    expect(searchEventCatalog([push], "push")).toEqual([push]);
  });

  it("holds an event as soon as a service declares it", () => {
    const before = [event("forge", "push")];
    expect(searchEventCatalog(before, "sprint")).toEqual([]);
    const sprint = event("forge", "sprint_ended");
    expect(searchEventCatalog([...before, sprint], "sprint")).toEqual([sprint]);
  });

  it("ranks a name above a description, a description above a service, and equals by name", () => {
    const events = [
      event("b", "other", "A deploy ended."),
      event("a", "other", "A deploy ended."),
      event("deploy", "x"),
      event("c", "deploy", "A deploy ended."),
      event("c", "unrelated"),
    ];
    expect(searchEventCatalog(events, "DEPLOY").map(idOf)).toEqual([
      "c.deploy",
      "a.other",
      "b.other",
      "deploy.x",
    ]);
  });

  it("holds 10 events, or as many as asked for up to 25", () => {
    const many = Array.from({ length: 40 }, (_, at) => event("forge", `e${at + 10}`));
    const count = (limit?: number) => searchEventCatalog(many, "", limit).length;
    expect([count(), count(3), count(100)]).toEqual([10, 3, 25]);
    expect(searchEventCatalog(many, "", 2).map(idOf)).toEqual(["forge.e10", "forge.e11"]);
  });
});
