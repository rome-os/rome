// Seams under test: the SetupSession public interface — `state`, `started()`,
// `provideInput`, `provideReturn`, `cancel` — driving a builder-written
// `signIn(person, on)` coroutine and observing the poll-able state. No test
// reaches into the pump's internals.

import { promised } from "../promised.js";
import { Effect } from "effect";
import { describe, expect, it, rs } from "@rstest/core";
import { SetupSession } from "./session.js";
import type { Account, Credential } from "../types.js";
import type { SetupGrant, SetupFn } from "./types.js";

const CRED: Credential = { material: { token: "t" }, expiresAt: "never" };
const ACCOUNT: Account = { id: "bot-1", name: "rome" };

/** A deferred promise handle for driving in-coroutine external waits from tests. */
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
} {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("SetupSession", () => {
  it("suspends at prompt, exposing the awaiting-input form", async () => {
    const fn: SetupFn = (person) =>
      Effect.gen(function* () {
        yield* person.prompt({ fields: [{ name: "token", label: "Token", secret: true }] });
        return { access: { credential: CRED, account: ACCOUNT } };
      });
    const session = new SetupSession({ fn, commit: async () => {} });
    await session.started();
    expect(session.state).toEqual({
      status: "awaiting-input",
      form: { fields: [{ name: "token", label: "Token", secret: true }] },
      step: 1,
    });
  });

  it("resumes the coroutine with the guardian's answers on provideInput", async () => {
    const seen: Record<string, string>[] = [];
    const fn: SetupFn = (person) =>
      Effect.gen(function* () {
        const answers = yield* person.prompt({
          fields: [{ name: "token", label: "Token", secret: true }],
        });
        seen.push(answers);
        return { access: { credential: CRED, account: ACCOUNT } };
      });
    const commit = rs.fn(async () => {});
    const session = new SetupSession({ fn, commit });
    await session.started();
    const outcome = await session.provideInput({ token: "abc" });
    expect(outcome.accepted).toBe(true);
    expect(seen).toEqual([{ token: "abc" }]);
    expect(session.state.status).toBe("done");
  });

  it("re-prompts with a validation error, carrying the error on the state", async () => {
    const fn: SetupFn = (person) =>
      Effect.gen(function* () {
        let error: string | undefined;
        for (;;) {
          const { token } = yield* person.prompt({
            fields: [{ name: "token", label: "Token", secret: true }],
            ...(error ? { error } : {}),
          });
          if (token === "good") break;
          error = "That token was rejected.";
        }
        return { access: { credential: CRED, account: ACCOUNT } };
      });
    const session = new SetupSession({ fn, commit: async () => {} });
    await session.started();

    const first = await session.provideInput({ token: "bad" });
    expect(first.accepted).toBe(true);
    expect(first.state).toEqual({
      status: "awaiting-input",
      form: { fields: [{ name: "token", label: "Token", secret: true }] },
      error: "That token was rejected.",
      step: 2,
    });

    const second = await session.provideInput({ token: "good" });
    expect(second.state.status).toBe("done");
  });

  it("presents a shown view non-blocking, then keeps presenting it during a person.step wait", async () => {
    const gate = deferred<void>();
    const fn: SetupFn = (person) =>
      Effect.gen(function* () {
        yield* person.prompt({ fields: [{ name: "token", label: "Token", secret: true }] });
        person.show({ title: "Verify", body: ["Message the bot"], progress: true });
        yield* person.step(promised(() => gate.promise));
        return { access: { credential: CRED, account: ACCOUNT } };
      });
    const session = new SetupSession({ fn, commit: async () => {} });
    await session.started();
    const outcome = await session.provideInput({ token: "abc" });
    // Settled at the person.step wait, presenting the last shown view.
    expect(outcome.state).toEqual({
      status: "presenting",
      view: { title: "Verify", body: ["Message the bot"], progress: true },
    });
    gate.resolve();
  });

  it("runs commit exactly once with the returned grant, and only then reports done", async () => {
    const commitGate = deferred<void>();
    const commit = rs.fn(async (_grant: SetupGrant, _signal: AbortSignal) => {
      await commitGate.promise;
    });
    const grant: SetupGrant = {
      access: { credential: CRED, account: ACCOUNT },
      summary: { title: "Connected" },
    };
    const fn: SetupFn = (person) =>
      Effect.gen(function* () {
        yield* person.prompt({ fields: [{ name: "token", label: "Token", secret: true }] });
        return grant;
      });
    const session = new SetupSession({ fn, commit });

    await session.started();
    const inputDone = session.provideInput({ token: "abc" });
    // Commit is in flight; done must NOT be observable yet.
    await Promise.resolve();
    expect(session.state.status).not.toBe("done");

    commitGate.resolve();
    const outcome = await inputDone;
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit.mock.calls[0][0]).toBe(grant);
    expect(outcome.state).toEqual({
      status: "done",
      grant: { summary: { title: "Connected" } },
    });
  });

  it("interrupts an in-flight person.step wait on cancel and runs no commit", async () => {
    const commit = rs.fn(async () => {});
    let stepSignal: AbortSignal | undefined;
    const neverResolves = deferred<void>();
    const fn: SetupFn = (person) =>
      Effect.gen(function* () {
        yield* person.prompt({ fields: [{ name: "token", label: "Token", secret: true }] });
        // Takes its signal through a rest parameter, so the step has length 0.
        yield* person.step(
          promised((...[signal]) => {
            stepSignal = signal;
            return neverResolves.promise; // ignores the signal on purpose
          }),
        );
        return { access: { credential: CRED, account: ACCOUNT } };
      });
    const session = new SetupSession({ fn, commit });
    await session.started();
    await session.provideInput({ token: "abc" });
    expect(session.state.status).toBe("presenting");

    const state = await session.cancel();
    expect(state).toEqual({ status: "cancelled" });
    expect(commit).not.toHaveBeenCalled();
    // The step's fn received a real signal that is now aborted (defense-in-depth).
    expect(stepSignal?.aborted).toBe(true);
  });

  it("aborts the commit's signal on a cancel that lands while it runs", async () => {
    let commitSignal: AbortSignal | undefined;
    const commitStarted = deferred<void>();
    const session = new SetupSession({
      fn: () => Effect.succeed({ access: { credential: CRED, account: ACCOUNT } }),
      commit: async (_grant, signal) => {
        commitSignal = signal;
        commitStarted.resolve();
        await new Promise<never>(() => {});
      },
    });
    await commitStarted.promise;
    await session.cancel();
    expect(session.state).toEqual({ status: "cancelled" });
    expect(commitSignal?.aborted).toBe(true);
  });

  it("fails the setup with a step's own error when its fn throws before it returns", async () => {
    const fn: SetupFn = (person) =>
      Effect.gen(function* () {
        yield* person.step(
          promised(() => {
            throw new Error("bad URL");
          }),
        );
        return { access: { credential: CRED, account: ACCOUNT } };
      });
    const session = new SetupSession({ fn, commit: async () => {} });
    await rs.waitFor(() => expect(session.state).toEqual({ status: "failed", reason: "bad URL" }));
  });

  it("cancels a coroutine suspended at prompt, running no commit", async () => {
    const commit = rs.fn(async () => {});
    const fn: SetupFn = (person) =>
      Effect.gen(function* () {
        yield* person.prompt({ fields: [{ name: "token", label: "Token", secret: true }] });
        return { access: { credential: CRED, account: ACCOUNT } };
      });
    const session = new SetupSession({ fn, commit });
    await session.started();
    const state = await session.cancel();
    expect(state).toEqual({ status: "cancelled" });
    expect(commit).not.toHaveBeenCalled();
  });

  it("rejects input when not awaiting input (late/double delivery)", async () => {
    const fn: SetupFn = (person) =>
      Effect.gen(function* () {
        yield* person.prompt({ fields: [{ name: "token", label: "Token", secret: true }] });
        return { access: { credential: CRED, account: ACCOUNT } };
      });
    const session = new SetupSession({ fn, commit: async () => {} });
    await session.started();
    await session.provideInput({ token: "abc" }); // consumes the only prompt
    const late = await session.provideInput({ token: "again" });
    expect(late.accepted).toBe(false);
    expect(late.reason).toBeDefined();
  });

  it("fails the setup (no cancelled state) when commit throws", async () => {
    const commit = rs.fn(async () => {
      throw new Error("ledger write failed");
    });
    const fn: SetupFn = (person) =>
      Effect.gen(function* () {
        yield* person.prompt({ fields: [{ name: "token", label: "Token", secret: true }] });
        return { access: { credential: CRED, account: ACCOUNT } };
      });
    const session = new SetupSession({ fn, commit });
    await session.started();
    const outcome = await session.provideInput({ token: "abc" });
    expect(outcome.state).toEqual({ status: "failed", reason: "ledger write failed" });
  });

  it("suspends at redirect and resumes with the return-leg payload", async () => {
    const seen: Record<string, string>[] = [];
    const fn: SetupFn = (person) =>
      Effect.gen(function* () {
        const payload = yield* person.redirect("https://example.com/oauth");
        seen.push(payload);
        return { access: { credential: CRED, account: ACCOUNT } };
      });
    const session = new SetupSession({ fn, commit: async () => {} });
    await session.started();
    expect(session.state).toEqual({
      status: "awaiting-redirect",
      url: "https://example.com/oauth",
    });
    const outcome = await session.provideReturn({ code: "xyz" });
    expect(outcome.accepted).toBe(true);
    expect(seen).toEqual([{ code: "xyz" }]);
  });

  it("lets go of what the setup holds once its grant is written", async () => {
    const seen: string[] = [];
    const session = new SetupSession({
      fn: () =>
        Effect.acquireRelease(Effect.void, () => Effect.sync(() => seen.push("let go"))).pipe(
          Effect.as({ access: { credential: CRED, account: ACCOUNT } }),
        ),
      commit: async () => void seen.push("written"),
    });
    await session.started();
    await rs.waitFor(() => expect(seen).toEqual(["written", "let go"]));
  });

  it("ends at once on a cancel, however long the setup takes to let go", async () => {
    const session = new SetupSession({
      fn: (person) =>
        Effect.acquireRelease(Effect.void, () => Effect.never).pipe(
          Effect.andThen(person.prompt({ fields: [] })),
          Effect.as({ access: { credential: CRED, account: ACCOUNT } }),
        ),
      commit: async () => {},
    });
    await session.started();
    expect(await session.cancel()).toEqual({ status: "cancelled" });
  });
});
