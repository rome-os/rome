import { expect, it } from "@rstest/core";
import { Effect, Fiber } from "effect";
import { CredentialRejected, Disconnected } from "./errors.js";
import { promised, promisedTransport } from "./promised.js";
import { type ReceiveFault } from "./messaging/adapter.js";

it("stops a transport whose start throws halfway", async () => {
  let listening = false;
  const running = Effect.runPromise(
    Effect.scoped(
      promisedTransport({
        rejected() {},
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

it("goes on after a refused credential, and ends with a lost connection", async () => {
  const refused = new CredentialRejected({ grant: "bot" });
  const lost = new Disconnected();
  const heard: CredentialRejected[] = [];
  let tell: (fault: ReceiveFault) => void = () => {};
  let stopped = false;
  const running = Effect.runPromise(
    Effect.scoped(
      promisedTransport({
        rejected: (fault) => heard.push(fault),
        start: (fault) => (tell = fault),
        stop: async () => void (stopped = true),
      }),
    ),
  );
  tell(refused);
  tell(refused);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(heard).toEqual([refused, refused]);
  expect(stopped).toBe(false);
  tell(lost);
  await expect(running).rejects.toBe(lost);
  expect(stopped).toBe(true);
});

it("aborts its signal on an interrupt, for a call that takes it as a rest parameter", async () => {
  let signal: AbortSignal | undefined;
  const running = Effect.runFork(
    promised((...args) => {
      signal = args[0];
      return new Promise<never>(() => {});
    }),
  );
  await Effect.runPromise(Fiber.interrupt(running));
  expect(signal?.aborted).toBe(true);
});
