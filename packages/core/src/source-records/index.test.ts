import { createOutlookActor } from "../connections/outlook/api.js";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import type { Action } from "../apps/actions/types.js";
import type { ConnectionRegistry } from "../connections/index.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { SourceRecordsRepository } from "../db/repositories/source-records.js";
import { gmailBody, mailHtmlToText } from "../connections/mail-body.js";
import { collectMailRecord, registerSourceRecordActions } from "./index.js";

describe("unified mail reads", () => {
  let db: TestDb;
  let records: SourceRecordsRepository;
  beforeEach(() => {
    db = createTestDb();
    records = new SourceRecordsRepository(db.db);
  });
  afterEach(() => db.close());
  const event = {
    messageId: "m1",
    connectionId: "exact",
    actor: "sender",
    subject: "hello",
    excerpt: "preview",
    occurredAt: 1000,
  };
  const connection = (invoke: ReturnType<typeof rs.fn>) =>
    ({
      get: rs.fn((id: string) => {
        if (id !== "exact") throw new Error("Wrong connection");
        return { connectionKind: "google", state: () => "working", act: { invoke } };
      }),
    }) as unknown as Pick<ConnectionRegistry, "get">;

  it("stores no mail published before its connection was made", () => {
    const made = new Date("2026-12-16T12:00:00Z");
    const connections = {
      get: () => ({
        connectionKind: "google",
        state: () => "working",
        createdAt: made,
      }),
    } as unknown as Pick<ConnectionRegistry, "get">;
    const before = new Date(made.getTime() - 1);
    expect(
      collectMailRecord(records, connections, "google", "me@example.test", event, before),
    ).toBeNull();
    expect(records.query().records).toEqual([]);
    expect(
      collectMailRecord(records, connections, "google", "me@example.test", event, made),
    ).not.toBeNull();
  });

  it("fetches only the exact connection and does not cache or overwrite metadata", async () => {
    const invoke = rs.fn(async () => ({
      status: 200,
      data: {
        payload: {
          mimeType: "text/plain",
          body: { data: Buffer.from("x".repeat(21000)).toString("base64url") },
        },
      },
    }));
    const connections = connection(invoke);
    const key = collectMailRecord(records, connections, "google", "me@example.test", event)!;
    const before = records.get(key);
    const actions: Action[] = [];
    registerSourceRecordActions(
      {
        register: (a) => {
          actions.push(a);
        },
      },
      records,
      connections,
    );
    const detail = actions.find((a) => a.config.name === "core:source_record_detail")!;
    const result = await detail.execute({ recordKey: key });
    expect(result).toMatchObject({
      status: "ok",
      data: {
        recordKey: key,
        body: { trust: "untrusted", truncated: true, text: "x".repeat(20000) },
      },
    });
    expect(invoke).toHaveBeenCalledWith({
      operation: "read",
      input: { path: "/gmail/v1/users/me/messages/m1", query: { format: "full" } },
    });
    expect(records.get(key)).toEqual(before);
    await detail.execute({ recordKey: key });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(await detail.execute({ recordKey: "missing" })).toMatchObject({ status: "error" });
  });

  it("never downloads attachments and converts HTML into untrusted text", () => {
    const parsed = gmailBody({
      parts: [
        {
          mimeType: "text/html",
          body: {
            data: Buffer.from("<p>Hello <b>friend</b></p><script>bad()</script>").toString(
              "base64url",
            ),
          },
        },
        { filename: "secret.pdf", body: { size: 123, data: "ignored" } },
      ],
    });
    expect(parsed.text).toContain("Hello friend");
    expect(parsed.text).not.toContain("bad()");
    expect(parsed.attachments).toEqual([{ name: "secret.pdf", size: 123 }]);
    expect(mailHtmlToText("<a href='https://evil.test'>label</a>")).toBe("label");
    expect(mailHtmlToText("<p>foo_bar *sale* 1. item</p>")).toBe("foo_bar *sale* 1. item");
  });

  it("reports gone and never falls back to another connection", async () => {
    const connections = connection(rs.fn(async () => ({ status: 404 })));
    const key = collectMailRecord(records, connections, "google", "me@example.test", event)!;
    const actions: Action[] = [];
    registerSourceRecordActions(
      {
        register: (a) => {
          actions.push(a);
        },
      },
      records,
      connections,
    );
    expect(await actions[1]!.execute({ recordKey: key })).toEqual({
      status: "error",
      error: "gone: message was deleted.",
    });
  });
  it("reads Outlook through its exact connection with one encoded message path", async () => {
    const row = records.put({
      source: "microsoft",
      connectionId: "outlook-exact",
      messageId: "a/b+=",
      account: "me@example.test",
      threadId: null,
      actorName: "Sender",
      subject: "Subject",
      excerpt: "Preview",
      url: null,
      byYou: false,
      addressedTo: "direct",
      labels: [],
      occurredAt: new Date(1000),
    })!;
    const invoke = rs.fn(async () => ({
      status: 200,
      data: {
        body: { contentType: "HTML", content: "<p>Outlook <b>body</b></p>" },
      },
    }));
    const connections = {
      get: rs.fn((id: string) => {
        expect(id).toBe("outlook-exact");
        return { connectionKind: "microsoft", state: () => "working", act: { invoke } };
      }),
    } as unknown as Pick<ConnectionRegistry, "get">;
    const actions: Action[] = [];
    registerSourceRecordActions(
      {
        register: (a) => {
          actions.push(a);
        },
      },
      records,
      connections,
    );
    expect(await actions[1]!.execute({ recordKey: row.recordKey })).toMatchObject({
      status: "ok",
      data: { body: { trust: "untrusted", text: "Outlook body", truncated: false } },
    });
    expect(invoke).toHaveBeenCalledWith({
      operation: "read",
      input: {
        path: "/v1.0/me/messages/a%2Fb%2B%3D",
      },
    });
  });

  it("does not fall back after the record's connection disconnects", async () => {
    const connections = connection(rs.fn());
    const key = collectMailRecord(records, connections, "google", "me@example.test", event)!;
    const actions: Action[] = [];
    registerSourceRecordActions(
      {
        register: (a) => {
          actions.push(a);
        },
      },
      records,
      {
        get: () => {
          throw new Error("Disconnected");
        },
      },
    );
    expect(await actions[1]!.execute({ recordKey: key })).toMatchObject({
      status: "error",
      error: expect.stringContaining("gmail_not_connected"),
    });
  });
  it("reads a collected Outlook message after a simulated folder move", async () => {
    let moved = false;
    const fetch = rs.fn(async (url: URL, init?: RequestInit) => {
      expect(init?.headers).toMatchObject({ Prefer: 'IdType="ImmutableId"' });
      if (moved && url.pathname.endsWith("/mutable")) return Response.json({}, { status: 404 });
      return Response.json({
        id: "immutable",
        body: { contentType: "text", content: "Still here" },
      });
    });
    rs.stubGlobal("fetch", fetch);
    try {
      const native = createOutlookActor({
        material: { accessToken: "synthetic-test-token" },
        expiresAt: "never",
      });
      const connections = {
        get: () => ({
          connectionKind: "microsoft",
          state: () => "working",
          act: native,
        }),
      } as unknown as Pick<ConnectionRegistry, "get">;
      const key = collectMailRecord(records, connections, "microsoft", "me@example.test", {
        ...event,
        messageId: "immutable",
      })!;
      moved = true;
      const actions: Action[] = [];
      registerSourceRecordActions(
        {
          register: (a) => {
            actions.push(a);
          },
        },
        records,
        connections,
      );
      expect(await actions[1]!.execute({ recordKey: key })).toMatchObject({
        status: "ok",
        data: { body: { text: "Still here" } },
      });
      expect(fetch.mock.calls[0]![0].pathname).toBe("/v1.0/me/messages/immutable");
    } finally {
      rs.unstubAllGlobals();
    }
  });
});
