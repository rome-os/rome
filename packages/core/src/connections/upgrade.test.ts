// People notice nothing of the rebuild of the connection contract (#4387): a Rome
// that starts over the connections of before answers as the version of before did.
// What was saved and what was answered: test/upgrade/saved.ts.

import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import { setInstanceTokenInMemory } from "../instance/instance-identity.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import { remoteMcp } from "./mcp/adapter.js";
import { answers, readJson, SAVED_CASES, savedDatabase, started } from "../test/upgrade/saved.js";

type Answered = Awaited<ReturnType<typeof answers>>;

/** What people were told will change, or what this test cannot see. Each makes the
 *  older answers what they are now, and fails once it has nothing to change. */
const DIFFERENCES: readonly { says: string; from(answered: Answered): void }[] = [
  {
    // Agreed for an account whose sign-in is broken. Of a working one its client
    // answers, and none runs here: kinds/line/service.test.ts.
    says: "LINE's settings to check and its chat link do not show while its sign-in is broken",
    from({ kinds, connections }) {
      const line = kinds.find(({ kind }) => kind === "line")!;
      for (const shown of [
        connections["line-first"],
        connections["line-second"],
        ...line.accounts,
      ]) {
        delete shown.settingsToCheck;
        delete shown.chatLink;
      }
    },
  },
  {
    says: "agents read what every service does, also an added one and the older Discord bot",
    from(answered) {
      const now: Record<string, string> = {
        "- discord ":
          "The guardian's own Discord bot. Reads channels and sends messages as that bot, only in the servers and direct messages it is in.",
        "- mcp.example.com_docs01 ":
          "A service the guardian added. Tools across its accounts: search_first, search_second.",
      };
      answered.header = answered.header.map((line) => {
        const service = Object.keys(now).find((start) => line.startsWith(start));
        return service ? `${line} · ${now[service]}` : line;
      });
    },
  },
  {
    // It has no tools, so the accounts an agent lists no longer say it can act.
    says: "the older Discord bot has nothing for agents to call",
    from({ connections }) {
      for (const id of ["discord-first", "discord-second"])
        connections[id].capabilities.act = { state: "unsupported" };
    },
  },
  {
    // Clients read the key from the answer, and send it back to a route that takes any.
    says: "every service's one grant is under the same key",
    from({ connections }) {
      for (const each of Object.values(connections)) {
        for (const field of ["grants", "display"] as const)
          each[field] = { access: Object.values(each[field])[0] } as never;
        for (const capability of Object.values(each.capabilities))
          if (capability.state === "needs-auth") capability.missingGrants = ["access"];
      }
    },
  },
];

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

it("answers as before", async () => {
  const before: Answered = readJson("./answered.json");
  for (const { says, from } of DIFFERENCES) {
    const older = JSON.stringify(before);
    from(before);
    expect(JSON.stringify(before), says).not.toBe(older);
  }
  // An icon's version is of its picture.
  const plain = (answered: Answered) =>
    JSON.parse(JSON.stringify(answered).replaceAll(/\?v=[0-9a-f]+/g, ""));
  expect(plain(await answers(saved.db))).toEqual(plain(before));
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
