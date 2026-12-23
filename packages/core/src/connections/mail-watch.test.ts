import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { sql } from "drizzle-orm";
import { MailWatches } from "../db/repositories/mail-watches.js";
import type { Event } from "../events/events.js";
import { Events } from "../events/events.js";
import { createTestDb, type TestDb } from "../test/db.js";
import {
  createMailWatch,
  MAIL_TOPICS,
  type MailChanges,
  type MailWatchAsk,
  type MailWatchKind,
  type MailWatchState,
} from "./mail-watch.js";
import { outlookWatch } from "./outlook/watch.js";
import { PullFailed } from "./pull.js";
import { NoAnswer } from "./service-adapter.js";
import type { ConnectionState } from "./types.js";

const GATEWAY = "https://google.gateway.test";
const ENDPOINT = "https://relay.test/h/mailbox.signature/google";
const READ = "https://www.googleapis.com/auth/gmail.readonly";
const ME = "mei@example.com";
const HOUR = 60 * 60_000;

const BASE = "/gmail/v1/users/me";
/** As many as Gmail gives at once. */
const PAGE = 500;

/** Where the mailbox's history was read to. */
interface Position {
  historyId: string;
}

interface HistoryRecord {
  id?: string | number;
  messagesAdded?: { message?: { id?: string; threadId?: string; labelIds?: string[] } }[];
}

/** A mailbox read page by page, as the shared watch meets one. */
const gmailWatch: MailWatchKind<Position> = {
  kind: "google",
  label: "Gmail",
  company: "Google",
  code: "gmail",
  mailboxField: "emailAddress",
  signatureHeader: "x-rome-google-signature",
  granted: (scopes) => Array.isArray(scopes) && scopes.includes(READ),
  profile: {
    path: `${BASE}/profile`,
    address: (data) => (data as { emailAddress?: string } | null)?.emailAddress ?? null,
  },
  start: ({ historyId }) => ({ historyId: String(historyId) }),

  async *changes(read, { historyId }): AsyncGenerator<MailChanges<Position>> {
    let position: Position = { historyId };
    let pageToken: unknown;
    do {
      const { status, data } = await read(`${BASE}/history`, {
        startHistoryId: historyId,
        historyTypes: "messageAdded",
        labelId: "INBOX",
        maxResults: PAGE,
        ...(pageToken ? { pageToken: String(pageToken) } : {}),
      });
      if (status === 404) {
        // Gmail keeps about a week of history. Nothing older can be read, so reading goes on from now:
        // https://developers.google.com/workspace/gmail/api/guides/sync#limitations
        const profile = await read(`${BASE}/profile`);
        if (!profile.data.historyId) throw new PullFailed("Gmail", profile.status);
        yield { mails: [], position: { historyId: String(profile.data.historyId) } };
        return;
      }
      if (status !== 200) throw new PullFailed("Gmail", status);
      const records = (data.history ?? []) as HistoryRecord[];
      const mails = records.flatMap(({ id: at, messagesAdded = [] }) =>
        messagesAdded.flatMap(({ message: { id, threadId, labelIds = [] } = {} }) =>
          id && labelIds.includes("INBOX")
            ? [
                {
                  messageId: id,
                  ...(threadId ? { threadId } : {}),
                  labelIds,
                  historyId: String(at),
                },
              ]
            : [],
        ),
      );
      pageToken = data.nextPageToken;
      // The answer's own id is the mailbox's newest, so it counts only once every page is read.
      const readTo = pageToken ? records.at(-1)?.id : data.historyId;
      if (readTo) position = { historyId: String(readTo) };
      yield { mails, position };
    } while (pageToken);
  },
};

const kept = (over: Partial<MailWatchState> = {}): MailWatchState => ({
  connectionId: "google-1",
  mailbox: ME,
  emailAddress: ME,
  secret: "s".repeat(64),
  position: { historyId: "10" },
  ...over,
});
const added = (id: string, at = "11") => ({
  id: at,
  messagesAdded: [{ message: { id, threadId: `t-${id}`, labelIds: ["INBOX"] } }],
});
const signed = (body: unknown, secret = "s".repeat(64)) => {
  const text = JSON.stringify(body);
  return {
    path: [],
    headers: {
      "x-rome-google-signature": createHmac("sha256", secret).update(text).digest("hex"),
    },
    body: new TextEncoder().encode(text),
  };
};

