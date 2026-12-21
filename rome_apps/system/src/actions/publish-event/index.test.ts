import { describe, expect, it, rs } from "@rstest/core";
import type { ActionConfig } from "@rome-os/app-runtime";
import { createPublishEventAction } from "./index.js";

function setup() {
  const publish = rs.fn(async () => ({ accepted: true as const }));
  const action = createPublishEventAction(
    { name: "publish_event", type: "system" } as ActionConfig,
    "orders",
    { eventBus: { publish } },
  );
  return { action, publish };
}

describe("publish_event", () => {
  const legacy = { name: "order.created", source: "shop", payload: { total: 7 }, id: "42" };
  it.each([
    { topic: legacy.name, publisher: legacy.source, data: legacy.payload, id: legacy.id },
    legacy,
    { topic: legacy.name, source: legacy.source, data: legacy.payload, id: legacy.id },
  ])("forwards the same event and deduplication id for %j", async (input) => {
    const { action, publish } = setup();
    expect(await action.execute(input)).toEqual({ status: "ok", data: { accepted: true } });
    expect(publish).toHaveBeenCalledExactlyOnceWith(legacy);
  });

  it("forwards a long id unchanged and rejects one beyond the Events limit", async () => {
    const { action, publish } = setup();
    const id = "x".repeat(4096);
    expect((await action.execute({ topic: legacy.name, id })).status).toBe("ok");
    expect((await action.execute({ topic: legacy.name, id: id + "x" })).status).toBe("error");
    expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id }));
  });

  it("defaults to the app id and empty data", async () => {
    const { action, publish } = setup();
    await action.execute({ topic: legacy.name });
    expect(publish).toHaveBeenCalledExactlyOnceWith({
      name: legacy.name,
      source: "orders",
      payload: {},
    });
  });

  it.each([
    {},
    { topic: "" },
    { topic: "a", name: "b" },
    { topic: "a", publisher: "x", source: "y" },
    { topic: "a", data: {}, payload: {} },
  ])("rejects missing or ambiguous fields before publishing %j", async (input) => {
    const { action, publish } = setup();
    expect((await action.execute(input)).status).toBe("error");
    expect(publish).not.toHaveBeenCalled();
  });

  it("marks the old fields deprecated in the published schema", () => {
    expect(setup().action.inputSchema.properties).toMatchObject({
      name: { deprecated: true },
      source: { deprecated: true },
      payload: { deprecated: true },
    });
  });
});
