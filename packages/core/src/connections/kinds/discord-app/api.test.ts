import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import { setInstanceTokenInMemory } from "../../../instance/instance-identity.js";
import { CredentialRejected } from "../../errors.js";
import { NoAnswer } from "../../service-adapter.js";
import { discordAppCase } from "./test-case.js";
import { heldAccount } from "../../test-fixtures.js";

let sent: Array<{ url: string; method: string; headers: Headers; body: unknown }> = [];
let answer: (signal: AbortSignal) => Response | Promise<Response>;

beforeEach(() => {
  sent = [];
  answer = () => Response.json({ id: "9" });
  rs.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
    sent.push({
      url: url.toString(),
      method: String(init.method),
      headers: new Headers(init.headers),
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    return answer(init.signal!);
  });
});
afterEach(() => {
  rs.unstubAllGlobals();
});

const call = (args: Record<string, unknown>) => {
  const { credential } = discordAppCase.account("first");
  const { adapter } = discordAppCase.descriptor();
  return adapter!.createClient(heldAccount(credential)).callTool("call", args);
};
const MESSAGES = "/channels/444444444444444444/messages";

describe("a call to Discord as Rome's bot", () => {
  it("goes through the Worker with this Rome's token, and gives Discord's answer", async () => {
    answer = () =>
      Response.json([{ id: "9" }], {
        headers: { "x-ratelimit-remaining": "4", "set-cookie": "a=b" },
      });
    const read = await Effect.runPromise(
      call({
        method: "GET",
        path: MESSAGES,
        query: { limit: 50, tag: ["a", "b"] },
        headers: { "x-audit-log-reason": "why" },
      }),
    );
    expect(read).toEqual({
      content: [],
      structuredContent: {
        status: 200,
        headers: { "content-type": "application/json", "x-ratelimit-remaining": "4" },
        data: [{ id: "9" }],
      },
    });
    await Effect.runPromise(call({ method: "POST", path: MESSAGES, body: { content: "hi" } }));
    expect(sent.map(({ url, method, body }) => ({ url, method, body }))).toEqual([
      {
        url: `https://discord.romeos.io/v1/discord${MESSAGES}?limit=50&tag=a&tag=b`,
        method: "GET",
        body: undefined,
      },
      {
        url: `https://discord.romeos.io/v1/discord${MESSAGES}`,
        method: "POST",
        body: { content: "hi" },
      },
    ]);
    expect(sent[0].headers.get("authorization")).toBe("Bearer romeinst_test");
    expect(sent[0].headers.get("x-audit-log-reason")).toBe("why");
    expect(sent[0].headers.get("content-type")).toBeNull();
    expect(sent[1].headers.get("content-type")).toBe("application/json");
  });

  it("sends a body given as JSON text as it is", async () => {
    await Effect.runPromise(call({ method: "POST", path: MESSAGES, body: '{"content":"hi"}' }));
    expect(sent[0].body).toEqual({ content: "hi" });
    expect(sent[0].headers.get("content-type")).toBe("application/json");
  });

  it("gives no data for an answer without a body", async () => {
    answer = () => new Response(null, { status: 204 });
    expect(await Effect.runPromise(call({ method: "PUT", path: "/x" }))).toMatchObject({
      structuredContent: { status: 204, data: null },
    });
  });

  it.each([
    // The Worker's own routes take the same token.
    { path: "/../connect" },
    { path: "/%2e%2e/connect" },
    { path: "https://evil.example/users/@me" },
    { path: "//evil.example/users/@me" },
    { path: "/users/@me?a=b" },
    { path: "/users/@me", headers: { Authorization: "Bot stolen" } },
    { path: "/users/@me", timeoutMs: 1 },
  ])("refuses $path $headers $timeoutMs before anything is sent", async (args) => {
    const refused = await Effect.runPromise(call({ method: "DELETE", ...args }));
    expect(refused).toMatchObject({ isError: true });
    expect(JSON.stringify(refused.content)).toContain("Invalid arguments");
    expect(sent).toEqual([]);
  });

  it.each([
    [403, { error: "not_bound" }],
    [401, { message: "401: Unauthorized", code: 0 }],
    [429, { message: "You are being rate limited.", retry_after: 2 }],
  ])("a %s from Discord or the Worker is the tool's own failure, with the answer", async (status, body) => {
    answer = () => Response.json(body, { status });
    const failed = await Effect.runPromise(call({ method: "GET", path: MESSAGES }));
    expect(failed).toMatchObject({ isError: true, structuredContent: { status, data: body } });
    expect(JSON.stringify(failed.content)).toContain(String(status));
  });

  it("a Rome the Worker does not accept is a refused sign-in", async () => {
    answer = () => Response.json({ error: "invalid_token" }, { status: 401 });
    const error = await Effect.runPromise(Effect.flip(call({ method: "GET", path: MESSAGES })));
    expect(error).toBeInstanceOf(CredentialRejected);
  });

  it("a body that can't be sent as JSON is a failure before anything is sent", async () => {
    const failed = await Effect.runPromise(
      call({ method: "POST", path: MESSAGES, body: { content: 1n } }),
    );
    expect(failed).toMatchObject({ isError: true });
    expect(JSON.stringify(failed.content)).toContain("not sent");
    expect(sent).toEqual([]);
  });

  it("a Rome not linked to Rome Cloud is a refused sign-in, and sends nothing", async () => {
    const unlinked = call({ method: "GET", path: MESSAGES });
    setInstanceTokenInMemory(null);
    expect(await Effect.runPromise(Effect.flip(unlinked))).toBeInstanceOf(CredentialRejected);
    expect(sent).toEqual([]);
  });

  it("no answer in the time the call gives is no answer", async () => {
    answer = (signal) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    const error = await Effect.runPromise(
      Effect.flip(call({ method: "POST", path: MESSAGES, timeoutMs: 1_000 })),
    );
    expect(error).toBeInstanceOf(NoAnswer);
    expect((error.cause as Error).name).toBe("TimeoutError");
    expect(sent).toHaveLength(1);
  });
});
