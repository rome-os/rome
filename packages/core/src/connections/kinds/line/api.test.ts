import { describe, expect, it } from "@rstest/core";
import { LineApi, isLineCredentialError } from "./api.js";

function fakeFetch() {
  const calls: { url: string; init?: RequestInit }[] = [];
  let tokens = 0;
  const fetchFn = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url.endsWith("/oauth2/v3/token")) {
      tokens++;
      return new Response(
        JSON.stringify({ access_token: `t${tokens}`, expires_in: 900, token_type: "Bearer" }),
      );
    }
    return new Response(JSON.stringify({ userId: "Ubot", basicId: "@rome", displayName: "Rome" }));
  }) as typeof fetch;
  return { calls, fetchFn };
}

describe("LineApi", () => {
  it("mints a token from the id and secret, and reuses it until it is near its end", async () => {
    let now = 0;
    const { calls, fetchFn } = fakeFetch();
    const api = new LineApi({ channelId: "123", channelSecret: "s" }, fetchFn, () => now);
    await api.botInfo();
    await api.botInfo();
    now += 850_000;
    await api.botInfo();
    const tokenCalls = calls.filter((call) => call.url.endsWith("/oauth2/v3/token"));
    expect(tokenCalls).toHaveLength(2);
    expect(String(tokenCalls[0]?.init?.body)).toBe(
      "grant_type=client_credentials&client_id=123&client_secret=s",
    );
    const auth = calls
      .filter((call) => call.url.endsWith("/v2/bot/info"))
      .map((call) => (call.init?.headers as Record<string, string>).Authorization);
    expect(auth).toEqual(["Bearer t1", "Bearer t1", "Bearer t2"]);
  });

  it("calls LINE at its own hosts, or a fake LINE at the one address it is given", async () => {
    const { calls, fetchFn } = fakeFetch();
    const credentials = { channelId: "123", channelSecret: "s" };
    const line = new LineApi(credentials, fetchFn);
    await line.botInfo();
    await line.content("m1");
    await new LineApi(credentials, fetchFn, Date.now, "https://api.line.me/").botInfo();
    const fake = new LineApi(credentials, fetchFn, Date.now, "http://fake-line:4000/");
    await fake.botInfo();
    await fake.content("m1");
    expect(calls.map((call) => new URL(call.url).origin)).toEqual([
      "https://api.line.me", // token
      "https://api.line.me", // bot info
      "https://api-data.line.me", // a file someone sent
      "https://api.line.me", // token, LINE named with a trailing slash
      "https://api.line.me", // bot info
      "http://fake-line:4000", // token
      "http://fake-line:4000", // bot info
      "http://fake-line:4000", // a file someone sent
    ]);
    expect(calls.slice(-1)[0]?.url).toBe("http://fake-line:4000/v2/bot/message/m1/content");
  });

  it("keeps its own time limit on a call whose caller passes a signal", async () => {
    const { calls, fetchFn } = fakeFetch();
    const caller = new AbortController();
    await new LineApi({ channelId: "123", channelSecret: "s" }, fetchFn).botInfo(caller.signal);
    const signals = calls.map((call) => call.init?.signal);
    // Each call waits on a signal of its own, which a caller's abort still ends.
    expect(signals.every((signal) => signal && signal !== caller.signal)).toBe(true);
    caller.abort();
    expect(signals.every((signal) => signal?.aborted)).toBe(true);
  });

  it("reads a refused id and secret as a refused credential", async () => {
    const fetchFn = (async () =>
      new Response('{"error":"invalid_client"}', { status: 400 })) as unknown as typeof fetch;
    const api = new LineApi({ channelId: "123", channelSecret: "bad" }, fetchFn);
    const error = await api.botInfo().catch((err: unknown) => err);
    expect(isLineCredentialError(error)).toBe(true);
  });

  it("resolves a push LINE already took under its retry key with what that push sent", async () => {
    const fetchFn = (async (url: string) => {
      if (url.endsWith("/oauth2/v3/token")) {
        return new Response(JSON.stringify({ access_token: "t", expires_in: 900 }));
      }
      return new Response(JSON.stringify({ sentMessages: [{ id: "500" }] }), { status: 409 });
    }) as typeof fetch;
    const api = new LineApi({ channelId: "123", channelSecret: "s" }, fetchFn);
    const sent = await api.push("Uaiko", [{ type: "text", text: "hi" }], "key");
    expect(sent).toEqual({ sentMessages: [{ id: "500" }] });
  });

  it("refuses a file LINE is still preparing", async () => {
    const fetchFn = (async (url: string) => {
      if (url.endsWith("/oauth2/v3/token")) {
        return new Response(JSON.stringify({ access_token: "t", expires_in: 900 }));
      }
      return new Response(null, { status: 202 });
    }) as typeof fetch;
    const api = new LineApi({ channelId: "123", channelSecret: "s" }, fetchFn);
    await expect(api.content("m1")).rejects.toThrow("(202)");
  });
});
