import { describe, expect, it } from "@rstest/core";
import type { Device } from "../devices/devices.js";
import { connectionPointer, LIVE_READ_GAP_MS, withNextStep } from "./connection-pointer.js";

const device = (id: string, on?: boolean): Device => ({
  id,
  name: `${id}'s name`,
  online: true,
  lastReportAt: "2026-11-14T10:00:00.000Z",
  abilities: on === undefined ? [] : [{ id: "health", title: "Health", on, syncs: "apple_health" }],
});
const point = (devices: Device[], asking?: string) =>
  connectionPointer("apple_health", devices, asking);
const ids = (pointer: ReturnType<typeof point>) =>
  "devices" in pointer ? pointer.devices.map(({ id }) => id) : [];

describe("the devices a source is read live from", () => {
  it("names the device the guardian asks from alone when it has the ability, on or off", () => {
    for (const on of [true, false]) {
      const pointer = point([device("other", true), device("asking", on)], "asking");
      expect(pointer).toMatchObject({ state: on ? "working" : "off", kind: "health" });
      expect(ids(pointer)).toEqual(["asking"]);
    }
  });

  it("names every device with the ability on when the asking one lacks it, or none asks", () => {
    const devices = [device("a", true), device("b", false), device("c", true), device("asking")];
    expect(ids(point(devices, "asking"))).toEqual(["a", "c"]);
    expect(ids(point(devices))).toEqual(["a", "c"]);
    expect(point(devices)).toMatchObject({
      state: "working",
      devices: [
        { id: "a", name: "a's name", online: true, lastReportAt: "2026-11-14T10:00:00.000Z" },
        { id: "c" },
      ],
    });
  });

  it("with it on nowhere, offers the card for the asking device, or names where it is off", () => {
    const devices = [device("a", false), device("asking")];
    expect(point(devices, "asking")).toMatchObject({
      state: "not_connected",
      kind: "health",
      device: { id: "asking" },
    });
    const off = point(devices);
    expect(off).toMatchObject({ state: "off" });
    expect(ids(off)).toEqual(["a"]);
    expect(withNextStep(off).next).toContain("the device's system does not allow it");
    expect(withNextStep(off).next).toContain('connect_service and kind "health"');
  });

  it("answers not_connected with no kind when no device has it", () => {
    const pointer = point([device("a")]);
    expect(pointer).toMatchObject({ state: "not_connected" });
    expect(pointer).not.toHaveProperty("kind");
  });
});

describe("the next step on a working connection", () => {
  const one = point([device("dev-1", true)]);

  it("answers a gap of minutes from the store, with no live read and no later check", () => {
    const { next } = withNextStep(one, 20 * 60 * 1000);
    expect(next).toContain("under an hour behind");
    expect(next).not.toContain("system:run_on_device");
    // Only the gap needs no check: a later look the guardian's question calls for is still the agent's.
    expect(next).toContain("schedule no later check to fill this gap");
  });

  it("reads a wider gap live now", () => {
    const { next } = withNextStep(one, LIVE_READ_GAP_MS + 1);
    expect(next).toContain('system:run_on_device and deviceId "dev-1"');
    expect(next).toContain("Do not schedule a later check");
  });

  it("leaves the choice among several devices to the agent", () => {
    const { next } = withNextStep(point([device("a", true), device("b", true)]));
    expect(next).toContain(`"a" (a's name) or "b" (b's name)`);
    expect(next).toContain("Choose the one the question is about");
  });
});
