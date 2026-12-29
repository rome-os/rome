import { describe, expect, it } from "@rstest/core";
import { inDeviceOrder, withThisDevice } from "./devices-overview.js";
import type { NodeDevice, NodeThisDevice } from "./types.js";

const devices: NodeDevice[] = [
  { id: "tower", name: "Tower", status: "connected" },
  { id: "AB12", name: "RayBook", status: "not_connected" },
];
const self = (state: NodeThisDevice["state"], id = "ab12") =>
  ({ id, name: "RayBook", platform: "macos", state }) as NodeThisDevice;

describe("withThisDevice", () => {
  it("takes this computer's state from its app", () => {
    expect(withThisDevice(devices, self("connected"))[1]).toEqual({
      ...devices[1],
      status: "connected",
    });
    expect(withThisDevice(devices, self("disabled"))[1].status).toBe("not_connected");
    expect(withThisDevice(devices, null)).toEqual(devices);
  });

  it("adds this computer while it is not listed, and the order puts it first", () => {
    const thisDevice = self("connecting", "new");
    const listed = withThisDevice(devices, thisDevice);
    expect(listed[2]).toEqual({
      id: "new",
      name: "RayBook",
      platform: "macos",
      status: "not_connected",
    });
    expect(inDeviceOrder(listed, thisDevice, "en").map(({ id }) => id)).toEqual([
      "new",
      "tower",
      "AB12",
    ]);
  });
});
