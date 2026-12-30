import { describe, expect, it } from "@rstest/core";
import type { HeldConnections } from "./connections.js";
import { eventMeant } from "./event-meant.js";

const target = {
  type: "object",
  properties: { repo: { type: "string" }, org: { type: "string" } },
  oneOf: [{ required: ["repo"] }, { required: ["org"] }],
  additionalProperties: false,
};
const none = { type: "object", additionalProperties: false };
const same = (one: unknown, other: unknown) =>
  typeof one === "string" && one.toLowerCase() === String(other).toLowerCase();

const held = {
  services: () => [
    {
      id: "github",
      events: ["*", "push"].map((name) => ({ name, inputSchema: target })),
      isOf: (
        data: Record<string, Record<string, unknown> | undefined>,
        { repo, org }: Record<string, unknown>,
      ) =>
        repo === undefined
          ? same(data.organization?.login, org)
          : same(data.repository?.full_name, repo),
    },
    { id: "gmail", events: [{ name: "new_message", inputSchema: none }] },
  ],
} as unknown as HeldConnections;

const PUSH = "provider:event:github.push";
const on = (field: string, equals: string) => ({ field, equals });
const repo = on("repository.full_name", "Acme/Web");
const main = on("ref", "refs/heads/main");

describe("the event a routine means", () => {
  it("is the source it names, published as its topic", () => {
    const args = { repo: "Acme/Web" };
    expect(eventMeant(held, { service: "github", event: "push", args, filter: [main] })).toEqual({
      eventName: PUSH,
      source: { service: "github", event: "push", args },
      filter: [main],
    });
  });

  it.each([
    ["an event its service does not have", { event: "pushed", args: { repo: "acme/web" } }],
    ["every event at once", { event: "*", args: { repo: "acme/web" } }],
    ["no place", { event: "push" }],
    ["args that the event does not take", { event: "push", args: { repository: "acme/web" } }],
    ["a service that Rome does not have", { service: "gitlab", event: "push" }],
  ])("is none when it names %s", (_what, asked) => {
    expect(eventMeant(held, { service: "github", ...asked })).toHaveProperty("error");
  });

  it.each([
    ["a repository", [repo, main], { repo: "Acme/Web" }, [main]],
    ["an organization", [main, on("organization.login", "Acme")], { org: "Acme" }, [main]],
    [
      "a repository of an organization",
      [on("organization.login", "Acme"), repo],
      { repo: "Acme/Web" },
      [on("organization.login", "Acme")],
    ],
  ])("is, in the older form, of %s its filter names", (_what, filter, args, rest) => {
    expect(eventMeant(held, { eventName: PUSH, filter })).toEqual({
      eventName: PUSH,
      source: { service: "github", event: "push", args },
      filter: rest,
    });
  });

  it("cannot be in two places, by its args and its filter", () => {
    const source = { service: "github", event: "push" };
    expect(
      eventMeant(held, { ...source, args: { repo: "Acme/Api" }, filter: [repo, main] }),
    ).toEqual({ error: expect.stringContaining('repository.full_name "Acme/Web"') });
    // One repository of an organization.
    expect(eventMeant(held, { ...source, args: { org: "Acme" }, filter: [repo] })).toMatchObject({
      source: { args: { org: "Acme" } },
      filter: [repo],
    });
  });

  it("is new mail by its name alone, as a mailbox is no argument", () => {
    const eventName = "provider:event:gmail.new_message";
    expect(eventMeant(held, { eventName })).toEqual({
      eventName,
      source: { service: "gmail", event: "new_message", args: {} },
      filter: [],
    });
  });

  it("has no source when the filter does not say where", () => {
    for (const filter of [[], [main], [on("repository.owner", "Acme")]])
      expect(eventMeant(held, { eventName: PUSH, filter })).toEqual({
        eventName: PUSH,
        lacks: expect.stringContaining("repo or org"),
      });
  });

  it("is known by its name when it is no service's of the catalog, * included", () => {
    for (const eventName of [
      "provider:event:github.*",
      "provider:event:slack.slack_receive_message",
      "app:done",
    ])
      expect(eventMeant(held, { eventName, filter: [repo] })).toEqual({ eventName });
  });

  it("is asked for when it is named by half, twice over, or not at all", () => {
    for (const asked of [
      {},
      { service: "github" },
      { event: "push" },
      { eventName: PUSH, args: {} },
      { service: "github", event: "push", eventName: "app:done" },
    ])
      expect(eventMeant(held, asked)).toEqual({ error: expect.any(String) });
  });
});
