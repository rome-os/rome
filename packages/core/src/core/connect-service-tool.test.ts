import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { deviceKinds, deviceKindState } from "../connections/connect-card.js";
import { createLiveRoutes } from "../connections/device/live-route.js";
import { DeviceConnectionsRepository } from "../connections/device/repository.js";
import { createTestDb } from "../test/db.js";
import { connectServiceTools, deviceConnect } from "./connect-service-tool.js";

describe("connect_service", () => {
  // Where Rome Cloud is set up, as on a provisioned instance.
  beforeEach(() => {
    rs.stubEnv("PANTHEON_BASE_ORIGIN", "https://cloud.example");
  });
  afterEach(() => {
    rs.unstubAllEnvs();
  });

  const call = async (widgets: "card" | "plain_text", args: unknown, hasSpeaker = true) => {
    const [tool] = connectServiceTools({ widgets, hasSpeaker });
    return { tool, result: await tool!.handler(args as Record<string, unknown>) };
  };

  it("ends the turn on the connect card where cards show", async () => {
    const { tool, result } = await call("card", { kind: "github" });
    expect(tool?.endsTurn).toBe(true);
    // A model thread started before the rename may still call it so, the
    // Concierge's `connect_card` included.
    expect(tool?.formerNames).toEqual(["connect_account", "connect_card"]);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      pendingInteraction: true,
      render: { componentId: "connect-card", props: { kind: "github_app" }, builtin: true },
    });
  });

  it("asks for Settings in a message, and goes on, where no card shows", async () => {
    const { tool, result } = await call("plain_text", { kind: "github" });
    expect(tool?.endsTurn).toBe(false);
    expect(result.content[0]!.text).toContain("Settings › Connections");
  });

  it("refuses a kind Rome does not connect itself", async () => {
    const { result } = await call("card", { kind: "notion" });
    expect(result.isError).toBe(true);
  });

  it("offers the device kinds devices reported, and shows their card", async () => {
    const [tool] = connectServiceTools({
      widgets: "card",
      hasSpeaker: true,
      devices: [{ kind: "apple_health", label: "Apple Health" }],
    });
    const kinds = (tool!.inputSchema as { properties: { kind: { description: string } } })
      .properties.kind.description;
    expect(kinds).toContain('"apple_health" is Apple Health');
    expect(kinds).toContain('"github" (GitHub)');
    const result = await tool!.handler({ kind: "apple_health" });
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      render: { props: { kind: "apple_health", label: "Apple Health", device: true } },
    });
  });

  it("says what each device kind is, and that no card brings a device online", async () => {
    {
      const [tool] = connectServiceTools({
        widgets: "card",
        hasSpeaker: true,
        devices: [
          {
            kind: "device",
            label: "Device",
            summary: "Your Rome reads this phone's battery and network.",
            state: "off",
            device: "iPhone",
          },
          { kind: "computer_use", label: "Studio Mac" },
        ],
      });
      const kind = (tool!.inputSchema as { properties: { kind: { description: string } } })
        .properties.kind.description;
      expect(kind).toContain(
        `"device" is Device (Your Rome reads this phone's battery and network)`,
      );
      expect(kind).toContain(`"computer_use" is Studio Mac`);
      // State and device names change during a session; its tools do not.
      expect(kind).not.toContain("off");
      expect(kind).not.toContain("iPhone");
      expect(tool!.description).toContain("never adds, pairs or wakes a device");
      expect(tool!.description).toContain("`target_unavailable`, show no card");
    }
  });

  it("keeps the plain kind description where no device reported a kind", async () => {
    const [tool] = connectServiceTools({ widgets: "card", hasSpeaker: true });
    const kind = (tool!.inputSchema as { properties: { kind: { description: string } } }).properties
      .kind.description;
    expect(kind).toContain("The kind of connection to connect:");
    expect(kind).not.toContain("Device kinds");
    expect(tool!.description).not.toContain("device kind");
  });

  it("answers that a device kind already works, read when called, with no card", async () => {
    let state: "working" | "off" = "off";
    const [tool] = connectServiceTools({
      widgets: "card",
      hasSpeaker: true,
      devices: [{ kind: "apple_health", label: "Apple Health" }],
      deviceState: () => ({ state, device: "iPhone" }),
    });
    // The description holds no state, so the session's tools stay the same.
    expect(tool!.description).not.toContain("working");
    const off = await tool!.handler({ kind: "apple_health" });
    expect(JSON.parse(off.content[0]!.text)).toMatchObject({ pendingInteraction: true });
    state = "working";
    const working = await tool!.handler({ kind: "apple_health" });
    expect(working.content[0]!.text).toBe(
      "Apple Health is already connected on iPhone. Go ahead; no card shown.",
    );
  });

  it("shows the asking device's card when another install reports the kind working", async () => {
    const testDb = createTestDb();
    try {
      const devices = new DeviceConnectionsRepository(testDb.db);
      const health = (id: string, live: boolean) =>
        devices.report(
          {
            version: 1,
            device: { id, name: id, platform: "ios" },
            connections: [
              {
                capability: "apple_health",
                title: "Apple Health",
                prefix: "health",
                personal: true,
                operations: [{ name: "health.stats", access: "read" }],
                permission: "unknown",
                live,
                feeds: "apple_health",
              },
            ],
          },
          Date.now(),
        );
      health("dev-asking", false);
      health("dev-other", true);
      const routes = createLiveRoutes(devices);
      const toolFor = (askingDeviceId?: string) =>
        connectServiceTools({
          widgets: "card",
          hasSpeaker: true,
          devices: deviceKinds(devices.list()),
          deviceState: (kind) =>
            deviceKindState(routes.forKind(kind, { askingDeviceId }), { askingDeviceId }),
        })[0]!;
      const asked = await toolFor("dev-asking").handler({ kind: "apple_health" });
      expect(JSON.parse(asked.content[0]!.text)).toMatchObject({
        pendingInteraction: true,
        render: { props: { kind: "apple_health", device: true, deviceId: "dev-asking" } },
      });
      // A turn no device started takes the working install, as before.
      const web = await toolFor(undefined).handler({ kind: "apple_health" });
      expect(web.content[0]!.text).toBe(
        "Apple Health is already connected on dev-other. Go ahead; no card shown.",
      );
    } finally {
      testDb.close();
    }
  });

  it("takes a kind by the name Settings shows, in any case", async () => {
    const { result } = await call("card", { kind: "GitHub" });
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      render: { props: { kind: "github_app" } },
    });
  });

  it("answers that a kind Rome connects itself already works, with no card", async () => {
    const states: Record<string, "working" | "broken" | null> = { github_app: "working" };
    const [tool] = connectServiceTools({
      widgets: "card",
      hasSpeaker: true,
      kindState: (kind) => states[kind] ?? null,
    });
    const working = await tool!.handler({ kind: "github" });
    expect(working.content[0]!.text).toBe("GitHub is already connected. Go ahead; no card shown.");
    // A broken one gets the card that connects it again.
    states.github_app = "broken";
    const broken = await tool!.handler({ kind: "github" });
    expect(JSON.parse(broken.content[0]!.text)).toMatchObject({ pendingInteraction: true });
  });

  it("hands a device kind's card to a session whose own tool connects the rest", async () => {
    const connect = deviceConnect(
      { devices: [{ kind: "apple_health", label: "Apple Health" }] },
      true,
    );
    expect(await connect("github")).toBeNull();
    // A name, which a connector toolkit may share, is the session's own tool's.
    expect(await connect("Apple Health")).toBeNull();
    const shown = await connect("apple_health");
    expect(JSON.parse(shown!.content[0]!.text)).toMatchObject({
      render: { props: { kind: "apple_health", device: true } },
    });
  });
});
