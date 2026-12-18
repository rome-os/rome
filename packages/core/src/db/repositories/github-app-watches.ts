import { and, eq } from "drizzle-orm";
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
