import { createHmac } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { type BetterSQLite3Database, drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import type { AppDbContext } from "@rome-os/app-runtime";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { handleGoogleDeposit } from "../../../api/google-webhook.js";
import { emittedEvents } from "../../../db/schema.js";
import { SettingsStore } from "../../../api/settings-store.js";
import type { WatchEnv } from "../../types.js";
import { createGoogleAdapter, GOOGLE_WATCHABLE } from "./index.js";
import { normalizeGoogleMail } from "./normalize.js";
import { baseline, GMAIL_NEW_MESSAGE_EVENT, syncMailbox } from "./sync.js";

const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../../db/migrations");
const MAILBOX = "https://relay.test/h/mailbox.signature";
const ME = "mei@example.com";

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

/** A gmail_read answer as core gives it: Gmail's reply and the connection that read it. */
const read = (data: unknown, connectionId = "google-1"): Result => ({
  status: "ok",
  data: { status: 200, data, headers: {}, connectionId },
});

const added = (id: string, labelIds = ["INBOX", "UNREAD"], at = "11") => ({
  id: at,
  messagesAdded: [{ message: { id, threadId: `t-${id}`, labelIds } }],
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
      const key = name === "core:gmail_read" ? `${name} ${String(args.path)}` : name;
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
  JSON.parse((await new SettingsStore(db).get("googleHistory")) ?? "{}") as Record<
    string,
    { historyId: string; connectionId: string }
  >;

beforeEach(() => {
  ({ db, close } = makeDb());
  calls = [];
  handlers = { "system:publish_event": () => ({ status: "ok" }) };
});
afterEach(() => close());

describe("syncMailbox", () => {
  it("stores each message new in the inbox since the cursor, once, and moves the cursor on", async () => {
    await baseline({ db }, { emailAddress: ME, historyId: "10", connectionId: "google-1" });
    handlers["core:gmail_read /gmail/v1/users/me/history"] = () =>
      read({
        history: [added("m1"), added("sent", ["SENT"]), added("m2", ["INBOX"], "12")],
        historyId: "15",
      });
    expect(await syncMailbox(ctx(), "Mei@Example.com")).toEqual({ kind: "read", stored: 2 });
    expect(calls[0].args).toEqual({
      path: "/gmail/v1/users/me/history",
      query: {
        startHistoryId: "10",
        historyTypes: "messageAdded",
        labelId: "INBOX",
        maxResults: 500,
      },
    });
    expect(await stored()).toEqual([
      {
        eventId: `google:${ME}:m1`,
        topic: "provider:event:google.gmail_new_message",
        payload: {
          emailAddress: ME,
          messageId: "m1",
          threadId: "t-m1",
          labelIds: ["INBOX", "UNREAD"],
          historyId: "11",
        },
      },
      expect.objectContaining({ eventId: `google:${ME}:m2` }),
    ]);
    expect((await cursor())[ME]).toEqual({ historyId: "15", connectionId: "google-1" });
    // A repeated announcement reads from the new cursor and stores nothing twice.
    expect(await syncMailbox(ctx(), ME)).toEqual({ kind: "read", stored: 0 });
    expect(calls.at(-1)?.args).toMatchObject({ query: { startHistoryId: "15" } });
  });

  it("reads every page", async () => {
    await baseline({ db }, { emailAddress: ME, historyId: "10", connectionId: "google-1" });
    handlers["core:gmail_read /gmail/v1/users/me/history"] = (args) =>
      (args.query as { pageToken?: string }).pageToken === "p2"
        ? read({ history: [added("m2")], historyId: "20" })
        : read({ history: [added("m1")], historyId: "20", nextPageToken: "p2" });
    expect(await syncMailbox(ctx(), ME)).toEqual({ kind: "read", stored: 2 });
  });

  it("reads nothing for a mailbox this Rome does not watch", async () => {
    expect(await syncMailbox(ctx(), "other@example.com")).toEqual({ kind: "not_watched" });
    expect(calls).toEqual([]);
  });

  it("carries on from now when Google was connected again to the same mailbox, and drops another's", async () => {
    await baseline({ db }, { emailAddress: ME, historyId: "10", connectionId: "google-old" });
    handlers["core:gmail_read /gmail/v1/users/me/history"] = () =>
      read({ history: [added("m1")], historyId: "15" });
    handlers["core:gmail_read /gmail/v1/users/me/profile"] = () =>
      read({ emailAddress: ME, historyId: "700" });
    expect(await syncMailbox(ctx(), ME)).toEqual({ kind: "restarted" });
    expect((await cursor())[ME]).toEqual({ historyId: "700", connectionId: "google-1" });
    expect(await stored()).toEqual([]);

    await baseline({ db }, { emailAddress: ME, historyId: "10", connectionId: "google-old" });
    handlers["core:gmail_read /gmail/v1/users/me/profile"] = () =>
      read({ emailAddress: "someone-else@example.com", historyId: "5" });
    expect(await syncMailbox(ctx(), ME)).toEqual({ kind: "not_watched" });
    expect((await cursor())[ME].connectionId).toBe("google-old");
  });

  it("goes on after the last record it read when it stops at the page limit, so nothing is skipped", async () => {
    await baseline({ db }, { emailAddress: ME, historyId: "10", connectionId: "google-1" });
    // 25 pages of one record each, after whichever record a read starts from.
    handlers["core:gmail_read /gmail/v1/users/me/history"] = (args) => {
      const query = args.query as { startHistoryId: string; pageToken?: string };
      const page = query.pageToken ? Number(query.pageToken) : Number(query.startHistoryId) - 9;
      const record = String(page + 10);
      return read({
        history: [added(`m${page}`, ["INBOX"], record)],
        historyId: "34",
        ...(page < 25 ? { nextPageToken: String(page + 1) } : {}),
      });
    };
    expect(await syncMailbox(ctx(), ME)).toEqual({ kind: "read", stored: 20 });
    expect((await cursor())[ME].historyId).toBe("30");
    expect(await syncMailbox(ctx(), ME)).toEqual({ kind: "read", stored: 5 });
    expect((await cursor())[ME].historyId).toBe("34");
    expect(await stored()).toHaveLength(25);
  });

  it("publishes what an earlier publish left owed, even when a read finds nothing new", async () => {
    await baseline({ db }, { emailAddress: ME, historyId: "10", connectionId: "google-1" });
    handlers["core:gmail_read /gmail/v1/users/me/history"] = () =>
      read({ history: [added("m1")], historyId: "11" });
    let publishes = 0;
    handlers["system:publish_event"] = () => {
      publishes++;
      throw new Error("workers busy");
    };
    await syncMailbox(ctx(), ME);
    await rs.waitFor(() => expect(publishes).toBe(1));
    // Due again at once, as if its retry time had come.
    await db.connection.update(emittedEvents).set({ nextAttemptAt: null });
    handlers["system:publish_event"] = () => {
      publishes++;
      return { status: "ok" };
    };
    handlers["core:gmail_read /gmail/v1/users/me/history"] = () => read({ historyId: "11" });
    expect(await syncMailbox(ctx(), ME)).toEqual({ kind: "read", stored: 0 });
    await rs.waitFor(async () => {
      const [row] = await db.connection.select().from(emittedEvents);
      expect(row.publishedAt).not.toBeNull();
    });
    expect(publishes).toBe(2);
  });

  it("starts again from now when Gmail no longer keeps history that old", async () => {
    await baseline({ db }, { emailAddress: ME, historyId: "10", connectionId: "google-1" });
    handlers["core:gmail_read /gmail/v1/users/me/history"] = () => ({
      status: "error",
      error: "Gmail API returned HTTP 404.",
    });
    handlers["core:gmail_read /gmail/v1/users/me/profile"] = () =>
      read({ emailAddress: ME, historyId: "900" });
    expect(await syncMailbox(ctx(), ME)).toEqual({ kind: "restarted" });
    expect((await cursor())[ME].historyId).toBe("900");
  });

  it("throws when Gmail cannot be read, leaving the cursor where it was", async () => {
    await baseline({ db }, { emailAddress: ME, historyId: "10", connectionId: "google-1" });
    handlers["core:gmail_read /gmail/v1/users/me/history"] = () => ({
      status: "error",
      error: "Gmail read failed. Check the Google connection and retry.",
    });
    await expect(syncMailbox(ctx(), ME)).rejects.toThrow(/could not be read/);
    expect((await cursor())[ME].historyId).toBe("10");
  });

  it("never moves the cursor back", async () => {
    await baseline({ db }, { emailAddress: ME, historyId: "100", connectionId: "google-1" });
    handlers["core:gmail_read /gmail/v1/users/me/history"] = () => read({ historyId: "99" });
    await syncMailbox(ctx(), ME);
    expect((await cursor())[ME].historyId).toBe("100");
  });
});

describe("Google deposits", () => {
  const SECRET = "g".repeat(64);
  const sign = (body: string, secret = SECRET) =>
    createHmac("sha256", secret).update(body).digest("hex");
  const deposit = (body: string, signature?: string) =>
    handleGoogleDeposit(ctx(), new TextEncoder().encode(body), signature);

  beforeEach(async () => {
    await new SettingsStore(db).set("googleWebhookSecret", SECRET);
    await baseline({ db }, { emailAddress: ME, historyId: "10", connectionId: "google-1" });
    handlers["core:gmail_read /gmail/v1/users/me/history"] = () =>
      read({ history: [added("m1")], historyId: "12" });
  });

  it("reads what changed for a deposit the gateway signed", async () => {
    const body = JSON.stringify({ emailAddress: ME, historyId: "12" });
    const response = await deposit(body, sign(body));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, kind: "read", stored: 1 });
    expect((await stored()).map((row) => row.eventId)).toEqual([`google:${ME}:m1`]);
  });

  it("refuses a deposit without this Rome's signature", async () => {
    const body = JSON.stringify({ emailAddress: ME, historyId: "12" });
    for (const signature of [undefined, "nope", sign(body, "other".repeat(13))]) {
      expect((await deposit(body, signature)).status).toBe(401);
    }
    expect(calls).toEqual([]);
  });

  it("asks for the deposit again when Gmail cannot be read", async () => {
    handlers["core:gmail_read /gmail/v1/users/me/history"] = () => ({
      status: "error",
      error: "Gmail read failed.",
    });
    const body = JSON.stringify({ emailAddress: ME, historyId: "12" });
    expect((await deposit(body, sign(body))).status).toBe(503);
  });

  it("acknowledges, without a retry, a deposit Google's connection cannot read", async () => {
    for (const error of [
      "gmail_not_connected: No Rome-managed Google connection.",
      "gmail_connection_broken: Gmail connection unavailable.",
    ]) {
      handlers["core:gmail_read /gmail/v1/users/me/history"] = () => ({ status: "error", error });
      const body = JSON.stringify({ emailAddress: ME, historyId: "12" });
      const response = await deposit(body, sign(body));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, kind: "no_connection" });
    }
  });

  it("refuses a deposit before any secret was made", async () => {
    await new SettingsStore(db).delete("googleWebhookSecret");
    const body = JSON.stringify({ emailAddress: ME, historyId: "12" });
    expect((await deposit(body, sign(body))).status).toBe(401);
  });
});

