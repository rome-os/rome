import { createHmac } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { type BetterSQLite3Database, drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import type { AppDbContext } from "@rome-os/app-runtime";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { handleMicrosoftDeposit } from "../../../api/microsoft-webhook.js";
import { emittedEvents } from "../../../db/schema.js";
import { SettingsStore } from "../../../api/settings-store.js";
import type { WatchEnv } from "../../types.js";
import { createMicrosoftAdapter, MICROSOFT_WATCHABLE } from "./index.js";
import { normalizeOutlookMail } from "./normalize.js";
import { baseline, INBOX_DELTA_PATH, OUTLOOK_NEW_MESSAGE_EVENT, syncMailbox } from "./sync.js";

const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../../db/migrations");
const MAILBOX = "https://relay.test/h/mailbox.signature";
const ME = "mei@contoso.com";
const MAILBOX_ID = "6f0e4a2b-8c1d-4e5f-9a0b-1c2d3e4f5a6b";
const DELTA = `core:outlook_read ${INBOX_DELTA_PATH}`;
const NOW = new Date("2026-12-15T20:00:00.000Z");
const SINCE = "2026-12-15T19:59:00.000Z";
const GRAPH = "https://graph.microsoft.com/v1.0/me/mailFolders('inbox')/messages/delta";

type Result = { status: string; data?: unknown; error?: string };
type Handler = (args: Record<string, unknown>) => Result | Promise<Result>;

function makeDb(): { db: AppDbContext; close: () => void } {
  const sqlite = new Database(":memory:");
  const connection = drizzle(sqlite) as unknown as BetterSQLite3Database<Record<string, never>>;
  migrate(connection, {
    migrationsFolder: MIGRATIONS_DIR,
    migrationsTable: "__drizzle_migrations_app_connector",
  });
  return {
    db: { connection, tablePrefix: "connector", tableName: (name) => `connector__${name}` },
    close: () => sqlite.close(),
  };
}

/** An outlook_read answer as core gives it: Graph's reply and the connection that read it. */
const read = (data: unknown, connectionId = "microsoft-1"): Result => ({
  status: "ok",
  data: { status: 200, data, headers: {}, connectionId },
});
/** A delta page: new messages, and the link that says where to read next. */
const page = (
  value: unknown[],
  link: { delta?: string; next?: string } = { delta: "d1" },
  connectionId?: string,
) =>
  read(
    {
      value,
      ...(link.delta ? { "@odata.deltaLink": `${GRAPH}?$deltatoken=${link.delta}` } : {}),
      ...(link.next ? { "@odata.nextLink": `${GRAPH}?$skiptoken=${link.next}` } : {}),
    },
    connectionId,
  );
const message = (id: string, receivedDateTime = "2026-12-15T20:01:00Z") => ({
  id,
  receivedDateTime,
});

let db: AppDbContext;
let close: () => void;
let handlers: Record<string, Handler>;
let calls: { name: string; args: Record<string, unknown> }[];
const log = { info: rs.fn(), warn: rs.fn(), error: rs.fn(), debug: rs.fn() };
const ctx = () =>
  ({
    db,
    log,
    runAction: async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      const key = name === "core:outlook_read" ? `${name} ${String(args.path)}` : name;
      const handler = handlers[key];
      if (!handler) throw new Error(`unexpected ${key}`);
      return handler(args);
    },
  }) as never;
const env = (relay: string | null = MAILBOX): WatchEnv =>
  ({
    app: { appContext: ctx() },
    relayDepositUrl: async () => relay,
    relayEndpointUrl: async (service: string) => relay && `${relay}/apps/connector/${service}`,
  }) as unknown as WatchEnv;
const stored = async () =>
  (await db.connection.select().from(emittedEvents)).map((row) => ({
    eventId: row.eventId,
    topic: row.topic,
    payload: JSON.parse(row.payloadJson),
  }));
const cursor = async () =>
  JSON.parse((await new SettingsStore(db).get("microsoftDelta")) ?? "{}") as Record<
    string,
    {
      link: { round: string; state: Record<string, string> } | null;
      since: string;
      floor?: string;
      connectionId: string;
    }
  >;
