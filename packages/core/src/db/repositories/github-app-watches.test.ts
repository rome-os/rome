import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { expect, it } from "@rstest/core";
import { GithubAppWatches } from "./github-app-watches.js";

const migration = readFileSync(
  new URL("../../../drizzle/system/0178_watch_state.sql", import.meta.url),
  "utf8",
);
const first = {
  repo: "Acme/One",
  depositUrl: "https://relay.test/h/one",
  depositSecret: "a".repeat(64),
};
const second = {
  repo: "Acme/Two",
  depositUrl: "https://relay.test/h/two",
  depositSecret: "b".repeat(64),
};

function upgrade(
  value: unknown,
  check: (db: Database.Database, watches: GithubAppWatches) => void,
) {
  const db = new Database(":memory:");
  try {
    db.exec(
      "CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)",
    );
    const set = db.prepare("INSERT INTO settings VALUES (?, ?, 0)");
    set.run("other", "true");
    if (value !== undefined) set.run("githubAppWatches", JSON.stringify(value));
    db.transaction(() => db.exec(migration))();
    check(db, new GithubAppWatches(drizzle(db)));
  } finally {
    db.close();
  }
}

it("takes over each watch with its original spelling, endpoint and secret", () => {
  upgrade([first, second], (db, watches) => {
    expect(db.prepare("SELECT key FROM settings").all()).toEqual([{ key: "other" }]);
    expect(watches.get("acme/ONE")).toEqual(first);
    expect(watches.get("acme/two")).toEqual(second);
    db.exec("INSERT INTO watch_state VALUES ('other','acme/one','{}')");
    watches.put({ ...first, repo: "acme/one", depositSecret: second.depositSecret });
    expect(watches.keys().sort()).toEqual(["acme/one", "acme/two"]);
    expect(watches.get(first.repo)?.depositSecret).toBe(second.depositSecret);
    watches.remove("ACME/One");
    expect(watches.get(first.repo)).toBeUndefined();
    expect(watches.get(second.repo)).toEqual(second);
    expect(db.prepare("SELECT key FROM watch_state WHERE kind='other'").all()).toHaveLength(1);
  });
});

it("starts empty without any saved watches", () => {
  for (const value of [undefined, []])
    upgrade(value, (_db, watches) => expect(watches.keys()).toEqual([]));
});

it("recovers valid watches from a damaged list without deleting the original", () => {
  upgrade([null, first, "broken", { repo: "missing/secret" }], (db, watches) => {
    expect(watches.keys()).toEqual(["acme/one"]);
    expect(db.prepare("SELECT key FROM settings WHERE key='githubAppWatches'").get()).toBeDefined();
  });
});
