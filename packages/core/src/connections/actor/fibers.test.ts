import { describe, expect, it } from "@rstest/core";
import { sleep } from "./fibers.js";

describe("sleep", () => {
  it("rejects with the signal's reason, whether it aborted before or during the wait", async () => {
    const before = new AbortController();
    before.abort(new Error("stopped before"));
    await expect(sleep(60_000, before.signal)).rejects.toThrow("stopped before");

    const during = new AbortController();
    const waiting = sleep(60_000, during.signal);
    during.abort(new Error("stopped during"));
    await expect(waiting).rejects.toThrow("stopped during");
  });
});
