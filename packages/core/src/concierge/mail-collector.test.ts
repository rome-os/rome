import { describe, expect, it, rs } from "@rstest/core";
import type { ConnectionState } from "../connections/types.js";
import type { PullRead } from "../connections/pull.js";
import { type Event, type EventData, Events } from "../events/events.js";
import { createTestDb } from "../test/db.js";
import { collectMail } from "./mail-collector.js";
import { MailSubscriptions } from "./mail-subscriptions.js";

const MADE = new Date("2026-12-20T00:00:00Z");
const ME = "me@example.com";
/** The account as its sign-in names it, which may differ from the mailbox's address. */
const ACCOUNT = "Me.Myself@example.com";

const event = (data: EventData = {}, publishedAt = new Date("2026-12-22T00:00:00Z")): Event => ({
  topic: "provider:event:gmail.new_message",
  id: `google:${ME}:m1`,
  publisher: "connector",
  data: { account: ACCOUNT, emailAddress: "Me@Example.com", messageId: "m1", ...data },
  publishedAt,
});

function setup(
  options: {
    state?: ConnectionState | null;
    scopes?: string[];
    mail?: Partial<PullRead>;
    followed?: boolean;
    address?: string;
  } = {},
) {
  const connection = {
    state: options.state === undefined ? ("working" as ConnectionState | null) : options.state,
  };
  const mail: PullRead = {
    id: "m1",
    version: "1",
    state: ["updates"],
    item: {
      id: "m1",
      version: "1",
      at: 5000,
      title: "Hello",
      summary: "preview",
      url: "https://mail.google.com/mail/u/0/#all/t1",
      hints: {
        from: "Ana <ana@x.io>",
        addressedTo: "direct",
        byYou: false,
        thread: "t1",
        labels: ["automated"],
      },
    },
    ...options.mail,
  };
  const read = rs.fn(async (_ids: string[]): Promise<PullRead[]> => [mail]);
  const send = rs.fn(async (_source: string, items: unknown[]) => items.length);
  const followed = rs.fn(async (_source: string, _target: string) => options.followed ?? true);
  const connections = {
    all: () => [
      {
        id: "google-1",
        connectionKind: "google",
        createdAt: MADE,
        state: () => connection.state,
        act: { pull: { read, address: async () => options.address ?? ME } },
      },
    ],
    getDescriptor: () => ({
      adapter: { pulls: { granted: (s: string[]) => s.includes("read") } },
    }),
    grantOf: async () => ({ profile: { scopes: options.scopes ?? ["read"] } }),
  };
  const held = {
    all: () =>
      connection.state ? [{ connectionId: "google-1", kind: "google", account: ACCOUNT }] : [],
  };
  const collect = (each = event()) =>
    collectMail(
      {
        connections: connections as never,
        held: held as never,
        following: { followed, send } as never,
      },
      each,
    );
  return { collect, connection, read, send, followed };
}

