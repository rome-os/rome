import { describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import type { Puller } from "../pull.js";
import type { Actor } from "../types.js";
import { actOf } from "./act.js";

const pullOf = (puller: Partial<Puller>) =>
  actOf(
    { operations: () => [], invoke: () => Effect.succeed(null), pull: puller as Puller } as Actor,
    (call) => call(),
  ).pull!;

describe("an actor's pull for callers outside Effect", () => {
  it("ends the request when the caller gives up, and rejects with the caller's reason", async () => {
    const ended = rs.fn();
    const pull = pullOf({
      address: () => Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(ended))),
    });
    const caller = new AbortController();
    const reason = new Error("the caller gave up");
    const address = pull.address(caller.signal);
    caller.abort(reason);
    await expect(address).rejects.toBe(reason);
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("asks nothing for a caller that gave up already", async () => {
    const asked = rs.fn();
    const reason = new Error("the caller gave up");
    const pull = pullOf({ address: () => Effect.sync(asked).pipe(Effect.as("me@example.com")) });
    await expect(pull.address(AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(asked).not.toHaveBeenCalled();
  });

  it("keeps the error of a request that failed before the caller gave up", async () => {
    const refused = new Error("the credential was refused");
    const caller = new AbortController();
    const address = pullOf({ address: () => Effect.fail(refused) }).address(caller.signal);
    caller.abort(new Error("the caller gave up"));
    await expect(address).rejects.toBe(refused);
  });

  it("rejects with the error the request failed with", async () => {
    const refused = new Error("over the limit");
    const pull = pullOf({ read: () => Effect.fail(refused) });
    await expect(pull.read(["1"], new AbortController().signal)).rejects.toBe(refused);
  });
});