describe("normalizeGoogleMail", () => {
  const message = {
    id: "m1",
    internalDate: "1797350400000",
    threadId: "t1",
    labelIds: ["INBOX", "CATEGORY_UPDATES"],
    snippet: "Your order &amp; receipt &#39;123&#39;",
    payload: {
      headers: [
        { name: "From", value: "Shop <orders@shop.example>" },
        { name: "To", value: ME },
        { name: "Subject", value: "Order shipped" },
        { name: "List-Unsubscribe", value: "<mailto:u@shop.example>" },
      ],
    },
  };

  it("reads the message's headers and snippet into the common shape", async () => {
    handlers["core:gmail_read /gmail/v1/users/me/messages/m1"] = (args) => {
      expect(args.query).toEqual({ format: "metadata" });
      return read(message);
    };
    const result = await normalizeGoogleMail(ctx(), { emailAddress: ME, messageId: "m1" }, ME);
    expect(result).toEqual({
      keep: true,
      event: {
        id: `google:${ME}:m1`,
        source: "google",
        connectionId: "google-1",
        messageId: "m1",
        threadId: "t1",
        occurredAt: 1797350400000,
        kind: "new_mail",
        actor: "Shop <orders@shop.example>",
        subject: "Order shipped",
        url: "https://mail.google.com/mail/u/0/#all/t1",
        excerpt: "Your order & receipt '123'",
        byYou: false,
        addressedTo: "direct",
        labels: ["updates", "mailing-list"],
      },
    });
  });

  it("drops a message deleted before it was read, and throws on other failures", async () => {
    handlers["core:gmail_read /gmail/v1/users/me/messages/m1"] = () => ({
      status: "error",
      error: "Gmail API returned HTTP 404.",
    });
    expect(await normalizeGoogleMail(ctx(), { emailAddress: ME, messageId: "m1" }, ME)).toEqual({
      keep: false,
      reason: "message is gone",
    });
    handlers["core:gmail_read /gmail/v1/users/me/messages/m1"] = () => ({
      status: "error",
      error: "Gmail API returned HTTP 500.",
    });
    await expect(
      normalizeGoogleMail(ctx(), { emailAddress: ME, messageId: "m1" }, ME),
    ).rejects.toThrow();
  });

  it("drops another mailbox's mail for a follow of the mailbox connected before", async () => {
    expect(
      await normalizeGoogleMail(ctx(), { messageId: "m1", emailAddress: "new@example.com" }, ME),
    ).toEqual({ keep: false, reason: "mail of another mailbox" });
    expect(calls).toEqual([]);
    handlers["core:gmail_read /gmail/v1/users/me/messages/m1"] = () => read({ id: "m1" });
    expect(
      await normalizeGoogleMail(ctx(), { messageId: "m1", emailAddress: "Mei@Example.com" }, ME),
    ).toMatchObject({ keep: true });
  });

  it("reads no path a payload could smuggle in", async () => {
    expect(
      await normalizeGoogleMail(ctx(), { emailAddress: ME, messageId: "../profile" }, ME),
    ).toEqual({
      keep: false,
      reason: "no message id",
    });
    expect(calls).toEqual([]);
  });
});