let test: TestDb;
let events: Events;
beforeEach(() => {
  rs.useFakeTimers({ now: new Date("2026-12-22T00:00:00Z") });
  test = createTestDb();
  events = new Events(test.db);
});
afterEach(async () => {
  const done = events.stop();
  await rs.advanceTimersByTimeAsync(30_001);
  await done;
  test.close();
  rs.useRealTimers();
});

function setup(
  options: {
    state?: ConnectionState | null;
    scopes?: string[];
    kept?: MailWatchState;
    bearer?: string | null;
    endpoint?: string | null;
  } = {},
) {
  const connection = {
    id: "google-1",
    state: options.state === undefined ? ("working" as ConnectionState | null) : options.state,
    address: ME,
  };
  /** What Gmail answers a read of a path: its data, or the status it fails with. */
  const gmail: Record<string, unknown> = {
    history: { history: [added("m1")], historyId: "15" },
    profile: { emailAddress: "Mei@Example.com", historyId: "900" },
  };
  /** What the Actor's `watch` answers, when not that the mailbox is watched. */
  const gateway: { answer?: unknown } = {};
  const start = rs.fn(async (_ask: MailWatchAsk) => {
    if (gateway.answer instanceof Error) throw gateway.answer;
    return gateway.answer ?? { ok: true, emailAddress: connection.address, historyId: "4321" };
  });
  const read = rs.fn(async (path: string, _query?: Record<string, string | number>) => {
    const answer = gmail[path.split("/").at(-1)!];
    if (answer instanceof Error) throw answer;
    return typeof answer === "number"
      ? { status: answer, data: null }
      : { status: 200, data: answer };
  });
  const store = new MailWatches(test.db);
  if (options.kept) store.put("google", options.kept);
  const fetchImpl = rs.fn(async (_url: URL, _init?: RequestInit) => Response.json({}));
  const held = { now: 0 };
  const watch = createMailWatch(gmailWatch, {
    gatewayUrl: GATEWAY,
    connections: {
      find: () =>
        [
          { id: connection.id, state: () => connection.state, act: { watch: { start, read } } },
        ] as never,
      grantOf: async () => ({ profile: { scopes: options.scopes ?? [READ] } }) as never,
    },
    store,
    endpointUrl: async () => (options.endpoint === undefined ? ENDPOINT : options.endpoint),
    claimMailbox: () => {
      held.now++;
      return () => void held.now--;
    },
    transaction: (write) => void test.db.transaction(write),
    publish: ({ name, source, id, payload }) =>
      void events.publish(name, { id, publisher: source, data: payload }),
    bearer: async () => (options.bearer === undefined ? "instance-token" : options.bearer),
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });
  const told: Event[] = [];
  events.listen(MAIL_TOPICS.google, (event) => void told.push(event));
  return {
    watch,
    connection,
    gmail,
    gateway,
    start,
    read,
    fetchImpl,
    held,
    told,
    kept: () => store.get("google"),
    ids: () => told.map(({ data }) => data.messageId),
  };
}
const settle = () => rs.advanceTimersByTimeAsync(10);

