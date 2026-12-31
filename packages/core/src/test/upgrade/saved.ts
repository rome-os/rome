// The connections that Rome held at commit 6e204c2, before its connection contract
// was rebuilt (#4387), and how a Rome that starts over them answers.
//
// saved.json: the rows that version saved, once two accounts of every service had
// signed in through its setups (test/account-cases.ts). Then some rows were made what
// older versions had saved, and what an account can become:
// - agents: a profile with no agent id.
// - notion-first: no workspace and no person, only the integration's id.
// - slack_app-first: Slack's own token, from before Rome Cloud kept it.
// - line-second, github-second and whatsapp-second: a sign-in that broke.
// - docs-first and docs-second: a service added by its address, which holds a key.
// - routines: under a service's old tool names, one of them paused, under today's with an
//   account, and one that hears mail by the older name of its event.
//
// answered.json: what that version answered. It never changes. A difference that is
// agreed on goes to DIFFERENCES in connections/upgrade.test.ts. It also holds words
// that no row decides, such as what a service says of itself, so it goes once #4387
// is done.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { accountLinkOf } from "../../chats/connected-accounts/account-links.js";
import { RomeAddedServices } from "../../connections/added-services.js";
import { eventMeant } from "../../connections/connection-layer/event-meant.js";
import { remoteMcp } from "../../connections/mcp/adapter.js";
import { DrizzleConnectionsRepository } from "../../connections/repository-db.js";
import type { DrizzleDb } from "../../db/index.js";
import { ChannelRecordsRepository } from "../../db/repositories/channel-records.js";
import { RoutinesRepository } from "../../db/repositories/routines.js";
import * as schema from "../../db/schema.js";
import { nameStoredSources } from "../../routines/event-source.js";
import { loadConnections } from "../../wiring/boot.js";
import { ACCOUNT_CASES } from "../account-cases.js";
import { connectionsWorld } from "../connections-world.js";

const MIGRATIONS = fileURLToPath(new URL("../../../drizzle/system", import.meta.url));
const LAST_MIGRATION_THEN = "0207_follow_only_followed_mail";

type Rows = Record<string, Record<string, string | number | null>[]>;
export const readJson = (name: string) =>
  JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8"));

/** The kinds that version had. A later one has no saved rows and no answer. */
export const SAVED_CASES = ACCOUNT_CASES.filter(({ kind }) =>
  (readJson("./saved.json") as Rows).connections.some((row) => row.connection_kind === kind),
);

/** A database with the saved rows, brought to today's schema by the migrations
 *  since. */
export function savedDatabase(rows: Rows = readJson("./saved.json")): {
  db: DrizzleDb;
  close: () => void;
} {
  const sqlite = new Database(":memory:");
  const db = drizzle(sqlite, { schema }) as unknown as DrizzleDb;
  const upTo = (migrationsFolder: string) =>
    migrate(drizzle(sqlite, { schema }), {
      migrationsFolder,
      migrationsTable: "__drizzle_migrations_system",
    });

  const then = mkdtempSync(join(tmpdir(), "rome-migrations-"));
  cpSync(MIGRATIONS, then, {
    recursive: true,
    filter: (file) => !file.endsWith("_snapshot.json"),
  });
  const journalFile = join(then, "meta/_journal.json");
  const journal = JSON.parse(readFileSync(journalFile, "utf8"));
  const last = journal.entries.findIndex(
    (each: { tag: string }) => each.tag === LAST_MIGRATION_THEN,
  );
  journal.entries.length = last + 1;
  writeFileSync(journalFile, JSON.stringify(journal));
  upTo(then);
  rmSync(then, { recursive: true });

  for (const [table, saved] of Object.entries(rows))
    for (const row of saved) {
      const columns = Object.keys(row);
      sqlite
        .prepare(
          `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
        )
        .run(...Object.values(row));
    }
  upTo(MIGRATIONS);
  return { db, close: () => void sqlite.close() };
}

/** Rome started over `db`, with a stand-in for each platform. */
export async function started(db: DrizzleDb, cases = SAVED_CASES, adapterOf = remoteMcp) {
  const world = connectionsWorld(db, cases);
  const added = new RomeAddedServices({
    db,
    registry: world.registry,
    access: {
      adapterOf,
      signIn: () => {
        throw new Error("no service is added here");
      },
    },
  });
  added.registerAll();
  const routines = new RoutinesRepository(db);
  await loadConnections(new DrizzleConnectionsRepository(db), world.registry, world.held, routines);
  await nameStoredSources(routines, (asked) => eventMeant(world.held, asked));
  return world;
}

/** What the person, the agents and the routines get of the connections. */
export async function answers(db: DrizzleDb) {
  const world = await started(db);
  const { kinds, connections } = await world.list();
  const held = world.held.all();
  const reached = (service: unknown, account: unknown) =>
    held.find((each) => each.service === service && each.account === account)?.connectionId ?? null;
  const routines = await db.select().from(schema.routines);
  return {
    kinds,
    connections: Object.fromEntries(
      connections.map((each) => [each.id ?? each.connectionKind, each]),
    ),
    header: await world.header(new ChannelRecordsRepository(db, accountLinkOf(world.registry))),
    /** By connection, the account as a call names it, what it granted, and its tools. */
    accounts: Object.fromEntries(
      held.map(({ connectionId, service, account, scopes, tools }) => [
        connectionId,
        { service, account, scopes, tools: tools.map(({ name }) => name) },
      ]),
    ),
    /** What each routine calls, and the connection its account and its trigger's reach. */
    routines: Object.fromEntries(
      routines.map(({ id, name, enabled, actionName, account, args, trigger }) => {
        const { service, account: heard } = trigger as Record<string, unknown>;
        return [
          id,
          {
            name,
            enabled,
            actionName,
            account,
            args,
            trigger,
            reaches: reached(actionName.split(":")[0], account),
            listensTo: reached(service, heard),
          },
        ];
      }),
    ),
  };
}
