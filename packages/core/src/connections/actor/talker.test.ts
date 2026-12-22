import { describe, expect, it } from "@rstest/core";
import { Deferred, Effect } from "effect";
import { CredentialRejected, Disconnected } from "../errors.js";
import type { StreamFault, Talker } from "../types.js";
import { runTalker, settled } from "./talker.js";

const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function start(run: Talker["run"]) {
  const faults: StreamFault[] = [];
  const stop = runTalker(
    { run },
    () => {},
    (fault) => void faults.push(fault),
  );
  return { faults, stop };
}

/** Something a talker holds, let go only once `letGo` is called. */
function held() {
  const done = Deferred.makeUnsafe<void>();
  return {
    acquire: Effect.acquireRelease(Effect.void, () => Deferred.await(done)),
    letGo: () => Deferred.doneUnsafe(done, Effect.void),
  };
}

describe("a running talker", () => {
  it("tells its fault while what it holds is still being let go, and its stop waits for that", async () => {
    const lost = new Disconnected(new Error("socket closed"));
    const socket = held();
    const { faults, stop } = start(() => Effect.andThen(socket.acquire, Effect.fail(lost)));
    await turn();
    expect(faults).toEqual([lost]);

    let stopped = false;
    const stopping = stop().then(() => (stopped = true));
    await turn();
    expect(stopped).toBe(false);
    socket.letGo();
    await stopping;
  });

  it("tells its fault before it lets go of anything", async () => {
    const seen: string[] = [];
    const stop = runTalker(
      {
        run: () =>
          Effect.addFinalizer(() => Effect.sync(() => seen.push("let go"))).pipe(
            Effect.andThen(Effect.fail(new Disconnected())),
          ),
      },
      () => {},
      () => void seen.push("told"),
    );
    await turn();
    await stop();
    expect(seen).toEqual(["told", "let go"]);
  });

  it("tells no fault when it is stopped, and its stop waits until all it holds is let go", async () => {
    const socket = held();
    const { faults, stop } = start(() => Effect.andThen(socket.acquire, Effect.never));
    let stopped = false;
    const stopping = stop().then(() => (stopped = true));
    await turn();
    expect(stopped).toBe(false);
    socket.letGo();
    await stopping;
    expect(faults).toEqual([]);
  });

  it("reads a bug in the talker as a lost connection, so it is built again", async () => {
    const bug = new Error("undefined is not a function");
    const { faults } = start(() => {
      throw bug;
    });
    await turn();
    expect(faults).toHaveLength(1);
    expect(faults[0]).toBeInstanceOf(Disconnected);
    expect(faults[0]?.cause).toBe(bug);
  });

  it("goes on after it reports its credential rejected", async () => {
    let on = true;
    const { faults, stop } = start(({ rejected }) =>
      Effect.sync(() => rejected(new CredentialRejected({ grant: "bot" }))).pipe(
        Effect.andThen(Effect.never),
        Effect.ensuring(Effect.sync(() => (on = false))),
      ),
    );
    await turn();
    expect(faults).toHaveLength(1);
    expect(on).toBe(true);
    await stop();
    expect(on).toBe(false);
  });

  it("lets go of the rest, and its stop settles, when letting go of one thing throws", async () => {
    let released = false;
    const { stop } = start(() =>
      Effect.addFinalizer(() => Effect.sync(() => (released = true))).pipe(
        Effect.andThen(Effect.addFinalizer(() => Effect.die(new Error("already closed")))),
        Effect.andThen(Effect.never),
      ),
    );
    await stop();
    expect(released).toBe(true);
  });
});

describe("settled", () => {
  it("answers an Effect as a promise that rejects with its own error, and the rest as it is", async () => {
    const refused = new CredentialRejected({ grant: "bot" });
    expect(await settled(Effect.succeed("sent"))).toBe("sent");
    await expect(settled(Effect.fail(refused))).rejects.toBe(refused);
    expect(settled(undefined)).toBeUndefined();
    expect(settled(true)).toBe(true);
  });
});
