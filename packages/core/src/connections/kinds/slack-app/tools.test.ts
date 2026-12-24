// Rome's Slack app's tools against a fake of the Worker that makes its calls
// at Slack. What every service's tools share is in connection-layer/contract.test.ts.

import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { driven, fakeKit } from "../../test-fixtures.js";
import { CredentialRejected } from "../../errors.js";
import { NoAnswer } from "../../service-adapter.js";
import { makeSlackAppDescriptor, REAPPROVE_FOR_GATEWAY } from "./descriptor.js";
import { bodyOf, fakeSlackCloud, fakeWorker, onTestClock } from "./test-fakes.js";
import { SlackWorkspaceGates } from "./read-gate.js";
import { runSlackEffect } from "./run.js";
import { createSlackAppWebApi, SLACK_TEAM_HEADER } from "./web-api.js";

type Asked = { method: string; args: Record<string, unknown> };
type Slack = (asked: Asked, nth: number) => Response;

const MATERIAL = { teamId: "T_A", botUserId: "U_BOT", depositKey: "key" };

/** The account's client, with every request its calls make. */
function open(
  slack: Slack,
  material: Record<string, string> = MATERIAL,
  member = () =>
    Response.json({
      ok: true,
      user: { team_id: "T_A", profile: { display_name: "Ouou" } },
    }),
) {
  const asked: Asked[] = [];
  const http = fakeWorker((request) => {
    const method = request.url.slice(request.url.lastIndexOf("/") + 1);
    const args = bodyOf(request) as Record<string, unknown>;
    if (method === "users.info") return member();
    asked.push({ method, args });
    return slack({ method, args }, asked.length);
  });
  const { adapter } = makeSlackAppDescriptor({
    readBack: async () => {},
    api: createSlackAppWebApi("https://slack.test", { http, bearer: async () => "token" }),
    cloud: fakeSlackCloud([]),
    depositUrl: async () => null,
    othersConnected: () => false,
  });
  const client = adapter!.createClient(
    "https://slack.com/api",
    { material, expiresAt: "never" },
    "c1",
  );
  return { asked, client };
}

const ts = (micros: number) => `1700000000.${String(micros).padStart(6, "0")}`;
const said = (micros: number, extra: Record<string, unknown> = {}) => ({
  type: "message",
  ts: ts(micros),
  user: "U1",
  text: `message ${micros}`,
  ...extra,
});
const page = (messages: unknown[], extra: Record<string, unknown> = {}) =>
  Response.json({ ok: true, messages, ...extra });
const posted = (_: Asked, nth: number) => Response.json({ ok: true, ts: ts(nth) });

const call = (slack: ReturnType<typeof open>, tool: string, args: Record<string, unknown>) =>
  onTestClock(slack.client.callTool(tool, args));
const failure = (slack: ReturnType<typeof open>, tool: string, args: Record<string, unknown>) =>
  onTestClock(Effect.flip(slack.client.callTool(tool, args)));
const textOf = (result: { content: readonly unknown[] }) =>
  (result.content[0] as { text: string }).text;

