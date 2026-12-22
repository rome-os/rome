import { expect, it } from "@rstest/core";
import { fakeGithub } from "./fake-github.js";
import { subscribeHook, unsubscribeHooks, type GithubHookUrls } from "./webhooks.js";

const MAILBOX = "https://relay.test/h/mailbox.signature";
const URLS: GithubHookUrls = {
  url: `${MAILBOX}/github`,
  former: [MAILBOX, `${MAILBOX}/apps/connector/github`],
  direct: "https://rome.test/api/app-api/connector/webhook",
};
const REPO = { repo: "acme/widgets" };
const hook = (url: string, events: string[], active = true) => ({
  active,
  events,
  config: { url },
});
const subscribe = (github: ReturnType<typeof fakeGithub>, events: string[]) =>
  subscribeHook(github.call, REPO, URLS, events, "secret-1");

it("makes one webhook, signed and at the connection's own URL", async () => {
  const github = fakeGithub([hook("https://ci.example/hook", ["push"])]);
  expect(await subscribe(github, ["push"])).toEqual({
    hookId: 2,
    events: ["push"],
    created: true,
    migrated: false,
    deletedDuplicates: 0,
  });
  expect(github.hooks).toHaveLength(2);
  expect(github.hooks[1]).toMatchObject({
    active: true,
    events: ["push"],
    config: { url: URLS.url, content_type: "json", secret: "secret-1", insecure_ssl: "0" },
  });
});

it("moves a webhook from each earlier URL in place, and keeps its events", async () => {
  for (const url of [...URLS.former, URLS.direct as string]) {
    const github = fakeGithub([hook(url, ["push"])]);
    expect(await subscribe(github, ["issues"])).toEqual({
      hookId: 1,
      events: ["push", "issues"],
      created: false,
      migrated: true,
      deletedDuplicates: 0,
    });
    expect(github.hooks).toMatchObject([
      { id: 1, events: ["push", "issues"], config: { url: URLS.url, secret: "secret-1" } },
    ]);
  }
});

it("makes one of several, which delivers what each active one did", async () => {
  const github = fakeGithub([
    hook(MAILBOX, ["push"]),
    hook("https://ci.example/hook", ["release"]),
    hook(URLS.url, ["issues"]),
    hook(URLS.direct as string, ["create"], false),
  ]);
  expect(await subscribe(github, ["status"])).toMatchObject({
    hookId: 3,
    events: ["issues", "push", "status"],
    migrated: true,
    deletedDuplicates: 2,
  });
  expect(github.hooks.map(({ id }) => id)).toEqual([2, 3]);
});

it("moves the webhook before it deletes another, so none is ever missing", async () => {
  const github = fakeGithub([hook(MAILBOX, ["push"]), hook(URLS.url, ["issues"])]);
  await subscribe(github, ["push"]);
  expect(github.calls.slice(1)).toEqual([
    "PATCH /repos/acme/widgets/hooks/2",
    "DELETE /repos/acme/widgets/hooks/1",
  ]);
});

it("subscribes to everything once either side asked for it", async () => {
  const github = fakeGithub([hook(URLS.url, ["push"])]);
  expect((await subscribe(github, ["*"])).events).toEqual(["*"]);
  expect((await subscribe(github, ["issues"])).events).toEqual(["*"]);
});

it("finds a webhook past the first page", async () => {
  const github = fakeGithub([
    ...Array.from({ length: 100 }, (_, index) => hook(`https://other.example/${index}`, ["push"])),
    hook(URLS.url, ["push"]),
  ]);
  expect(await subscribe(github, ["issues"])).toMatchObject({ hookId: 101, created: false });
});

it("replaces a webhook that was deleted meanwhile", async () => {
  const github = fakeGithub([hook(MAILBOX, ["push"])]);
  github.refuse = ({ method }) =>
    method === "PATCH" ? { status: 404, data: { message: "Not Found" } } : undefined;
  expect(await subscribe(github, ["issues"])).toMatchObject({
    hookId: 2,
    events: ["push", "issues"],
    created: true,
  });
});

it("deletes no webhook when GitHub refuses a change", async () => {
  const both = [hook(MAILBOX, ["push"]), hook(URLS.url, ["issues"])];
  for (const [status, hooks] of [
    [422, both],
    [422, both.slice(0, 1)],
    [403, both],
    [500, both.slice(0, 1)],
  ] as const) {
    const github = fakeGithub([...hooks]);
    github.refuse = ({ method }) =>
      method === "PATCH"
        ? { status, data: { message: "Refused", errors: [{ message: "Hook already exists" }] } }
        : undefined;
    // Code Review tells "it is there already" by GitHub's words in `errors`.
    await expect(subscribe(github, ["push"])).rejects.toThrow(/Refused: .*Hook already exists/);
    expect(github.hooks).toHaveLength(hooks.length);
  }
});

it("removes Rome's webhooks at any of its URLs, and no other", async () => {
  const github = fakeGithub([
    hook(URLS.url, ["push"]),
    hook("https://ci.example/hook", ["push"]),
    hook(MAILBOX, ["push"]),
    hook(`${MAILBOX}2`, ["push"]),
  ]);
  const ours = [URLS.url, ...URLS.former];
  expect(await unsubscribeHooks(github.call, { org: "acme" }, ours)).toBe(2);
  expect(github.hooks.map(({ id }) => id)).toEqual([2, 4]);
  expect(await unsubscribeHooks(github.call, { org: "acme" }, ours)).toBe(0);
});
