import { describe, expect, it, rs } from "@rstest/core";
import type { Action } from "../../apps/actions/types.js";
import type { ConnectionState } from "../types.js";
import { GMAIL_WATCH_ACTION, type GmailWatch, registerGmailWatchAction } from "./watch.js";

const GATEWAY = "https://google.gateway.test";
const MAILBOX = "https://relay.test/h/mailbox.signature";
const SECRET = "s".repeat(64);
const READ = "https://www.googleapis.com/auth/gmail.readonly";
const WATCHED = {
  ok: true,
  emailAddress: "mei@example.com",
  topicName: "projects/p/topics/gmail",
  historyId: "4321",
  expiration: "1765900000000",
};

function setup(
  options: {
    state?: ConnectionState | null;
    connections?: number;
    scopes?: readonly string[];
    answer?: unknown;
    kept?: GmailWatch[];
    bearer?: string | null;
  } = {},
) {
  let action: Action | undefined;
  let kept: GmailWatch[] = options.kept ?? [];
  const invoke = rs.fn(async (call: { operation: string; input: Record<string, unknown> }) => {
    if (options.answer instanceof Error) throw options.answer;
    if (options.answer !== undefined) return options.answer;
    const { ok: _ok, historyId: _h, expiration: _e, ...checked } = WATCHED;
    return call.input.dryRun ? { ok: true, ...checked } : WATCHED;
  });
  const fetchImpl = rs.fn(async (_url: URL, _init?: RequestInit) =>
    Response.json({ removed: true }),
  );
  const state = options.state === undefined ? "working" : options.state;
  const connection = { id: "google-1", state: () => state, act: { invoke } };
  const { renew } = registerGmailWatchAction(
    { register: (registered) => void (action = registered) },
    {
      find: (kind) =>
        (kind === "google" ? Array(options.connections ?? 1).fill(connection) : []) as never,
      grantOf: async () => ({ profile: { scopes: options.scopes ?? [READ] } }) as never,
    },
    {
      gatewayUrl: GATEWAY,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      bearer: async () => (options.bearer === undefined ? "instance-jwt" : options.bearer),
      watches: {
        get: async () => kept,
        set: async (watches) => {
          kept = watches;
        },
      },
    },
  );
  const run = (args: Record<string, unknown>) =>
    action!.execute(args, {} as never) as Promise<{
      status: string;
      error?: string;
      data?: Record<string, unknown>;
    }>;
  return {
    run,
    invoke,
    fetchImpl,
    renew,
    kept: () => kept,
    name: action!.config.name,
    config: action!.config,
  };
}

