import { describe, expect, it, rs } from "@rstest/core";
import { commandHelp } from "./help.js";
import { parseComputerUse, runComputerUse } from "./computer-use.js";

type Host = Parameters<typeof runComputerUse>[1]["host"];
const state = {
  switch: true,
  allowAnyCaller: true,
  permissions: { accessibility: true, screenRecording: false },
  lease: "idle",
  stopMark: "c3RvcC1tYXJrLTAwMDAwMQ",
};

function fakeHost({ ready = true, failOpen }: { ready?: boolean; failOpen?: object } = {}) {
  const calls: [string, unknown][] = [];
  const connection = {
    call: rs.fn(async (method: string, params: unknown) => {
      calls.push([method, params]);
      if (method === "open_permission_guide")
        return { opened: true, missing: ["screen_recording"] };
      if (method === "set_switch" && (params as { on: boolean }).on === false)
        return { switch: false };
      return state;
    }),
    close: rs.fn(),
  };
  const open = rs.fn(async (_options: unknown) => {
    if (failOpen) throw Object.assign(new Error("failed"), failOpen);
    return connection;
  });
  const ensure = rs.fn(async () => ready);
  const host = {
    createHelperSetup: rs.fn(() => ({ ensure, available: () => true })),
    packagedHelperPath: () => "/node_modules/@rome-os/node-core-darwin-arm64/dist/native/x.app",
    HelperConnection: { open },
  } as unknown as Host;
  return { host, calls, open, ensure, connection };
}

async function run(args: string[], host: Host, locale?: string) {
  let out = "";
  await runComputerUse(parseComputerUse(["computer-use", ...args], locale), {
    host,
    version: "1.2.3",
    signal: new AbortController().signal,
    out: (text) => {
      out += text;
    },
  });
  return out;
}

describe.skipIf(process.platform !== "darwin")("rome-node computer-use on macOS", () => {
  it("sets up: stages the helper, turns the switch on and opens the guide", async () => {
    const fake = fakeHost();
    const out = await run(["setup"], fake.host, "ja-JP");
    expect(fake.ensure).toHaveBeenCalledWith({ force: true });
    expect(fake.open).toHaveBeenCalledWith(
      expect.objectContaining({
        caller: { kind: "cli", version: "1.2.3" },
        locale: "ja-JP",
        allowUnadmitted: false,
      }),
    );
    expect(fake.calls).toEqual([
      ["set_switch", { on: true }],
      ["open_permission_guide", undefined],
    ]);
    expect(out).toContain("System Settings");
    expect(out).toContain("Screen Recording: missing");
    expect(fake.connection.close).toHaveBeenCalled();
  });

  it("turns Allow any caller and the switch on and off through the helper", async () => {
    for (const [args, call, unadmitted] of [
      [["allow-any-caller", "on"], ["allow_any_caller", { on: true }], true],
      [["allow-any-caller", "off"], ["allow_any_caller", { on: false }], true],
      [["on"], ["set_switch", { on: true }], false],
      [["off"], ["set_switch", { on: false }], true],
    ] as const) {
      const fake = fakeHost();
      await run([...args], fake.host);
      expect(fake.calls).toEqual([call]);
      expect(fake.open.mock.calls[0][0]).toMatchObject({ allowUnadmitted: unadmitted });
      expect(fake.ensure).not.toHaveBeenCalled();
    }
  });

  it.each([
    [{ code: "not_admitted" }, "allow-any-caller on"],
    [{ code: "rate_limited", details: { retryAfterMs: 540_000 } }, "9 minutes"],
    [{ code: "helper_unavailable" }, "computer-use setup"],
    [{ code: "unsafe_socket" }, "not private"],
    [{ code: "upgrade_required", details: { update: "caller" } }, "Update Rome Node"],
    [{ code: "upgrade_required", details: { update: "helper" } }, "Update the Rome app"],
  ])("explains %o", async (failOpen, message) => {
    await expect(run(["on"], fakeHost({ failOpen }).host)).rejects.toThrow(message);
  });

  it("reports a helper it could not stage", async () => {
    await expect(run(["setup"], fakeHost({ ready: false }).host)).rejects.toThrow(
      "Rome Computer Use.app is missing",
    );
  });
});

it("parses only the documented commands", () => {
  expect(parseComputerUse(["computer-use", "allow-any-caller", "on"])).toEqual({
    command: "allow-any-caller",
    on: true,
  });
  for (const args of [
    [],
    ["setup", "x"],
    ["allow-any-caller"],
    ["allow-any-caller", "yes"],
    ["status"],
  ])
    expect(() => parseComputerUse(["computer-use", ...args])).toThrow("--help");
  expect(() => parseComputerUse(["computer-use", "on"], "en")).toThrow("--locale");
  expect(commandHelp(["computer-use", "setup"], false)).toContain("allow-any-caller on|off");
});
