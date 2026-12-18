import { createHmac } from "node:crypto";
import { expect, it, rs } from "@rstest/core";
import { sql } from "drizzle-orm";
import { connectorGithubSecret } from "../../db/repositories/connector-watch.js";
import { createTestDb } from "../../test/db.js";
import { githubAppReceiver } from "../github-app/receiver.js";
import { connectorMailbox, isLegacyGithub } from "./legacy-mailbox.js";

it("does not use a stale bare Connector target after its relay registration disappears", async () => {
  const receive = rs.fn(async () => "taken" as const);
  const stale = connectorMailbox({ receive }, null);
  const request = {
    method: "POST",
    headers: { "X-GitHub-Event": "issues" },
    body: Buffer.from("{}"),
  };
  expect(await stale.receive(request, new AbortController().signal)).toBe("rejected");
  expect(receive).not.toHaveBeenCalled();
});

it("keeps other named paths and mail with the Connector even with GitHub headers", async () => {
  const receive = rs.fn(async () => "taken" as const);
  const fallback = rs.fn(async () => "rejected" as const);
  const receiver = connectorMailbox({ receive }, { receive: fallback });
  const signal = new AbortController().signal;
  const headers = { "X-GitHub-Event": "push" };
  const request = { headers, method: "POST", body: null };
  expect(isLegacyGithub(headers)).toBe(true);
  for (const path of [["google"], ["github", "extra"], ["composio"]]) {
    expect(await receiver.receive({ ...request, path }, signal)).toBe("rejected");
  }
  await receiver.receive(
    { ...request, headers: { ...headers, "X-Rome-Mail-Source": "agentmail" } },
    signal,
  );
  expect(receive).not.toHaveBeenCalled();
  expect(fallback).toHaveBeenCalledTimes(4);
});

it("checks both old GitHub paths against the Connector signing key, including after rotation", async () => {
  const { db, close } = createTestDb();
  try {
    const publish = rs.fn(async () => ({ accepted: true as const }));
    const github = githubAppReceiver(() => connectorGithubSecret(db), { publish });
    const receiver = connectorMailbox(github, { receive: async () => "rejected" });
    const signal = new AbortController().signal;
    const body = Buffer.from('{"number":1}');
    const headers = {
      "X-GitHub-Event": "Issues",
      "X-GitHub-Delivery": "delivery",
      "X-Hub-Signature-256":
        "sha256=" + createHmac("sha256", "hook-secret").update(body).digest("hex"),
    };
    const request = { method: "POST", headers, body };
    expect(await receiver.receive(request, signal)).toBe("rejected");
    db.run(sql`CREATE TABLE connector__settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    expect(await receiver.receive(request, signal)).toBe("rejected");
    db.run(sql`INSERT INTO connector__settings VALUES ('githubWebhookSecret','hook-secret')`);
    for (const path of [[], ["github"]])
      expect(await receiver.receive({ ...request, path }, signal)).toBe("taken");
    expect(publish).toHaveBeenCalledWith({
      name: "provider:event:github.issues",
      source: "connector",
      id: "delivery",
      payload: { number: 1 },
    });
    db.run(sql`UPDATE connector__settings SET value = 'rotated'`);
    expect(await receiver.receive(request, signal)).toBe("rejected");
    expect(publish).toHaveBeenCalledTimes(2);
  } finally {
    close();
  }
});
