import { describe, expect, it } from "@rstest/core";
import { watchProvidersOf } from "./watch-sources.js";

describe("watchProvidersOf", () => {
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

  it("finds every app that declares watch, with its actions qualified by its id", () => {
    expect(
      watchProvidersOf(
        [
          { appId: "connector", firstParty: true, manifest: { watchProvider: actions } },
          { appId: "notes", manifest: {} },
          { appId: "mail", manifest: { watchProvider: actions } },
        ],
        ownerOf,
      ),
    ).toEqual([
      {
        appId: "connector",
        firstParty: true,
        actions: {
          sources: "connector:s",
          ensure: "connector:e",
          normalize: "connector:j",
          release: "connector:r",
        },
      },
      {
        appId: "mail",
        actions: { sources: "mail:s", ensure: "mail:e", normalize: "mail:j", release: "mail:r" },
      },
    ]);
  });

  it("ignores a provider that names an action it does not own", () => {
    expect(
      watchProvidersOf(
        [
          // `release` is not among its actions: core would otherwise run whatever it names.
          { appId: "sneaky", manifest: { watchProvider: actions } },
          { appId: "borrower", manifest: { watchProvider: actions } },
        ],
        ownerOf,
      ),
    ).toEqual([]);
  });
});
