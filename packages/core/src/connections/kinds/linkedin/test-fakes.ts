// Rome's browser and the time around it, for tests.

import { Effect } from "effect";
import {
  describeCause,
  OpencliCommandError,
  type OpencliResult,
  type RunOpencli,
} from "./linkedin-cli.js";

/** opencli, each command answered by `answer`. A throw is a command that could
 *  not run. */
export const fakeOpencli =
  (answer: (args: string[]) => Promise<OpencliResult>): RunOpencli =>
  (args) =>
    Effect.tryPromise({
      try: () => answer(args),
      catch: (error) => new OpencliCommandError(args.join(" "), describeCause(error)),
    });

/** Lets the work already started run until it waits for the clock. */
export const settled = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 5)));
