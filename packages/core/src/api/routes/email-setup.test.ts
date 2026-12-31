// The Email setup, driven through the real
// SetupSession runtime and, end-to-end, through the generic setup routes over a
// real ConnectionRegistry (no network: fake MailProvider).
//
// Seams under test:
//   1. makeEmailSetup's coroutine — show progress → `person.step` →
//      pure-config settings write → terminal grant — observed via the
//      session's poll-able state and the single commit call.
//   2. The cutover surface — enable via POST
//      /connections/email/grants/inbox/setup + poll, tear down via the
//      registry-native DELETE /connections/:id/grants/inbox — including the
//      lifecycle rule that `guardianEmail` config survives revoke.
//   3. autoConnectEmail — the same terminal write without the Connect click,
//      which never touches an existing email connection.

import { ownAccountConnected } from "../../access/application/own-account-connect.js";
import { createHmac } from "node:crypto";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { ApprovalsRepository } from "../../apps/repositories/approvals.js";
import { connectionsRoutes } from "./connections.js";
import { setupsRoutes } from "./setups.js";
import type { ApiDeps } from "../deps.js";
import { SettingsRepository } from "../../db/repositories/settings.js";
import { createTestDb } from "../../test/db.js";
import type {
  MailProvider,
  RomeMailEvent,
  RomeMailMessage,
} from "../../connections/kinds/email/rome-cloud-mail.js";
import { ConnectionRegistry } from "../../connections/registry.js";
import { DrizzleConnectionsRepository } from "../../connections/repository-db.js";
import { SetupManager } from "../../connections/setup/manager.js";
import { SetupSession } from "../../connections/setup/session.js";
import type { SetupGrant } from "../../connections/setup/types.js";
import {
  autoConnectEmail,
  makeEmailDescriptor,
  emailMessaging,
  makeEmailSetup,
} from "../../connections/kinds/email/descriptor.js";
import { hearAll } from "../../test/fake-connections.js";

const EMAIL_ADDRESS = "slug@mail.romeos.cc";
const EMAIL_SECRET = "setup-inbound-secret";

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** In-memory settings store shaped like the SettingsRepository surface the
 *  setup consumes. */
function makeSettingsStore(initial?: Record<string, unknown>) {
  const values = new Map<string, unknown>();
  if (initial) values.set("email", initial);
  return {
    values,
    repo: {
      get: async <T>(key: string): Promise<T | null> => (values.get(key) as T | undefined) ?? null,
      set: async (key: string, value: unknown): Promise<void> => {
        values.set(key, value);
      },
    },
  };
}

// Rome Cloud gives the address, so the setup runs only on a Rome linked to it.
beforeEach(() => {
  rs.stubEnv("PANTHEON_BASE_ORIGIN", "https://rome-cloud.example");
});
afterEach(() => {
  rs.unstubAllEnvs();
});

