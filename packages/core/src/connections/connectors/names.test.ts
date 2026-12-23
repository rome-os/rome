import { afterEach, expect, it } from "@rstest/core";
import { createTestDb } from "../../test/db.js";
import { ConnectorNames } from "./names.js";

let close = () => {};
afterEach(() => close());

it("one account keeps its prefix whichever of its service's kinds connects it", () => {
  const test = createTestDb();
  close = test.close;
  const names = new ConnectorNames(test.db);
  const claim = (id: string, service: string, accountId: string) =>
    test.db.transaction((tx) =>
      names.claim(tx, id, { platform: "github", accountId, service, account: "octocat" }),
    );
  claim("one", "GitHub (by repository)", "7");
  expect(names.all().get("one")).toBe("github");
  claim("two", "GitHub", "7");
  expect([...names.all()]).toEqual([["two", "github"]]);
  claim("three", "GitHub", "8");
  expect(names.all().get("three")).toBe("github-octocat");
});