describe(GMAIL_WATCH_ACTION, () => {
  it("keeps the deposit secret out of the action history", () => {
    expect(setup().config).toMatchObject({ secretArgs: ["depositSecret"] });
  });

  it("watches the mailbox through the connection's Actor, and keeps the watch to renew", async () => {
    const { run, invoke, kept, name } = setup();
    expect(name).toBe("core:gmail_watch");
    const result = await run({ depositUrl: MAILBOX, depositSecret: SECRET });
    expect(result).toEqual({
      status: "ok",
      data: {
        emailAddress: "mei@example.com",
        topicName: "projects/p/topics/gmail",
        historyId: "4321",
        expiration: "1765900000000",
        connectionId: "google-1",
      },
    });
    expect(invoke).toHaveBeenCalledWith({
      operation: "watch",
      input: {
        gatewayUrl: GATEWAY,
        instanceToken: "instance-jwt",
        depositUrl: MAILBOX,
        depositSecret: SECRET,
      },
    });
    expect(kept()).toEqual([
      { emailAddress: "mei@example.com", depositUrl: MAILBOX, depositSecret: SECRET },
    ]);
  });

  it("only checks on a dry run, and says whether the mailbox is already watched", async () => {
    const { run, invoke, kept } = setup();
    const first = await run({ dryRun: true });
    expect(first.data).toMatchObject({ emailAddress: "mei@example.com", watching: false });
    expect(invoke.mock.calls[0][0].input).toEqual({
      gatewayUrl: GATEWAY,
      instanceToken: "instance-jwt",
      dryRun: true,
    });
    expect(kept()).toEqual([]);
    await run({ depositUrl: MAILBOX, depositSecret: SECRET });
    expect((await run({ dryRun: true })).data).toMatchObject({ watching: true });
  });

  it("says what is missing before it asks anyone", async () => {
    for (const [options, error] of [
      [{ state: null }, /^gmail_not_connected:/],
      [{ connections: 0 }, /^gmail_not_connected:/],
      [{ state: "broken" as ConnectionState }, /^gmail_connection_broken:/],
      [{ connections: 2 }, /^gmail_connection_broken:/],
      [{ scopes: ["openid"] }, /^gmail_not_connected: Gmail is connected without read permission/],
      [{ bearer: null }, /^gmail_watch_unavailable: This Rome is not linked/],
    ] as const) {
      const { run, invoke } = setup(options);
      const result = await run({ depositUrl: MAILBOX, depositSecret: SECRET });
      expect(result.status).toBe("error");
      expect(result.error).toMatch(error);
      expect(invoke).not.toHaveBeenCalled();
    }
  });

  it("turns the gateway's and Gmail's refusals into words an agent can act on", async () => {
    for (const [body, status, error] of [
      [{ error: "bad_user_token" }, 401, /^gmail_connection_broken:/],
      [{ error: "no_gmail_access" }, 403, /^gmail_not_connected:/],
      [{ error: "gateway_unconfigured" }, 503, /has not set up Gmail announcements yet/],
      [{ error: "invalid_token" }, 401, /did not accept this Rome/],
      [{ error: "gmail_watch_refused" }, 400, /Gmail refused to announce/],
      [null, 502, /answered 502/],
    ] as const) {
      const { run, kept } = setup({ answer: { ok: false, status, body } });
      const result = await run({ depositUrl: MAILBOX, depositSecret: SECRET });
      expect(result.error).toMatch(error);
      expect(kept()).toEqual([]);
    }
    const thrown = setup({ answer: new Error("network") });
    expect((await thrown.run({ dryRun: true })).error).toMatch(/^gmail_watch_unavailable:/);
  });

  it("refuses a watch without the mailbox to deposit in", async () => {
    const { run } = setup();
    expect((await run({ depositUrl: MAILBOX })).status).toBe("error");
  });

  it("stops at the gateway only, leaving Gmail's watch to lapse for other Romes on the mailbox", async () => {
    const kept = [{ emailAddress: "mei@example.com", depositUrl: MAILBOX, depositSecret: SECRET }];
    const { run, invoke, fetchImpl, kept: after } = setup({ kept });
    expect(await run({ stop: true })).toEqual({
      status: "ok",
      data: { stopped: ["mei@example.com"] },
    });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe(`${GATEWAY}/v1/watch`);
    expect(init?.method).toBe("DELETE");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer instance-jwt");
    expect(JSON.parse(String(init?.body))).toEqual({ emailAddress: "mei@example.com" });
    expect(invoke).not.toHaveBeenCalled();
    expect(after()).toEqual([]);
  });

  it("stops the former mailbox when the connection now reads another", async () => {
    const kept = [{ emailAddress: "old@example.com", depositUrl: MAILBOX, depositSecret: SECRET }];
    const { run, fetchImpl, kept: after } = setup({ kept });
    await run({ depositUrl: MAILBOX, depositSecret: SECRET });
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toEqual({
      emailAddress: "old@example.com",
    });
    expect(after().map((w) => w.emailAddress)).toEqual(["mei@example.com"]);
  });

  describe("renew", () => {
    const kept = [{ emailAddress: "mei@example.com", depositUrl: MAILBOX, depositSecret: SECRET }];

    it("sends the kept watch again", async () => {
      const { renew, invoke, kept: after } = setup({ kept });
      await renew();
      expect(invoke.mock.calls[0][0].input).toMatchObject({
        depositUrl: MAILBOX,
        depositSecret: SECRET,
      });
      expect(after()).toEqual(kept);
    });

    it("does nothing without a kept watch", async () => {
      const { renew, invoke, fetchImpl } = setup();
      await renew();
      expect(invoke).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("stops at the gateway and forgets the watch once Google is disconnected", async () => {
      const { renew, fetchImpl, kept: after } = setup({ kept, connections: 0 });
      await renew();
      expect(new URL(String(fetchImpl.mock.calls[0][0])).pathname).toBe("/v1/watch");
      expect(after()).toEqual([]);
    });

    it("keeps the watch of a broken connection for when it is reconnected", async () => {
      const { renew, invoke, fetchImpl, kept: after } = setup({ kept, state: "broken" });
      await renew();
      expect(invoke).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(after()).toEqual(kept);
    });

    it("keeps the watch when a renewal fails, to try again next time", async () => {
      const { renew, kept: after } = setup({
        kept,
        answer: { ok: false, status: 503, body: { error: "gmail_unavailable" } },
      });
      await renew();
      expect(after()).toEqual(kept);
    });
  });
});
