// The spaces of Rome's own accounts, and in which of them it listens.
// Vocabulary: docs/design/connections.md.

import type { Account } from "@rome-os/app-runtime";
import { Cause, Data, Effect } from "effect";
import { createLogger } from "../../logger.js";
import type { HeldAccounts, HeldOwnAccount } from "./messaging.js";
import type { UnheardSpaces } from "./unheard-spaces.js";

const log = createLogger("messaging");

/** How long `spaces()` waits for one app, since every other app's spaces wait
 *  with it. An app that can answer without part of what it looks up gives that
 *  part up sooner. */
export const SPACES_WAIT_MS = 6_000;

/** One space of one of Rome's own accounts. An account whose app does not divide
 *  it is one space, whose id is the account's. */
export interface AccountSpace {
  readonly account: Account;
  readonly id: string;
}

export interface ListedSpace extends AccountSpace {
  /** Null when the name is not known now. */
  readonly name: string | null;
  /** Whether Rome listens there. True until someone turns it off. */
  readonly listening: boolean;
}

export interface AccountSpaces {
  /** Every space of Rome's own accounts. Not `complete` when an app could not
   *  say in time which spaces its account has; those where Rome does not listen
   *  are listed all the same. */
  spaces(): Effect.Effect<{ spaces: ListedSpace[]; complete: boolean }>;
  /** Counts from the next message, and never asks the app. So an id that the app
   *  does not have is taken, for an app that divides an account. Fails when no own
   *  account of Rome's can have the space. */
  setListening(space: AccountSpace, listening: boolean): Effect.Effect<void, NoSuchSpace>;
}

export class NoSuchSpace extends Data.TaggedError("NoSuchSpace")<{ readonly message: string }> {}

const divides = (held: HeldOwnAccount): boolean => held.features.includes("spaces");

export function accountSpaces(held: HeldAccounts, unheard: UnheardSpaces): AccountSpaces {
  /** The account's spaces as its app says them, or null when it cannot. */
  const current = (
    own: HeldOwnAccount,
  ): Effect.Effect<Array<Pick<ListedSpace, "id" | "name">> | null> =>
    divides(own)
      ? own
          .use((client) => client.spaces!.list())
          .pipe(
            Effect.timeout(SPACES_WAIT_MS),
            Effect.tap((spaces) =>
              Effect.sync(() => spaces.forEach((space) => unheard.name(own.account, space))),
            ),
            Effect.catchCause((cause) =>
              Effect.sync(() => {
                const error = Cause.squash(cause);
                log.warn("an app could not say its account's spaces", {
                  platform: own.account.platform,
                  error: error instanceof Error ? error.message : String(error),
                });
                return null;
              }),
            ),
          )
      : Effect.succeed([{ id: own.account.id, name: own.name }]);

  return {
    spaces: Effect.fn("Messaging.spaces")(function* () {
      const listed = yield* Effect.forEach(
        held.own(),
        (own) =>
          Effect.map(current(own), (said) => {
            // Read once the app has answered, so a change made meanwhile shows.
            const off = unheard.of(own.account);
            const now = said ?? [];
            const there = new Set(now.map(({ id }) => id));
            const heard = (id: string) => !off.some((space) => space.id === id);
            const spaces = [...now, ...off.filter(({ id }) => !there.has(id))].map(
              ({ id, name }) => ({ account: own.account, id, name, listening: heard(id) }),
            );
            return { spaces, complete: said !== null };
          }),
        { concurrency: "unbounded" },
      );
      return {
        spaces: listed.flatMap(({ spaces }) => spaces),
        complete: listed.every(({ complete }) => complete),
      };
    }),
    setListening: (space, listening) =>
      Effect.suspend(() => {
        const { account, id } = space;
        const own = held
          .own()
          .find(
            (each) => each.account.platform === account.platform && each.account.id === account.id,
          );
        if (!own || (id === account.id) === divides(own)) {
          return new NoSuchSpace({ message: "None of Rome's own accounts has this space." });
        }
        if (listening) unheard.remove(space);
        else unheard.add(space);
        return Effect.void;
      }),
  };
}
