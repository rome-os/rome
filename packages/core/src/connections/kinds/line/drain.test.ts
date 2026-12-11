import { describe, expect, it } from "@rstest/core";
import type { Connection } from "../../types.js";
import { deliverLineFrame, isLineFrame } from "./drain.js";

const signed = { "X-Line-Signature": "c2ln" };

describe("isLineFrame", () => {
  it("takes a signed call to the address a LINE connection set", () => {
    expect(isLineFrame({ headers: signed, path: "/h/mailbox/line" })).toBe(true);
    expect(isLineFrame({ headers: signed, path: "/h/mailbox/line/?x=1" })).toBe(true);
  });

  it("leaves a call to another address, or one LINE did not sign, to the mailbox's app", () => {
    expect(isLineFrame({ headers: signed, path: "/h/mailbox/webhooks/line" })).toBe(false);
    expect(isLineFrame({ headers: signed, path: "/h/mailbox/line-app" })).toBe(false);
    expect(isLineFrame({ headers: signed, path: "/h/mailbox" })).toBe(false);
    expect(isLineFrame({ headers: {}, path: "/h/mailbox/line" })).toBe(false);
  });
});

describe("deliverLineFrame", () => {
  const frame = { headers: signed, body: new Uint8Array(0) };
  function registry(answers: Record<string, () => unknown>) {
    const tried: string[] = [];
    return {
      tried,
      all: () =>
        [...Object.keys(answers), "other"].map(
          (id) => ({ id, connectionKind: id === "other" ? "telegram" : "line" }) as Connection,
        ),
      ingest: async (id: string) => {
        tried.push(id);
        return answers[id]?.();
      },
    };
  }

  it("passes over a connection the call is not for, or one not running, to the one it is for", async () => {
    const r = registry({
      a: () => ({ status: 401 }),
      b: () => {
        throw new Error("not running");
      },
      c: () => ({ status: 200 }),
    });
    expect(await deliverLineFrame(r, frame)).toEqual({ status: 200 });
    expect(r.tried).toEqual(["a", "b", "c"]);
  });

  it("answers what the connection answered, 500 included", async () => {
    expect(await deliverLineFrame(registry({ a: () => ({ status: 500 }) }), frame)).toEqual({
      status: 500,
    });
  });

  it("leaves a call no LINE connection takes to the mailbox's app", async () => {
    expect(await deliverLineFrame(registry({ a: () => ({ status: 401 }) }), frame)).toBeNull();
    expect(await deliverLineFrame(registry({}), frame)).toBeNull();
  });
});
