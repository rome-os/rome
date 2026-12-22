import { createHmac } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { AppDbContext, RomeAppApiRequest, RomeAppContext } from "@rome-os/app-runtime";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";

import { EventsRepo } from "./events-repo.js";
import { createApiHandler } from "./index.js";
import { SettingsStore } from "./settings-store.js";

const DEPOSIT_SECRET = "deposit_secret_for_composio_tests_0123456789";
const TRIGGER_SLUG = "LINEAR_ISSUE_CREATED_TRIGGER";

// A deposit as Rome Cloud's Composio gateway makes it: `{ id, event }`, signed
// with the instance's deposit secret.
function deposit(
  secret = DEPOSIT_SECRET,
  path = ["webhook", "composio"],
  id = "evt_deposit_test",
): RomeAppApiRequest {
  const body = JSON.stringify({
    id: "msg_deposit_test",
    event: {
      id,
      type: "composio.trigger.message",
      metadata: { trigger_slug: TRIGGER_SLUG },
      data: { title: "Fixture issue" },
    },
  });
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  return {
    path,
    method: "POST",
    headers: { "x-rome-composio": "1", "x-rome-composio-signature": signature },
    query: new URLSearchParams(),
    body: new TextEncoder().encode(body),
  } as RomeAppApiRequest;
}

describe("Composio deposits from Rome Cloud", () => {
  let sqlite: Database.Database;
  let db: AppDbContext;
  let ctx: RomeAppContext;
  let events: EventsRepo;
  let runAction: ReturnType<typeof rs.fn>;
  let triggerType: () => unknown;

  beforeEach(async () => {
    sqlite = new Database(":memory:");
    const connection = drizzle(sqlite) as unknown as BetterSQLite3Database<Record<string, never>>;
    migrate(connection, {
      migrationsFolder: fileURLToPath(new URL("../db/migrations", import.meta.url)),
      migrationsTable: "__drizzle_migrations_app_connector",
    });
    db = { connection, tablePrefix: "connector", tableName: (name) => `connector__${name}` };
    await new SettingsStore(db).set("composioDepositSecret", DEPOSIT_SECRET);
    events = new EventsRepo(db);
    triggerType = () => ({
      status: "ok",
      data: { slug: TRIGGER_SLUG, toolkit: { slug: "linear" } },
    });
    runAction = rs.fn(async (name: string) =>
      name === "core:composio" ? triggerType() : { status: "ok" },
    );
    ctx = {
      db,
      runAction,
      log: { warn: rs.fn(), error: rs.fn(), info: rs.fn() },
    } as unknown as RomeAppContext;
  });

  afterEach(() => {
    sqlite.close();
  });

  const published = () =>
    runAction.mock.calls.filter(([name]) => name === "system:publish_event").map(([, a]) => a);

  it("keeps a signed deposit retryable while Composio is unreachable, and stores it once after", async () => {
    triggerType = () => ({ status: "error", error: "composio_unavailable: Rome Cloud is down." });
    const rejected = await createApiHandler(ctx).handle(deposit());
    expect(rejected.status).toBe(500);
    expect(await events.listEvents({ limit: 10 })).toEqual([]);

    triggerType = () => ({
      status: "ok",
      data: { slug: TRIGGER_SLUG, toolkit: { slug: "linear" } },
    });
    const recovered = await createApiHandler(ctx).handle(deposit());
    await expect(recovered.json()).resolves.toEqual({ ok: true, deduped: false });
    expect(await events.listEvents({ limit: 10 })).toHaveLength(1);
    await rs.waitFor(() => expect(published()).toHaveLength(1));
    expect(published()[0]).toEqual({
      name: "provider:event:linear.linear_issue_created_trigger",
      id: "evt_deposit_test",
      source: "connector",
      payload: { title: "Fixture issue", _deliveryId: "evt_deposit_test" },
    });

    const repeat = await createApiHandler(ctx).handle(deposit());
    await expect(repeat.json()).resolves.toEqual({ ok: true, deduped: true });
    expect(await events.listEvents({ limit: 10 })).toHaveLength(1);
  });

  it("takes a deposit on the bare webhook route by its header", async () => {
    const response = await createApiHandler(ctx).handle(deposit(DEPOSIT_SECRET, ["webhook"]));
    expect(response.status).toBe(200);
    expect(await events.listEvents({ limit: 10 })).toHaveLength(1);
  });

  it("takes no path that names no service", async () => {
    const response = await createApiHandler(ctx).handle(
      deposit(DEPOSIT_SECRET, ["webhook", "nope"]),
    );
    expect(response.status).toBe(404);
    expect(await events.listEvents({ limit: 10 })).toEqual([]);
  });

  it("acks a deposit while its publish still waits for a worker, then publishes it", async () => {
    let finishPublish!: () => void;
    runAction.mockImplementation((name: string) =>
      name === "core:composio"
        ? triggerType()
        : new Promise((resolve) => {
            finishPublish = () => resolve({ status: "ok" });
          }),
    );

    const response = await createApiHandler(ctx).handle(deposit());
    expect(response.status).toBe(200);
    await rs.waitFor(() => expect(published()).toHaveLength(1));

    finishPublish();
    await rs.waitFor(() =>
      expect(
        sqlite.prepare("SELECT published_at FROM connector__emitted_events").get(),
      ).toMatchObject({ published_at: expect.any(Number) }),
    );
  });

  it("retries an event left unpublished on a deposit after its backoff", async () => {
    let refusals = 1;
    runAction.mockImplementation(async (name: string) => {
      if (name === "core:composio") return triggerType();
      if (refusals-- > 0) throw new Error("Action worker capacity reached (max 8 live workers)");
      return { status: "ok" };
    });

    await createApiHandler(ctx).handle(deposit());
    await rs.waitFor(() => expect(ctx.log.warn).toHaveBeenCalledOnce());
    // Fast-forward past the backoff.
    sqlite.prepare("UPDATE connector__emitted_events SET next_attempt_at = 0").run();
    await createApiHandler(ctx).handle(deposit(DEPOSIT_SECRET, undefined, "evt_second"));

    await rs.waitFor(() => expect(published()).toHaveLength(3));
    await rs.waitFor(() =>
      expect(
        sqlite
          .prepare("SELECT count(*) AS n FROM connector__emitted_events WHERE published_at IS NULL")
          .get(),
      ).toEqual({ n: 0 }),
    );
  });

  it("drops a deposit signed with another secret without asking Composio", async () => {
    const response = await createApiHandler(ctx).handle(deposit("another_secret"));
    expect(response.status).toBe(401);
    expect(runAction).not.toHaveBeenCalled();
    expect(await events.listEvents({ limit: 10 })).toEqual([]);
  });

  it("drops a deposit when this Rome never subscribed, so has no secret", async () => {
    sqlite.exec("DELETE FROM connector__settings");
    const response = await createApiHandler(ctx).handle(deposit());
    expect(response.status).toBe(401);
    expect(await events.listEvents({ limit: 10 })).toEqual([]);
  });
});