describe("a request of the gateway", () => {
  it("publishes each new mail once, with its place kept in the same write", async () => {
    const s = setup({ kept: kept() });
    s.watch.start();
    expect(await s.watch.receive(signed({ emailAddress: ME }))).toBe("taken");
    await settle();
    expect(s.told).toEqual([
      expect.objectContaining({
        id: `google:${ME}:m1`,
        topic: "provider:event:gmail.new_message",
        publisher: "connector",
        data: {
          emailAddress: ME,
          messageId: "m1",
          threadId: "t-m1",
          labelIds: ["INBOX"],
          historyId: "11",
        },
      }),
    ]);
    expect(s.kept()?.position).toEqual({ historyId: "15" });
    // Gmail lists it again, as after a request sent twice.
    expect(await s.watch.receive(signed({ emailAddress: ME }))).toBe("taken");
    await settle();
    expect(s.told).toHaveLength(1);
  });

  it("keeps neither the mail nor the place when the write fails", async () => {
    const s = setup({ kept: kept() });
    s.watch.start();
    test.db.run(
      sql.raw(
        "CREATE TRIGGER busy BEFORE UPDATE ON watch_state BEGIN SELECT RAISE(ABORT,'busy'); END",
      ),
    );
    expect(await s.watch.receive(signed({}))).toBe("not_yet");
    await settle();
    expect(s.told).toEqual([]);
    expect(s.kept()?.position).toEqual({ historyId: "10" });
    test.db.run(sql.raw("DROP TRIGGER busy"));
    expect(await s.watch.receive(signed({}))).toBe("taken");
    await settle();
    expect(s.ids()).toEqual(["m1"]);
  });

  it("waits until routines listen, and is refused without the gateway's signature", async () => {
    const s = setup({ kept: kept() });
    expect(await s.watch.receive(signed({}))).toBe("not_yet");
    s.watch.start();
    expect(await s.watch.receive(signed({}, "x".repeat(64)))).toBe("rejected");
    expect(await s.watch.receive({ ...signed({}), headers: {} })).toBe("rejected");
    expect(s.start).not.toHaveBeenCalled();
    expect(s.read).not.toHaveBeenCalled();
  });

  it("is dropped when nothing is watched, or only a reconnect can help", async () => {
    const none = setup();
    none.watch.start();
    expect(await none.watch.receive(signed({}))).toBe("taken");
    const broken = setup({ kept: kept(), state: "broken" });
    broken.watch.start();
    expect(await broken.watch.receive(signed({}))).toBe("taken");
    expect(broken.kept()).toEqual(kept());
    // The read itself finds the connection broken.
    const s = setup({ kept: kept() });
    s.watch.start();
    s.read.mockImplementationOnce(async () => {
      s.connection.state = "broken";
      throw new Error("invalid_grant");
    });
    expect(await s.watch.receive(signed({}))).toBe("taken");
  });

  it("is sent again when Gmail cannot be read now", async () => {
    const s = setup({ kept: kept() });
    s.watch.start();
    s.gmail.history = 503;
    expect(await s.watch.receive(signed({}))).toBe("not_yet");
    expect(s.kept()?.position).toEqual({ historyId: "10" });
  });

  it("renews first when the service asks for it, and reads even when that fails", async () => {
    const s = setup({ kept: kept() });
    s.watch.start();
    expect(await s.watch.receive(signed({ resubscribe: true }))).toBe("taken");
    expect(s.start).toHaveBeenCalledTimes(1);
    expect(s.read).toHaveBeenCalledTimes(1);
    s.gateway.answer = { ok: false, status: 502, body: null };
    s.gmail.history = { history: [added("m2")], historyId: "16" };
    expect(await s.watch.receive(signed({ resubscribe: true }))).toBe("taken");
    await settle();
    expect(s.ids()).toEqual(["m1", "m2"]);
  });

  it("reads on from now when the mailbox was connected again", async () => {
    const s = setup({ kept: kept({ connectionId: "google-0" }) });
    s.watch.start();
    expect(await s.watch.receive(signed({}))).toBe("taken");
    expect(s.read.mock.calls[0]?.[1]).toMatchObject({ startHistoryId: "4321" });
    expect(s.kept()?.connectionId).toBe("google-1");
  });

  it("stops at fifty pages, and reads on from there", async () => {
    const s = setup({ kept: kept() });
    s.watch.start();
    let page = 0;
    s.read.mockImplementation(async () => {
      page++;
      return {
        status: 200,
        data: {
          history: [added(`m${page}`, String(100 + page))],
          historyId: "999",
          ...(page < 60 ? { nextPageToken: `p${page}` } : {}),
        },
      } as never;
    });
    await s.watch.receive(signed({}));
    expect(page).toBe(50);
    expect(s.kept()?.position).toEqual({ historyId: "150" });
  });

  it("wakes routines outside the turn that asked for the watch", async () => {
    const s = setup({ kept: kept() });
    const turn = new AsyncLocalStorage<string>();
    let seen: string | undefined = "nothing";
    events.listen(MAIL_TOPICS.google, () => void (seen = turn.getStore()));
    s.watch.start();
    await turn.run("a turn", () => s.watch.ensure(false));
    await settle();
    expect(s.ids()).toEqual(["m1"]);
    expect(seen).toBeUndefined();
  });
});

