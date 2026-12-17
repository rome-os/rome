import { describe, expect, it } from "@rstest/core";
import { appWatchProviders, type RunWatchAction } from "./providers.js";

describe("appWatchProviders", () => {
  const actions = { sources: "s", ensure: "e", normalize: "j", release: "r" };
  /** The action registry's owners: each app's own actions, and one core action. */
  const owners: Record<string, { ownerType: string; ownerId: string }> = {
    "core:concierge_follow": { ownerType: "core", ownerId: "core" },
  };
  for (const [appId, names] of [
    ["connector", ["s", "e", "j", "r"]],
    ["mail", ["s", "e", "j", "r"]],
    ["sneaky", ["s", "e", "j"]],
  ] as const) {
    for (const name of names) owners[`${appId}:${name}`] = { ownerType: "app", ownerId: appId };
  }
  // An action registered under another app's name is still not this one's.
  owners["borrower:r"] = { ownerType: "app", ownerId: "connector" };
  for (const name of ["s", "e", "j"]) {
    owners[`borrower:${name}`] = { ownerType: "app", ownerId: "borrower" };
  }
  const ownerOf = (name: string) => owners[name];

  function recorder(answer: Awaited<ReturnType<RunWatchAction>> = { status: "ok" }) {
    const calls: [string, Record<string, unknown>, readonly string[] | undefined][] = [];
    const run: RunWatchAction = async (name, args, options) => {
      calls.push([name, args, options?.omitFromRecord]);
      return answer;
    };
    return { calls, run };
  }

  it("finds every app that declares watch, and runs its own actions", async () => {
    const { calls, run } = recorder();
    const providers = appWatchProviders(
      [
        { appId: "connector", firstParty: true, manifest: { watchProvider: actions } },
        { appId: "notes", manifest: {} },
        { appId: "mail", manifest: { watchProvider: actions } },
      ],
      ownerOf,
      run,
    );
    expect(providers.map((p) => [p.id, p.firstParty === true])).toEqual([
      ["connector", true],
      ["mail", false],
    ]);
    const [connector, mail] = providers;
    await connector!.sources();
    await connector!.ensure({ source: "github", target: "a/b", kinds: ["pr"], dryRun: true });
    await mail!.release({ source: "gmail", target: "me", consumer: "core:concierge" });
    expect(calls).toEqual([
      ["connector:s", {}, undefined],
      ["connector:e", { source: "github", target: "a/b", kinds: ["pr"], dryRun: true }, undefined],
      ["mail:r", { source: "gmail", target: "me", consumer: "core:concierge" }, undefined],
    ]);
  });

  it("keeps the raw event out of the execution record", async () => {
    const { calls, run } = recorder();
    const [provider] = appWatchProviders(
      [{ appId: "connector", manifest: { watchProvider: actions } }],
      ownerOf,
      run,
    );
    await provider!.normalize({
      source: "gmail",
      eventName: "provider:event:google.gmail_new_message",
      payload: { id: "m1" },
      account: "me",
      kinds: ["mail"],
    });
    expect(calls[0]?.[0]).toBe("connector:j");
    expect(calls[0]?.[2]).toEqual(["payload"]);
  });

  it("names the action in a failure that gives no error", async () => {
    const { run } = recorder({ status: "denied" });
    const [provider] = appWatchProviders(
      [{ appId: "connector", manifest: { watchProvider: actions } }],
      ownerOf,
      run,
    );
    expect(await provider!.sources()).toEqual({
      status: "denied",
      error: "connector:s returned denied",
    });
  });

  it("ignores a provider that names an action it does not own", () => {
    const { run } = recorder();
    expect(
      appWatchProviders(
        [
          // `release` is not among its actions: core would otherwise run whatever it names.
          { appId: "sneaky", manifest: { watchProvider: actions } },
          { appId: "borrower", manifest: { watchProvider: actions } },
        ],
        ownerOf,
        run,
      ),
    ).toEqual([]);
  });
});
