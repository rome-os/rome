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
    const { calls, run } = recorder({ status: "ok", data: { keep: false, reason: "spam" } });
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
    await expect(provider!.sources()).rejects.toThrow("connector:s returned denied");
  });

  it("refuses an app's answer without the shape the port promises", async () => {
    const normalize = (data: unknown) => {
      const [provider] = appWatchProviders(
        [{ appId: "connector", manifest: { watchProvider: actions } }],
        ownerOf,
        recorder({ status: "ok", data }).run,
      );
      return provider!.normalize({
        source: "github",
        eventName: "provider:event:github.pull_request",
        payload: {},
        account: "me",
        kinds: ["pr"],
      });
    };
    await expect(normalize({ keep: true, event: { id: "e1" } })).rejects.toThrow(
      "connector:j answered no event with an id and a kind",
    );
    await expect(normalize(undefined)).rejects.toThrow("connector:j answered no event");
    await expect(normalize({ keep: false })).resolves.toEqual({ keep: false, reason: "dropped" });
    await expect(normalize({ keep: true, event: { id: 123, kind: "issue" } })).resolves.toEqual({
      keep: true,
      event: { id: "123", kind: "issue" },
    });
    await expect(
      normalize({ keep: true, event: { id: "e1", kind: "pr", actor: "al" } }),
    ).resolves.toEqual({ keep: true, event: { id: "e1", kind: "pr", actor: "al" } });

    const [provider] = appWatchProviders(
      [{ appId: "connector", manifest: { watchProvider: actions } }],
      ownerOf,
      recorder({ status: "ok", data: ["github"] }).run,
    );
    await expect(provider!.sources()).rejects.toThrow("connector:s answered no object");
    const sources = (data: unknown) =>
      appWatchProviders(
        [{ appId: "connector", manifest: { watchProvider: actions } }],
        ownerOf,
        recorder({ status: "ok", data }).run,
      )[0]!.sources();
    await expect(sources({ watch: [null] })).rejects.toThrow("a watch section without");
    await expect(sources({ services: [{ label: "x" }] })).rejects.toThrow("a service without");
    await expect(sources(undefined)).resolves.toEqual({ services: [], watch: [] });
    await expect(
      sources({ watch: [{ service: "github", label: "GitHub", kinds: [], options: null }] }),
    ).rejects.toThrow("a watch section without");
  });

  it("drops an event whose read waits for approval, rather than asking again", async () => {
    const [provider] = appWatchProviders(
      [{ appId: "connector", manifest: { watchProvider: actions } }],
      ownerOf,
      recorder({ status: "pending_approval" }).run,
    );
    await expect(
      provider!.normalize({
        source: "github",
        eventName: "provider:event:github.pull_request",
        payload: {},
        account: "me",
        kinds: ["pr"],
      }),
    ).resolves.toEqual({ keep: false, reason: "connector:j waits for approval" });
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
