// The generic grant-setup routes, black-box through Hono.
//
// Seams under test: the four HTTP routes over a real ConnectionRegistry (drizzle
// ledger) + a real SetupManager, driving a fixture descriptor whose `bot`
// grant carries a setup. We prove: start-or-re-attach, poll, input drives the
// terminal grant (a connection is minted and its credential imported),
// cancel, idempotent late delivery, and the same-origin guard.

import { oauthDescriptor } from "../../connections/oauth/test-descriptor.js";
import { runWithSessionActor } from "../../access/session-actor.js";
import { resetFeatureGates, setGateOverride } from "@rome-os/libs/feature-flags";
import { KIND_GATES } from "../kinds-on-trial.js";
import { ownAccountConnected } from "../../access/application/own-account-connect.js";
import { Hono } from "hono";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";

// The OAuth provider descriptor's custody hook writes the tmpfs token file +
// spawns `gh` off the terminal grant. This suite exercises the setup
// coroutine + terminal write, not custody, so stub both custody libs: they keep
// the grant off the real disk / `gh` binary AND deterministic — an un-mocked
// `gh` spawn (ENOENT) is slow enough on a loaded CI runner to push the `done`
// transition past the poll's default timeout (the terminal write awaits custody).
rs.mock("../../connections/oauth/github-shell-integration.js", () => ({
  syncGithubShellIntegrationForProvider: rs.fn(async () => {}),
  clearGithubShellIntegrationForProvider: rs.fn(async () => {}),
}));
rs.mock("../../connections/oauth/provider-token-files.js", () => ({
  syncOtherGithubTokenFiles: rs.fn(async () => {}),
  githubTokenUsage: rs.fn(() => []),
  syncProviderTokenFile: rs.fn(async () => {}),
  clearProviderTokenFile: rs.fn(async () => {}),
}));

import { SetupManager } from "../../connections/setup/manager.js";
import type { SetupFn, SetupState } from "../../connections/setup/types.js";
import { DrizzleConnectionsRepository } from "../../connections/repository-db.js";
import { ConnectionRegistry } from "../../connections/registry.js";
import { makePasteTalk } from "../../connections/test-fixtures.js";
import {
  createFeishuDescriptor,
  type FeishuPendingMaterial,
  type FeishuSetupDeps,
} from "../../connections/kinds/feishu/descriptor.js";
import { makeOAuthProviderDescriptor } from "../../connections/oauth/descriptor.js";
import { SHOPIFY_INSTALL_URL } from "../../connections/oauth/oauth-providers.js";
import type { Credential, ProfileRecord } from "../../connections/types.js";
import { createTestDb } from "../../test/db.js";
import type { ApiDeps } from "../deps.js";
import { requestRomeCloudAccount, setupsRoutes } from "./setups.js";
import { ApprovalsRepository } from "../../apps/repositories/approvals.js";
import { connectionsRoutes } from "./connections.js";
import { NO_POSTED_EVENTS } from "../../test/no-posted-events.js";

const SAME_ORIGIN = { "content-type": "application/json", "sec-fetch-site": "same-origin" };

const openDbs: Array<() => void> = [];
afterEach(() => {
  while (openDbs.length) openDbs.pop()?.();
});

/** A setup: prompt a token, grant it as the grant credential + a guardian
 *  mapping. Rejects the token "bad" once (re-prompt) so we can exercise that. */
const setupFn: SetupFn = (interact) =>
  Effect.gen(function* () {
    let error: string | undefined;
    let token: string;
    for (;;) {
      ({ token } = yield* interact.prompt({
        instructions: "Paste the bot token.",
        fields: [{ name: "token", label: "Bot token", secret: true }],
        ...(error ? { error } : {}),
      }));
      if (token !== "bad") break;
      error = "That token was rejected.";
    }
    interact.show({ title: "Almost there", body: ["Verifying…"], progress: true });
    return {
      credential: { material: { token }, expiresAt: "never" },
      profile: { botId: token, botUsername: "rome" },
      connectedBy: { id: "guardian-1" },
      summary: { title: "Connected", body: ["Your bot is live."] },
    };
  });

function harness() {
  const { db, close } = createTestDb();
  openDbs.push(close);
  const registry = new ConnectionRegistry({ repository: new DrizzleConnectionsRepository(db) });
  const fixture = makePasteTalk();
  fixture.descriptor.connectionKind = "fake-telegram";
  fixture.descriptor.auth.setup = setupFn;
  registry.register(fixture.descriptor);
  const manager = new SetupManager({ registry, participant: ownAccountConnected() });
  const deps = {
    db,
    approvalsRepo: new ApprovalsRepository(db),
    connectionRegistry: registry,
    setupManager: manager,
  } as unknown as ApiDeps;
  const app = new Hono().route("/", setupsRoutes(deps)).route("/", connectionsRoutes(deps));
  return { app, registry };
}

async function start(app: Hono, id = "fake-telegram", body: object = {}) {
  const res = await app.request(`/connections/${id}/grants/bot/setup`, {
    method: "POST",
    headers: SAME_ORIGIN,
    body: JSON.stringify(body),
  });
  return {
    res,
    json: (await res.json()) as { cid: string; state: { status: string }; reattached: boolean },
  };
}

