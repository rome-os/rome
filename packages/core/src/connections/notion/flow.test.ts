// Rome's own Notion connection end to end inside Core: a REAL ConnectionRegistry
// and drizzle grant ledger, the real Notion service, the real action
// engine with its approval cards, Rome's real Rome Cloud refresh client, and a
// fake Notion API and Rome Cloud token endpoint behind `fetch`. What the user
// sees is covered:
// reads and edits reach Notion, other calls never leave Rome, a refused token
// is renewed through Rome Cloud, and a trash or comment waits for one approval.

import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";

rs.mock("../oauth/provider-token-files.js", () => ({
  syncOtherGithubTokenFiles: rs.fn(async () => {}),
  githubTokenUsage: rs.fn(() => []),
  syncProviderTokenFile: rs.fn(async () => {}),
  clearProviderTokenFile: rs.fn(async () => {}),
}));

import { NO_EVENTS } from "../../test/no-events.js";
import { setInstanceTokenInMemory } from "../../instance/instance-identity.js";
import { createTestDb } from "../../test/db.js";
import { createTestRome, type TestRome } from "../../test/kit/index.js";
import { refreshRomeCloudOAuthGrant } from "../oauth/rome-cloud-oauth.js";
import { credentialFromBundle } from "../providers-import.js";
import { DrizzleConnectionsRepository } from "../repository-db.js";
import { ConnectionRegistry } from "../registry.js";
import type { Credential } from "../types.js";
import { makeOAuthProviderDescriptor } from "../oauth/descriptor.js";
import { hashArgs } from "../../apps/actions/replay.js";
import { ConnectionActions } from "../connection-actions.js";
import { RomeConnections } from "../connection-layer/connections.js";
import { heldConnections } from "../held-connections.js";
import { NO_POSTED_EVENTS } from "../../test/no-posted-events.js";

const CALL = "notion:call";
const WRITE = "notion:write";
const CLOUD = "https://rome-cloud.example";
const PAGE = "0123456789abcdef0123456789abcdef";
const BLOCK = "fedcba9876543210fedcba9876543210";
const DATABASE = "00112233445566778899aabbccddeeff";

/** A small Notion: one page with one paragraph, and the tokens it accepts. */
class FakeNotion {
  validTokens = new Set<string>();
  title = "Roadmap";
  paragraph = "Old plan";
  trashed = false;
  comments: string[] = [];
  columns: Record<string, unknown> = { Estimate: { id: "est", type: "number", number: {} } };
  appended: unknown[] = [];
  calls: string[] = [];
  /** What Rome Cloud's token endpoint answers a Notion refresh with. */
  cloudRefresh: (refreshToken: string) => Response = () =>
    Response.json({ error: "invalid_grant" }, { status: 400 });

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const method = init?.method ?? "GET";
    const call = `${method} ${url.pathname}`;
    if (url.origin === CLOUD && call === "POST /connections/token") {
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({ grant_type: "refresh_token", provider: "notion" });
      return this.cloudRefresh(body.refresh_token);
    }
    this.calls.push(call);
    if (url.origin !== "https://api.notion.com") throw new Error(`unexpected host ${url.origin}`);
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    if (!this.validTokens.has(auth.replace(/^Bearer /, ""))) {
      return Response.json({ object: "error", status: 401, code: "unauthorized" }, { status: 401 });
    }
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    switch (call) {
      case "POST /v1/search":
        return Response.json({ object: "list", results: [{ object: "page", id: PAGE }] });
      case `GET /v1/pages/${PAGE}`:
        return Response.json({
          object: "page",
          id: PAGE,
          properties: { Name: { type: "title", title: [{ plain_text: this.title }] } },
        });
      case `GET /v1/blocks/${BLOCK}`:
        return Response.json({
          object: "block",
          id: BLOCK,
          type: "paragraph",
          paragraph: { rich_text: [{ plain_text: this.paragraph }] },
        });
      case `PATCH /v1/blocks/${PAGE}/children`:
        this.appended.push(...(body?.children ?? []));
        return Response.json({ object: "list", results: body?.children ?? [] });
      case `PATCH /v1/databases/${DATABASE}`:
        for (const [name, value] of Object.entries(body.properties)) {
          if (value === null) delete this.columns[name];
          else this.columns[name] = { id: name, type: Object.keys(value as object)[0], ...value! };
        }
      // falls through: Notion answers a change with the database.
      case `GET /v1/databases/${DATABASE}`:
        return Response.json({
          object: "database",
          title: [{ plain_text: "Tasks" }],
          properties: this.columns,
        });
      case `DELETE /v1/blocks/${BLOCK}`:
        this.trashed = true;
        return Response.json({ object: "block", id: BLOCK, in_trash: true });
      case "POST /v1/comments":
        this.comments.push(body.rich_text[0].text.content);
        return Response.json({ object: "comment", id: "c-1" });
      default:
        return Response.json({ object: "error", status: 404 }, { status: 404 });
    }
  };
}

