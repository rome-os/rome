import { describe, expect, it } from "@rstest/core";
import { isDiscordFrame } from "./kinds/discord-app/adapter.js";
import {
  accountHolder,
  accountUrlOf,
  ingressAnswerOfStatus,
  kindReceiver,
  receiveForKind,
  SetupHolds,
  type IngressAnswer,
} from "./mailbox.js";
import { IngressUnavailable } from "./registry.js";
import type { CapabilityStatus } from "./types.js";

const request = { headers: {}, body: new Uint8Array([123, 125]) };
const RUNNING = { state: "unlocked" } as const;
const NOT_RUNNING = { state: "needs-auth", missingGrants: ["bot"] } as CapabilityStatus;
const closed = (id: string) => new IngressUnavailable(id);

/** Each connection's answer to a request, and its chat status (running unless named). */
function registry(
  answers: Record<string, IngressAnswer | Error>,
  chat: Record<string, CapabilityStatus> = {},
) {
  const asked: string[] = [];
  return {
    asked,
    find: (kind: string) =>
      kind !== "k"
        ? []
        : (Object.keys(answers).map((id) => ({
            id,
            status: () => ({ chat: chat[id] ?? RUNNING }),
          })) as never),
    receive: async () => null,
    ingest: async (id: string) => {
      asked.push(id);
      const answer = answers[id];
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

describe("a kind's receiver", () => {
  it("hands a request to the connection whose account it is for", async () => {
    const r = registry({ c1: "not_mine", c2: "taken", c3: "taken" });
    expect(await receiveForKind(r, "k", request)).toBe("taken");
    expect(r.asked).toEqual(["c1", "c2"]);
  });

  it("passes on the answer of the connection that claims it", async () => {
    expect(await receiveForKind(registry({ c1: "rejected" }), "k", request)).toBe("rejected");
    expect(await receiveForKind(registry({ c1: "not_yet" }), "k", request)).toBe("not_yet");
  });

  it("fails the request when a connection's ingress fails", async () => {
    const r = registry({ c1: new Error("not recorded") });
    await expect(receiveForKind(r, "k", request)).rejects.toThrow("not recorded");
  });

  it("fails the request when an ingress answers outside its contract", async () => {
    const r = registry({ c1: { status: 200 } as never });
    await expect(receiveForKind(r, "k", request)).rejects.toThrow("not an ingress answer");
  });

  it("finds no taker when no connection of the kind claims it", async () => {
    expect(await receiveForKind(registry({}), "k", request)).toBeNull();
    expect(await receiveForKind(registry({ c1: "not_mine" }), "k", request)).toBeNull();
    expect(await kindReceiver(registry({}), "k").receive(request)).toBe("rejected");
  });

  it("holds a request while a connection that may take it is starting", async () => {
    expect(await receiveForKind(registry({ c1: closed("c1") }), "k", request)).toBe("not_yet");
    const r = registry({ c1: "not_mine", c2: closed("c2") });
    expect(await receiveForKind(r, "k", request)).toBe("not_yet");
  });

  it("passes over a connection that will not start alone", async () => {
    for (const chat of [
      { state: "unlocked", degradation: { reason: "approve again" } },
      NOT_RUNNING,
    ] as CapabilityStatus[]) {
      const r = registry({ c1: closed("c1"), c2: "taken" }, { c1: chat });
      expect(await receiveForKind(r, "k", request)).toBe("taken");
      expect(await receiveForKind(registry({ c1: closed("c1") }, { c1: chat }), "k", request)).toBe(
        null,
      );
    }
  });

  it("holds a request no connection takes while a setup waits for approval", async () => {
    const holds = new SetupHolds();
    const release = holds.hold();
    expect(await receiveForKind(registry({}), "k", request, { setups: holds })).toBe("not_yet");
    const second = holds.hold();
    release();
    release();
    expect(holds.any).toBe(true);
    second();
    expect(holds.any).toBe(false);
    expect(await receiveForKind(registry({}), "k", request, { setups: holds })).toBeNull();
  });
});

describe("a kind that gives each account its own path", () => {
  // Account U1 is reached by connection c1, and so on.
  const byAccount = { holderOf: async (accountId: string) => accountId.replace("U", "c") };
  const on = (...path: string[]) => ({ ...request, path });

  it("hands a request on an account's path to that account's connection alone", async () => {
    const r = registry({ c1: "taken", c2: "taken" });
    expect(await receiveForKind(r, "k", on("U2"), byAccount)).toBe("taken");
    expect(r.asked).toEqual(["c2"]);
  });

  it("rejects a path that names no account of the kind, or more than one segment", async () => {
    const r = registry({ c1: "taken" });
    expect(await kindReceiver(r, "k", byAccount).receive(on("U9"))).toBe("rejected");
    const none = { holderOf: async () => null };
    expect(await kindReceiver(r, "k", none).receive(on("U1"))).toBe("rejected");
    expect(await kindReceiver(r, "k", byAccount).receive(on("U1", "more"))).toBe("rejected");
    expect(r.asked).toEqual([]);
  });

  it("answers not yet while the account's connection starts, whatever another does", async () => {
    const r = registry({ c1: closed("c1"), c2: "not_mine" });
    expect(await receiveForKind(r, "k", on("U1"), byAccount)).toBe("not_yet");
    const other = registry({ c1: "taken", c2: closed("c2") });
    expect(await receiveForKind(other, "k", on("U1"), byAccount)).toBe("taken");
  });

  it("asks each connection for a request with no path", async () => {
    const r = registry({ c1: "not_mine", c2: "taken" });
    expect(await receiveForKind(r, "k", on(), byAccount)).toBe("taken");
    expect(await receiveForKind(r, "k", request, byAccount)).toBe("taken");
    expect(r.asked).toEqual(["c1", "c2", "c1", "c2"]);
  });

  it("puts the account's id below the kind's endpoint", () => {
    expect(accountUrlOf("https://relay/h/abc/line", "U1")).toBe("https://relay/h/abc/line/U1");
    expect(accountUrlOf("https://relay/h/abc/line/", "U1")).toBe("https://relay/h/abc/line/U1");
  });
});

describe("ingressAnswerOfStatus", () => {
  it("reads a kind's status as its answer", () => {
    expect(ingressAnswerOfStatus(200, [401])).toBe("taken");
    expect(ingressAnswerOfStatus(401, [401])).toBe("not_mine");
    expect(ingressAnswerOfStatus(400, [401])).toBe("rejected");
    expect(() => ingressAnswerOfStatus(500, [401])).toThrow();
  });
});

describe("requests still routed by their headers", () => {
  it("picks out what the Discord gateway Worker deposited, whatever the header's case", () => {
    expect(isDiscordFrame({ "X-Rome-Discord": "1" })).toBe(true);
    expect(isDiscordFrame({ "x-rome-slack": "1" })).toBe(false);
  });
});

describe("the connection that reaches an account a path names", () => {
  const ACCOUNT = { id: "U2", name: "Rome" };
  const descriptor = {
    connectionKind: "k",
    accountIdOf: (p: { botUserId?: string }) => p.botUserId,
  };
  const kindRegistry = (ids: string[]) => ({
    find: (kind: string) => (kind === "k" ? (ids.map((id) => ({ id })) as never) : []),
    getDescriptor: () => descriptor as never,
  });

  it("routes a recorded account's request without reading any grant", async () => {
    let grantsRead = 0;
    const store = {
      holderOf: ({ accountId }: { accountId: string }) => (accountId === "U1" ? "c1" : null),
      heldWithoutAccount: async () => {
        grantsRead++;
        return [];
      },
    };
    const r = {
      ...registry({ c1: "taken", c2: "taken" }),
      getDescriptor: () => descriptor as never,
    };
    const holderOf = accountHolder(store, r, "k");
    expect(await receiveForKind(r, "k", { ...request, path: ["U1"] }, { holderOf })).toBe("taken");
    expect(r.asked).toEqual(["c1"]);
    expect(grantsRead).toBe(0);
  });

  it("reads the grants with no recorded account only when none holds it", async () => {
    const store = {
      holderOf: () => null,
      heldWithoutAccount: async () =>
        [
          { custody: "other-kind", state: "authorized", account: ACCOUNT },
          { custody: "c2", state: "authorized", account: ACCOUNT },
        ] as never,
    };
    const holderOf = accountHolder(store, kindRegistry(["c1", "c2"]), "k");
    expect(await holderOf("U2")).toBe("c2");
    expect(await holderOf("U3")).toBeNull();
  });
});
