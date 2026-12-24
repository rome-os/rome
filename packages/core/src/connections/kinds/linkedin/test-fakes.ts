// Rome's browser and the time around it, for tests.

import { Effect } from "effect";
import type { LinkedInBrowsers } from "./linkedin-browsers.js";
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

/** Rome's own browser alone, answering through `run`. */
export function sharedBrowser(
  run: RunOpencli,
  openTab: (url: string) => Promise<boolean> = async () => true,
): LinkedInBrowsers {
  const unused = () => Effect.die(new Error("This test has only Rome's own browser."));
  return {
    runOn: () => run,
    inFront: () =>
      Effect.succeed({
        run,
        openTab,
        takeSignIn: unused(),
        giveSignIn: unused,
        isOpen: () => true,
        closed: Effect.never,
      }),
    remove: unused,
    removeUnused: () => Effect.void,
  };
}

/** Lets the work already started run until it waits for the clock. */
export const settled = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 5)));
