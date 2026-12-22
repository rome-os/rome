import { expect, it } from "@rstest/core";
import { Effect } from "effect";
import { promisedTransport } from "./promised.js";

it("stops a transport whose start throws halfway", async () => {
  let listening = false;
  const running = Effect.runPromise(
    Effect.scoped(
      promisedTransport({
        start() {
          listening = true;
          throw new Error("no such host");
        },
        stop: async () => {
          listening = false;
        },
      }),
    ),
  );
  await expect(running).rejects.toThrow("no such host");
  expect(listening).toBe(false);
});
