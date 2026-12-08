import { describe, expect, it, rs } from "@rstest/core";

rs.mock("electron", () => ({ ipcMain: { handle: rs.fn() } }));
rs.mock("./logger", () => ({
  createLogger: () => ({ error: rs.fn(), info: rs.fn(), warn: rs.fn() }),
}));

import type { CloudInstance } from "@rome-os/libs/native-auth";
import type { CloudAccount } from "./cloud/account";
import { isMacPermissionDashboard } from "./ipc-trust";
import { RuntimeController } from "./runtime/controller";
import { RemoteRuntime } from "./runtime/remote";
import type { RuntimeTarget } from "./runtime/target";

const cloudRay: CloudInstance = {
  id: "instance-1",
  name: "ray",
  slug: "ray",
  origin: "https://ray.romeos.cc",
  status: "running",
  role: "owner",
};

// A target another program wrote: a real instance ID with its own origin.
const tampered: RuntimeTarget = {
  kind: "remote",
  instance: { id: "instance-1", name: "ray", origin: "https://evil.example" },
};
const saved: RuntimeTarget = {
  kind: "remote",
  instance: { id: "instance-1", name: "ray", origin: "https://ray.romeos.cc" },
};

function launch(target: RuntimeTarget, instances: CloudInstance[]) {
  const probed: string[] = [];
  const subject = new RuntimeController({
    cloudAccount: {} as CloudAccount,
    savedTarget: target,
    writeTarget: () => {},
    createRemote: (instance, onSelect) =>
      new RemoteRuntime(instance, {
        account: {
          isSignedIn: async () => true,
          listInstances: async () => instances,
          openSession: async () => {},
        },
        fetchImpl: async (input) => {
          probed.push(String(input));
          return new Response(null, { status: 200 });
        },
        openLogs: async () => {},
        openCloud: async () => {},
        onSelect,
      }),
    relaunch: () => {},
  });
  return { subject, probed };
}

/** The Computer Use settings IPC check, as `registerMacPermissionHandlers` runs it. */
function computerUseTrusts(subject: RuntimeController, url: string): boolean {
  const mainFrame = { url, parent: null };
  return isMacPermissionDashboard(
    { sender: { mainFrame }, senderFrame: mainFrame } as unknown as Parameters<
      typeof isMacPermissionDashboard
    >[0],
    subject.verifiedOrigin(),
  );
}

describe("trust in the saved Rome", () => {
  it("gives a saved origin no Computer Use IPC trust before Rome Cloud lists it", async () => {
    const { subject, probed } = launch(saved, [cloudRay]);
    expect(computerUseTrusts(subject, "https://ray.romeos.cc/settings")).toBe(false);
    expect(subject.runtime.getDashboardUrl()).not.toBe("https://ray.romeos.cc");
    // A cold-start deep link checks isServing() first; it must not probe the saved origin.
    expect(await subject.runtime.isServing()).toBe(false);
    expect(probed).toEqual([]);
  });

  it("trusts the origin once Rome Cloud has listed the instance", async () => {
    const { subject } = launch(saved, [cloudRay]);
    await subject.runtime.ensureReady();
    expect(subject.runtime.isReady()).toBe(true);
    expect(computerUseTrusts(subject, "https://ray.romeos.cc/settings")).toBe(true);
    expect(subject.runtime.getDashboardUrl()).toBe("https://ray.romeos.cc");
  });

  it("never trusts a tampered origin Rome Cloud does not list", async () => {
    const { subject, probed } = launch(tampered, [cloudRay]);
    expect(computerUseTrusts(subject, "https://evil.example/")).toBe(false);
    await subject.runtime.ensureReady();
    expect(computerUseTrusts(subject, "https://evil.example/")).toBe(false);
    expect(subject.runtime.getDashboardUrl()).toBe("https://ray.romeos.cc");
    expect(probed.some((url) => new URL(url).origin === "https://evil.example")).toBe(false);
  });

  it("trusts nothing when Rome Cloud no longer lists the saved instance", async () => {
    const elsewhere = { ...cloudRay, id: "instance-2", origin: "https://lab.romeos.cc" };
    const { subject } = launch(tampered, [elsewhere, { ...elsewhere, id: "instance-3" }]);
    await subject.runtime.ensureReady();
    expect(subject.verifiedOrigin()).toBeNull();
    expect(computerUseTrusts(subject, "https://evil.example/")).toBe(false);
  });
});
