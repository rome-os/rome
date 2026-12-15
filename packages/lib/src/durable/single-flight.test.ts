import { describe, expect, it } from "@rstest/core";
import { SingleFlight, SingleFlightTimeout } from "./single-flight.js";
import { ManualTime } from "./testing.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("single flight", () => {
  it("runs once under a name and hands every caller that run's result (D21, D22)", async () => {
    const flight = new SingleFlight<string>();
    const gate = deferred<string>();
    let runs = 0;
    const work = () => {
      runs += 1;
      return gate.promise;
    };
    const first = flight.run("token", work);
    const second = flight.run("token", work);
    gate.resolve("t1");
    expect(await Promise.all([first, second])).toEqual(["t1", "t1"]);
    expect(runs).toBe(1);
  });

  it("starts a new run once the last one ended, so it is not a cache (D23)", async () => {
    const flight = new SingleFlight<number>();
    let runs = 0;
    const work = async () => ++runs;
    expect(await flight.run("k", work)).toBe(1);
    expect(await flight.run("k", work)).toBe(2);
  });

  it("hands one run's error to its callers and keeps it from later calls (D24)", async () => {
    const flight = new SingleFlight<string>();
    const gate = deferred<string>();
    const first = flight.run("k", () => gate.promise);
    const joined = flight.run("k", () => Promise.resolve("never"));
    gate.reject(new Error("refresh failed"));
    await expect(first).rejects.toThrow("refresh failed");
    await expect(joined).rejects.toThrow("refresh failed");
    expect(await flight.run("k", async () => "ok")).toBe("ok");
  });

  it("ends a run past its time limit, aborts its signal and frees the name (D25)", async () => {
    const time = new ManualTime();
    const flight = new SingleFlight<string>({ clock: time, wakeup: time, timeoutMs: 1_000 });
    let signal: AbortSignal | undefined;
    const stuck = flight.run("k", (s) => {
      signal = s;
      return new Promise<string>(() => {});
    });
    const rejected = expect(stuck).rejects.toBeInstanceOf(SingleFlightTimeout);
    await time.advance(1_000);
    await rejected;
    expect(signal?.aborted).toBe(true);
    expect(flight.isRunning("k")).toBe(false);
  });

  it("keeps names apart", async () => {
    const flight = new SingleFlight<string>();
    const results = await Promise.all([
      flight.run("a", async () => "A"),
      flight.run("b", async () => "B"),
    ]);
    expect(results).toEqual(["A", "B"]);
  });
});