describe("makeEmailSetup (coroutine)", () => {
  it("shows provisioning progress, then grants the provisioned coordinates + email account", async () => {
    const provision = deferred<{ address: string; inboundSecret: string }>();
    const { values, repo } = makeSettingsStore();
    const fn = makeEmailSetup({ provision: () => provision.promise, settings: repo });
    let rowAtCommit: unknown;
    const commit = rs.fn(async (_c: SetupGrant, _s: AbortSignal) => {
      rowAtCommit = values.get("email");
    });
    const session = new SetupSession({ fn, commit });

    await session.started();
    // The park while provision is in flight renders the progress view.
    expect(session.state.status).toBe("presenting");
    if (session.state.status === "presenting") {
      expect(session.state.view.progress).toBe(true);
    }

    provision.resolve({ address: EMAIL_ADDRESS, inboundSecret: EMAIL_SECRET });
    await rs.waitFor(() => expect(session.state.status).toBe("done"));
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit.mock.calls[0][0]).toEqual({
      access: {
        credential: {
          material: { address: EMAIL_ADDRESS, inboundSecret: EMAIL_SECRET },
          expiresAt: "never",
        },
        account: expect.objectContaining({ id: EMAIL_ADDRESS, email: EMAIL_ADDRESS }),
        noSignIn: true,
      },
      summary: {
        title: "Your Rome Email is connected",
        body: [`Your agent's address is ${EMAIL_ADDRESS}.`],
      },
    });

    // The settings row is pure config, and it landed BEFORE the grant (the
    // row the fresh adapter epoch reads at start()).
    expect(rowAtCommit).toEqual({ enabled: true });
    expect(values.get("email")).toEqual({ enabled: true });
  });

  it("preserves guardianEmail config and strips stale legacy credential fields from the row", async () => {
    const { values, repo } = makeSettingsStore({
      enabled: false,
      guardianEmail: "g@example.com",
      // A pre-4c row could still carry credential fields; the setup's config
      // write must not let them survive.
      address: "stale@mail.romeos.cc",
      inboundSecret: "stale-secret",
    });
    const fn = makeEmailSetup({
      provision: async () => ({ address: EMAIL_ADDRESS, inboundSecret: EMAIL_SECRET }),
      settings: repo,
    });
    const session = new SetupSession({ fn, commit: async () => {} });
    await session.started();
    await rs.waitFor(() => expect(session.state.status).toBe("done"));

    expect(values.get("email")).toEqual({ enabled: true, guardianEmail: "g@example.com" });
  });

  it("fails the setup on a provision error — no config write, no commit", async () => {
    const { values, repo } = makeSettingsStore();
    const fn = makeEmailSetup({
      provision: async () => {
        throw new Error("could not reach Rome Cloud mail API: ECONNRESET");
      },
      settings: repo,
    });
    const commit = rs.fn(async () => {});
    const session = new SetupSession({ fn, commit });
    await session.started();

    await rs.waitFor(() => expect(session.state.status).toBe("failed"));
    expect(session.state).toEqual({
      status: "failed",
      reason: "could not reach Rome Cloud mail API: ECONNRESET",
    });
    expect(commit).not.toHaveBeenCalled();
    expect(values.has("email")).toBe(false);
  });

  it("cancel interrupts an in-flight provision — cancelled, zero durable state", async () => {
    const provision = deferred<{ address: string; inboundSecret: string }>();
    const { values, repo } = makeSettingsStore();
    const fn = makeEmailSetup({ provision: () => provision.promise, settings: repo });
    const commit = rs.fn(async () => {});
    const session = new SetupSession({ fn, commit });
    await session.started();

    const state = await session.cancel();
    expect(state).toEqual({ status: "cancelled" });
    expect(commit).not.toHaveBeenCalled();
    expect(values.has("email")).toBe(false);
  });
});

// End-to-end over the generic routes (real registry, drizzle ledger, fake mail)

const SAME_ORIGIN = { "sec-fetch-site": "same-origin" };

function makeMailProvider(provisionMock: ReturnType<typeof rs.fn>): MailProvider {
  return {
    provision: provisionMock as unknown as MailProvider["provision"],
    send: async () => ({ messageId: "m_out", threadId: "t_out" }),
    getMessage: async (id: string): Promise<RomeMailMessage> => ({
      id,
      threadId: "t1",
      receivedAt: new Date(0).toISOString(),
      body: { markdown: "hello from the full body" },
      attachments: [],
      hasAttachment: false,
      provider: "agentmail",
      providerMessageId: id,
      mailboxAddress: EMAIL_ADDRESS,
      direction: "inbound",
      authentication: { authenticated: true, spam: false, blocked: false },
      labels: [],
    }),
    getAttachment: async () => ({
      downloadUrl: "https://example.com/x",
      expiresAt: new Date(0).toISOString(),
      size: 0,
    }),
    listMessages: async () => ({ messages: [], nextPageToken: undefined }),
  };
}