describe("POST /connections/:id/grants/:name/setup", () => {
  it("starts a setup for a never-connected service (placeholder addressing)", async () => {
    const { app } = harness();
    const { res, json } = await start(app);
    expect(res.status).toBe(200);
    expect(json.reattached).toBe(false);
    expect(json.state.status).toBe("awaiting-input");
    expect(json.cid).toBeTruthy();
  });

  it("starts a kind on trial by name only while its gate is on, and reconnects regardless", async () => {
    const { app, registry } = harness();
    const line = makePasteTalk().descriptor;
    line.connectionKind = "line";
    line.auth.setup = setupFn;
    registry.register(line);
    try {
      expect((await start(app, "line")).res.status).toBe(404);
      setGateOverride(KIND_GATES.line as string, true);
      const first = await start(app, "line");
      expect(first.res.status).toBe(200);
      await submitInput(app, first.json.cid, "good");
      const [conn] = registry.find("line");
      setGateOverride(KIND_GATES.line as string, false);
      // A start named by kind could connect another account in its place; a
      // reconnect named by the connection's id goes ahead.
      expect((await start(app, "line")).res.status).toBe(404);
      expect((await start(app, conn!.id)).res.status).toBe(200);
    } finally {
      resetFeatureGates();
    }
  });

  it("re-attaches a second start to the same live setup", async () => {
    const { app } = harness();
    const first = await start(app);
    const second = await start(app);
    expect(second.json.reattached).toBe(true);
    expect(second.json.cid).toBe(first.json.cid);
  });

  it("lists a live setup only to the person who started it", async () => {
    const { app } = harness();
    const as = <T>(accountId: string, fn: () => T): T =>
      runWithSessionActor({ kind: "visitor", accountId, email: `${accountId}@example.test` }, fn);
    const started = await as("acct-a", () => start(app));
    const listedTo = async (accountId: string) => {
      const res = await as(accountId, () => app.request("/connections"));
      const { connections } = (await res.json()) as {
        connections: Array<{ connectionKind: string; setups: Record<string, string> }>;
      };
      return connections.find((view) => view.connectionKind === "fake-telegram")?.setups;
    };
    expect(await listedTo("acct-a")).toEqual({ bot: started.json.cid });
    expect(await listedTo("acct-b")).toEqual({});
  });

  it("404s when the grant declares no setup", async () => {
    const { app } = harness();
    const res = await app.request("/connections/fake-telegram/grants/nope/setup", {
      method: "POST",
      headers: SAME_ORIGIN,
      body: "{}",
    });
    expect(res.status).toBe(404);
  });

  it("blocks cross-origin starts", async () => {
    const { app } = harness();
    const res = await app.request("/connections/fake-telegram/grants/bot/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(403);
  });
});

describe("GET /setups/:cid", () => {
  it("polls the current state", async () => {
    const { app } = harness();
    const { json } = await start(app);
    const res = await app.request(`/setups/${json.cid}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { state: { status: string; form?: unknown } };
    expect(body.state.status).toBe("awaiting-input");
    expect(body.state.form).toBeDefined();
  });

  it("404s an unknown setup", async () => {
    const { app } = harness();
    const res = await app.request("/setups/nope");
    expect(res.status).toBe(404);
  });
});

describe("POST /setups/:cid/input", () => {
  it("re-prompts on a rejected token, then grants on a good one", async () => {
    const { app, registry } = harness();
    const { json } = await start(app);

    const bad = await app.request(`/setups/${json.cid}/input`, {
      method: "POST",
      headers: SAME_ORIGIN,
      body: JSON.stringify({ answers: { token: "bad" } }),
    });
    expect(bad.status).toBe(200);
    const badBody = (await bad.json()) as {
      accepted: boolean;
      state: { status: string; error?: string };
    };
    expect(badBody.accepted).toBe(true);
    expect(badBody.state.status).toBe("awaiting-input");
    expect(badBody.state.error).toBe("That token was rejected.");

    const good = await app.request(`/setups/${json.cid}/input`, {
      method: "POST",
      headers: SAME_ORIGIN,
      body: JSON.stringify({ answers: { token: "good" } }),
    });
    const goodBody = (await good.json()) as { state: { status: string } };
    expect(goodBody.state.status).toBe("done");

    // Terminal grant minted the connection and imported the credential.
    const conn = registry.find("fake-telegram")[0];
    expect(conn).toBeDefined();
    const grant = await registry.grantOf(conn.id);
    expect(grant?.state).toBe("authorized");
  });

  it("409s an answer to a form that was asked again since, and changes nothing", async () => {
    const { app, registry } = harness();
    const { json } = await start(app);
    const shown = json.state as SetupState;
    if (shown.status !== "awaiting-input") throw new Error("expected a form");
    const { step } = shown;
    const answer = (token: string) =>
      app.request(`/setups/${json.cid}/input`, {
        method: "POST",
        headers: SAME_ORIGIN,
        body: JSON.stringify({ answers: { token }, step }),
      });
    expect((await answer("bad")).status).toBe(200);
    const late = await answer("good");
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({
      accepted: false,
      state: { status: "awaiting-input", step: step + 1 },
    });
    expect(registry.find("fake-telegram")).toHaveLength(0);
  });

  it("400s a step that is not a whole number, and leaves the form as it was", async () => {
    const { app } = harness();
    const { json } = await start(app);
    for (const step of ["1", null, 1.5]) {
      const res = await app.request(`/setups/${json.cid}/input`, {
        method: "POST",
        headers: SAME_ORIGIN,
        body: JSON.stringify({ answers: { token: "bad" }, step }),
      });
      expect(res.status).toBe(400);
    }
    const now = await app.request(`/setups/${json.cid}`);
    expect(await now.json()).toMatchObject({
      state: { status: "awaiting-input", step: 1 },
    });
  });

  it("409s a late input once the setup is done", async () => {
    const { app } = harness();
    const { json } = await start(app);
    await app.request(`/setups/${json.cid}/input`, {
      method: "POST",
      headers: SAME_ORIGIN,
      body: JSON.stringify({ answers: { token: "good" } }),
    });
    const late = await app.request(`/setups/${json.cid}/input`, {
      method: "POST",
      headers: SAME_ORIGIN,
      body: JSON.stringify({ answers: { token: "again" } }),
    });
    expect(late.status).toBe(409);
    const body = (await late.json()) as { accepted: boolean };
    expect(body.accepted).toBe(false);
  });
});

describe("POST /setups/:cid/cancel", () => {
  it("cancels a live setup and reports cancelled thereafter", async () => {
    const { app, registry } = harness();
    const { json } = await start(app);
    const res = await app.request(`/setups/${json.cid}/cancel`, {
      method: "POST",
      headers: SAME_ORIGIN,
      body: "{}",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { state: { status: string } };
    expect(body.state.status).toBe("cancelled");
    // Zero durable state: no connection was minted.
    expect(registry.find("fake-telegram")).toHaveLength(0);
  });
});

async function submitInput(app: Hono, cid: string, token: string): Promise<Response> {
  return app.request(`/setups/${cid}/input`, {
    method: "POST",
    headers: SAME_ORIGIN,
    body: JSON.stringify({ answers: { token } }),
  });
}

// Cutover (#1607): the REAL Feishu descriptor's setup, end-to-end
// through the generic routes — mode/domain prompt, manual credential probe or
// the agent-ready registerApp dance (QR presented mid-step), the in-setup
// guardian link, and the terminal grant (credential + profile + guardian
// mapping in one write; nothing durable before it).
describe("Feishu setup through the generic routes (#1607)", () => {
  function feishuHarness(overrides: Parameters<typeof feishuDeps>[0] = {}) {
    const { db, close } = createTestDb();
    openDbs.push(close);
    const registry = new ConnectionRegistry({ repository: new DrizzleConnectionsRepository(db) });
    // A Feishu app is no one's own account, so no connect joins it.
    const joined = rs.fn(async () => undefined);
    registry.register(feishuDeps(overrides));
    const manager = new SetupManager({ registry, participant: { prepare: joined } });
    const deps = { connectionRegistry: registry, setupManager: manager } as unknown as ApiDeps;
    const app = new Hono().route("/", setupsRoutes(deps)).route("/", connectionsRoutes(deps));
    return { app, registry, joined };
  }

  type FeishuFakes = Partial<Pick<FeishuSetupDeps, "probeCredentials" | "registerAgentApp">>;

  function feishuDeps(fakes: FeishuFakes) {
    // A fake LarkChannel keeps the Talk epoch built post-grant off the network.
    const fakeLarkChannel = {
      async connect() {},
      async disconnect() {},
      on() {
        return () => {};
      },
    };
    return createFeishuDescriptor({
      chatSettings: {} as never,
      listAgents: () => [],
      createChannel: () => fakeLarkChannel as never,
      probeCredentials: fakes.probeCredentials ?? (() => Effect.void),
      registerAgentApp:
        fakes.registerAgentApp ??
        (() => Effect.succeed({ appId: "cli_minted", appSecret: "minted", domain: "feishu" })),
      fetchBotName: () => Effect.succeed(null),
    });
  }

  async function feed(app: Hono, cid: string, answers: Record<string, string>) {
    const res = await app.request(`/setups/${cid}/input`, {
      method: "POST",
      headers: SAME_ORIGIN,
      body: JSON.stringify({ answers }),
    });
    return (await res.json()) as {
      state: { status: string; view?: { body?: string[]; links?: { url: string }[] } };
    };
  }

  it("manual mode: validates and grants credentials and joins no write about whose account it is", async () => {
    const { app, registry, joined } = feishuHarness({});

    const startRes = await app.request("/connections/feishu/grants/app/setup", {
      method: "POST",
      headers: SAME_ORIGIN,
      body: "{}",
    });
    expect(startRes.status).toBe(200);
    const { cid, state } = (await startRes.json()) as { cid: string; state: { status: string } };
    expect(state.status).toBe("awaiting-input");

    const afterMode = await feed(app, cid, { mode: "manual", domain: "lark" });
    expect(afterMode.state.status).toBe("awaiting-input");
    await feed(app, cid, { appId: "cli_abc", appSecret: "shh" });
    // Setup goes on to read the bot's name, a step, after the credentials.
    await rs.waitFor(async () => {
      const poll = await app.request(`/setups/${cid}`);
      expect(((await poll.json()) as { state: { status: string } }).state.status).toBe("done");
    });

    const conn = registry.find("feishu")[0];
    expect(conn).toBeDefined();
    const grant = await registry.grantOf(conn.id);
    expect(grant?.state).toBe("authorized");
    expect(grant?.profile).toEqual({ appId: "cli_abc", domain: "lark", appType: "manual" });
    expect(joined).not.toHaveBeenCalled();
  });

  it("agent-ready mode: presents the QR mid-step and grants the minted credential", async () => {
    let emitQr!: (qr: { url: string; qrDataUrl: string | null; expiresAt: string | null }) => void;
    let resolveMinted!: (m: FeishuPendingMaterial) => void;
    const { app, registry } = feishuHarness({
      registerAgentApp: (opts) => {
        emitQr = opts.onQrCode;
        return Effect.promise(
          () =>
            new Promise<FeishuPendingMaterial>((res) => {
              resolveMinted = res;
            }),
        );
      },
    });

    const startRes = await app.request("/connections/feishu/grants/app/setup", {
      method: "POST",
      headers: SAME_ORIGIN,
      body: "{}",
    });
    const { cid } = (await startRes.json()) as { cid: string };
    const afterMode = await feed(app, cid, { mode: "agent-ready", domain: "feishu" });
    expect(afterMode.state.status).toBe("presenting");

    emitQr({
      url: "https://accounts.feishu.cn/x",
      qrDataUrl: "data:image/png;base64,QR",
      expiresAt: null,
    });
    await rs.waitFor(async () => {
      const poll = await app.request(`/setups/${cid}`);
      const body = (await poll.json()) as { state: { view?: { links?: { url: string }[] } } };
      expect((body.state.view?.links ?? []).map((l) => l.url)).toContain(
        "data:image/png;base64,QR",
      );
    });

    resolveMinted({ appId: "cli_minted", appSecret: "minted", domain: "lark" });
    await rs.waitFor(async () => {
      const poll = await app.request(`/setups/${cid}`);
      expect(((await poll.json()) as { state: { status: string } }).state.status).toBe("done");
    });
    const conn = registry.find("feishu")[0];
    const grant = await registry.grantOf(conn.id);
    expect(grant?.state).toBe("authorized");
    expect(grant?.profile).toEqual({ appId: "cli_minted", domain: "lark", appType: "agent_ready" });
  });

  it("cancel mid-agent-ready interrupts the wait and leaves zero durable state", async () => {
    let interrupted = false;
    const { app, registry, joined } = feishuHarness({
      registerAgentApp: () =>
        Effect.onInterrupt(Effect.never, () =>
          Effect.sync(() => {
            interrupted = true;
          }),
        ),
    });

    const startRes = await app.request("/connections/feishu/grants/app/setup", {
      method: "POST",
      headers: SAME_ORIGIN,
      body: "{}",
    });
    const { cid } = (await startRes.json()) as { cid: string };
    await feed(app, cid, { mode: "agent-ready", domain: "feishu" });

    const cancelRes = await app.request(`/setups/${cid}/cancel`, {
      method: "POST",
      headers: SAME_ORIGIN,
      body: "{}",
    });
    expect(cancelRes.status).toBe(200);
    expect(((await cancelRes.json()) as { state: { status: string } }).state.status).toBe(
      "cancelled",
    );
    expect(interrupted).toBe(true);
    // Zero durable state: no connection minted, no joined write.
    expect(registry.find("feishu")).toHaveLength(0);
    expect(joined).not.toHaveBeenCalled();
  });
});

// Finding #3 — the setup must import into the connection the route addressed,
// not blindly into find(service)[0].
describe("addressed-connection targeting (#3)", () => {
  it("grants into the existing connection named by :id, minting no duplicate", async () => {
    const { app, registry } = harness();
    const first = await start(app);
    await submitInput(app, first.json.cid, "good");
    const [conn] = registry.find("fake-telegram");

    const { json } = await start(app, conn.id);
    await submitInput(app, json.cid, "good");

    // Same connection got authorized; no second connection was minted.
    expect(registry.find("fake-telegram")).toHaveLength(1);
    const grant = await registry.grantOf(conn.id);
    expect(grant?.state).toBe("authorized");
  });

  it("connects a fresh account beside one a failed removal left behind", async () => {
    const { app, registry } = harness();
    const leftover = await registry.connect("fake-telegram");

    const { json } = await start(app);
    await submitInput(app, json.cid, "good");

    const connected = registry.find("fake-telegram").filter((conn) => conn.id !== leftover.id);
    expect(connected).toHaveLength(1);
    expect((await registry.grantOf(leftover.id))?.state).toBe("unauthorized");
  });

  it("refuses a setup into an account a failed removal left behind, and removes it", async () => {
    const { app, registry } = harness();
    // A Connection no grant connects, as a disconnect whose removal failed leaves.
    const leftover = await registry.connect("fake-telegram");

    const refused = await start(app, leftover.id);

    expect(refused.res.status).toBe(409);
    expect(registry.find("fake-telegram")).toEqual([]);
    // The service's own Connect then connects a fresh account.
    const { json } = await start(app);
    await submitInput(app, json.cid, "good");
    const [account] = registry.find("fake-telegram");
    expect(account?.id).not.toBe(leftover.id);
  });

  it("leaves a leftover account alone when the start names a grant with no setup", async () => {
    const { app, registry } = harness();
    const leftover = await registry.connect("fake-telegram");

    const res = await app.request(`/connections/${leftover.id}/grants/nope/setup`, {
      method: "POST",
      headers: SAME_ORIGIN,
      body: "{}",
    });

    expect(res.status).toBe(404);
    expect(registry.find("fake-telegram").map((conn) => conn.id)).toEqual([leftover.id]);
  });
});

// Finding #4 — tearing down a grant must cancel a live setup on it and revoke
// atomically, so the setup cannot re-import the credential after the revoke.
describe("teardown serialization (#4)", () => {
  it("cancels an in-flight setup on grant teardown; a late completion cannot re-import", async () => {
    const { app, registry } = harness();
    // First setup authorizes the grant (mints the connection).
    const first = await start(app);
    await submitInput(app, first.json.cid, "good");
    const conn = registry.find("fake-telegram")[0];
    expect((await registry.grantOf(conn.id))?.state).toBe("authorized");

    // A second setup on the same connection, left in-flight (awaiting input).
    const second = await start(app, conn.id);
    expect(second.json.state.status).toBe("awaiting-input");

    // Disconnect while the setup is live.
    const del = await app.request(`/connections/${conn.id}`, {
      method: "DELETE",
      headers: SAME_ORIGIN,
    });
    expect(del.status).toBe(200);

    // The in-flight setup was cancelled by teardown...
    const poll = await app.request(`/setups/${second.json.cid}`);
    expect(((await poll.json()) as { state: { status: string } }).state.status).toBe("cancelled");
    // ...and the account, which held no other grant, is gone.
    expect(registry.find("fake-telegram")).toEqual([]);
    expect(await registry.grantOf(conn.id)).toBeNull();

    // Completing the cancelled setup is a no-op (409) and never re-imports.
    const late = await submitInput(app, second.json.cid, "good");
    expect(late.status).toBe(409);
    expect(registry.find("fake-telegram")).toEqual([]);
  });
});

describe("disconnecting a connection with a setup still running", () => {
  it("cancels the setup, so finishing it later cannot reconnect", async () => {
    const { app, registry } = harness();
    const first = await start(app);
    await submitInput(app, first.json.cid, "good");
    const conn = registry.find("fake-telegram")[0]!;
    // A reconnect the guardian left open.
    const reconnect = await start(app, conn.id);
    expect(reconnect.json.state.status).toBe("awaiting-input");

    const del = await app.request(`/connections/${conn.id}`, {
      method: "DELETE",
      headers: SAME_ORIGIN,
    });
    expect(del.status).toBe(200);

    const poll = await app.request(`/setups/${reconnect.json.cid}`);
    expect(((await poll.json()) as { state: { status: string } }).state.status).toBe("cancelled");
    expect((await submitInput(app, reconnect.json.cid, "good")).status).toBe(409);
    expect(registry.find("fake-telegram")).toEqual([]);
  });
  it("answers ok to a second Disconnect sent while the first cancels the setup", async () => {
    const { app, registry } = harness();
    const first = await start(app);
    await submitInput(app, first.json.cid, "good");
    const conn = registry.find("fake-telegram")[0]!;
    await start(app, conn.id);

    const disconnect = () =>
      app.request(`/connections/${conn.id}`, { method: "DELETE", headers: SAME_ORIGIN });
    const [one, two] = await Promise.all([disconnect(), disconnect()]);
    expect([one.status, two.status]).toEqual([200, 200]);
    expect(registry.find("fake-telegram")).toEqual([]);
  });
});

describe("a dashboard tab loaded before the grant rename", () => {
  it("still finds the finished setup's grant under conferral", async () => {
    const { app } = harness();
    const started = await start(app);
    const done = await submitInput(app, started.json.cid, "good");

    const state = ((await done.json()) as { state: Record<string, unknown> }).state;
    expect(state.status).toBe("done");
    expect(state.conferral).toEqual(state.grant);
    const polled = await app.request(`/setups/${started.json.cid}`);
    const polledState = ((await polled.json()) as { state: Record<string, unknown> }).state;
    expect(polledState.conferral).toEqual(polledState.grant);
  });
});

describe("a new connection of a connected kind", () => {
  it("connects a new account beside the first, minting it only at the terminal write", async () => {
    const { app, registry } = harness();
    const first = await start(app);
    await submitInput(app, first.json.cid, "good");
    const [existing] = registry.find("fake-telegram");

    const added = await start(app, "fake-telegram");
    expect(added.json.reattached).toBe(false);
    expect(added.json.cid).not.toBe(first.json.cid);
    expect(registry.find("fake-telegram")).toHaveLength(1);
    const done = await submitInput(app, added.json.cid, "other");

    const state = ((await done.json()) as { state: { grant?: { connectionId?: string } } }).state;
    const accounts = registry.find("fake-telegram");
    expect(accounts).toHaveLength(2);
    const minted = accounts.find((account) => account.id !== existing.id);
    expect(state.grant?.connectionId).toBe(minted?.id);
    expect((await registry.grantOf(existing.id))?.state).toBe("authorized");
  });

  it("leaves no account behind when the new account's setup is cancelled", async () => {
    const { app, registry } = harness();
    const first = await start(app);
    await submitInput(app, first.json.cid, "good");

    const added = await start(app, "fake-telegram");
    await app.request(`/setups/${added.json.cid}/cancel`, {
      method: "POST",
      headers: SAME_ORIGIN,
    });

    expect(registry.find("fake-telegram")).toHaveLength(1);
  });

  it("refuses a new account of a deprecated kind before the guardian gives anything", async () => {
    const { app, registry } = harness();
    const first = await start(app);
    await submitInput(app, first.json.cid, "good");
    const descriptor = registry.getDescriptor("fake-telegram");
    if (descriptor) descriptor.deprecated = true;

    const { res } = await start(app, "fake-telegram");
    expect(res.status).toBe(409);
    expect(registry.find("fake-telegram")).toHaveLength(1);
  });
});

// OAuth cutover (#1611): the Rome Cloud-brokered `redirect` mechanic
// end-to-end through the generic surface — start suspends at `awaiting-redirect`
// (broker authorize URL), `POST /setups/return` resumes the coroutine correlated
// by the `state` param, the redeem runs in a `ctx.step`, and the terminal
// grant is the single durable write. Plus the return-leg edge cases the
// spike called out: double-delivery, return-after-cancel, unknown/expired state,
// denied consent.
describe("OAuth redirect setup + return leg (#1611)", () => {
  const AUTHORIZE_URL = "https://broker.example/authorize?state=st-oauth-1&callbackOrigin=x";

  interface OAuthFakes {
    beginRedirect?: () => Promise<string>;
    redeem?: (
      handoff: string,
      state: string,
    ) => Promise<{ credential: Credential; profile?: ProfileRecord }>;
  }

  function oauthHarness(fakes: OAuthFakes = {}) {
    const { db, close } = createTestDb();
    openDbs.push(close);
    const registry = new ConnectionRegistry({ repository: new DrizzleConnectionsRepository(db) });
    registry.register(
      makeOAuthProviderDescriptor(
        "github",
        {
          beginRedirect: fakes.beginRedirect ?? (async () => AUTHORIZE_URL),
          redeem:
            fakes.redeem ??
            (async (handoff) => ({
              credential: { material: { accessToken: `tok-${handoff}` }, expiresAt: "never" },
              profile: { login: "octocat" },
            })),
        },
        NO_POSTED_EVENTS,
      ),
    );
    const manager = new SetupManager({
      registry,
      participant: ownAccountConnected(),
    });
    const deps = { connectionRegistry: registry, setupManager: manager } as unknown as ApiDeps;
    const app = new Hono().route("/", setupsRoutes(deps)).route("/", connectionsRoutes(deps));
    return { app, registry };
  }

  async function startOAuth(app: Hono) {
    const res = await app.request("/connections/github/grants/user/setup", {
      method: "POST",
      headers: SAME_ORIGIN,
      body: "{}",
    });
    return {
      res,
      json: (await res.json()) as {
        cid: string;
        state: { status: string; url?: string };
      },
    };
  }

  async function deliverReturn(app: Hono, body: Record<string, string>) {
    return app.request("/setups/return", {
      method: "POST",
      headers: SAME_ORIGIN,
      body: JSON.stringify(body),
    });
  }

  async function pollDone(app: Hono, cid: string) {
    await rs.waitFor(
      async () => {
        const poll = await app.request(`/setups/${cid}`);
        expect(((await poll.json()) as { state: { status: string } }).state.status).toBe("done");
      },
      { timeout: 5000 },
    );
  }

  it("suspends at awaiting-redirect, resumes on the return leg, and grants once", async () => {
    const { app, registry } = oauthHarness();
    const { json } = await startOAuth(app);
    expect(json.state.status).toBe("awaiting-redirect");
    expect(json.state.url).toBe(AUTHORIZE_URL);
    // Nothing durable before the terminal grant.
    expect(registry.find("github")).toHaveLength(0);

    const ret = await deliverReturn(app, { state: "st-oauth-1", handoff: "h1" });
    expect(ret.status).toBe(200);
    expect((await ret.json()) as { matched: boolean }).toMatchObject({ matched: true });

    await pollDone(app, json.cid);
    const conn = registry.find("github")[0];
    expect(conn).toBeDefined();
    const grant = await registry.grantOf(conn.id);
    expect(grant?.state).toBe("authorized");
    // Stored as the inline-custody envelope (`toPersisted`).
    expect(
      (grant?.credential as { material?: { record?: Record<string, string> } })?.material?.record,
    ).toMatchObject({ accessToken: "tok-h1" });
    expect(grant?.profile).toEqual({ login: "octocat" });
  });

  it("returns the leg to the dashboard origin the start was made on, and only that one", async () => {
    const { app } = oauthHarness();
    const start = (returnOrigin: string, origin: string) =>
      app.request("/connections/github/grants/user/setup", {
        method: "POST",
        headers: { ...SAME_ORIGIN, origin },
        body: JSON.stringify({ returnOrigin }),
      });

    // A start that names an origin other than the page it came from keeps none.
    expect((await start("https://elsewhere.example", "http://127.0.0.1:4141")).status).toBe(200);
    // A re-attach from the page itself records it.
    await start("http://127.0.0.1:4141", "http://127.0.0.1:4141");

    const ret = await deliverReturn(app, { state: "st-oauth-1", handoff: "h1" });
    expect(await ret.json()).toMatchObject({
      matched: true,
      connectionKind: "github",
      returnOrigin: "http://127.0.0.1:4141",
    });
  });

  it("follows the latest page to re-attach: a chat card's origin, then the Mac app's none", async () => {
    const { app } = oauthHarness();
    const start = (returnOrigin?: string) =>
      app.request("/connections/github/grants/user/setup", {
        method: "POST",
        headers: { ...SAME_ORIGIN, origin: "http://127.0.0.1:4141" },
        body: JSON.stringify(returnOrigin ? { returnOrigin } : {}),
      });
    await start("http://127.0.0.1:4141");
    // The Mac app hands sign-in to the system browser, where the message is
    // the ending, so its re-attach names none and drops the earlier one.
    await start();
    const ret = await deliverReturn(app, { state: "st-oauth-1", handoff: "h1" });
    expect((await ret.json()) as Record<string, unknown>).not.toHaveProperty("returnOrigin");
  });

  it("names no return origin for a start that sent a mismatched one", async () => {
    const { app } = oauthHarness();
    await app.request("/connections/github/grants/user/setup", {
      method: "POST",
      headers: { ...SAME_ORIGIN, origin: "http://127.0.0.1:4141" },
      body: JSON.stringify({ returnOrigin: "https://elsewhere.example" }),
    });
    const ret = await deliverReturn(app, { state: "st-oauth-1", handoff: "h1" });
    expect((await ret.json()) as Record<string, unknown>).not.toHaveProperty("returnOrigin");
  });

  it("keeps ownership of a delivered return leg so a reload cannot reach sign-in (AC2)", async () => {
    let redeemCount = 0;
    const { app, registry } = oauthHarness({
      redeem: async (handoff) => {
        redeemCount++;
        return {
          credential: { material: { accessToken: `tok-${handoff}` }, expiresAt: "never" },
          profile: { login: "octocat" },
        };
      },
    });
    const { json } = await startOAuth(app);
    const first = await deliverReturn(app, { state: "st-oauth-1", handoff: "h1" });
    expect(first.status).toBe(200);
    await pollDone(app, json.cid);

    // A duplicate leg — the callback page is now one that stays put in the
    // system browser, so a plain reload sends the same state again. The setup
    // still owns it, so this resolves HERE rather than reading as a flow that
    // never started a setup and falling through to the sign-in redeem.
    const dup = await deliverReturn(app, { state: "st-oauth-1", handoff: "h1" });
    expect(dup.status).toBe(409);
    expect(await dup.json()).toMatchObject({
      matched: true,
      accepted: false,
      state: { status: "done" },
    });
    expect(redeemCount).toBe(1);
    expect(registry.find("github")).toHaveLength(1);
  });

  it("keeps ownership mid-redeem so a reload cannot race the redemption (AC2)", async () => {
    let resolveRedeem!: (v: { credential: Credential; profile?: ProfileRecord }) => void;
    let redeemCount = 0;
    const { app, registry } = oauthHarness({
      redeem: () => {
        redeemCount++;
        return new Promise((res) => {
          resolveRedeem = res;
        });
      },
    });
    const { json } = await startOAuth(app);

    // First leg resumes the coroutine into the (blocked) redeem step.
    const first = await deliverReturn(app, { state: "st-oauth-1", handoff: "h1" });
    expect(first.status).toBe(200);
    expect((await first.json()) as { state: { status: string } }).toMatchObject({
      state: { status: "presenting" },
    });

    // A second leg arriving while the coroutine is past awaiting-redirect —
    // a reload of the callback page mid-redemption. Still owned, so it is
    // reported as already-delivered rather than as an unmatched state: the
    // caller must not fall through to the sign-in redeem and race the redeem
    // that is in flight right here.
    const second = await deliverReturn(app, { state: "st-oauth-1", handoff: "h2" });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({
      matched: true,
      accepted: false,
      state: { status: "presenting" },
    });
    expect(redeemCount).toBe(1);

    resolveRedeem({
      credential: { material: { accessToken: "tok-h1" }, expiresAt: "never" },
      profile: { login: "octocat" },
    });
    await pollDone(app, json.cid);
    expect(registry.find("github")).toHaveLength(1);
  });

  it("keeps a cancelled redirect state owned and leaves zero durable state", async () => {
    const redeem = rs.fn(async (handoff: string) => ({
      credential: { material: { accessToken: `tok-${handoff}` }, expiresAt: "never" as const },
      profile: { login: "octocat" },
    }));
    const { app, registry } = oauthHarness({ redeem });
    const { json } = await startOAuth(app);
    const cancel = await app.request(`/setups/${json.cid}/cancel`, {
      method: "POST",
      headers: SAME_ORIGIN,
      body: "{}",
    });
    expect(cancel.status).toBe(200);

    const ret = await deliverReturn(app, { state: "st-oauth-1", handoff: "h1" });
    expect(ret.status).toBe(409);
    expect(await ret.json()).toMatchObject({
      matched: true,
      accepted: false,
      state: { status: "cancelled" },
    });
    expect(redeem).not.toHaveBeenCalled();
    expect(registry.find("github")).toHaveLength(0);
  });

  it("fails the setup cleanly on a denied-consent return leg (no durable write)", async () => {
    const { app, registry } = oauthHarness();
    const { json } = await startOAuth(app);
    const ret = await deliverReturn(app, { state: "st-oauth-1", error: "access_denied" });
    expect(ret.status).toBe(200);
    const body = (await ret.json()) as { matched: boolean; state: { status: string } };
    expect(body.matched).toBe(true);
    expect(body.state.status).toBe("failed");
    // Poll confirms the terminal failed state; nothing granted.
    const poll = await app.request(`/setups/${json.cid}`);
    expect(((await poll.json()) as { state: { status: string } }).state.status).toBe("failed");
    expect(registry.find("github")).toHaveLength(0);
  });

  it("fails the setup (no durable write) when the redeem throws", async () => {
    const { app, registry } = oauthHarness({
      redeem: async () => {
        throw new Error("OAuth redemption produced no usable credential for the grant ledger.");
      },
    });
    const { json } = await startOAuth(app);
    const ret = await deliverReturn(app, { state: "st-oauth-1", handoff: "h1" });
    // The redeem runs in a ctx.step, so the return resolves at `presenting`; the
    // failure surfaces on the next poll.
    expect(ret.status).toBe(200);
    await rs.waitFor(
      async () => {
        const poll = await app.request(`/setups/${json.cid}`);
        const state = ((await poll.json()) as { state: { status: string; reason?: string } }).state;
        expect(state.status).toBe("failed");
        expect(state.reason).toContain("no usable credential");
      },
      { timeout: 5000 },
    );
    expect(registry.find("github")).toHaveLength(0);
  });

  it("does not match a return leg for an unknown/expired state", async () => {
    const { app } = oauthHarness();
    await startOAuth(app);
    const ret = await deliverReturn(app, { state: "st-does-not-exist", handoff: "h1" });
    expect(ret.status).toBe(404);
    expect((await ret.json()) as { matched: boolean }).toMatchObject({ matched: false });
  });

  it("400s a return leg with no state", async () => {
    const { app } = oauthHarness();
    const ret = await deliverReturn(app, { handoff: "h1" });
    expect(ret.status).toBe(400);
  });

  it("blocks a cross-origin return leg", async () => {
    const { app } = oauthHarness();
    const res = await app.request("/setups/return", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ state: "st-oauth-1", handoff: "h1" }),
    });
    expect(res.status).toBe(403);
  });
});

describe("return leg of Rome's GitHub App", () => {
  const PAGE = "https://github.com/apps/rome-os/installations/new";
  const STATE = "st-app";

  it("names the install page once connected, on a repeated leg too", async () => {
    const { db, close } = createTestDb();
    openDbs.push(close);
    const registry = new ConnectionRegistry({ repository: new DrizzleConnectionsRepository(db) });
    registry.register(
      makeOAuthProviderDescriptor(
        "github_app",
        {
          beginRedirect: async () => `https://broker.example/authorize?state=${STATE}`,
          redeem: async () => ({
            credential: { material: { accessToken: "tok" }, expiresAt: "never" },
            profile: { subject: "1", login: "octocat" },
          }),
        },
        NO_POSTED_EVENTS,
      ),
    );
    const counts: (number | null)[] = [];
    let url: string | null = PAGE;
    const asked: (string | null)[] = [];
    const deps = {
      connectionRegistry: registry,
      setupManager: new SetupManager({ registry, participant: ownAccountConnected() }),
      githubAppInstall: async (id: string | null) => {
        asked.push(id);
        return { url, installations: counts.shift() ?? null, accounts: null };
      },
    } as unknown as ApiDeps;
    const app = new Hono().route("/", setupsRoutes(deps));
    const post = async (path: string, body: object) =>
      (await (
        await app.request(path, {
          method: "POST",
          headers: SAME_ORIGIN,
          body: JSON.stringify(body),
        })
      ).json()) as { state: { status: string }; installPage?: string | null };
    const leg = { state: STATE, handoff: "h1" };

    await post("/connections/github_app/grants/user/setup", {});
    await post("/setups/return", leg);
    await rs.waitFor(async () =>
      expect((await post("/setups/return", leg)).state.status).toBe("done"),
    );
    // GitHub has not said yet: nothing is named, and the page asks again.
    expect(await post("/setups/return", leg)).not.toHaveProperty("installPage");
    // Nor while its page is not known: null would say that it needs none.
    url = null;
    counts.push(0);
    expect(await post("/setups/return", leg)).not.toHaveProperty("installPage");
    url = PAGE;
    counts.push(0);
    expect((await post("/setups/return", leg)).installPage).toBe(PAGE);
    counts.push(1);
    expect((await post("/setups/return", leg)).installPage).toBeNull();

    // A leg delivered long after is still the setup's, and asks GitHub nothing.
    const asks = asked.length;
    const now = Date.now();
    rs.spyOn(Date, "now").mockReturnValue(now + 61_000);
    counts.push(0);
    const late = await post("/setups/return", leg);
    rs.restoreAllMocks();
    expect(late).toMatchObject({ matched: true, accepted: false });
    expect(late).not.toHaveProperty("installPage");
    expect(asked).toHaveLength(asks);
    expect(new Set(asked)).toEqual(new Set([registry.find("github_app")[0]!.id]));
    // A state no setup holds learns nothing.
    expect(await post("/setups/return", { state: "other" })).toEqual({ matched: false });
  });
});

