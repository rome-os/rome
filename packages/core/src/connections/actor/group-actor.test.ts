import { describe, expect, it, rs } from "@rstest/core";
import { Effect, Layer, ManagedRuntime } from "effect";
import { startGroupActor } from "./group-actor.js";

type Event = { type: "work"; id: number } | { type: "done"; id: number };

describe("startGroupActor", () => {
  it("handles events one at a time, in the order posted", async () => {
    const runtime = ManagedRuntime.make(Layer.empty);
    const seen: string[] = [];
    let running = 0;
    const actor = startGroupActor<Event>(
      runtime,
      (event) =>
        Effect.gen(function* () {
          running += 1;
          expect(running).toBe(1);
          seen.push(`start ${event.id}`);
          yield* Effect.sleep(1);
          seen.push(`end ${event.id}`);
          running -= 1;
        }),
      () => {},
    );
    actor.post({ type: "work", id: 1 });
    actor.post({ type: "work", id: 2 });
    await rs.waitFor(() => expect(seen).toEqual(["start 1", "end 1", "start 2", "end 2"]));
    await actor.stop();
  });

  it("keeps handling events while spawned work runs, and posts its result", async () => {
    const runtime = ManagedRuntime.make(Layer.empty);
    const seen: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const actor = startGroupActor<Event>(
      runtime,
      (event, ctx) =>
        Effect.gen(function* () {
          seen.push(`${event.type} ${event.id}`);
          if (event.type === "work" && event.id === 1) {
            yield* ctx.spawn(
              Effect.as(
                Effect.promise(() => gate),
                { type: "done", id: 1 },
              ),
            );
          }
        }),
      () => {},
    );
    actor.post({ type: "work", id: 1 });
    actor.post({ type: "work", id: 2 });
    await rs.waitFor(() => expect(seen).toEqual(["work 1", "work 2"]));
    release();
    await rs.waitFor(() => expect(seen).toEqual(["work 1", "work 2", "done 1"]));
    await actor.stop();
  });

  it("reports a handler that throws and handles the next event", async () => {
    const runtime = ManagedRuntime.make(Layer.empty);
    const seen: number[] = [];
    let defects = 0;
    const actor = startGroupActor<Event>(
      runtime,
      (event) =>
        Effect.sync(() => {
          if (event.id === 1) throw new Error("boom");
          seen.push(event.id);
        }),
      () => {
        defects += 1;
      },
    );
    actor.post({ type: "work", id: 1 });
    actor.post({ type: "work", id: 2 });
    await rs.waitFor(() => expect(seen).toEqual([2]));
    expect(defects).toBe(1);
    await actor.stop();
  });

  it("reports a handler that throws before it returns an Effect", async () => {
    const runtime = ManagedRuntime.make(Layer.empty);
    const seen: number[] = [];
    let defects = 0;
    const actor = startGroupActor<Event>(
      runtime,
      (event) => {
        if (event.id === 1) throw new Error("boom");
        return Effect.sync(() => {
          seen.push(event.id);
        });
      },
      () => {
        defects += 1;
      },
    );
    actor.post({ type: "work", id: 1 });
    actor.post({ type: "work", id: 2 });
    await rs.waitFor(() => expect(seen).toEqual([2]));
    expect(defects).toBe(1);
    await actor.stop();
  });

  it("interrupts spawned work when it stops", async () => {
    const runtime = ManagedRuntime.make(Layer.empty);
    let started = false;
    let interrupted = false;
    const actor = startGroupActor<Event>(
      runtime,
      (_event, ctx) =>
        ctx.spawn(
          Effect.onInterrupt(
            Effect.andThen(
              Effect.sync(() => {
                started = true;
              }),
              Effect.never,
            ),
            () =>
              Effect.sync(() => {
                interrupted = true;
              }),
          ),
        ),
      () => {},
    );
    actor.post({ type: "work", id: 1 });
    await rs.waitFor(() => expect(started).toBe(true));
    await actor.stop();
    expect(interrupted).toBe(true);
  });

  it("answers the events still queued when it stops", async () => {
    const runtime = ManagedRuntime.make(Layer.empty);
    let handling = false;
    const actor = startGroupActor<Event>(
      runtime,
      () =>
        Effect.andThen(
          Effect.sync(() => {
            handling = true;
          }),
          Effect.never,
        ),
      () => {},
    );
    actor.post({ type: "work", id: 1 });
    await rs.waitFor(() => expect(handling).toBe(true));
    actor.post({ type: "work", id: 2 });
    actor.post({ type: "work", id: 3 });
    expect(await actor.stop()).toEqual([
      { type: "work", id: 2 },
      { type: "work", id: 3 },
    ]);
  });
});
