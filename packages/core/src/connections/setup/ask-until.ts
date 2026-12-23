import { Effect } from "effect";
import type { SetupForm, SetupInteraction } from "./types.js";

/** Asks for `form` until `accept` takes the answers. What it fails with shows
 *  on the form asked again, where a field that offered a value offers the answer
 *  given last. */
export function askUntil<A, R>(
  interact: SetupInteraction,
  form: SetupForm,
  accept: (answers: Record<string, string>) => Effect.Effect<A, Error, R>,
): Effect.Effect<A, never, R> {
  const ask = (asked: SetupForm & { error?: string }): Effect.Effect<A, never, R> =>
    Effect.flatMap(interact.prompt(asked), (answers) =>
      Effect.catch(accept(answers), ({ message }) => {
        const fields = form.fields.map((field) =>
          field.value === undefined
            ? field
            : { ...field, value: answers[field.name] ?? field.value },
        );
        return ask({ ...form, fields, error: message });
      }),
    );
  return ask(form);
}