describe("ensure", () => {
  it("watches the mailbox with this Rome's address and secret, and starts from now", async () => {
    const s = setup();
    s.watch.start();
    expect(s.held.now).toBe(0);
    expect(await s.watch.ensure(false)).toEqual({ ok: true, subscription: "created" });
    const { deposit, ...input } = s.start.mock.calls[0]![0];
    expect(input).toEqual({
      gatewayUrl: GATEWAY,
      instanceToken: "instance-token",
    });
    expect(deposit?.url).toBe(ENDPOINT);
    expect(s.kept()).toEqual(kept({ secret: deposit!.secret, position: { historyId: "4321" } }));
    expect(deposit?.secret).toMatch(/^[0-9a-f]{64}$/);
    // A new watch has nothing to catch up on, and the relay mailbox is held for it.
    expect(s.read).not.toHaveBeenCalled();
    expect(s.held.now).toBe(1);
  });

  it("only checks on a dry run", async () => {
    const s = setup();
    expect(await s.watch.ensure(true)).toEqual({ ok: true, subscription: "inactive" });
    expect(s.start.mock.calls[0]![0].deposit).toBeUndefined();
    expect(s.kept()).toBeUndefined();
    const watched = setup({ kept: kept() });
    expect(await watched.watch.ensure(true)).toEqual({ ok: true, subscription: "active" });
  });

  it("says what is missing before it asks anyone", async () => {
    for (const [options, error] of [
      [{ state: null }, "gmail_not_connected: Gmail is not connected."],
      [{ state: "broken" }, /^gmail_connection_broken: Gmail needs reconnecting/],
      [{ scopes: ["openid"] }, /^gmail_not_connected: Gmail is connected without read permission/],
      [{ endpoint: null }, /no relay mailbox/],
      [{ bearer: null }, /^gmail_watch_unavailable: This Rome is not linked/],
    ] as [Parameters<typeof setup>[0], string | RegExp][]) {
      for (const dryRun of [true, false]) {
        const s = setup(options);
        expect(await s.watch.ensure(dryRun)).toEqual({
          ok: false,
          error: typeof error === "string" ? error : expect.stringMatching(error),
        });
        expect(s.start).not.toHaveBeenCalled();
        expect(s.read).not.toHaveBeenCalled();
      }
    }
  });

  it("turns the refusals of the gateway and the service into words an agent can act on", async () => {
    for (const [body, status, error] of [
      [{ error: "bad_user_token" }, 401, /^gmail_connection_broken: Google refused/],
      [{ error: "no_gmail_access" }, 403, /^gmail_not_connected: This Google account/],
      [{ error: "invalid_token" }, 401, /Rome Cloud did not accept this Rome/],
      [{ error: "gateway_unconfigured" }, 503, /has not set up Gmail announcements/],
      [{ error: "gmail_watch_refused" }, 502, /Google refused to announce this mailbox \(502\)/],
      [null, 500, /answered 500 \(http_500\)/],
    ] as const) {
      const s = setup();
      s.gateway.answer = { ok: false, status, body };
      expect(await s.watch.ensure(false)).toEqual({
        ok: false,
        error: expect.stringMatching(error),
      });
      expect(s.kept()).toBeUndefined();
    }
    const s = setup();
    s.gateway.answer = new Error("socket hang up with a token");
    expect(await s.watch.ensure(false)).toEqual({
      ok: false,
      error: expect.stringMatching(/answered nothing \(http_0\)/),
    });
  });
});

