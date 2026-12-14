import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { MailboxRequestsRepository } from "../db/repositories/mailbox-requests.js";
import { createTestDb, type TestDb } from "../test/db.js";
import {
  type FetchedRequest,
  HOLD_LIMIT_MS,
  MailboxDelivery,
  MAX_FAILURES,
  MAX_WAIT_MS,
  MAX_WAITING,
  MAX_WAITING_PER_PATH,
} from "./delivery.js";
import {
  type Answer,
  type MailboxRequest,
  type Owner,
  type Receiver,
  ownerKey,
} from "./receiver.js";

const MAILBOX = "abc";

function fetched(seq: number, name: string, extra: Partial<FetchedRequest> = {}): FetchedRequest {
  return {
    seq,
    receivedAt: 1_000,
    path: `/h/${MAILBOX}${name}`,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: new TextEncoder().encode(`{"seq":${seq}}`),
    ...extra,
  };
}

/** A receiver that answers from a script and records what it got. */
class ScriptedReceiver implements Receiver {
  readonly got: MailboxRequest[] = [];
  answer: (request: MailboxRequest) => Promise<Answer> | Answer = () => "taken";
  async receive(request: MailboxRequest, _signal: AbortSignal): Promise<Answer> {
    this.got.push(request);
    return this.answer(request);
  }
  paths(): string[] {
    return this.got.map((r) => r.path.join("/"));
  }
}

async function waitUntil(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
}

