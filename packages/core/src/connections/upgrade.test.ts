// A Rome that starts over the connections an older version saved still holds and knows
// each of them. What was saved: test/upgrade/saved.ts.

import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import { setInstanceTokenInMemory } from "../instance/instance-identity.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import { remoteMcp } from "./mcp/adapter.js";
import { answers, readJson, SAVED_CASES, savedDatabase, started } from "../test/upgrade/saved.js";

let saved: ReturnType<typeof savedDatabase>;
beforeEach(() => {
  rs.stubEnv("PANTHEON_BASE_ORIGIN", "https://cloud.example.test");
  // The agents read this path in the header.
  rs.stubEnv("ROME_GITHUB_TOKEN_FILE", "/run/rome/github-oauth-token");
  setInstanceTokenInMemory("romeinst_test");
  saved = savedDatabase();
});
afterEach(() => {
  saved.close();
  setInstanceTokenInMemory(null);
  rs.unstubAllEnvs();
});

it("holds the access it held before", async () => {
  const { registry } = await started(saved.db);
  const kept = new DrizzleConnectionsRepository(saved.db);
  const now: Record<string, unknown> = {};
  for (const { id } of registry.all()) now[id] = (await kept.get(id))?.grant.credential?.material;
  const before = readJson("./saved.json").connection_grants.map(
    ({ custody, credential }: { custody: string; credential: string }) => [
      custody,
      JSON.parse(credential).material,
    ],
  );
  const held = Object.fromEntries(before);
  // Where the record alone said it, an older version still reads it there.
  held["notion-second"].record.lasting = "workspace-second:user-second";
  expect(now).toEqual(held);
});

it("asks an added service at each account's address with its key", async () => {
  const asked: Record<string, unknown> = {};
  // The added services alone, so that no chat app's client starts.
  const { registry } = await started(saved.db, [], {
    ...remoteMcp,
    open(account) {
      const { connection, address, credential } = account;
      asked[connection] = { address, key: credential.material.accessToken };
      return remoteMcp.open(account);
    },
  });
  registry.startCapabilities();
  await rs.waitFor(() =>
    expect(asked).toEqual({
      "docs-first": { address: "https://mcp.example.com/docs?key=first", key: "first" },
      "docs-second": { address: "https://mcp.example.com/docs?key=second", key: "second" },
    }),
  );
  await registry.stopAll();
});

it("keeps each routine on the account it was for", async () => {
  const { routines } = await answers(saved.db);
  for (const [id, { reaches }] of Object.entries(routines))
    if (id.startsWith("runs-on-")) expect(reaches, id).toBe(id.slice("runs-on-".length));
  // These were saved under a service's old tool names, and the last hears mail by the
  // older name of its event.
  expect(routines).toMatchObject({
    "old-shopify": { actionName: "shopify:call", reaches: "shopify-second" },
    "old-notion-write": { actionName: "notion:write", reaches: "notion-first" },
    "old-gmail": { actionName: "gmail:send", reaches: "google-second" },
    "old-outlook": { actionName: "outlook:read", reaches: "microsoft-second" },
    "hears-mail": { listensTo: "google-second" },
  });
});

it("answers the same at the next start", async () => {
  const first = await answers(saved.db);
  expect(await answers(saved.db)).toEqual(first);
});

it.each(
  SAVED_CASES.map((each) => ({ kind: each.kind, each })),
)("knows each account of $kind again when the person signs in to it", async ({ kind, each }) => {
  const { registry, signIn } = await started(saved.db);
  const ids = () => registry.find(kind).map(({ id }) => id);
  const before = ids();
  expect(before).toHaveLength(each.one ? 1 : 2);
  for (const [index, who] of (["first", "second"] as const).slice(0, before.length).entries()) {
    const fixing = each.one || each.fixOnly ? before[index] : undefined;
    const ended = await signIn(each, who, fixing);
    expect(ended).toMatchObject({ status: "done", grant: { connectionId: `${kind}-${who}` } });
  }
  expect(ids()).toEqual(before);
});