const start = (connectionId = "microsoft-1") =>
  baseline({ db }, { mailboxId: MAILBOX_ID, emailAddress: ME, connectionId }, NOW);

beforeEach(() => {
  ({ db, close } = makeDb());
  calls = [];
  handlers = { "system:publish_event": () => ({ status: "ok" }) };
});
afterEach(() => close());

describe("syncMailbox", () => {
  it("ends the first round with only mail received since the watch began, then reads from its delta link", async () => {
    await start();
    handlers[DELTA] = () => page([message("m1")]);
    expect(await syncMailbox(ctx(), MAILBOX_ID.toUpperCase())).toEqual({ kind: "read", stored: 1 });
    expect(calls[0].args).toEqual({
      path: INBOX_DELTA_PATH,
      query: {
        changeType: "created",
        $select: "id,receivedDateTime",
        $filter: `receivedDateTime ge ${SINCE}`,
      },
    });
    expect(await stored()).toEqual([
      {
        eventId: `microsoft:${MAILBOX_ID}:m1`,
        topic: "provider:event:microsoft.outlook_new_message",
        payload: { mailboxId: MAILBOX_ID, emailAddress: ME, messageId: "m1" },
      },
    ]);
    expect((await cursor())[MAILBOX_ID].link).toEqual({
      round: "delta",
      state: { $deltatoken: "d1" },
    });
    // A repeated notification reads from the delta link and stores nothing twice.
    handlers[DELTA] = () => page([message("m1")], { delta: "d2" });
    expect(await syncMailbox(ctx(), MAILBOX_ID)).toEqual({ kind: "read", stored: 0 });
    expect(calls.at(-1)?.args).toEqual({ path: INBOX_DELTA_PATH, query: { $deltatoken: "d1" } });
    expect((await cursor())[MAILBOX_ID].link).toEqual({
      round: "delta",
      state: { $deltatoken: "d2" },
    });
  });

  it("skips removals and changes to mail received before the watch, such as a message marked read", async () => {
    await start();
    handlers[DELTA] = () =>
      page([
        { id: "gone", "@removed": { reason: "deleted" } },
        message("old", "2026-12-01T08:00:00Z"),
        { id: "no-date" },
        message("new"),
      ]);
    expect(await syncMailbox(ctx(), MAILBOX_ID)).toEqual({ kind: "read", stored: 1 });
    expect((await stored()).map((row) => row.eventId)).toEqual([`microsoft:${MAILBOX_ID}:new`]);
  });

  it("reads on from a delta link that carries a skip token", async () => {
    await start();
    handlers[DELTA] = () =>
      read({ value: [], "@odata.deltaLink": `${GRAPH}?$skiptoken=after-round` });
    await syncMailbox(ctx(), MAILBOX_ID);
    expect((await cursor())[MAILBOX_ID].link).toEqual({
      round: "delta",
      state: { $skiptoken: "after-round" },
    });
    await syncMailbox(ctx(), MAILBOX_ID);
    expect(calls.at(-1)?.args).toEqual({
      path: INBOX_DELTA_PATH,
      query: { $skiptoken: "after-round" },
    });
  });

  it("reads every page of a round", async () => {
    await start();
    handlers[DELTA] = (args) =>
      (args.query as { $skiptoken?: string }).$skiptoken === "p2"
        ? page([message("m2")], { delta: "d9" })
        : page([message("m1")], { next: "p2" });
    expect(await syncMailbox(ctx(), MAILBOX_ID)).toEqual({ kind: "read", stored: 2 });
    expect((await cursor())[MAILBOX_ID].link).toEqual({
      round: "delta",
      state: { $deltatoken: "d9" },
    });
  });

  it("goes on from the page it stopped at when a round is longer than one read takes", async () => {
    await start();
    let served = 0;
    handlers[DELTA] = () => {
      served++;
      return served < 60 ? page([message(`m${served}`)], { next: `p${served}` }) : page([], {});
    };
    expect(await syncMailbox(ctx(), MAILBOX_ID)).toEqual({ kind: "read", stored: 50 });
    expect((await cursor())[MAILBOX_ID].link).toEqual({
      round: "next",
      state: { $skiptoken: "p50" },
    });
    await syncMailbox(ctx(), MAILBOX_ID);
    expect(
      calls.find((c) => (c.args.query as { $skiptoken?: string })?.$skiptoken === "p50"),
    ).toBeTruthy();
  });

  it("reads nothing for a mailbox this Rome does not watch", async () => {
    expect(await syncMailbox(ctx(), "0003bffd")).toEqual({ kind: "not_watched" });
    expect(calls).toEqual([]);
  });

  it("starts a new round from where the last one ended when Graph no longer knows the delta token", async () => {
    await start();
    handlers[DELTA] = () => page([], { delta: "d1" });
    await syncMailbox(ctx(), MAILBOX_ID);
    const { floor } = (await cursor())[MAILBOX_ID];
    handlers[DELTA] = () => ({ status: "error", error: "Microsoft Graph returned HTTP 410." });
    handlers["core:outlook_read /v1.0/me"] = () => read({ id: MAILBOX_ID, mail: ME });
    expect(await syncMailbox(ctx(), MAILBOX_ID)).toEqual({ kind: "restarted" });
    const restarted = (await cursor())[MAILBOX_ID];
    expect(restarted.link).toBeNull();
    expect(restarted.since).toBe(floor);
  });

  it("never restarts from before the watch began, even in its first hour", async () => {
    await baseline(
      { db },
      { mailboxId: MAILBOX_ID, emailAddress: ME, connectionId: "microsoft-1" },
    );
    const { since } = (await cursor())[MAILBOX_ID];
    handlers[DELTA] = () => page([], { delta: "d1" });
    await syncMailbox(ctx(), MAILBOX_ID);
    handlers[DELTA] = () => ({ status: "error", error: "Microsoft Graph returned HTTP 410." });
    handlers["core:outlook_read /v1.0/me"] = () => read({ id: MAILBOX_ID, mail: ME });
    await syncMailbox(ctx(), MAILBOX_ID);
    expect((await cursor())[MAILBOX_ID].since).toBe(since);
  });

  it("starts a new round when Graph refuses the token with another 40X", async () => {
    for (const error of [
      "Microsoft Graph returned HTTP 400 (syncStateNotFound).",
      "Microsoft Graph returned HTTP 400.",
      "Microsoft Graph returned HTTP 404.",
      "Microsoft Graph returned HTTP 403 (syncStateInvalid).",
    ]) {
      await start("other");
      await start();
      handlers[DELTA] = () => page([], { delta: "d1" });
      await syncMailbox(ctx(), MAILBOX_ID);
      handlers[DELTA] = () => ({ status: "error", error });
      handlers["core:outlook_read /v1.0/me"] = () => read({ id: MAILBOX_ID, mail: ME });
      expect(await syncMailbox(ctx(), MAILBOX_ID)).toEqual({ kind: "restarted" });
    }
    // The first round has no token to refuse: its 400 is a real error.
    await start("other");
    await start();
    handlers[DELTA] = () => ({ status: "error", error: "Microsoft Graph returned HTTP 400." });
    await expect(syncMailbox(ctx(), MAILBOX_ID)).rejects.toThrow(/could not be read/);
  });

  it("restarts from where the watch began when no round has ended yet", async () => {
    // Begun now: a restart reaches back at most a day from the real clock.
    await baseline(
      { db },
      { mailboxId: MAILBOX_ID, emailAddress: ME, connectionId: "microsoft-1" },
      new Date(),
    );
    const { since } = (await cursor())[MAILBOX_ID];
    handlers[DELTA] = () => page([message("m1")], { next: "p1" });
    await syncMailbox(ctx(), MAILBOX_ID);
    handlers[DELTA] = () => ({ status: "error", error: "Microsoft Graph returned HTTP 410." });
    handlers["core:outlook_read /v1.0/me"] = () => read({ id: MAILBOX_ID, mail: ME });
    expect(await syncMailbox(ctx(), MAILBOX_ID)).toEqual({ kind: "restarted" });
    expect((await cursor())[MAILBOX_ID].since).toBe(since);
  });

  it("reaches back at most a day when it restarts after a long gap", async () => {
    await start();
    const cursors = await cursor();
    cursors[MAILBOX_ID].floor = "2026-11-01T00:00:00.000Z";
    await new SettingsStore(db).set("microsoftDelta", JSON.stringify(cursors));
    handlers[DELTA] = () => ({ status: "error", error: "Microsoft Graph returned HTTP 410." });
    handlers["core:outlook_read /v1.0/me"] = () => read({ id: MAILBOX_ID, mail: ME });
    await syncMailbox(ctx(), MAILBOX_ID);
    const since = Date.parse((await cursor())[MAILBOX_ID].since);
    expect(Date.now() - since).toBeLessThanOrEqual(24 * 60 * 60_000 + 1000);
  });

  it("tells an old message only marked read from new mail once a round has ended, even after its event is gone", async () => {
    await start();
    const recent = new Date(Date.now() - 5 * 60_000).toISOString();
    // After the watch began, but over an hour before the last read.
    const earlier = new Date(Date.now() - 75 * 60_000).toISOString();
    handlers[DELTA] = () => page([message("m1", recent)], { delta: "d1" });
    expect(await syncMailbox(ctx(), MAILBOX_ID)).toEqual({ kind: "read", stored: 1 });
    // The event store dropped m1's event, as a busy Rome's does; then both are marked read.
    await db.connection.delete(emittedEvents);
    handlers[DELTA] = () =>
      page(
        [message("m1", recent), message("old", earlier), message("m2", new Date().toISOString())],
        { delta: "d2" },
      );
    // m1 was received within the hour before the last read began, so it counts once more.
    expect(await syncMailbox(ctx(), MAILBOX_ID)).toEqual({ kind: "read", stored: 2 });
    expect((await stored()).map((row) => row.eventId).sort()).toEqual([
      `microsoft:${MAILBOX_ID}:m1`,
      `microsoft:${MAILBOX_ID}:m2`,
    ]);
  });

  it("keeps an id with + or /, and reads it as one path segment", async () => {
    await start();
    handlers[DELTA] = () => page([message("AAMk+a/b=")]);
    await syncMailbox(ctx(), MAILBOX_ID);
    const [event] = await stored();
    expect(event.payload.messageId).toBe("AAMk+a/b=");
    handlers["core:outlook_read /v1.0/me/messages/AAMk%2Ba%2Fb%3D"] = () =>
      read({ id: "AAMk+a/b=", subject: "Hi", from: { emailAddress: { address: "a@b.example" } } });
    expect(await normalizeOutlookMail(ctx(), event.payload, ME)).toMatchObject({
      keep: true,
      event: { id: `microsoft:${ME}:AAMk+a/b=`, subject: "Hi" },
    });
  });

  it("carries on from now when Outlook was connected again to the same mailbox, and drops another's", async () => {
    await start("microsoft-old");
    handlers[DELTA] = () => page([message("m1")]);
    handlers["core:outlook_read /v1.0/me"] = () => read({ id: MAILBOX_ID.toUpperCase() });
    expect(await syncMailbox(ctx(), MAILBOX_ID)).toEqual({ kind: "restarted" });
    expect((await cursor())[MAILBOX_ID]).toMatchObject({ link: null, connectionId: "microsoft-1" });
    expect(await stored()).toEqual([]);

    await start("microsoft-old");
    handlers["core:outlook_read /v1.0/me"] = () => read({ id: "0003bffd" });
    expect(await syncMailbox(ctx(), MAILBOX_ID)).toEqual({ kind: "not_watched" });
    expect((await cursor())[MAILBOX_ID].connectionId).toBe("microsoft-old");
  });

  it("says when Outlook cannot be read until it is connected again", async () => {
    await start();
    for (const error of [
      "outlook_not_connected: Outlook is not connected.",
      "outlook_connection_broken: Outlook connection is unavailable.",
    ]) {
      handlers[DELTA] = () => ({ status: "error", error });
      expect(await syncMailbox(ctx(), MAILBOX_ID)).toEqual({ kind: "no_connection" });
    }
  });

  it("throws when Graph cannot be read, leaving the cursor where it was", async () => {
    await start();
    handlers[DELTA] = () => ({ status: "error", error: "Microsoft Graph returned HTTP 503." });
    await expect(syncMailbox(ctx(), MAILBOX_ID)).rejects.toThrow(/could not be read/);
    expect((await cursor())[MAILBOX_ID].link).toBeNull();
  });

  it("follows only Graph's own links", async () => {
    await start();
    handlers[DELTA] = () =>
      read({ value: [], "@odata.deltaLink": "https://evil.test/delta?$deltatoken=x" });
    await syncMailbox(ctx(), MAILBOX_ID);
    expect((await cursor())[MAILBOX_ID].link).toBeNull();
  });
});