describe("MailboxDelivery", () => {
  let testDb: TestDb;
  let store: MailboxRequestsRepository;
  let now: number;
  let receivers: Map<string, ScriptedReceiver>;
  let unnamed: Owner | null;

  let created: MailboxDelivery[];

  function delivery(): MailboxDelivery {
    const made = new MailboxDelivery({
      store,
      now: () => now,
      receiverOf: (owner) => receivers.get(ownerKey(owner)) ?? null,
      ownerOfUnnamed: () => unnamed,
    });
    created.push(made);
    return made;
  }

  function receiver(owner: Owner): ScriptedReceiver {
    const r = new ScriptedReceiver();
    receivers.set(ownerKey(owner), r);
    return r;
  }

  beforeEach(() => {
    testDb = createTestDb();
    store = new MailboxRequestsRepository(testDb.db);
    now = 10_000_000;
    receivers = new Map();
    unnamed = null;
    created = [];
  });

  afterEach(async () => {
    await Promise.all(created.map((made) => made.stop()));
    testDb.close();
  });

  it("hands a request to the owner its URL names, with the path below the endpoint", async () => {
    const line = receiver({ kind: "line" });
    const connector = receiver({ app: "connector" });
    const mailbox = delivery();

    mailbox.keep(MAILBOX, fetched(1, "/line/c1?x=1"));
    mailbox.keep(MAILBOX, fetched(2, "/apps/connector/github"));
    await mailbox.deliverDue();

    expect(line.got).toHaveLength(1);
    expect(line.got[0]).toMatchObject({ id: `${MAILBOX}:1`, path: ["c1"], method: "POST" });
    expect(line.got[0]?.query.get("x")).toBe("1");
    expect(new TextDecoder().decode(line.got[0]?.body)).toBe('{"seq":1}');
    expect(connector.paths()).toEqual(["github"]);
    expect(store.count()).toBe(0);
  });

  it("keeps a path's order while its oldest request is not yet taken, and lets other paths pass", async () => {
    const line = receiver({ kind: "line" });
    line.answer = (r) => (r.path[0] === "c1" && line.got.length === 1 ? "not_yet" : "taken");
    const mailbox = delivery();

    mailbox.keep(MAILBOX, fetched(1, "/line/c1"));
    mailbox.keep(MAILBOX, fetched(2, "/line/c1"));
    mailbox.keep(MAILBOX, fetched(3, "/line/c2"));
    await mailbox.deliverDue();
    expect(line.got.map((r) => r.id)).toEqual([`${MAILBOX}:1`, `${MAILBOX}:3`]);

    now += 1_000;
    await mailbox.deliverDue();
    expect(line.got.map((r) => r.id)).toEqual([
      `${MAILBOX}:1`,
      `${MAILBOX}:3`,
      `${MAILBOX}:1`,
      `${MAILBOX}:2`,
    ]);
  });

  it("drops a rejected request and shows it in status", async () => {
    const line = receiver({ kind: "line" });
    line.answer = () => "rejected";
    const mailbox = delivery();

    mailbox.keep(MAILBOX, fetched(1, "/line/c1"));
    await mailbox.deliverDue();

    expect(store.count()).toBe(0);
    expect(mailbox.status()).toEqual([
      expect.objectContaining({
        owner: { kind: "line" },
        waiting: 0,
        lastDrop: expect.objectContaining({ requestId: `${MAILBOX}:1`, reason: "rejected" }),
      }),
    ]);
  });

  it("drops a request after five failures", async () => {
    const line = receiver({ kind: "line" });
    line.answer = () => {
      throw new Error("boom");
    };
    const mailbox = delivery();

    mailbox.keep(MAILBOX, fetched(1, "/line/c1"));
    for (let i = 0; i < MAX_FAILURES; i++) {
      await mailbox.deliverDue();
      now += 60_000;
    }

    expect(line.got).toHaveLength(MAX_FAILURES);
    expect(store.count()).toBe(0);
    expect(mailbox.status()[0]).toMatchObject({
      lastDrop: { reason: "failed" },
      lastFailure: { error: "boom" },
    });
  });

  it("drops a request still not taken a day after Rome fetched it", async () => {
    const line = receiver({ kind: "line" });
    line.answer = () => "not_yet";
    const mailbox = delivery();

    mailbox.keep(MAILBOX, fetched(1, "/line/c1"));
    await mailbox.deliverDue();
    now += MAX_WAIT_MS;
    await mailbox.deliverDue();

    expect(line.got).toHaveLength(1);
    expect(mailbox.status()[0]?.lastDrop?.reason).toBe("expired");
  });

  it("drops a request no part of Rome owns, without a status row for the name", async () => {
    const mailbox = delivery();
    mailbox.keep(MAILBOX, fetched(1, "/whatsapp/c1"));
    await mailbox.deliverDue();

    expect(store.count()).toBe(0);
    expect(mailbox.status()).toEqual([]);
  });

  it("routes to a Store app by its scoped id", async () => {
    const notes = receiver({ app: "@alice/notes" });
    const mailbox = delivery();

    mailbox.keep(MAILBOX, fetched(1, "/apps/%40alice%2Fnotes/hook"));
    await mailbox.deliverDue();

    expect(notes.paths()).toEqual(["hook"]);
  });

  it("starts no attempt once stopped", async () => {
    const line = receiver({ kind: "line" });
    const mailbox = delivery();
    await mailbox.stop();

    mailbox.keep(MAILBOX, fetched(1, "/line/c1"));
    await mailbox.deliverDue();

    expect(line.got).toEqual([]);
    expect(store.count()).toBe(1);
  });

  it("ends an attempt in flight on stop, and leaves its request stored untouched", async () => {
    const line = receiver({ kind: "line" });
    let signal: AbortSignal | undefined;
    let answer: (a: Answer) => void = () => {};
    line.receive = async (request: MailboxRequest, s: AbortSignal) => {
      line.got.push(request);
      signal = s;
      return new Promise<Answer>((resolve) => {
        answer = resolve;
      });
    };
    const mailbox = delivery();
    mailbox.keep(MAILBOX, fetched(1, "/line/c1"));
    const pass = mailbox.deliverDue();
    await waitUntil(() => line.got.length === 1);

    await mailbox.stop();
    await pass;
    answer("taken");
    await Promise.resolve();

    expect(signal?.aborted).toBe(true);
    expect(store.head(JSON.stringify(["kind:line", "c1"]))).toMatchObject({
      failures: 0,
      waits: 0,
    });
  });

  it("moves on from a receiver that never answers", async () => {
    rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const line = receiver({ kind: "line" });
      line.answer = (r) => (r.id === `${MAILBOX}:1` ? new Promise<Answer>(() => {}) : "taken");
      const mailbox = delivery();
      mailbox.keep(MAILBOX, fetched(1, "/line/c1"));
      mailbox.keep(MAILBOX, fetched(2, "/line/c1"));
      const pass = mailbox.deliverDue();

      await rs.advanceTimersByTimeAsync(HOLD_LIMIT_MS);
      await pass;

      expect(mailbox.status()[0]?.lastFailure?.error).toBe(`no answer within ${HOLD_LIMIT_MS} ms`);
      expect(store.head(JSON.stringify(["kind:line", "c1"]))?.failures).toBe(1);
    } finally {
      rs.useRealTimers();
    }
  });

  it("skips a request it kept before, as after a lost acknowledgement", async () => {
    const line = receiver({ kind: "line" });
    const mailbox = delivery();

    mailbox.keep(MAILBOX, fetched(1, "/line/c1"));
    mailbox.keep(MAILBOX, fetched(1, "/line/c1"));
    await mailbox.deliverDue();

    expect(line.got).toHaveLength(1);
    expect(mailbox.cursor(MAILBOX)).toBe(1);
  });

  it("delivers what it kept before a restart", async () => {
    const line = receiver({ kind: "line" });
    line.answer = () => "not_yet";
    const before = delivery();
    before.keep(MAILBOX, fetched(1, "/line/c1"));
    await before.deliverDue();
    await before.stop();

    line.answer = () => "taken";
    now += 1_000;
    await delivery().deliverDue();

    expect(line.got.map((r) => r.id)).toEqual([`${MAILBOX}:1`, `${MAILBOX}:1`]);
    expect(store.count()).toBe(0);
  });

  it.each([
    ["an encoded slash", "/apps%2Fconnector/x"],
    ["an encoded slash below the endpoint", "/line/a%2Fb"],
    ["an app id that is no app id", "/apps/Connector"],
    ["a dot segment", "/line/../slack_app"],
    ["an empty segment", "/line//c1"],
    ["a bad escape", "/line/%E0%A4%A"],
    ["an app with no name", "/apps"],
  ])("drops a request whose URL has %s, and moves past it", async (_, name) => {
    const mailbox = delivery();
    expect(mailbox.keep(MAILBOX, fetched(1, name))).toBe("kept");
    expect(store.count()).toBe(0);
    expect(mailbox.cursor(MAILBOX)).toBe(1);
  });

  it("asks who a request posted to the bare URL is for", async () => {
    unnamed = { kind: "slack_app" };
    const slack = receiver({ kind: "slack_app" });
    const mailbox = delivery();

    mailbox.keep(MAILBOX, fetched(1, ""));
    await mailbox.deliverDue();

    expect(slack.got[0]?.path).toEqual([]);
  });

  it("removes headers only Rome may set", async () => {
    const line = receiver({ kind: "line" });
    const mailbox = delivery();

    mailbox.keep(
      MAILBOX,
      fetched(1, "/line/c1", {
        headers: { "x-rome-internal-forged": "1", "x-line-signature": "s" },
      }),
    );
    await mailbox.deliverDue();

    expect([...(line.got[0]?.headers.keys() ?? [])]).toEqual(["x-line-signature"]);
  });

  it("drops the newest request on a full path, so what waits stays", async () => {
    receiver({ kind: "line" }).answer = () => "not_yet";
    const mailbox = delivery();

    for (let seq = 1; seq <= MAX_WAITING_PER_PATH + 1; seq++)
      mailbox.keep(MAILBOX, fetched(seq, "/line/c1"));
    mailbox.keep(MAILBOX, fetched(MAX_WAITING_PER_PATH + 2, "/line/c2"));

    expect(store.countOn(JSON.stringify(["kind:line", "c1"]))).toBe(MAX_WAITING_PER_PATH);
    expect(store.head(JSON.stringify(["kind:line", "c1"]))?.id).toBe(`${MAILBOX}:1`);
    expect(store.count()).toBe(MAX_WAITING_PER_PATH + 1);
    expect(mailbox.status()[0]?.lastDrop).toMatchObject({
      requestId: `${MAILBOX}:${MAX_WAITING_PER_PATH + 1}`,
      reason: "overflow",
    });
  });

  it("keeps answering full after a full until that request is kept, so the cursor never passes it", async () => {
    receiver({ kind: "line" }).answer = () => "not_yet";
    const mailbox = delivery();
    let seq = 0;
    for (let path = 0; seq < MAX_WAITING; path++) {
      for (let i = 0; i < MAX_WAITING_PER_PATH && seq < MAX_WAITING; i++) {
        seq += 1;
        mailbox.keep(MAILBOX, fetched(seq, `/line/c${path}`));
      }
    }
    expect(mailbox.keep(MAILBOX, fetched(seq + 1, "/line/other"))).toBe("full");
    store.remove(`${MAILBOX}:1`);

    expect(mailbox.keep(MAILBOX, fetched(seq + 2, "/whatsapp/x"))).toBe("full");
    expect(mailbox.cursor(MAILBOX)).toBe(seq);
    expect(mailbox.keep(MAILBOX, fetched(seq + 1, "/line/other"))).toBe("kept");
    expect(mailbox.cursor(MAILBOX)).toBe(seq + 1);
  });

  it("stops keeping once it holds all it may, and leaves the cursor for the relay to hold the rest", async () => {
    receiver({ kind: "line" }).answer = () => "not_yet";
    const mailbox = delivery();
    let seq = 0;
    for (let path = 0; seq < MAX_WAITING; path++) {
      for (let i = 0; i < MAX_WAITING_PER_PATH && seq < MAX_WAITING; i++) {
        seq += 1;
        mailbox.keep(MAILBOX, fetched(seq, `/line/c${path}`));
      }
    }

    expect(mailbox.keep(MAILBOX, fetched(seq + 1, "/line/other"))).toBe("full");
    expect(mailbox.cursor(MAILBOX)).toBe(seq);
  });
});