describe("mail collection", () => {
  it("hands on what the connection reads, state and content together", async () => {
    const s = setup();
    expect(await s.collect()).toBe("taken");
    expect(s.read.mock.calls[0]?.[0]).toEqual(["m1"]);
    expect(s.send.mock.calls).toEqual([
      [
        "google",
        [
          {
            id: `google:${ME}:m1`,
            kind: "New mail",
            title: "Hello",
            summary: "preview",
            url: "https://mail.google.com/mail/u/0/#all/t1",
            from: "Ana <ana@x.io>",
            target: ME,
            account: ME,
            addressedTo: "direct",
            byYou: false,
            labels: ["updates", "automated"],
            recordKey: '["google-1","m1"]',
          },
        ],
      ],
    ]);
    // Delivered again, it is handed on under the same id, which Following drops.
    expect(await s.collect()).toBe("taken");
    expect(s.send.mock.calls[1]).toEqual(s.send.mock.calls[0]);
  });

  it("reads no mail of a mailbox nobody follows, whatever state the mailbox is in", async () => {
    for (const state of ["working", "broken", null] as const) {
      const s = setup({ followed: false, state });
      expect(await s.collect()).toBe("taken");
      expect(s.followed.mock.calls).toEqual([["google", ME]]);
      expect(s.read).not.toHaveBeenCalled();
      expect(s.send).not.toHaveBeenCalled();
    }
  });

  it("leaves the mail of a mailbox nobody follows to the routines that wait for it", async () => {
    const test = createTestDb();
    const events = new Events(test.db);
    const s = setup({ followed: false });
    const heard = rs.fn();
    events.listen("provider:event:gmail.new_message", heard);
    const subscriptions = new MailSubscriptions(events);
    subscriptions.register(s.collect);
    subscriptions.start();
    const { topic, ...mail } = event({}, new Date());
    events.publish(topic, mail);
    await rs.waitFor(() => expect(s.followed).toHaveBeenCalledTimes(1));
    await rs.waitFor(() => expect(heard).toHaveBeenCalledTimes(1));
    expect(s.read).not.toHaveBeenCalled();
    await events.stop();
    test.close();
  });

  it("hands on no mail that is spam, deleted or gone by now", async () => {
    for (const state of [["not-in-inbox", "spam"], ["deleted"]]) {
      const s = setup({ mail: { state } });
      expect(await s.collect()).toBe("rejected");
      expect(s.send).not.toHaveBeenCalled();
    }
    const gone = setup();
    gone.read.mockResolvedValue([]);
    expect(await gone.collect()).toBe("rejected");
    expect(gone.send).not.toHaveBeenCalled();
    // Archived by a rule of theirs, it is still theirs to hear of.
    expect(await setup({ mail: { state: ["not-in-inbox"] } }).collect()).toBe("taken");
  });

  it("hands on no mail published before its connection was made", async () => {
    const s = setup();
    expect(await s.collect(event({}, new Date(MADE.getTime() - 1)))).toBe("rejected");
    expect(s.read).not.toHaveBeenCalled();
    expect(await s.collect(event({}, MADE))).toBe("taken");
  });

  it("holds mail while the mailbox is disconnected, broken or may not be read", async () => {
    for (const options of [
      { state: null },
      { state: "broken" as const, scopes: [] },
      { scopes: [] },
    ]) {
      const s = setup(options);
      expect(await s.collect()).toBe("not_yet");
      expect(s.read).not.toHaveBeenCalled();
    }
    const s = setup();
    s.read.mockImplementationOnce(async () => {
      s.connection.state = "broken";
      throw new Error("invalid_grant");
    });
    expect(await s.collect()).toBe("not_yet");
    s.connection.state = "working";
    expect(await s.collect()).toBe("taken");
  });

  it("throws what may work later, so the mail comes again", async () => {
    const s = setup();
    s.read.mockRejectedValueOnce(new Error("Gmail answered 503"));
    await expect(s.collect()).rejects.toThrow("503");
    expect(s.send).not.toHaveBeenCalled();
    s.send.mockRejectedValueOnce(new Error("disk busy"));
    await expect(s.collect()).rejects.toThrow("disk busy");
    expect(await s.collect()).toBe("taken");
  });

  it("refuses an event that names no mail", async () => {
    const s = setup();
    expect(await s.collect(event({ messageId: 7 }))).toBe("rejected");
    expect(await s.collect(event({ emailAddress: " " }))).toBe("rejected");
  });

  it("reads mail in the only mailbox also when its account is named otherwise by now", async () => {
    const s = setup();
    expect(await s.collect(event({ account: "Gmail" }))).toBe("taken");
    expect(s.read).toHaveBeenCalledTimes(1);
    // What is left is another mailbox: its own mail was waiting when it was disconnected.
    const other = setup({ address: "other@example.com" });
    expect(await other.collect(event({ account: "Gmail" }))).toBe("rejected");
    expect(other.read).not.toHaveBeenCalled();
  });

  describe("with two mailboxes of one service", () => {
    const WORK = "me@work.example";
    function two(work: ConnectionState = "working", names = [ME, WORK]) {
      const mailbox = (id: string, name: string, account: string, state: () => ConnectionState) => {
        const read = rs.fn(async (_ids: string[], _signal: AbortSignal): Promise<PullRead[]> => []);
        const address = rs.fn(async () => account);
        return {
          read,
          address,
          held: { connectionId: id, kind: "google", account: name },
          connection: {
            id,
            connectionKind: "google",
            createdAt: MADE,
            state,
            act: { pull: { read, address } },
          },
        };
      };
      const states = { work };
      const home = mailbox("google-1", names[0]!, ME, () => "working");
      const office = mailbox("google-2", names[1]!, WORK, () => states.work);
      let both = [home, office];
      const collect = (each: Event) =>
        collectMail(
          {
            connections: {
              all: () => both.map(({ connection }) => connection),
              getDescriptor: () => ({ adapter: { pulls: { granted: () => true } } }),
              grantOf: async (id: string) => ({
                profile: id === "google-2" && states.work !== "working" ? {} : { scopes: [] },
              }),
            } as never,
            held: { all: () => both.map(({ held }) => held) } as never,
            following: { followed: async () => true, send: async () => 1 } as never,
          },
          each,
        );
      const of = (account: string, messageId = "m1") =>
        event({ account, emailAddress: account, messageId }, new Date());
      const disconnect = (id: string) => {
        both = both.filter(({ held }) => held.connectionId !== id);
      };
      return { home, office, states, collect, of, disconnect };
    }

    it("reads each mail in the mailbox it came to", async () => {
      const s = two();
      await s.collect(s.of(WORK, "w1"));
      expect(s.office.read).toHaveBeenLastCalledWith(["w1"], expect.anything());
      expect(s.home.read).not.toHaveBeenCalled();
      await s.collect(s.of(ME, "h1"));
      expect(s.home.read).toHaveBeenLastCalledWith(["h1"], expect.anything());
      expect(s.office.read).toHaveBeenCalledTimes(1);
    });

    it("knows a mailbox whose account is named otherwise by now", async () => {
      const s = two();
      const renamed = event({ account: "Mei", emailAddress: WORK }, new Date());
      expect(await s.collect(renamed)).toBe("rejected");
      expect(s.office.read).toHaveBeenCalledTimes(1);
      expect(s.home.read).not.toHaveBeenCalled();
    });

    it("tells two of one name apart by their addresses", async () => {
      const s = two("working", ["Mei", "Mei"]);
      await s.collect(event({ account: "Mei", emailAddress: WORK }, new Date()));
      expect(s.office.read).toHaveBeenCalledTimes(1);
      expect(s.home.read).not.toHaveBeenCalled();
    });

    it("does not take one mailbox for another that had its name before", async () => {
      const s = two("working", [WORK, "New name"]);
      await s.collect(s.of(WORK));
      expect(s.office.read).toHaveBeenCalledTimes(1);
      expect(s.home.read).not.toHaveBeenCalled();
    });

    it("finds a mailbox while another cannot say its address", async () => {
      const s = two();
      s.home.address.mockRejectedValue(new Error("429"));
      await s.collect(event({ account: "Mei", emailAddress: WORK }, new Date()));
      expect(s.office.read).toHaveBeenCalledTimes(1);
      const lost = event({ account: "Mei", emailAddress: "gone@example.com" }, new Date());
      await expect(s.collect(lost)).rejects.toThrow("429");
    });

    it("reads no mail of one that is disconnected in the other", async () => {
      const s = two();
      expect(await s.collect(s.of("gone@example.com"))).toBe("rejected");
      expect(s.home.read).not.toHaveBeenCalled();
      expect(s.office.read).not.toHaveBeenCalled();
    });

    it("asks the one that is left for its address when it goes by another name", async () => {
      const s = two("working", ["Mei", "Mei"]);
      s.disconnect("google-2");
      const of = (emailAddress: string) => event({ account: "Mei", emailAddress }, new Date());
      expect(await s.collect(of(WORK))).toBe("rejected");
      expect(s.home.read).not.toHaveBeenCalled();
      await s.collect(of(ME));
      expect(s.home.read).toHaveBeenCalledTimes(1);
    });

    it("does not take the one that is left for the other when it has that one's name", async () => {
      const s = two("working", [WORK, "New name"]);
      s.disconnect("google-2");
      expect(await s.collect(s.of(WORK))).toBe("rejected");
      expect(s.home.read).not.toHaveBeenCalled();
    });

    it.each([
      ["its own name", [ME, WORK]],
      ["the other's name", ["Mei", "Mei"]],
    ])("holds only the mail of the one that is broken, under %s", async (_, names) => {
      const test = createTestDb();
      const events = new Events(test.db);
      const s = two("broken", names);
      const answers: [unknown, string][] = [];
      const subscriptions = new MailSubscriptions(events);
      subscriptions.register(async (each) => {
        const answer = await s.collect(each);
        answers.push([each.data.messageId, answer]);
        return answer;
      });
      subscriptions.start();
      const publish = (account: string, messageId: string) => {
        const name = names[account === ME ? 0 : 1];
        const { topic, ...mail } = event(
          { account: name, emailAddress: account, messageId },
          new Date(),
        );
        events.publish(topic, { ...mail, id: `${account}:${messageId}` });
      };
      publish(WORK, "w1");
      await rs.waitFor(() => expect(answers).toEqual([["w1", "not_yet"]]));
      publish(ME, "h1");
      await rs.waitFor(() => expect(answers).toHaveLength(2));
      expect(s.home.read).toHaveBeenCalledTimes(1);
      s.states.work = "working";
      subscriptions.retryNow();
      await rs.waitFor(() => expect(s.office.read).toHaveBeenCalledTimes(1));
      await events.stop();
      test.close();
    });
  });
});
