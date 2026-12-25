import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import type { Device } from "../devices/devices.js";
import { connectServiceTools, deviceConnect } from "./connect-service-tool.js";

const health = (id: string, on = false): Device => ({
  id,
  name: `${id}'s name`,
  abilities: [{ id: "apple_health", title: "Apple Health", on }],
});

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
      describedKinds: [{ kind: "apple_health", label: "Apple Health" }],
      devices: async () => [health("dev-1")],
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
        describedKinds: [
          {
            kind: "device",
            label: "Device",
            summary: "Your Rome reads this phone's battery and network.",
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
      expect(tool!.description).toContain("never adds, pairs or wakes a device");
      expect(tool!.description).toContain(
        "when a device is offline, or a call says that it is, show no card",
      );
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
    let on = false;
    const [tool] = connectServiceTools({
      widgets: "card",
      hasSpeaker: true,
      devices: async () => [health("dev-1", on), health("dev-2", on)],
    });
    const off = await tool!.handler({ kind: "apple_health" });
    expect(JSON.parse(off.content[0]!.text)).toMatchObject({ pendingInteraction: true });
    on = true;
    const working = await tool!.handler({ kind: "apple_health" });
    expect(working.content[0]!.text).toBe(
      "Apple Health is already connected on dev-1's name, dev-2's name. Go ahead; no card shown.",
    );
  });

  it("shows the asking device's card when another device has the kind on", async () => {
    const ask = async (askingDeviceId?: string) => {
      const [tool] = connectServiceTools({
        widgets: "card",
        hasSpeaker: true,
        devices: async () => [health("dev-asking"), health("dev-other", true)],
        askingDeviceId: () => askingDeviceId,
      });
      return (await tool!.handler({ kind: "apple_health" })).content[0]!.text;
    };
    expect(JSON.parse(await ask("dev-asking"))).toMatchObject({
      pendingInteraction: true,
      render: { props: { kind: "apple_health", device: true, deviceId: "dev-asking" } },
    });
    expect(await ask()).toContain("already connected on dev-other's name.");
    // A phone asks about what only a computer has.
    expect(await ask("dev-without-it")).toContain("already connected on dev-other's name.");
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
    expect(working.content[0]!.text).toContain(
      "GitHub is already connected. Go ahead; no card shown.",
    );
    // A broken one gets the card that connects it again.
    states.github_app = "broken";
    const broken = await tool!.handler({ kind: "github" });
    expect(JSON.parse(broken.content[0]!.text)).toMatchObject({ pendingInteraction: true });
  });

  it("hands a device kind's card to a session whose own tool connects the rest", async () => {
    let reads = 0;
    const devices = async () => {
      reads += 1;
      return [health("dev-1")];
    };
    const described = [{ kind: "apple_health", label: "Apple Health" }];
    const connect = deviceConnect(described, { devices }, true);
    expect(await connect("github")).toBeNull();
    // A name, which a connector toolkit may share, is the session's own tool's.
    expect(await connect("Apple Health")).toBeNull();
    // Connecting a toolkit waits for no device.
    expect(await connect("linear")).toBeNull();
    expect(reads).toBe(0);
    const shown = await connect("apple_health");
    expect(JSON.parse(shown!.content[0]!.text)).toMatchObject({
      render: { props: { kind: "apple_health", device: true } },
    });
  });
});
