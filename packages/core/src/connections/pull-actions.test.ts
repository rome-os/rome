import { afterAll, afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import type { Action } from "../apps/actions/types.js";
import { GMAIL_READ_SCOPE } from "./gmail/api.js";
import { mailAccount } from "./mail-test-account.js";
import {
  PULL_LIST_ACTION,
  PULL_READ_ACTION,
  PULL_SOURCES_ACTION,
  registerPullActions,
} from "./pull-actions.js";
import type { Act } from "./types.js";

let account: Awaited<ReturnType<typeof mailAccount>>;
let connectionId = "";
let act: Act;
let refuse: number | null;
let fetched: string[];

async function connect(scopes = [GMAIL_READ_SCOPE], kind: "google" | "microsoft" = "google") {
  account?.close();
  account = await mailAccount(kind, scopes);
  connectionId = account.connection.id;
  act = account.registry.wholeConnection(connectionId).act!;
}

beforeEach(async () => {
  refuse = null;
  fetched = [];
  rs.stubGlobal("fetch", async (url: URL) => {
    if (url.pathname.endsWith("/profile")) return Response.json({ emailAddress: "me@x.io" });
    if (refuse === 401) return Response.json({}, { status: 401 });
    if (refuse !== null && fetched.length >= refuse)
      return Response.json({}, { status: refuse === 0 ? 500 : 429 });
    const id = url.pathname.split("/").at(-1) ?? "";
    fetched.push(id);
    return Response.json({ id, internalDate: "1000", payload: { headers: [] } });
  });
  await connect();
});
afterEach(() => {
  rs.unstubAllGlobals();
});
afterAll(() => account.close());

function run(name: string, args: Record<string, unknown>) {
  const actions = new Map<string, Action>();
  registerPullActions(
    { register: (action) => void actions.set(action.config.name, action) },
    account.registry,
  );
  return actions.get(name)!.execute(args);
}
/** Uses up units of the mailbox's limit, as whoever reads threads does. */
async function use(units: number) {
  for (; units >= 120; units -= 120)
    await act.callTool!("read", { path: "/gmail/v1/users/me/threads/t" });
  for (; units > 0; units -= 20)
    await act.callTool!("read", {
      path: "/gmail/v1/users/me/messages/m",
      query: { format: "metadata" },
    });
  fetched = [];
}
const ids = (count: number) => Array.from({ length: count }, (_, index) => `m${index}`);

describe("pull actions", () => {
  it("lists a broken connection as a source that does not work", async () => {
    refuse = 401;
    const refused = await run(PULL_READ_ACTION, { connectionId, ids: ["m1"] });
    expect(refused.status).toBe("error");
    await rs.waitFor(() => expect(account.connection.state()).toBe("broken"));
    expect(await run(PULL_SOURCES_ACTION, {})).toEqual({
      status: "ok",
      data: {
        sources: [
          {
            connectionId,
            kind: "google",
            label: "Gmail",
            account: "guardian@example.com",
            working: false,
          },
        ],
      },
    });
    const read = await run(PULL_READ_ACTION, { connectionId, ids: ["m1"] });
    expect(read).toMatchObject({ status: "error", error: expect.stringMatching(/^not_working:/) });
  });

  it("can be read by who hears that a new sign-in unlocked the account", async () => {
    refuse = 401;
    await run(PULL_READ_ACTION, { connectionId, ids: ["m1"] });
    const { registry, connection } = account;
    await rs.waitFor(() => expect(connection.state()).toBe("broken"));
    const heard: unknown[] = [];
    registry.onUnlocked("act", ({ id, mail }) => heard.push([id, mail?.open() != null]));
    const { scopes } = connection;
    const credential = { material: { accessToken: "new" }, expiresAt: "never" as const, scopes };
    await registry.giveGrant("google", connectionId, { credential, account: connection.account });
    expect(heard).toEqual([[connectionId, true]]);
  });

  it("counts a mailbox Rome was not allowed to read as one that does not work", async () => {
    await connect(["https://www.googleapis.com/auth/gmail.send"]);
    expect(await run(PULL_SOURCES_ACTION, {})).toMatchObject({
      data: { sources: [{ connectionId, working: false }] },
    });
    const read = await run(PULL_READ_ACTION, { connectionId, ids: ["m1"] });
    expect(read).toMatchObject({ status: "error", error: expect.stringMatching(/^not_working:/) });
    expect(fetched).toEqual([]);
  });

  it("holds a background read off near the limit while a new mail is read at once", async () => {
    await use(3_900);
    const held = await run(PULL_READ_ACTION, { connectionId, ids: ids(30) });
    expect(held).toMatchObject({ status: "ok", data: { items: [], left: ids(30) } });
    expect((held as { data: { waitMs: number } }).data.waitMs).toBeGreaterThan(50_000);
    expect(fetched).toEqual([]);

    const arrived = await act.callTool!("read", {
      path: "/gmail/v1/users/me/messages/new",
      query: { format: "metadata" },
    });
    expect(arrived).toMatchObject({ structuredContent: { status: 200 } });
    expect(fetched).toEqual(["new"]);
  });

  it("counts every Gmail call of the connection, and stops when they reach the line", async () => {
    await use(3_500);
    const answer = await run(PULL_READ_ACTION, { connectionId, ids: ids(50) });
    // 3,500 used leaves room for two groups of ten at 20 units each.
    expect(answer).toMatchObject({ data: { left: ids(50).slice(20) } });
    expect(fetched).toEqual(ids(20));
  });

  it("lets several background reads at once go no further than one", async () => {
    await use(3_300);
    const all = await Promise.all(
      Array.from({ length: 5 }, () =>
        run(PULL_READ_ACTION, { connectionId, ids: ids(10), body: true }),
      ),
    );
    // 700 units are left, and ten full texts take 600.
    expect(all.map((answer) => (answer as { data: { left: string[] } }).data.left.length)).toEqual([
      0, 10, 10, 10, 10,
    ]);
    expect(fetched).toHaveLength(10);
  });

  it("keeps what it read when Gmail refuses more", async () => {
    refuse = 10;
    const answer = await run(PULL_READ_ACTION, { connectionId, ids: ids(12) });
    expect(answer).toMatchObject({ data: { overLimit: true, left: ["m10", "m11"] } });
    expect((answer as { data: { items: unknown[] } }).data.items).toHaveLength(10);
  });

  it("fails, and does not answer an empty mailbox, when Gmail cannot be read", async () => {
    refuse = 0;
    const window = { since: "2026-12-20T00:00:00Z", until: "2026-12-21T00:00:00Z" };
    for (const answer of [
      await run(PULL_LIST_ACTION, { connectionId, ...window }),
      await run(PULL_READ_ACTION, { connectionId, ids: ["m1"] }),
    ])
      expect(answer).toEqual({ status: "error", error: "Gmail could not be read: HTTP 500" });
  });
});

it("counts an Outlook account that may be read as a source that works", async () => {
  await connect(["Mail.Read"], "microsoft");
  expect(await run(PULL_SOURCES_ACTION, {})).toMatchObject({
    data: { sources: [{ connectionId, kind: "microsoft", working: true }] },
  });
});
