import { describe, expect, it } from "@rstest/core";
import { isLineFrame } from "./drain.js";

const signed = { "X-Line-Signature": "c2ln" };

describe("isLineFrame", () => {
  it("takes a signed call to the address a LINE connection set", () => {
    expect(isLineFrame({ headers: signed, path: "/line" })).toBe(true);
    expect(isLineFrame({ headers: signed, path: "/d/mailbox/line?x=1" })).toBe(true);
  });

  it("leaves a call to another address, or one LINE did not sign, to the mailbox's app", () => {
    expect(isLineFrame({ headers: signed, path: "/webhooks/line-app" })).toBe(false);
    expect(isLineFrame({ headers: {}, path: "/line" })).toBe(false);
  });
});