describe("return leg of a server Rome signs in to directly", () => {
  it("hands the waiting setup the code and issuer the browser came back with", async () => {
    const { app, registry } = harness();
    let returned: Record<string, string> | undefined;
    const kind = makePasteTalk().descriptor;
    kind.connectionKind = "fake-direct";
    kind.auth.setup = (interact) =>
      Effect.gen(function* () {
        returned = yield* interact.redirect("https://auth.example.com/authorize?state=st-direct");
        return yield* Effect.fail(new Error("Stops once it has the leg."));
      });
    registry.register(kind);
    expect((await start(app, "fake-direct")).json.state.status).toBe("awaiting-redirect");

    const leg = { state: "st-direct", code: "c+1", iss: "https://auth.example.com" };
    const res = await app.request("/setups/return", {
      method: "POST",
      headers: SAME_ORIGIN,
      body: JSON.stringify(leg),
    });

    expect(await res.json()).toMatchObject({ matched: true, accepted: true });
    expect(returned).toEqual(leg);
  });
});

describe("POST /connections/:idOrKind/start", () => {
  async function startAt(app: Hono, idOrKind: string) {
    const res = await app.request(`/connections/${encodeURIComponent(idOrKind)}/start`, {
      method: "POST",
      headers: SAME_ORIGIN,
      body: "{}",
    });
    return {
      res,
      json: (await res.json()) as {
        cid?: string;
        error?: string;
        state?: { status: string; url?: string };
      },
    };
  }

  it("starts a kind's first account under the grant its descriptor names", async () => {
    const { app } = harness();
    const { res, json } = await startAt(app, "fake-telegram");
    expect(res.status).toBe(200);
    expect(json.state?.status).toBe("awaiting-input");
  });

  it("joins the live setup on a second start, and starts over when forced", async () => {
    const { app } = harness();
    const first = await startAt(app, "fake-telegram");
    const again = await startAt(app, "fake-telegram");
    expect(again.json.cid).toBe(first.json.cid);
    const forced = await app.request("/connections/fake-telegram/start", {
      method: "POST",
      headers: SAME_ORIGIN,
      body: JSON.stringify({ force: true }),
    });
    const { cid } = (await forced.json()) as { cid?: string };
    expect(cid).toBeDefined();
    expect(cid).not.toBe(first.json.cid);
  });

  it("adds another account to a connected kind", async () => {
    const { app, registry } = harness();
    const first = await start(app);
    await submitInput(app, first.json.cid, "good");

    const added = await startAt(app, "fake-telegram");
    await submitInput(app, added.json.cid!, "other");
    expect(registry.find("fake-telegram")).toHaveLength(2);
  });

  it("refuses a second connection of a kind whose account is Rome's own", async () => {
    const { app, registry } = harness();
    registry.getDescriptor("fake-telegram")!.romesOwnAccount = true;
    const first = await start(app);
    await submitInput(app, first.json.cid, "good");
    const { res, json } = await startAt(app, "fake-telegram");
    expect(res.status).toBe(409);
    expect(json).toEqual({
      error: expect.stringMatching(
        /already has a .* connection\. Fix it, or disconnect it first\./,
      ),
    });
  });

  it("reconnects the account an id names", async () => {
    const { app, registry } = harness();
    const first = await start(app);
    await submitInput(app, first.json.cid, "good");
    const [account] = registry.find("fake-telegram");
    const again = await startAt(app, account!.id);
    await submitInput(app, again.json.cid!, "good");
    expect(registry.find("fake-telegram")).toHaveLength(1);
  });

  it("answers 404 for a name that is neither a kind nor an account", async () => {
    const { app } = harness();
    expect((await startAt(app, "nothing")).res.status).toBe(404);
  });

  describe("a provider Rome Cloud brokers", () => {
    const savedEnv = { ...process.env };
    afterEach(() => {
      process.env = { ...savedEnv };
    });

    it("sends Shopify to its install page, which asks for the store", async () => {
      process.env.PANTHEON_BASE_ORIGIN = "https://cloud.example";
      const { app, registry } = harness();
      registry.register(oauthDescriptor("shopify"));
      const { res, json } = await startAt(app, "shopify");
      expect(res.status).toBe(200);
      expect(json.state).toEqual({ status: "awaiting-redirect", url: SHOPIFY_INSTALL_URL });
    });

    const brokered = {
      beginRedirect: async () => "https://broker.example/authorize",
      redeem: async (): Promise<never> => {
        throw new Error("Not redeemed in this test.");
      },
    };

    it("starts GitHub through the setup, which a client follows by its cid", async () => {
      const { app, registry } = harness();
      registry.register(makeOAuthProviderDescriptor("github", brokered, NO_POSTED_EVENTS));
      const { res, json } = await startAt(app, "github");
      expect(res.status).toBe(200);
      expect(json.cid).toBeTruthy();
      await rs.waitFor(async () => {
        const poll = await app.request(`/setups/${json.cid}`);
        const { state } = (await poll.json()) as { state: { status: string; url?: string } };
        expect(state).toEqual({
          status: "awaiting-redirect",
          url: "https://broker.example/authorize",
        });
      });
    });

    it("says why it cannot start while this Rome has no Rome Cloud", async () => {
      delete process.env.PANTHEON_BASE_ORIGIN;
      delete process.env.PANTHEON_DOMAIN;
      const { app, registry } = harness();
      registry.register(oauthDescriptor("shopify"));
      const { res, json } = await startAt(app, "shopify");
      expect(res.status).toBe(409);
      expect(json.error).toMatch(/Rome Cloud/);
    });
  });
});

describe("requestRomeCloudAccount", () => {
  it("names a member's Rome Cloud account, and never a community account's platform id", async () => {
    const member = { kind: "visitor" as const, accountId: "acct-ada", email: "ada@example.com" };
    expect(await runWithSessionActor(member, requestRomeCloudAccount)).toBe("acct-ada");
    const community = {
      kind: "community" as const,
      account: { platform: "discord", id: "tao" },
      installationId: "inst-1",
      role: "member" as const,
    };
    expect(await runWithSessionActor(community, requestRomeCloudAccount)).toBeUndefined();
  });
});