describe("Microsoft deposits", () => {
  const SECRET = "m".repeat(64);
  const sign = (body: string, secret = SECRET) =>
    createHmac("sha256", secret).update(body).digest("hex");
  const deposit = (body: string, signature?: string) =>
    handleMicrosoftDeposit(ctx(), new TextEncoder().encode(body), signature);
  const body = (resubscribe = false) => JSON.stringify({ mailboxId: MAILBOX_ID, resubscribe });

  beforeEach(async () => {
    await new SettingsStore(db).set("microsoftWebhookSecret", SECRET);
    await start();
    handlers[DELTA] = () => page([message("m1")]);
  });

  it("reads what changed for a deposit the gateway signed", async () => {
    const response = await deposit(body(), sign(body()));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, kind: "read", stored: 1 });
    expect(calls.map((call) => call.name)).not.toContain("core:outlook_watch");
  });

  it("renews the subscription first when Graph asked for it", async () => {
    handlers["core:outlook_watch"] = (args) => {
      expect(args).toEqual({ renew: true });
      return { status: "ok" };
    };
    const response = await deposit(body(true), sign(body(true)));
    expect(response.status).toBe(200);
    expect(calls.map((call) => call.name).slice(0, 2)).toEqual([
      "core:outlook_watch",
      "core:outlook_read",
    ]);
  });

  it("still reads what changed when the renewal fails", async () => {
    handlers["core:outlook_watch"] = () => ({
      status: "error",
      error: "outlook_watch_unavailable",
    });
    const response = await deposit(body(true), sign(body(true)));
    expect(await response.json()).toEqual({ ok: true, kind: "read", stored: 1 });
  });

  it("refuses a deposit without this Rome's signature", async () => {
    for (const signature of [undefined, "nope", sign(body(), "other".repeat(13))]) {
      expect((await deposit(body(), signature)).status).toBe(401);
    }
    expect(calls).toEqual([]);
  });

  it("asks for the deposit again when Graph cannot be read", async () => {
    handlers[DELTA] = () => ({ status: "error", error: "Outlook read failed." });
    expect((await deposit(body(), sign(body()))).status).toBe(503);
  });
});