const credential = (accessToken: string, refreshToken: string): Credential => ({
  material: { accessToken, refreshToken },
  expiresAt: "never",
});

let rome: TestRome;
let notion: FakeNotion;
const closers: Array<() => void> = [];
const savedEnv = { ...process.env };

beforeEach(() => {
  notion = new FakeNotion();
  rs.stubGlobal("fetch", notion.fetch);
  process.env.PANTHEON_BASE_ORIGIN = CLOUD;
  setInstanceTokenInMemory("romeinst_test-token");
});

afterEach(async () => {
  rs.unstubAllGlobals();
  process.env = { ...savedEnv };
  setInstanceTokenInMemory(null);
  await rome?.cleanup();
  while (closers.length) closers.pop()?.();
});

/** Rome's refresh as index.ts wires it: Rome Cloud's answer as a credential. */
const refreshThroughCloud = async (refreshToken: string): Promise<Credential> => {
  const credential = credentialFromBundle(await refreshRomeCloudOAuthGrant("notion", refreshToken));
  if (!credential) throw new Error("OAuth refresh produced no usable credential.");
  return credential;
};

/** A Rome with Notion connected through Rome Cloud. */
async function connectedRome() {
  const cards: Array<{ approvalId: string; actionName: string; args: unknown; preview: unknown }> =
    [];
  rome = await createTestRome({
    engine: { onApprovalCreated: (card) => void cards.push(card as never) },
  });
  const { db, close } = createTestDb();
  closers.push(close);
  const registry: ConnectionRegistry = new ConnectionRegistry({
    repository: new DrizzleConnectionsRepository(db),
  });
  registry.register(
    makeOAuthProviderDescriptor(
      "notion",
      {
        beginRedirect: async () => "https://cloud.test/authorize",
        redeem: async () => ({ credential: credential("unused", "unused") }),
        refresh: refreshThroughCloud,
      },
      NO_POSTED_EVENTS,
    ),
  );
  const connection = await registry.connect("notion");
  notion.validTokens.add("ntn_first");
  await registry.giveGrant("notion", connection.id, "workspace", credential("ntn_first", "r1"));
  rome.actionRegistry.provide(
    new ConnectionActions(
      new RomeConnections({
        events: NO_EVENTS,
        held: heldConnections(registry),
        offersCard: () => true,
        claimApproval: (id, { service, account, tool, args }, card) =>
          rome.repos.approvals.claimApprovedEffect(id, `${service}:${tool}`, hashArgs(args), {
            account,
            card: { kind: "generic", ...card },
          }),
      }),
    ),
  );
  const run = (name: string, args: Record<string, unknown>) => rome.actionEngine.run(name, args);
  return { registry, cards, run };
}

