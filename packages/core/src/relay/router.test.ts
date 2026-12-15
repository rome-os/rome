import { describe, expect, it } from "@rstest/core";
import type { DeliverFn, DrainEvent, RelayDrain } from "./drainer.js";
import { RELAY_DRAINED_HEADER } from "./protocol.js";
import {
  answerOfStatus,
  destinationOf,
  endpointOf,
  type MailboxRequest,
  type Receiver,
  routeByUrl,
} from "./router.js";

const drain: RelayDrain = {
  connectUrl: "wss://relay.test/c/abc",
  drainKey: "key",
  targetAppId: "connector",
  targetPath: ["webhook"],
};

function event(path: string, headers: Record<string, string> = {}): DrainEvent {
  return { seq: 1, method: "POST", path, headers, body: new TextEncoder().encode("{}") };
}

/** Routes as Rome wires them: one kind, one app, LINE still by headers. */
function routes() {
  const byHeaders: DrainEvent[] = [];
  const received: Array<{ owner: string; request: MailboxRequest }> = [];
  const receiver = (
    owner: string,
    answer: "taken" | "not_yet" | "rejected" = "taken",
  ): Receiver => ({
    async receive(request) {
      received.push({ owner, request });
      return answer;
    },
  });
  const kinds = new Map<string, Receiver>([
    ["slack_app", receiver("slack_app")],
    ["discord_app", receiver("discord_app", "not_yet")],
  ]);
  const deliver = routeByUrl({
    byHeaders: (async (_drain, e) => {
      byHeaders.push(e);
      return { status: 200 };
    }) satisfies DeliverFn,
    stillByHeaders: new Set(["line"]),
    kinds,
    app: (appId) => (appId === "connector" ? receiver("apps/connector") : null),
  });
  const send = (e: DrainEvent) => deliver(drain, e, new AbortController().signal);
  return { send, byHeaders, received };
}

describe("destinationOf", () => {
  it("reads the owner and the path below its endpoint", () => {
    expect(destinationOf("/h/abc.sig/slack_app/T111")).toEqual({
      to: "owner",
      owner: "slack_app",
      path: ["T111"],
    });
    expect(destinationOf("/h/abc.sig/apps/connector/github?x=1")).toEqual({
      to: "owner",
      owner: "apps/connector",
      path: ["github"],
    });
    expect(destinationOf("/h/abc.sig")).toEqual({ to: "bare" });
  });

  it("reads a request below an owner's endpoint as that owner's", () => {
    const endpoint = endpointOf("https://relay.example/h/abc.sig/", "slack_app");
    expect(endpoint).toBe("https://relay.example/h/abc.sig/slack_app");
    expect(destinationOf(new URL(`${endpoint}/T111`).pathname)).toEqual({
      to: "owner",
      owner: "slack_app",
      path: ["T111"],
    });
  });

  it("reads past a trailing slash, as a URL pasted with one", () => {
    expect(destinationOf("/h/abc.sig/")).toEqual({ to: "bare" });
    expect(destinationOf("/h/abc.sig/line/?x=1")).toEqual({ to: "owner", owner: "line", path: [] });
  });

  it("reads an App Store app's scoped id as two segments", () => {
    for (const path of [
      "/h/abc.sig/apps/@alice/notes/github",
      "/h/abc.sig/apps/%40alice/notes/github",
    ]) {
      expect(destinationOf(path), path).toEqual({
        to: "owner",
        owner: "apps/@alice/notes",
        path: ["github"],
      });
    }
  });

  it("points nowhere for a name that is not plain or an app with no name", () => {
    for (const path of [
      "/h/abc.sig/slack_app%2FT111",
      "/h/abc.sig/slack_app/..",
      "/h/abc.sig/slack_app//T1",
      "/h/abc.sig/apps",
      "/h/abc.sig/apps/@alice",
      "/h/abc.sig/apps/core",
      "/c/abc.sig/slack_app",
    ]) {
      expect(destinationOf(path), path).toEqual({ to: "nowhere" });
    }
  });
});

describe("answerOfStatus", () => {
  it("maps an HTTP answer to taken, not yet or rejected, and throws for a failure", () => {
    expect(answerOfStatus(202)).toBe("taken");
    for (const status of [408, 409, 425, 429, 503]) expect(answerOfStatus(status)).toBe("not_yet");
    for (const status of [400, 401, 403, 410, 422]) expect(answerOfStatus(status)).toBe("rejected");
    for (const status of [301, 404, 405, 500, 502]) expect(() => answerOfStatus(status)).toThrow();
  });
});

describe("routeByUrl", () => {
  it("routes the mailbox's URL with no name, and LINE's, by headers as before", async () => {
    const r = routes();
    await r.send(event("/h/abc.sig", { "x-rome-slack": "1" }));
    await r.send(event("/h/abc.sig/line"));
    await r.send(event("/h/abc.sig/line/?x=1"));
    expect(r.byHeaders.map((e) => e.path)).toEqual([
      "/h/abc.sig",
      "/h/abc.sig/line",
      "/h/abc.sig/line/?x=1",
    ]);
    expect(r.received).toEqual([]);
  });

  it("hands a named URL's request to its owner only, whatever its headers say", async () => {
    const r = routes();
    const result = await r.send(
      event("/h/abc.sig/slack_app/T111?ok=1", {
        "x-rome-discord": "1",
        [RELAY_DRAINED_HEADER]: "forged",
      }),
    );
    expect(result.status).toBe(200);
    expect(r.byHeaders).toEqual([]);
    const [{ owner, request }] = r.received;
    expect(owner).toBe("slack_app");
    expect(request.path).toEqual(["T111"]);
    expect(request.query.get("ok")).toBe("1");
    expect(request.headers).toEqual({ "x-rome-discord": "1" });
  });

  it("sends a not yet again, and rejects an owner that is not here, whatever its name", async () => {
    const r = routes();
    expect((await r.send(event("/h/abc.sig/discord_app/G1"))).status).toBe(503);
    expect((await r.send(event("/h/abc.sig/apps/notes"))).status).toBe(400);
    expect((await r.send(event("/h/abc.sig/sl%2Fack"))).status).toBe(400);
    expect((await r.send(event("/h/abc.sig/toString"))).status).toBe(400);
    expect((await r.send(event("/h/abc.sig/__proto__"))).status).toBe(400);
    expect(r.byHeaders).toEqual([]);
  });
});
