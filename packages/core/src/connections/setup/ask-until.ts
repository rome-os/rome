import { Effect } from "effect";
import type { SetupForm, SetupInteraction } from "./types.js";

/** Asks for `form` until `accept` takes the answers. What it fails with shows
 *  on the form asked again. */
export function askUntil<A, R>(
  interact: SetupInteraction,
  form: SetupForm,
  accept: (answers: Record<string, string>) => Effect.Effect<A, Error, R>,
): Effect.Effect<A, never, R> {
  const ask = (refusal?: Error): Effect.Effect<A, never, R> =>
    interact.prompt(refusal ? { ...form, error: refusal.message } : form).pipe(
      Effect.flatMap(accept),
      Effect.catch((error) => ask(error)),
    );
  return ask();
}