describe("normalizeOutlookMail", () => {
  it("persists the returned immutable id instead of the notification's mutable id", async () => {
    handlers["core:outlook_read /v1.0/me/messages/mutable"] = () =>
      read({ id: "immutable", subject: "Moved later" });
    expect(
      await normalizeOutlookMail(
        ctx(),
        { mailboxId: MAILBOX_ID, emailAddress: ME, messageId: "mutable" },
        ME,
      ),
    ).toMatchObject({
      keep: true,
      event: { id: `microsoft:${ME}:immutable`, messageId: "immutable" },
    });
  });

  const graphMessage = {
    id: "m1",
    conversationId: "thread1",
    receivedDateTime: "2026-12-15T16:00:00Z",
    subject: "Order shipped",
    from: { emailAddress: { name: "Shop", address: "orders@shop.example" } },
    toRecipients: [{ emailAddress: { name: "Mei", address: "Mei@Contoso.com" } }],
    ccRecipients: [],
    bodyPreview: "Your order is on its way",
    webLink: "https://outlook.office365.com/owa/?ItemID=m1",
    isDraft: false,
    inferenceClassification: "other",
    internetMessageHeaders: [{ name: "List-Unsubscribe", value: "<mailto:u@shop.example>" }],
  };

  it("reads the message into the common shape", async () => {
    handlers["core:outlook_read /v1.0/me/messages/m1"] = (args) => {
      expect((args.query as { $select: string }).$select).toContain("internetMessageHeaders");
      return read(graphMessage);
    };
    const result = await normalizeOutlookMail(
      ctx(),
      { mailboxId: MAILBOX_ID, emailAddress: ME, messageId: "m1" },
      ME,
    );
    expect(result).toEqual({
      keep: true,
      event: {
        id: `microsoft:${ME}:m1`,
        source: "microsoft",
        connectionId: "microsoft-1",
        messageId: "m1",
        threadId: "thread1",
        occurredAt: Date.parse(graphMessage.receivedDateTime),
        kind: "new_mail",
        actor: "Shop <orders@shop.example>",
        subject: "Order shipped",
        url: "https://outlook.office365.com/owa/?ItemID=m1",
        excerpt: "Your order is on its way",
        byYou: false,
        addressedTo: "direct",
        labels: ["not-focused", "mailing-list"],
      },
    });
  });

  it("tells mail the guardian sent, and how it is addressed", async () => {
    handlers["core:outlook_read /v1.0/me/messages/m1"] = () =>
      read({
        ...graphMessage,
        from: { emailAddress: { address: ME } },
        toRecipients: [{ emailAddress: { address: "noreply@service.example" } }],
        ccRecipients: [{ emailAddress: { address: ME } }],
        inferenceClassification: "focused",
        internetMessageHeaders: [{ name: "Precedence", value: "bulk" }],
      });
    expect(
      await normalizeOutlookMail(
        ctx(),
        { mailboxId: MAILBOX_ID, emailAddress: ME, messageId: "m1" },
        ME,
      ),
    ).toMatchObject({
      event: { actor: ME, byYou: true, addressedTo: "copy", labels: ["bulk"] },
    });
  });

  it("drops a draft, a message deleted before it was read, and throws on other failures", async () => {
    handlers["core:outlook_read /v1.0/me/messages/m1"] = () =>
      read({ ...graphMessage, isDraft: true });
    expect(
      await normalizeOutlookMail(
        ctx(),
        { mailboxId: MAILBOX_ID, emailAddress: ME, messageId: "m1" },
        ME,
      ),
    ).toEqual({
      keep: false,
      reason: "a draft",
    });
    handlers["core:outlook_read /v1.0/me/messages/m1"] = () => ({
      status: "error",
      error: "Microsoft Graph returned HTTP 404.",
    });
    expect(
      await normalizeOutlookMail(
        ctx(),
        { mailboxId: MAILBOX_ID, emailAddress: ME, messageId: "m1" },
        ME,
      ),
    ).toEqual({
      keep: false,
      reason: "message is gone",
    });
    handlers["core:outlook_read /v1.0/me/messages/m1"] = () => ({
      status: "error",
      error: "Microsoft Graph returned HTTP 500.",
    });
    await expect(
      normalizeOutlookMail(ctx(), { mailboxId: MAILBOX_ID, emailAddress: ME, messageId: "m1" }, ME),
    ).rejects.toThrow();
  });

  it("drops another mailbox's mail for a follow of the mailbox connected before", async () => {
    expect(
      await normalizeOutlookMail(
        ctx(),
        { mailboxId: MAILBOX_ID, messageId: "m1", emailAddress: "new@contoso.com" },
        ME,
      ),
    ).toEqual({ keep: false, reason: "mail of another mailbox" });
    expect(calls).toEqual([]);
  });

  it("reads no path a payload could smuggle in", async () => {
    for (const messageId of ["../me", "a.b", "m1?$expand=x", "m1%2F..%2Fme"]) {
      expect(
        await normalizeOutlookMail(
          ctx(),
          { mailboxId: MAILBOX_ID, emailAddress: ME, messageId },
          ME,
        ),
      ).toEqual({
        keep: false,
        reason: "no message id",
      });
    }
    expect(calls).toEqual([]);
  });

  it("keeps only an https link to the message", async () => {
    handlers["core:outlook_read /v1.0/me/messages/m1"] = () =>
      read({ ...graphMessage, webLink: "javascript:alert(1)" });
    const result = await normalizeOutlookMail(
      ctx(),
      { mailboxId: MAILBOX_ID, emailAddress: ME, messageId: "m1" },
      ME,
    );
    expect(result.keep && result.event.url).toBeUndefined();
  });
});