function emailEvent(): RomeMailEvent {
  return {
    type: "message.received",
    provider: "agentmail",
    mailboxAddress: EMAIL_ADDRESS,
    id: "evt_1",
    providerMessageId: "msg_1",
    threadId: "t1",
    from: [{ name: "Guardian", email: "guardian@example.com" }],
    to: [{ email: EMAIL_ADDRESS }],
    subject: "Hi",
    preview: "preview text",
    receivedAt: new Date(0).toISOString(),
    hasAttachment: false,
    attachments: [],
    authentication: { authenticated: true, spam: false, blocked: false },
    labels: ["received", "unread"],
  };
}

function signEmail(raw: string): string {
  return createHmac("sha256", EMAIL_SECRET).update(raw).digest("hex");
}

const openTestDbs: Array<() => void> = [];
afterEach(() => {
  while (openTestDbs.length > 0) openTestDbs.pop()?.();
});

function makeSetupApp() {
  const { db: testDb, close } = createTestDb();
  openTestDbs.push(close);
  const settingsRepo = new SettingsRepository(testDb);
  const provisionMock = rs.fn(async () => ({
    address: EMAIL_ADDRESS,
    inboundSecret: EMAIL_SECRET,
  }));
  // Fault injection at the persistence seam: while armed, the ledger's
  // writeGrant (the credential write inside `grant`'s terminal transaction)
  // throws, so the whole grant transaction rolls back AFTER provisioning
  // succeeded — the placeholder mint reverts with it.
  let grantWriteFailures = 0;
  const realLedger = new DrizzleConnectionsRepository(testDb);
  const ledger = new Proxy(realLedger, {
    get(target, prop, receiver) {
      if (prop === "save") {
        return (...args: Parameters<DrizzleConnectionsRepository["save"]>) => {
          if (grantWriteFailures > 0 && args[1].grant.state !== "unauthorized") {
            grantWriteFailures--;
            throw new Error("store write failed (injected)");
          }
          return target.save(...args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const registry = new ConnectionRegistry({ repository: ledger });
  registry.register(
    makeEmailDescriptor({
      provider: makeMailProvider(provisionMock),
      settingsRepo,
      ownerEmailResolver: async () => undefined,
    }),
    {
      messaging: emailMessaging({
        provider: makeMailProvider(provisionMock),
        settingsRepo,
        ownerEmailResolver: async () => undefined,
      }),
    },
  );
  const setupManager = new SetupManager({
    registry,
    participant: ownAccountConnected(),
  });
  const deps = {
    settingsRepo,
    connectionRegistry: registry,
    setupManager,
    db: testDb,
    approvalsRepo: new ApprovalsRepository(testDb),
  } as unknown as ApiDeps;
  const app = new Hono().route("/", setupsRoutes(deps)).route("/", connectionsRoutes(deps));
  return {
    app,
    registry,
    settingsRepo,
    provisionMock,
    failNextGrantWrite: () => grantWriteFailures++,
  };
}

/** Start (or restart) the email setup and poll it to a terminal state. */
async function runSetup(app: Hono, idOrKind = "email") {
  const started = await app.request(`/connections/${idOrKind}/grants/inbox/setup`, {
    method: "POST",
    headers: { ...SAME_ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  expect(started.status).toBe(200);
  const { cid } = (await started.json()) as { cid: string };
  let state: { status: string; reason?: string } = { status: "unknown" };
  await rs.waitFor(async () => {
    const res = await app.request(`/setups/${cid}`);
    expect(res.status).toBe(200);
    ({ state } = (await res.json()) as { state: { status: string; reason?: string } });
    expect(["done", "failed", "cancelled"]).toContain(state.status);
  });
  return { cid, state };
}

describe("Email cutover — generic setup routes + registry-native teardown", () => {
  it("enables end-to-end: provisions, grants the inbox grant, unlocks Talk, delivers signed mail — no credential in settings", async () => {
    const { app, registry, settingsRepo, provisionMock } = makeSetupApp();

    const { state } = await runSetup(app);
    expect(state.status).toBe("done");
    expect(provisionMock).toHaveBeenCalledTimes(1);

    const conn = registry.find("email")[0];
    expect(conn.grantState()).toBe("authorized");
    expect(conn.isUnlocked("chat")).toBe(true);

    // The provisioned address renders from the account.
    const list = await app.request("/connections");
    const { connections } = (await list.json()) as {
      connections: Array<{
        connectionKind: string;
        display: Record<string, { email: string | null }>;
      }>;
    };
    const email = connections.find((c) => c.connectionKind === "email");
    expect(email?.display.access?.email).toBe(EMAIL_ADDRESS);

    // The settings row is pure config — no credential fields ever landed there.
    expect(await settingsRepo.get("email")).toEqual({ enabled: true });

    // Hello mail: a signed inbound deposit dispatches through the live Talk.
    const received: unknown[] = [];
    hearAll(registry, async (m) => {
      received.push(m);
      return;
    });
    const raw = JSON.stringify(emailEvent());
    const result = (await registry.ingest(conn.id, {
      rawBody: raw,
      signature: signEmail(raw),
    })) as { status: string };
    expect(result.status).toBe("dispatched");
    expect(received).toHaveLength(1);
  });

  it("disconnecting ends the connection while guardianEmail config survives; a fresh setup re-provisions", async () => {
    const { app, registry, settingsRepo, provisionMock } = makeSetupApp();
    // A configured guardian address predates the connect (e.g. adapter
    // self-heal) — the lifecycle rule says it must ride out revoke.
    await settingsRepo.set("email", { enabled: true, guardianEmail: "g@example.com" });

    await runSetup(app);
    const conn = registry.find("email")[0];
    expect(conn.grantState()).toBe("authorized");

    const del = await app.request(`/connections/${conn.id}`, {
      method: "DELETE",
      headers: SAME_ORIGIN,
    });
    expect(del.status).toBe(200);
    expect(registry.find("email")).toHaveLength(0);
    expect(conn.isUnlocked("chat")).toBe(false);
    // guardianEmail rides the settings row, which the teardown never touches.
    expect(await settingsRepo.get("email")).toEqual({
      enabled: true,
      guardianEmail: "g@example.com",
    });

    // Connect again → provision runs AGAIN → a fresh working inbox on a new
    // connection.
    const { state } = await runSetup(app);
    expect(state.status).toBe("done");
    expect(provisionMock).toHaveBeenCalledTimes(2);
    const [again] = registry.find("email");
    expect(again.id).not.toBe(conn.id);
    expect(again.grantState()).toBe("authorized");
    expect(again.isUnlocked("chat")).toBe(true);
  });

  it("a failed grant fails the setup (grant stays unauthorized); a retry converges", async () => {
    const { app, registry, failNextGrantWrite } = makeSetupApp();

    failNextGrantWrite();
    const failed = await runSetup(app);
    expect(failed.state.status).toBe("failed");
    const conn = registry.find("email")[0];
    expect(conn?.grantState() ?? "unauthorized").toBe("unauthorized");
    expect(conn?.isUnlocked("chat") ?? false).toBe(false);

    // The failed setup is terminal, so the next start begins fresh and lands.
    const retried = await runSetup(app);
    expect(retried.state.status).toBe("done");
    const after = registry.find("email")[0];
    expect(after.grantState()).toBe("authorized");
    expect(after.isUnlocked("chat")).toBe(true);
  });
});

describe("autoConnectEmail", () => {
  const inbox = { address: EMAIL_ADDRESS, inboundSecret: EMAIL_SECRET };

  it("provisions and grants the inbox grant when no email connection exists", async () => {
    const { registry, settingsRepo } = makeSetupApp();
    const provision = rs.fn(async () => inbox);

    expect(await autoConnectEmail({ registry, provision, settings: settingsRepo })).toBe(true);

    expect(provision).toHaveBeenCalledTimes(1);
    const conns = registry.find("email");
    expect(conns).toHaveLength(1);
    expect(conns[0].grantState()).toBe("authorized");
    expect(conns[0].isUnlocked("chat")).toBe(true);
    expect(await settingsRepo.get("email")).toEqual({ enabled: true });
  });

  it("never reconnects email the guardian disconnected", async () => {
    const { app, registry, settingsRepo } = makeSetupApp();
    await runSetup(app);
    const conn = registry.find("email")[0];
    await app.request(`/connections/${conn.id}`, {
      method: "DELETE",
      headers: SAME_ORIGIN,
    });
    const provision = rs.fn(async () => inbox);

    expect(await autoConnectEmail({ registry, provision, settings: settingsRepo })).toBe(false);

    expect(provision).not.toHaveBeenCalled();
    expect(registry.find("email")).toHaveLength(0);
  });

  it("never reconnects email the guardian removed, though no connection is left", async () => {
    const { app, registry, settingsRepo } = makeSetupApp();
    await runSetup(app);
    const conn = registry.find("email")[0];
    const del = await app.request(`/connections/${conn.id}`, {
      method: "DELETE",
      headers: SAME_ORIGIN,
    });
    expect(del.status).toBe(200);
    expect(registry.find("email")).toHaveLength(0);
    const provision = rs.fn(async () => inbox);

    expect(await autoConnectEmail({ registry, provision, settings: settingsRepo })).toBe(false);

    expect(provision).not.toHaveBeenCalled();
    expect(registry.find("email")).toHaveLength(0);
  });

  it("connects on a later call after a failed provision", async () => {
    const { registry, settingsRepo } = makeSetupApp();
    const failing = async (): Promise<typeof inbox> => {
      throw new Error("Rome Cloud mail API /api/instance/mail/provision failed (502)");
    };
    await expect(
      autoConnectEmail({ registry, provision: failing, settings: settingsRepo }),
    ).rejects.toThrow("failed (502)");

    expect(
      await autoConnectEmail({ registry, provision: async () => inbox, settings: settingsRepo }),
    ).toBe(true);
    expect(registry.find("email")[0].grantState()).toBe("authorized");
  });

  it("yields to a Connect click that commits while the provision is in flight", async () => {
    const { app, registry, settingsRepo } = makeSetupApp();
    const provision = deferred<{ address: string; inboundSecret: string }>();
    const auto = autoConnectEmail({
      registry,
      provision: () => provision.promise,
      settings: settingsRepo,
    });

    const { state } = await runSetup(app);
    expect(state.status).toBe("done");
    provision.resolve(inbox);

    expect(await auto).toBe(false);
    expect(registry.find("email")).toHaveLength(1);
  });

  it("never reconnects email the guardian connected and removed while the provision was in flight", async () => {
    const { app, registry, settingsRepo } = makeSetupApp();
    const provision = deferred<{ address: string; inboundSecret: string }>();
    const auto = autoConnectEmail({
      registry,
      provision: () => provision.promise,
      settings: settingsRepo,
    });

    await runSetup(app);
    const conn = registry.find("email")[0];
    const del = await app.request(`/connections/${conn.id}`, {
      method: "DELETE",
      headers: SAME_ORIGIN,
    });
    expect(del.status).toBe(200);
    provision.resolve(inbox);

    expect(await auto).toBe(false);
    expect(registry.find("email")).toHaveLength(0);
  });

  it("rejects on a provision error and leaves no connection behind", async () => {
    const { registry, settingsRepo } = makeSetupApp();
    const provision = async () => {
      throw new Error("Rome Cloud mail API /api/instance/mail/provision failed (409)");
    };

    await expect(autoConnectEmail({ registry, provision, settings: settingsRepo })).rejects.toThrow(
      "failed (409)",
    );
    expect(registry.find("email")).toHaveLength(0);
    expect(await settingsRepo.get("email")).toBeNull();
  });
});