describe("the google adapter", () => {
  const adapter = createGoogleAdapter();

  it("is the connection's source, with one event a follow and a wait listen on", () => {
    expect(adapter.source).toBe("google");
    expect(adapter.events).toEqual([GMAIL_NEW_MESSAGE_EVENT]);
    expect(GOOGLE_WATCHABLE.kinds.map((kind) => kind.kind)).toEqual(["new_mail"]);
  });

  it("is connected while core reads the mailbox, as its address", async () => {
    handlers["core:gmail_read /gmail/v1/users/me/profile"] = () =>
      read({ emailAddress: "Mei@Example.com" });
    expect(await adapter.connected(env())).toBe(true);
    expect(await adapter.account(env())).toBe(ME);
    handlers["core:gmail_read /gmail/v1/users/me/profile"] = () => ({
      status: "error",
      error: "gmail_not_connected: No Rome-managed Google connection.",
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

  it("starts the watch with this Rome's mailbox and secret, and reads from where Gmail's watch began", async () => {
    handlers["core:gmail_watch"] = () => ({
      status: "ok",
      data: { emailAddress: ME, historyId: "500", connectionId: "google-1" },
    });
    const first = await adapter.ensure(env(), {
      target: undefined,
      kinds: ["new_mail"],
      dryRun: false,
    });
    expect(first).toEqual({ ok: true, subscription: "created" });
    const secret = await new SettingsStore(db).get("googleWebhookSecret");
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(calls[0]).toEqual({
      name: "core:gmail_watch",
      args: { depositUrl: `${MAILBOX}/apps/connector/google`, depositSecret: secret },
    });
    expect((await cursor())[ME]).toEqual({ historyId: "500", connectionId: "google-1" });
    // A later check of the running watch catches up on what an announcement missed.
    handlers["core:gmail_read /gmail/v1/users/me/history"] = () =>
      read({ history: [added("m9")], historyId: "510" });
    const again = await adapter.ensureEvent(env(), {
      eventName: GMAIL_NEW_MESSAGE_EVENT,
      filter: [],
      dryRun: false,
    });
    expect(again).toEqual({ ok: true, subscription: "existing" });
    expect((await stored()).map((row) => row.eventId)).toEqual([`google:${ME}:m9`]);
    expect((await cursor())[ME].historyId).toBe("510");
  });

  it("checks without starting anything on a dry run", async () => {
    handlers["core:gmail_watch"] = (args) => {
      expect(args).toEqual({ dryRun: true });
      return { status: "ok", data: { emailAddress: ME, watching: false } };
    };
    expect(
      await adapter.ensure(env(), { target: undefined, kinds: ["new_mail"], dryRun: true }),
    ).toEqual({ ok: true, subscription: "inactive" });
    expect(await new SettingsStore(db).get("googleWebhookSecret")).toBeNull();
  });

  it("passes core's reason on when the watch cannot start", async () => {
    handlers["core:gmail_watch"] = () => ({
      status: "error",
      error: "gmail_watch_unavailable: Rome Cloud has not set up Gmail announcements yet.",
    });
    expect(
      await adapter.ensure(env(), { target: undefined, kinds: ["new_mail"], dryRun: false }),
    ).toEqual({
      ok: false,
      error: "gmail_watch_unavailable: Rome Cloud has not set up Gmail announcements yet.",
    });
  });

  it("normalizes only its own event, for a follow with new mail on", async () => {
    const input = { payload: { messageId: "m1" }, account: ME };
    expect(
      await adapter.normalize(env(), {
        ...input,
        eventName: "provider:event:gmail.x",
        kinds: ["new_mail"],
      }),
    ).toBeNull();
    expect(
      await adapter.normalize(env(), { ...input, eventName: GMAIL_NEW_MESSAGE_EVENT, kinds: [] }),
    ).toMatchObject({ keep: false });
  });
});