describe("the microsoft adapter", () => {
  const adapter = createMicrosoftAdapter();

  it("is the connection's source, with one event a follow and a wait listen on", () => {
    expect(adapter.source).toBe("microsoft");
    expect(adapter.events).toEqual([OUTLOOK_NEW_MESSAGE_EVENT]);
    expect(MICROSOFT_WATCHABLE.label).toBe("Outlook");
    expect(MICROSOFT_WATCHABLE.kinds.map((kind) => kind.kind)).toEqual(["new_mail"]);
    expect(MICROSOFT_WATCHABLE.replaces).toBeUndefined();
  });

  it("is connected while core reads the mailbox, as its address", async () => {
    handlers["core:outlook_read /v1.0/me"] = () =>
      read({ mail: null, userPrincipalName: "Mei@Contoso.com" });
    expect(await adapter.connected(env())).toBe(true);
    expect(await adapter.account(env())).toBe(ME);
    handlers["core:outlook_read /v1.0/me"] = () => ({
      status: "error",
      error: "outlook_not_connected: Outlook is not connected.",
    });
    expect(await adapter.connected(env())).toBe(false);
  });

  it("needs the relay mailbox the gateway deposits in", async () => {
    const result = await adapter.ensure(env(null), {
      target: undefined,
      kinds: ["new_mail"],
      dryRun: false,
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("no relay mailbox") });
    expect(calls).toEqual([]);
  });

  it("starts the watch with this Rome's mailbox and secret, reads nothing before the follow is armed, then catches up on checks", async () => {
    handlers["core:outlook_watch"] = () => ({
      status: "ok",
      data: { mailboxId: MAILBOX_ID, emailAddress: ME, connectionId: "microsoft-1" },
    });
    const first = await adapter.ensure(env(), {
      target: undefined,
      kinds: ["new_mail"],
      dryRun: false,
    });
    expect(first).toEqual({ ok: true, subscription: "created" });
    const secret = await new SettingsStore(db).get("microsoftWebhookSecret");
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(calls[0]).toEqual({
      name: "core:outlook_watch",
      args: { depositUrl: `${MAILBOX}/apps/connector/microsoft`, depositSecret: secret },
    });
    // Mail that arrives while the follow arms its routines waits in the first round.
    expect(calls.map((call) => call.name)).toEqual(["core:outlook_watch"]);
    expect((await cursor())[MAILBOX_ID].link).toBeNull();
    // A later check of the running watch reads it, and what a notification missed.
    handlers[DELTA] = () =>
      page([{ id: "m9", receivedDateTime: new Date().toISOString() }], {
        delta: "d2",
      });
    const again = await adapter.ensureEvent(env(), {
      eventName: OUTLOOK_NEW_MESSAGE_EVENT,
      filter: [],
      dryRun: false,
    });
    expect(again).toEqual({ ok: true, subscription: "existing" });
    expect((await stored()).map((row) => row.eventId)).toEqual([`microsoft:${MAILBOX_ID}:m9`]);
  });

  it("checks without starting anything on a dry run", async () => {
    handlers["core:outlook_watch"] = (args) => {
      expect(args).toEqual({ dryRun: true });
      return { status: "ok", data: { mailboxId: MAILBOX_ID, watching: true } };
    };
    expect(
      await adapter.ensure(env(), { target: undefined, kinds: ["new_mail"], dryRun: true }),
    ).toEqual({ ok: true, subscription: "active" });
    expect(await new SettingsStore(db).get("microsoftWebhookSecret")).toBeNull();
  });

  it("passes core's reason on when the watch cannot start", async () => {
    handlers["core:outlook_watch"] = () => ({
      status: "error",
      error: "outlook_watch_unavailable: Rome Cloud has not set up Outlook notifications yet.",
    });
    expect(
      await adapter.ensure(env(), { target: undefined, kinds: ["new_mail"], dryRun: false }),
    ).toEqual({
      ok: false,
      error: "outlook_watch_unavailable: Rome Cloud has not set up Outlook notifications yet.",
    });
  });

  it("normalizes only its own event, for a follow with new mail on", async () => {
    const input = { payload: { messageId: "m1" }, account: ME };
    expect(
      await adapter.normalize(env(), {
        ...input,
        eventName: "provider:event:google.gmail_new_message",
        kinds: ["new_mail"],
      }),
    ).toBeNull();
    expect(
      await adapter.normalize(env(), { ...input, eventName: OUTLOOK_NEW_MESSAGE_EVENT, kinds: [] }),
    ).toMatchObject({ keep: false });
  });
});
