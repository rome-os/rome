// Who in Rome listens to a service's events now, and what each listener was last told of
// its source. Nothing here is stored. following.ts asks the services for these sources
// and for the stored subscriptions together.
//
// A listener that starts or stops is acted on once the caller's turn has ended, so one
// that stops and starts again within it asks the service for nothing.

import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { type Event, EventsError } from "../../events/events.js";
import { createLogger } from "../../logger.js";
import type { EventSource } from "../service-adapter.js";
import type { ListenHandler, Source, Status } from "./connections.js";
import { ANSWER_LIMIT_MS, didNotAnswer } from "./following.js";

const log = createLogger("connection-listeners");

/** How a source stands: as its listeners are told, or not known until the service answers. */
export type Standing = Status | { state: "asked"; label: string };

export interface ListeningDeps {
  /** The connection that `source` means now, if it can be asked for the source at all. */
  connectionIdOf(source: Source): string | undefined;
  standingOf(source: Source): Standing;
  /** Has a service that refused `source` asked for it once more. */
  askAgain(source: Source): void;
  /** Hears of every event that is published for `source`, and maybe of others. */
  hear(source: Source, heard: (event: Event) => void): () => void;
  /** Hears that `sourcesOf` may answer something else. */
  sourcesChanged(): void;
}

interface Listener {
  source: Source;
  on: ListenHandler;
  /** What it was told last. */
  told?: Status;
  /** Runs while the service has not answered, and stays set after it ran out. */
  limit?: ReturnType<typeof setTimeout>;
}

export class Listening {
  readonly #listeners = new Set<Listener>();
  /** Those that began since the last look. */
  readonly #new = new Set<Listener>();
  #running = false;
  #due = false;
  /** What a listener does must not carry on the agent's turn that happened to cause it. */
  readonly #outside = AsyncLocalStorage.snapshot();

  constructor(private readonly deps: ListeningDeps) {}

  /** From now on listeners are told how their sources stand. */
  start(): void {
    this.#running = true;
    this.look();
  }

  /** Tells nobody anything more. */
  stop(): void {
    this.#running = false;
    for (const listener of this.#listeners) clearTimeout(listener.limit);
  }

  add({ args, ...rest }: Source, on: ListenHandler): () => void {
    // As the store gives a subscription back, so that the two compare as equal.
    const source: Source = { ...rest, args: JSON.parse(JSON.stringify(args)) };
    const listener: Listener = { source, on };
    this.#listeners.add(listener);
    this.#new.add(listener);
    const unhear = on.event && this.#hear(source, (event) => on.event?.(event));
    this.#lookSoon();
    return () => {
      if (!this.#listeners.delete(listener)) return;
      this.#new.delete(listener);
      clearTimeout(listener.limit);
      unhear?.();
      this.#lookSoon();
    };
  }

  /** What is listened to of the connection. A source can be in it twice. */
  sourcesOf(connectionId: string): EventSource[] {
    return [...this.#listeners]
      .filter(({ source }) => this.deps.connectionIdOf(source) === connectionId)
      .map(({ source: { event, args } }) => ({ event, args }));
  }

  /** Hears that a source may stand differently now. */
  look(): void {
    if (this.#listeners.size > 0) this.#lookSoon();
  }

  /** Has what is listened to asked for, and tells each listener whose source now stands
   *  differently. It does so once for all calls until then. */
  #lookSoon(): void {
    if (this.#due || !this.#running) return;
    this.#due = true;
    this.#outside(() =>
      setImmediate(() => {
        this.#due = false;
        if (!this.#running) return;
        try {
          // The person may have put it right since, such as by installing Rome's GitHub App.
          for (const { source } of this.#new)
            if (this.deps.standingOf(source).state === "broken") this.deps.askAgain(source);
          this.#new.clear();
          this.deps.sourcesChanged();
          // One that a listener adds here waits for the next look, which asks again for it.
          for (const listener of [...this.#listeners])
            if (this.#listeners.has(listener)) this.#tell(listener);
        } catch (error) {
          log.error("listeners not looked after; the next change does it", { error });
        }
      }),
    );
  }

  #tell(listener: Listener): void {
    const standing = this.deps.standingOf(listener.source);
    if (standing.state === "asked") {
      listener.limit ??= setTimeout(
        () => this.#say(listener, { state: "broken", reason: didNotAnswer(standing.label) }),
        ANSWER_LIMIT_MS,
      );
      return;
    }
    clearTimeout(listener.limit);
    listener.limit = undefined;
    this.#say(listener, standing);
  }

  #say(listener: Listener, status: Status): void {
    if (isDeepStrictEqual(listener.told, status)) return;
    listener.told = status;
    // Async, so that a callback which rejects is caught as one that throws is.
    void (async () => listener.on.status(status))().catch((error: unknown) =>
      log.error("a listener failed to take its status", { ...listener.source, error }),
    );
  }

  #hear(source: Source, heard: (event: Event) => void): (() => void) | undefined {
    try {
      return this.deps.hear(source, heard);
    } catch (error) {
      // No topic can have such a name, so no service has the event, and the status says so.
      if (error instanceof EventsError) return undefined;
      throw error;
    }
  }
}
