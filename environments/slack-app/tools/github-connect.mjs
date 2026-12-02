// Gives a stopped instance a GitHub connection to the fake GitHub, the rows a
// finished "Connect GitHub" leaves: a `connections` row of kind `github` and an
// authorized `connection_grants` row whose credential holds an access token.
// Setup only. Production gets the token through Rome Cloud's OAuth broker
// (DIFFERENCES.md); everything after the grant (the token file, `gh auth
// login`, the connector's proxy) is Rome's own boot path.
//
//   node github-connect.mjs --login <github login> --user-id <id> --email <email> [--db path]
//
// Runs in the instance's image with the instance stopped. An instance that
// already holds a github connection keeps it. Prints {connection_id, written}.
// Shape from packages/core/src/connections/integrations/oauth-providers.ts
// (githubGrantProfileSchema) and providers-import.ts (credentialFromBundle).

import { randomBytes, randomUUID } from "node:crypto";
import { chownSync, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const flag = (name) => {
  const k = argv.indexOf(`--${name}`);
  return k >= 0 ? argv[k + 1] : undefined;
};

function findDatabase(roots) {
  const found = [];
  for (const root of roots) {
    const dir = join(root, ".rome");
    if (!existsSync(dir)) continue;
    for (const profile of readdirSync(dir)) {
      const path = join(dir, profile, "rome.db");
      if (existsSync(path)) found.push({ path, at: statSync(path).mtimeMs });
    }
  }
  found.sort((a, b) => b.at - a.at);
  return found[0]?.path ?? null;
}

const { DatabaseSync } = await import("node:sqlite");
const dbPath = flag("db") ?? findDatabase(["/home/rome", "/home/user"]);
if (!dbPath) {
  console.log(JSON.stringify({ ok: false, error: "no rome.db found" }));
  process.exit(2);
}
const db = new DatabaseSync(dbPath);
db.exec("PRAGMA busy_timeout = 5000");
const held = db
  .prepare("SELECT id FROM connections WHERE connection_kind = 'github'")
  .get();
if (held) {
  console.log(JSON.stringify({ ok: true, connection_id: held.id, written: false }));
  process.exit(0);
}
const id = randomUUID();
const now = Math.floor(Date.now() / 1000);
const login = flag("login");
const subject = flag("user-id");
const profile = {
  subject,
  login,
  displayName: flag("name") ?? login,
  email: flag("email"),
  scopes: ["read:user", "user:email", "read:org", "repo", "workflow", "notifications", "gist", "project"],
};
// A token of GitHub's shape; the fake GitHub takes any token.
const token = `gho_${randomBytes(18).toString("hex")}`;
db.exec("BEGIN IMMEDIATE");
db.prepare(
  "INSERT INTO connections (id, connection_kind, label, created_at) VALUES (?, 'github', 'github', ?)",
).run(id, now);
db.prepare(
  `INSERT INTO connection_grants
     (custody, state, credential, profile, granted_at, grant_epoch, platform, account_id)
   VALUES (?, 'authorized', ?, ?, ?, ?, 'github', ?)`,
).run(
  id,
  JSON.stringify({ material: { kind: "inline", record: { accessToken: token } }, expiresAt: "never" }),
  JSON.stringify(profile),
  now,
  randomUUID(),
  subject,
);
db.exec("COMMIT");
db.close();
const { uid, gid } = statSync(dbPath);
for (const suffix of ["-wal", "-shm"]) {
  try {
    if (existsSync(dbPath + suffix)) chownSync(dbPath + suffix, uid, gid);
  } catch {}
}
console.log(JSON.stringify({ ok: true, connection_id: id, written: true }));
