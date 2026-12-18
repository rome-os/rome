import { randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { GithubAppWatch, GithubAppWatchStore } from "../../connections/github-app/actions.js";
import type { DrizzleDb } from "../index.js";
import { watchState } from "../schema.js";

const kind = "github_app";
const github = eq(watchState.kind, kind);
const keyOf = (repo: string) => repo.toLowerCase();
const byRepo = (repo: string) => and(github, eq(watchState.key, keyOf(repo)));

const hasAlias = (name: string) =>
  sql`EXISTS (SELECT 1 FROM json_each(${watchState.value}, '$.aliases') WHERE value=${name})`;

export class GithubAppWatches implements GithubAppWatchStore {
  constructor(private readonly db: DrizzleDb) {}

  keys(): string[] {
    return this.db
      .select({ key: watchState.key })
      .from(watchState)
      .where(github)
      .all()
      .map((row) => row.key);
  }

  get(repo: string): GithubAppWatch | undefined {
    return this.db.select({ value: watchState.value }).from(watchState).where(byRepo(repo)).get()
      ?.value as GithubAppWatch | undefined;
  }

  // Stops accept both current names and aliases. A reused current name wins.
  resolve(repo: string): { key: string; repo: string } | undefined {
    const name = keyOf(repo);
    const current = sql<string>`json_extract(${watchState.value}, '$.repo')`;
    return this.db
      .select({ key: watchState.key, repo: current })
      .from(watchState)
      .where(and(github, sql`(lower(${current})=${name} OR ${hasAlias(name)})`))
      .orderBy(sql`(lower(${current})=${name}) DESC`)
      .get();
  }

  put(watch: GithubAppWatch, key = keyOf(watch.repo), priorKey?: string): void {
    // Keep only one renewable row, including across a crash during a legacy upgrade.
    this.db.transaction((tx) => {
      // During a chain of renames another ID can still have its old name
      // until its own lookup runs. Only an explicit follow replaces that ID.
      const pinned = priorKey === key && /^\d+$/.test(key);
      const others = tx
        .select()
        .from(watchState)
        .where(github)
        .all()
        .filter((row) => row.key !== key);
      if (pinned && watch.aliases) {
        const current = new Set(others.map((row) => keyOf((row.value as GithubAppWatch).repo)));
        const { aliases, ...rest } = watch;
        const keep = aliases.filter((alias) => !current.has(alias));
        watch = keep.length ? { ...rest, aliases: keep } : rest;
      }
      // A repeated stop after name reuse must never fall back to the previous owner.
      // GitHub may redirect the requested name to another canonical name.
      const names = new Set([keyOf(watch.repo), ...(watch.aliases ?? [])]);
      for (const row of others) {
        const { aliases, ...other } = row.value as GithubAppWatch;
        const canonical = keyOf(other.repo);
        if (
          (!pinned || row.key.includes("/")) &&
          (canonical === keyOf(watch.repo) || canonical === priorKey)
        ) {
          tx.delete(watchState).where(byRepo(row.key)).run();
          continue;
        }
        const keep = aliases?.filter((alias) => !names.has(alias));
        if (keep?.length === aliases?.length) continue;
        tx.update(watchState)
          .set({ value: keep?.length ? { ...other, aliases: keep } : other })
          .where(byRepo(row.key))
          .run();
      }
      tx.insert(watchState)
        .values({ kind, key, value: watch })
        .onConflictDoUpdate({ target: [watchState.kind, watchState.key], set: { value: watch } })
        .run();
      if (priorKey && priorKey !== key) tx.delete(watchState).where(byRepo(priorKey)).run();
    });
  }

  remove(repo: string): void {
    this.db.delete(watchState).where(byRepo(repo)).run();
  }
}

const key = "github_app";
const secrets = "webhook_secret";
export class GithubAppSecret {
  constructor(private readonly db: DrizzleDb) {}
  read(): string | undefined {
    return this.db
      .select({ value: watchState.value })
      .from(watchState)
      .where(and(eq(watchState.kind, secrets), eq(watchState.key, key)))
      .get()?.value as string | undefined;
  }
  ensure(): string {
    const saved = this.read();
    if (saved) return saved;
    this.db
      .insert(watchState)
      .values({ kind: secrets, key, value: randomBytes(32).toString("hex") })
      .onConflictDoNothing()
      .run();
    return this.read()!;
  }
}