/** Let the fault-driven renewal, which runs beside the failed call, finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("Rome's own Notion connection, end to end in Core", () => {
  it("reads and edits shared pages, and keeps every other call inside Rome", async () => {
    const { run } = await connectedRome();

    const search = await run(CALL, { method: "POST", path: "/v1/search", body: {} });
    expect(search).toMatchObject({
      status: "ok",
      data: { status: 200 },
    });
    const page = await run(CALL, { path: `/v1/pages/${PAGE}` });
    expect(page).toMatchObject({ status: "ok", data: { data: { id: PAGE } } });
    const append = await run(CALL, {
      method: "PATCH",
      path: `/v1/blocks/${PAGE}/children`,
      body: { children: [{ type: "paragraph", paragraph: { rich_text: [] } }] },
    });
    expect(append.status).toBe("ok");
    expect(notion.appended).toHaveLength(1);

    const before = notion.calls.length;
    for (const refused of [
      { method: "POST", path: "/v1/views", body: {} },
      { method: "DELETE", path: `/v1/blocks/${BLOCK}` },
      { method: "POST", path: "/v1/comments", body: {} },
      { method: "PATCH", path: `/v1/pages/${PAGE}`, body: { in_trash: true } },
      { path: `/v1/pages/${PAGE}`, host: "evil.example.com" },
    ]) {
      const result = await run(CALL, refused);
      expect(result.status).toBe("error");
    }
    expect(notion.calls.length).toBe(before);
    expect(notion.trashed).toBe(false);
  });

  it("renews a refused token through Rome Cloud, so the retry works and the new token is kept", async () => {
    const refreshed: string[] = [];
    // Notion states no lifetime, so Rome Cloud's bundle carries no expiry.
    notion.cloudRefresh = (refreshToken) => {
      refreshed.push(refreshToken);
      notion.validTokens.add("ntn_second");
      return Response.json({
        provider: "notion",
        tokens: { accessToken: "ntn_second", refreshToken: "r2", expiresAt: null },
      });
    };
    const { registry, run } = await connectedRome();
    notion.validTokens.delete("ntn_first");

    const refused = await run(CALL, { path: `/v1/pages/${PAGE}` });
    expect(refused).toMatchObject({
      status: "error",
      error: expect.stringContaining("Call it once more"),
    });
    await settle();

    expect(refreshed).toEqual(["r1"]);
    expect(registry.find("notion")[0].auth.grants().workspace).toBe("authorized");
    const retry = await run(CALL, { path: `/v1/pages/${PAGE}` });
    expect(retry.status).toBe("ok");
  });

  it("asks to reconnect, and does not fall back, when Notion has ended the grant", async () => {
    // Rome Cloud answers invalid_grant: Notion refused the refresh token.
    notion.cloudRefresh = () =>
      Response.json(
        { error: "invalid_grant", error_description: "Reconnect Notion in Rome." },
        { status: 400 },
      );
    const { registry, run } = await connectedRome();
    notion.validTokens.clear();

    await run(CALL, { path: `/v1/pages/${PAGE}` });
    await settle();

    expect(registry.find("notion")[0].auth.grants().workspace).toBe("degraded");
    const next = await run(CALL, { path: `/v1/pages/${PAGE}` });
    expect(next).toMatchObject({
      status: "error",
      error: expect.stringContaining("notion_connection_broken"),
    });
  });

  it("trashes only after one approval of that exact block, and never twice", async () => {
    const { cards, run } = await connectedRome();
    const trash = {
      operation: "trash",
      blockId: BLOCK,
      text: "Old plan",
    };

    const pending = await run(WRITE, trash);
    expect(pending.status).toBe("pending_approval");
    expect(notion.trashed).toBe(false);
    expect(cards[0]).toMatchObject({
      actionName: WRITE,
      args: trash,
      preview: { title: "Move to Notion trash" },
    });

    await rome.repos.approvals.resolvePending(cards[0].approvalId, "approve", "guardian");
    await rome.approvalHandler.onApproved(cards[0].approvalId);
    await rome.approvalHandler.onApproved(cards[0].approvalId);
    expect(notion.trashed).toBe(true);
    expect(notion.calls.filter((call) => call.startsWith("DELETE"))).toHaveLength(1);
  });

  it("adds a column at once, and removes one only after approval", async () => {
    const { cards, run } = await connectedRome();
    const edit = (properties: unknown) =>
      run(CALL, {
        method: "PATCH",
        path: `/v1/databases/${DATABASE}`,
        body: { properties },
      });
    expect((await edit({ Due: { date: {} } })).status).toBe("ok");
    expect(Object.keys(notion.columns)).toEqual(["Estimate", "Due"]);

    expect(await edit({ Estimate: null })).toMatchObject({
      status: "error",
      error: expect.stringMatching(/^notion_approval_required: /),
    });
    const removal = await run(WRITE, {
      operation: "change_columns",
      target: "database",
      targetId: DATABASE,
      title: "Tasks",
      changes: [{ column: "Estimate", type: "number", change: "remove" }],
    });
    expect(removal.status).toBe("pending_approval");
    expect(Object.keys(notion.columns)).toEqual(["Estimate", "Due"]);

    await rome.repos.approvals.resolvePending(cards[0].approvalId, "approve", "guardian");
    await rome.approvalHandler.onApproved(cards[0].approvalId);
    expect(Object.keys(notion.columns)).toEqual(["Due"]);
  });

  it("makes a routine's column change after its approval, whatever fired it", async () => {
    const { cards, run } = await connectedRome();
    const pending = await run(WRITE, {
      operation: "change_columns",
      target: "database",
      targetId: DATABASE,
      title: "Tasks",
      changes: [{ column: "Estimate", type: "number", change: "remove" }],
      __triggerPayload: { scheduledTime: "2026-12-22T09:00:00.000Z" },
    });
    expect(pending.status).toBe("pending_approval");
    expect(cards[0]).toMatchObject({ preview: { title: "Change Notion database columns" } });

    await rome.repos.approvals.resolvePending(cards[0].approvalId, "approve", "guardian");
    await rome.approvalHandler.onApproved(cards[0].approvalId);
    expect(notion.columns).toEqual({});
    expect(notion.calls.filter((call) => call.startsWith("PATCH"))).toHaveLength(1);
  });

  it("refuses an approved comment once the page it named has changed", async () => {
    const { cards, run } = await connectedRome();
    const comment = {
      operation: "comment",
      pageId: PAGE,
      pageTitle: "Roadmap",
      comment: "Shipped.",
    };

    expect((await run(WRITE, comment)).status).toBe("pending_approval");
    notion.title = "Someone else's page";
    await rome.repos.approvals.resolvePending(cards[0].approvalId, "approve", "guardian");
    await rome.approvalHandler.onApproved(cards[0].approvalId);
    expect(notion.comments).toEqual([]);

    notion.title = "Roadmap";
    expect((await run(WRITE, comment)).status).toBe("pending_approval");
    await rome.repos.approvals.resolvePending(cards[1].approvalId, "approve", "guardian");
    await rome.approvalHandler.onApproved(cards[1].approvalId);
    expect(notion.comments).toEqual(["Shipped."]);
  });
});
