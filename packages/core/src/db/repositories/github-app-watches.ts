import { randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { GithubAppWatch, GithubAppWatchStore } from "../../connections/github-app/actions.js";
import type { DrizzleDb } from "../index.js";
import { watchState } from "../schema.js";

const kind = "github_app";
const github = eq(watchState.kind, kind);
const keyOf = (repo: string) => repo.toLowerCase();
const byRepo = (repo: string) => and(github, eq(watchState.key, keyOf(repo)));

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

  // Only explicit follow/stop requests need an alias lookup. Renewal uses the primary key.
  resolve(repo: string): GithubAppWatch | undefined {
    return (
      // A current gateway name takes priority over a reused historical name.
      (this.db
        .select({ value: watchState.value })
        .from(watchState)
        .where(
          and(
            github,
            sql`lower(json_extract(${watchState.value}, '$.gatewayRepo')) = ${keyOf(repo)}`,
          ),
        )
        .get()?.value as GithubAppWatch | undefined) ?? this.get(repo)
    );
  }

  put(watch: GithubAppWatch): void {
    this.db
      .insert(watchState)
      .values({ kind, key: keyOf(watch.repo), value: watch })
      .onConflictDoUpdate({ target: [watchState.kind, watchState.key], set: { value: watch } })
      .run();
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
