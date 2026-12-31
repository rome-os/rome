import { expect, it } from "@rstest/core";
import { githubShellUse } from "./shell-copies.js";

const account = (id: string, connectionKind: string, state: "working" | null = "working") => ({
  id,
  connectionKind,
  account: { id, name: id, handle: id },
  state: () => state,
});

it("tells how to use each account of both GitHub kinds, by its connection", () => {
  const use = githubShellUse([
    account("page", "notion"),
    account("half-done", "github", null),
    account("ann", "github"),
    account("bob", "github_app"),
  ]);
  expect([...use.keys()]).toEqual(["ann", "bob"]);
  expect(use.get("ann")).toContain("by default");
  expect(use.get("bob")).toContain("GH_TOKEN");
});
