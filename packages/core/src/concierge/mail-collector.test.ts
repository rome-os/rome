import { describe, expect, it, rs } from "@rstest/core";
import type { ConnectionState } from "../connections/types.js";
import type { PullRead } from "../connections/pull.js";
import { MAIL_TOPICS } from "../connections/mail-watch.js";
import { type Event, type EventData, Events } from "../events/events.js";
import { createTestDb } from "../test/db.js";
import { collectMail } from "./mail-collector.js";
import { MailSubscriptions } from "./mail-subscriptions.js";

const MADE = new Date("2026-12-20T00:00:00Z");
const ME = "me@example.com";

const event = (data: EventData = {}, publishedAt = new Date("2026-12-22T00:00:00Z")): Event => ({
  topic: MAIL_TOPICS.google,
  id: `google:${ME}:m1`,
  publisher: "connector",
  data: { emailAddress: "Me@Example.com", messageId: "m1", ...data },
  publishedAt,
});

function setup(
  options: {
    state?: ConnectionState | null;
    scopes?: string[];
    mail?: Partial<PullRead>;
    followed?: boolean;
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
        act: { pull: { read } },
      },
    ],
    getDescriptor: () => ({
      capabilities: { actor: { pulls: { granted: (s: string[]) => s.includes("read") } } },
    }),
    grantOf: async () => ({ profile: { scopes: options.scopes ?? ["read"] } }),
  };
  const collect = (each = event()) =>
    collectMail(
      { connections: connections as never, following: { followed, send } as never },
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
    events.listen(MAIL_TOPICS.google, heard);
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
});