describe("send_message", () => {
  it("answers the message's own ts, at the top of a chat and in a thread", async () => {
    const slack = open(posted);

    const top = await call(slack, "send_message", { channel: "D1", text: "hi" });
    const reply = await call(slack, "send_message", {
      channel: "C1",
      text: "re",
      thread_ts: ts(900),
    });

    expect(top.structuredContent).toEqual({ channel: "D1", ts: ts(1) });
    expect(reply.structuredContent).toEqual({ channel: "C1", ts: ts(2) });
    expect(slack.asked.map(({ args }) => args)).toEqual([
      { channel: "D1", markdown_text: "hi" },
      { channel: "C1", markdown_text: "re", thread_ts: ts(900) },
    ]);
  });

  it("says why Slack refused a message", async () => {
    const slack = open(() => Response.json({ ok: false, error: "is_archived" }));
    const result = await call(slack, "send_message", { channel: "C1", text: "hi" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("is_archived");
  });

  it("leaves the outcome open when Slack broke down over a message", async () => {
    for (const answer of [
      () => new Response("bad gateway", { status: 502 }),
      () => Response.json({ ok: false, error: "slack_unreachable" }, { status: 502 }),
      () => Response.json({ ok: false, error: "internal_error" }),
      () => new Response('{"ok":tr', { status: 200 }),
      () => Response.json({}),
    ]) {
      const slack = open(answer);
      const error = await failure(slack, "send_message", { channel: "C1", text: "hi" });
      expect(error).toBeInstanceOf(NoAnswer);
      expect(slack.asked).toHaveLength(1);
    }
  });

  it("knows nothing was sent when it could not look the channel's name up", async () => {
    const slack = open(() => new Response("bad gateway", { status: 502 }));
    const result = await call(slack, "send_message", { channel: "#news", text: "hi" });
    expect(textOf(result)).toContain("Nothing was sent");
    expect(slack.asked.map(({ method }) => method)).toEqual(["users.conversations"]);
  });

  it("says how much of a long message Slack took before it refused the rest", async () => {
    const slack = open((asked, nth) =>
      nth === 1 ? posted(asked, nth) : Response.json({ ok: false, error: "is_archived" }),
    );
    const text = Array.from({ length: 2_000 }, () => "ten chars.").join("\n");

    const result = await call(slack, "send_message", { channel: "C1", text });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/took the first 1 of this message's \d+ parts/);
    expect(textOf(result)).toContain("took none of the rest");
    expect(textOf(result)).toContain("is_archived");
  });

  it("says to connect again when Slack refuses its sign-in partway through a long message", async () => {
    const slack = open((asked, nth) =>
      nth === 1 ? posted(asked, nth) : Response.json({ ok: false, error: "token_revoked" }),
    );
    const text = Array.from({ length: 2_000 }, () => "ten chars.").join("\n");

    const result = await call(slack, "send_message", { channel: "C1", text });

    expect(textOf(result)).toMatch(/took the first 1 of this message's \d+ parts/);
    expect(textOf(result)).toContain("connects Slack again in Settings");
    expect(await failure(slack, "list_channels", {})).toBeInstanceOf(CredentialRejected);
    expect(slack.asked).toHaveLength(2);
  });

  it("sends nothing when the client closes while the channel is looked up", async () => {
    const slack = open(() => {
      Effect.runSync(slack.client.close);
      return Response.json({ ok: true, channels: [{ id: "C1", name: "news", is_member: true }] });
    });
    const result = await call(slack, "send_message", { channel: "#news", text: "hi" });
    expect(textOf(result)).toContain("Nothing was sent");
    expect(slack.asked.map(({ method }) => method)).toEqual(["users.conversations"]);
  });

  it("says when the part of a long message that failed may have arrived", async () => {
    const slack = open((asked, nth) =>
      nth === 1 ? posted(asked, nth) : new Response("bad gateway", { status: 502 }),
    );
    const text = Array.from({ length: 2_000 }, () => "ten chars.").join("\n");
    const result = await call(slack, "send_message", { channel: "C1", text });
    expect(textOf(result)).toMatch(/took the first 1 of .*Whether it took part 2 is unknown/);
  });

  it("finishes a message already sent when the client closes", async () => {
    let slack: ReturnType<typeof open>;
    slack = open((asked, nth) => {
      // Closed while Slack is answering.
      Effect.runSync(slack.client.close);
      return posted(asked, nth);
    });
    const result = await call(slack, "send_message", { channel: "C1", text: "hi" });
    expect(result.structuredContent).toEqual({ channel: "C1", ts: ts(1) });
  });

  it("asks for the app to be approved again when its grant is from before the Worker", async () => {
    const slack = open(posted, { botToken: "xoxb-old", teamId: "T_A" });
    const error = await failure(slack, "send_message", { channel: "C1", text: "hi" });
    expect(error).toBeInstanceOf(CredentialRejected);
    expect(((error as CredentialRejected).cause as Error).message).toBe(REAPPROVE_FOR_GATEWAY);
    expect(slack.asked).toEqual([]);
  });
});

describe("read_channel", () => {
  it("answers messages as Slack spells them, newest first", async () => {
    const slack = open(() =>
      page([said(300, { user: "U_BOT", bot_id: "B1" }), said(100, { thread_ts: ts(100) })]),
    );
    const result = await call(slack, "read_channel", { channel: "D1" });
    expect(result.structuredContent).toEqual({
      messages: [
        expect.objectContaining({ ts: ts(300), user: "U_BOT", from_rome: true }),
        { type: "message", ts: ts(100), user: "U1", text: "message 100", user_name: "Ouou" },
      ],
      has_more: true,
    });
  });

  it("reads before latest, given in whole seconds too, and leaves out oldest itself", async () => {
    const slack = open(() => page([said(500), said(400), said(100)]));
    const result = await call(slack, "read_channel", {
      channel: "D1",
      latest: "1700000001",
      oldest: ts(400),
    });
    expect(slack.asked[0].args).toMatchObject({ channel: "D1", latest: "1700000001.000000" });
    expect(result.structuredContent).toMatchObject({
      messages: [{ ts: ts(500) }],
      has_more: false,
    });
  });

  it("answers whatever time a caller names, and a message whose own time does not read", async () => {
    const far = "9".repeat(30);
    for (const [tool, args] of [
      ["read_channel", { oldest: ts(1) }],
      ["read_channel", { oldest: far }],
      ["read_channel", { latest: far }],
      ["read_thread", { ts: "abc", cursor: far }],
    ] as const) {
      const slack = open(() => page([said(2), { ...said(1), ts: "abc" }]));
      const result = await call(slack, tool, { channel: "C1", ...args });
      expect(result.structuredContent).toMatchObject({ messages: expect.any(Array) });
    }
  });

  it("says nothing is left on an empty page", async () => {
    const slack = open(() => page([]));
    const result = await call(slack, "read_channel", { channel: "D1" });
    expect(result.structuredContent).toEqual({ messages: [], has_more: false });
  });

  it("refuses a time that is none, showing one, and asks Slack nothing", async () => {
    const slack = open(() => page([]));
    const result = await call(slack, "read_channel", { channel: "D1", latest: "yesterday" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("1700000000.000100");
    expect(slack.asked).toEqual([]);
  });

  it("reads a message whose author's workspace Slack has not said", async () => {
    const slack = open(
      () => page([said(100, { user: "U_EXT", user_team: "E_ORG" })]),
      MATERIAL,
      () => Response.json({ ok: false, error: "user_not_found" }),
    );
    const result = await call(slack, "read_channel", { channel: "C1" });
    expect(result.structuredContent).toMatchObject({ messages: [{ user: "U_EXT" }] });
  });

  it("hands on a page Slack answered before it refused the sign-in, and says names are missing", async () => {
    for (const [tool, args] of [
      ["read_channel", { channel: "C1" }],
      ["read_thread", { channel: "C1", ts: ts(1) }],
    ] as const) {
      const slack = open(
        () => page([said(1)]),
        MATERIAL,
        () => Response.json({ ok: false, error: "token_revoked" }),
      );
      const result = await call(slack, tool, args);
      expect(result.structuredContent).toMatchObject({
        messages: [{ text: "message 1" }],
        warning: expect.stringContaining("connects Slack again in Settings"),
      });
      expect(await failure(slack, "list_channels", {})).toBeInstanceOf(CredentialRejected);
    }
  });

  it("says how to let the app into a channel it is not in", async () => {
    const slack = open(() => Response.json({ ok: false, error: "not_in_channel" }));
    const result = await call(slack, "read_channel", { channel: "C1" });
    expect(textOf(result)).toContain("/invite");
  });
});

describe("read_thread", () => {
  it("reads oldest first, and on from its cursor until a page is empty", async () => {
    const pages = [[said(100), said(200)], [said(300)], []];
    const slack = open((_, nth) => page(pages[nth - 1]));
    const read = (args = {}) =>
      slack.client.callTool("read_thread", { channel: "C1", ts: ts(100), ...args });

    const [one, two, three] = await onTestClock(
      Effect.gen(function* () {
        const first = yield* read();
        yield* TestClock.adjust("1 minute");
        const second = yield* read({ cursor: ts(200) });
        yield* TestClock.adjust("1 minute");
        return [first, second, yield* read({ cursor: ts(300) })];
      }),
    );

    expect(one.structuredContent).toMatchObject({
      messages: [{ ts: ts(100) }, { ts: ts(200) }],
      has_more: true,
      response_metadata: { next_cursor: ts(200) },
    });
    expect(two.structuredContent).toMatchObject({ messages: [{ ts: ts(300) }], has_more: true });
    expect(three.structuredContent).toEqual({
      messages: [],
      has_more: false,
      response_metadata: { next_cursor: "" },
    });
    expect(slack.asked[1].args).toMatchObject({ ts: ts(100), oldest: ts(200) });
  });
});

describe("list_channels", () => {
  const channels = () =>
    Response.json({
      ok: true,
      channels: [
        { id: "C_NEWS", name: "news", is_member: true },
        { id: "C_OPS", name: "ops", is_member: true },
      ],
    });

  it("lists the app's channels a page at a time, and those a query names", async () => {
    const slack = open(channels);
    const first = await call(slack, "list_channels", { limit: 1 });
    expect(first.structuredContent).toEqual({
      channels: [{ id: "C_NEWS", name: "news", is_member: true }],
      response_metadata: { next_cursor: expect.stringMatching(/./) },
    });
    const { response_metadata } = first.structuredContent as {
      response_metadata: { next_cursor: string };
    };
    const second = await call(slack, "list_channels", { cursor: response_metadata.next_cursor });
    expect(second.structuredContent).toEqual({
      channels: [{ id: "C_OPS", name: "ops", is_member: true }],
      response_metadata: { next_cursor: "" },
    });
    const named = await call(slack, "list_channels", { query: "#op" });
    expect(named.structuredContent).toMatchObject({ channels: [{ id: "C_OPS" }] });
  });

  it("says why it cannot page on from a cursor no directory reaches", async () => {
    const slack = open(channels);
    const cursor = Buffer.from("99999999999999999999").toString("base64url");
    const result = await call(slack, "list_channels", { cursor });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("A directory lists at most");
  });

  it("asks for no further page once the client closes", async () => {
    const slack = open(() => {
      Effect.runSync(slack.client.close);
      return Response.json({
        ok: true,
        channels: [{ id: "C_NEWS", name: "news", is_member: true }],
        response_metadata: { next_cursor: "more" },
      });
    });
    const result = await call(slack, "list_channels", {});
    expect(result.isError).toBe(true);
    expect(slack.asked).toHaveLength(1);
  });

  it("fails with Slack's reason rather than answer no channels", async () => {
    const slack = open(() => Response.json({ ok: false, error: "missing_scope" }));
    const result = await call(slack, "list_channels", {});
    expect(result.isError).toBe(true);
  });
});

describe("reads of Slack, which allows a workspace one a minute", () => {
  beforeEach(() => {
    rs.useFakeTimers({ now: 1_700_000_000_000 });
  });
  afterEach(() => {
    rs.useRealTimers();
  });

  /** Slack holding each workspace to one read a minute, and its two accounts. */
  function limited() {
    const last = new Map<string, number>();
    const reads: string[] = [];
    const descriptor = makeSlackAppDescriptor({
      readBack: async () => {},
      api: createSlackAppWebApi("https://slack.test", {
        http: fakeWorker(({ headers }) => {
          const team = headers[SLACK_TEAM_HEADER]!;
          const wait = (last.get(team) ?? -60_000) + 60_000 - Date.now();
          if (wait > 0) {
            return new Response(null, {
              status: 429,
              headers: { "retry-after": String(Math.ceil(wait / 1_000)) },
            });
          }
          last.set(team, Date.now());
          reads.push(team);
          return page([]);
        }),
        bearer: async () => "token",
      }),
      cloud: fakeSlackCloud([]),
      depositUrl: async () => null,
      othersConnected: () => false,
    });
    const credential = (teamId: string) => ({
      material: { ...MATERIAL, teamId },
      expiresAt: "never" as const,
    });
    const client = (teamId: string) =>
      descriptor.adapter!.createClient("https://slack.com/api", credential(teamId), "c1");
    const talker = driven(
      descriptor.capabilities.messaging!.createClient(credential("T_A"), fakeKit().kit),
    )!;
    return {
      reads,
      client,
      tool: (opened = client("T_A")) =>
        runSlackEffect(opened.callTool("read_channel", { channel: "C1" })),
      chat: () => talker.history!.read("C1" as never, { limit: 10 }),
    };
  }

  it("lets a workspace's chats and tools wait in one line", async () => {
    const { reads, tool, chat } = limited();
    for (const [first, second] of [
      [chat, tool],
      [tool, chat],
    ]) {
      await first();
      const waiting = second();
      await rs.advanceTimersByTimeAsync(5_000);
      // The line is full: the next is refused at once, and takes no one's turn.
      const refused = await first().then(
        (result) => textOf(result as never),
        (error: Error) => error.message,
      );
      expect(refused).toMatch(/Try again in \d+ seconds/);
      await rs.advanceTimersByTimeAsync(55_000);
      expect(await waiting).toBeDefined();
      await rs.advanceTimersByTimeAsync(60_000);
    }
    expect(reads).toHaveLength(4);
  });

  it("does not hold up one workspace for another", async () => {
    const { reads, client, tool } = limited();
    await tool();
    await tool(client("T_B"));
    expect(reads).toEqual(["T_A", "T_B"]);
  });

  it("takes a closed account's read out of the line", async () => {
    const { reads, client, tool, chat } = limited();
    await chat();
    const closing = client("T_A");
    const waiting = tool(closing);
    await rs.advanceTimersByTimeAsync(1_000);
    await runSlackEffect(closing.close);
    expect(textOf(await waiting)).toContain("Slack was disconnected");
    const next = chat();
    await rs.advanceTimersByTimeAsync(59_000);
    expect(await next).toEqual([]);
    expect(reads).toHaveLength(2);
  });

  it("keeps nothing for a workspace once its limit has passed", async () => {
    const gates = new SlackWorkspaceGates();
    const read = (team: string) => runSlackEffect(gates.of(team).history.run(Effect.void));
    await read("T_A");
    await read("T_B");
    expect(gates.size).toBe(2);
    await rs.advanceTimersByTimeAsync(60_000);
    await read("T_C");
    expect(gates.size).toBe(1);
  });
});
