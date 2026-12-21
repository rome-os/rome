// How connections run its fibers. Nothing outside connections/ sees this file
// or its Effect types.

import { Layer, ManagedRuntime, Scheduler } from "effect";

/** Fibers yield to each other on microtasks, not on Node's `setImmediate` as
 *  Effect does by default, so a test that fakes timers still sees them run. */
const FIBER_SCHEDULER = new Scheduler.MixedScheduler("async", (run) => {
  let cancelled = false;
  queueMicrotask(() => {
    if (!cancelled) run();
  });
  return () => {
    cancelled = true;
  };
});

/** A runtime whose fibers yield on {@link FIBER_SCHEDULER}. */
export function makeFiberRuntime(): ManagedRuntime.ManagedRuntime<never, never> {
  return ManagedRuntime.make(Layer.succeed(Scheduler.Scheduler)(FIBER_SCHEDULER));
}