describe("a check", () => {
  it("runs a minute after start and every six hours, with the address and secret of now", async () => {
    const s = setup({ kept: kept() });
    s.watch.start();
    expect(s.held.now).toBe(1);
    await rs.advanceTimersByTimeAsync(60_000);
    expect(s.start).toHaveBeenCalledTimes(1);
    expect(s.start.mock.calls[0]![0]).toMatchObject({
      deposit: { url: ENDPOINT, secret: "s".repeat(64) },
    });
    // It reads what no request told of, from the place kept.
    expect(s.read.mock.calls[0]?.[1]).toMatchObject({ startHistoryId: "10" });
    await settle();
    expect(s.ids()).toEqual(["m1"]);
    await rs.advanceTimersByTimeAsync(6 * HOUR);
    expect(s.start).toHaveBeenCalledTimes(2);
    s.watch.stop();
    await rs.advanceTimersByTimeAsync(12 * HOUR);
    expect(s.start).toHaveBeenCalledTimes(2);
  });

  it("starts to watch a mailbox just connected, with nobody asking for it", async () => {
    const s = setup();
    s.watch.start();
    await s.watch.check();
    expect(s.kept()).toMatchObject({ connectionId: "google-1", mailbox: ME });
    expect(s.read.mock.calls[0]?.[1]).toMatchObject({ startHistoryId: "4321" });
  });

  it("ends the watch at the gateway once the mailbox is disconnected", async () => {
    const s = setup({ kept: kept(), state: null });
    s.watch.start();
    await s.watch.check();
    const [url, init] = s.fetchImpl.mock.calls[0]!;
    expect([String(url), init?.method, init?.body]).toEqual([
      `${GATEWAY}/v1/watch`,
      "DELETE",
      JSON.stringify({ emailAddress: ME }),
    ]);
    expect(s.kept()).toBeUndefined();
    expect(s.held.now).toBe(0);
    await s.watch.check();
    expect(s.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("keeps the watch of a broken connection, and reads on when the gateway did not renew it", async () => {
    const broken = setup({ kept: kept(), state: "broken" });
    broken.watch.start();
    await broken.watch.check();
    expect(broken.start).not.toHaveBeenCalled();
    expect(broken.read).not.toHaveBeenCalled();
    expect(broken.fetchImpl).not.toHaveBeenCalled();
    const s = setup({ kept: kept() });
    s.gateway.answer = { ok: false, status: 502, body: null };
    s.watch.start();
    await s.watch.check();
    expect(s.kept()).toEqual(kept({ position: { historyId: "15" } }));
  });

  it("stops the former mailbox when another is connected, and starts there from now", async () => {
    const s = setup({
      kept: kept({ mailbox: "old@example.com", emailAddress: "old@example.com" }),
    });
    s.watch.start();
    await s.watch.check();
    expect(s.fetchImpl.mock.calls[0]![1]?.body).toBe(
      JSON.stringify({ emailAddress: "old@example.com" }),
    );
    expect(s.kept()).toMatchObject({ mailbox: ME, secret: "s".repeat(64) });
    expect(s.read.mock.calls[0]?.[1]).toMatchObject({ startHistoryId: "4321" });
  });
});

describe("status", () => {
  it("names the mailbox, or why it cannot be watched", async () => {
    const s = setup();
    expect(await s.watch.status()).toEqual({ status: "ready", account: ME });
    await s.watch.status();
    // The address of a connection never changes, so it is read once.
    expect(s.read).toHaveBeenCalledTimes(1);
    expect(await setup({ state: null }).watch.status()).toMatchObject({ status: "not_connected" });
    expect(await setup({ endpoint: null }).watch.status()).toMatchObject({ status: "no_relay" });
    const silent = setup();
    silent.gmail.profile = new Error("offline");
    expect(await silent.watch.status()).toEqual({
      status: "error",
      reason: "Gmail did not say which account is connected: offline",
    });
    silent.gmail.profile = new NoAnswer({ cause: new Error("could not reach Google") });
    expect(await silent.watch.status()).toMatchObject({
      reason: "Gmail did not say which account is connected: could not reach Google",
    });
  });
});

it("keeps what Outlook needs to renew its subscription, and sends it back", async () => {
  const store = new MailWatches(test.db);
  const start = rs.fn(async (_ask: MailWatchAsk) => ({
    ok: true,
    mailboxId: "BOX-1",
    emailAddress: "Mei@Example.com",
    subscriptionId: "sub-1",
    clientState: "state-1",
    notificationUrl: "https://microsoft.gateway.test/n",
    expirationDateTime: "2026-12-28T00:00:00Z",
  }));
  const read = async () => ({ status: 200, data: { value: [] } });
  const watch = createMailWatch(outlookWatch, {
    gatewayUrl: "https://microsoft.gateway.test",
    connections: {
      find: () =>
        [{ id: "microsoft-1", state: () => "working", act: { watch: { start, read } } }] as never,
      grantOf: async () =>
        ({ profile: { scopes: ["https://graph.microsoft.com/Mail.Read"] } }) as never,
    },
    store,
    endpointUrl: async () => "https://relay.test/h/mailbox.signature/microsoft",
    claimMailbox: () => () => {},
    transaction: (write) => write(),
    publish: () => {},
    bearer: async () => "instance-token",
  });
  expect(await watch.ensure(false)).toEqual({ ok: true, subscription: "created" });
  const subscription = {
    subscriptionId: "sub-1",
    clientState: "state-1",
    notificationUrl: "https://microsoft.gateway.test/n",
  };
  expect(store.get("microsoft")).toMatchObject({
    mailbox: "box-1",
    emailAddress: ME,
    subscription,
    position: { link: null, since: "2026-12-21T23:59:00.000Z" },
  });
  await watch.ensure(false);
  expect(start.mock.calls[1]![0].kept).toEqual(subscription);
});
