import { describe, expect, it } from "@rstest/core";
import { conciergeConnectorsQuery } from "./use-concierge-connectors";

describe("the connector list query", () => {
  it("stays fresh for a minute and is not read again when the tab comes back", () => {
    expect(conciergeConnectorsQuery.staleTime).toBe(60_000);
    expect(conciergeConnectorsQuery.refetchOnWindowFocus).toBe(false);
  });
});
