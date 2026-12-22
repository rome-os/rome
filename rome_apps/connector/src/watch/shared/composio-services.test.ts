import { describe, expect, it } from "@rstest/core";
import { composioServices } from "./composio-services.js";

describe("composioServices", () => {
  it("lists the Composio services from the catalog, without the ones Rome manages", () => {
    const services = composioServices([
      { toolkit: "googlecalendar", status: "ACTIVE" },
      { toolkit: "notion", status: "EXPIRED" },
    ]);
    const ids = services.map((s) => s.service);
    expect(ids).toContain("googlecalendar");
    expect(ids).not.toContain("github");
    expect(ids).not.toContain("slack");
    expect(ids).not.toContain("gmail");
    const byId = new Map(services.map((s) => [s.service, s]));
    expect(byId.get("googlecalendar")).toMatchObject({ state: "working", connect: null });
    expect(byId.get("notion")?.state).toBe("broken");
    expect(byId.get("linear")).toMatchObject({
      state: null,
      connect: {
        kind: "composio",
        path: "/api/apps/connector/connectors",
        body: { provider: "linear" },
      },
    });
  });
});
