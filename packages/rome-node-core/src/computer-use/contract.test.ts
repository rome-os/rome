import { readFileSync } from "node:fs";
import { describe, expect, it } from "@rstest/core";
import {
  COMPUTER_USE_PROTOCOL,
  computerUseActions,
  isCapability,
  isLease,
  isLeaseEndReason,
  isRefusal,
  speaksProtocol,
  stopMarkOf,
} from "./contract.js";

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/core-host.json", import.meta.url), "utf8"),
) as {
  protocol: number;
  capability: unknown;
  calls: { action: string; args: Record<string, unknown>; result: Record<string, unknown> }[];
  refusals: {
    action: string;
    response: { ok: false; code: string; details: Record<string, unknown> };
  }[];
  upgradeRequired: { action: string; args: unknown }[];
};

describe("Core and host Computer Use contract", () => {
  it("names the protocol both sides speak", () => {
    expect(fixture.protocol).toBe(COMPUTER_USE_PROTOCOL);
  });

  it("accepts the fixture capability and refuses it without each required field", () => {
    expect(isCapability(fixture.capability)).toBe(true);
    const capability = fixture.capability as Record<string, unknown>;
    for (const field of ["id", "prefix", "title", "personal", "protocol", "state", "actions"]) {
      const { [field]: _removed, ...rest } = capability;
      expect(isCapability(rest)).toBe(false);
    }
    expect(capability.actions).toEqual([...computerUseActions]);
  });

  it("accepts every fixture call and refuses it without protocol or lease", () => {
    for (const { action, args, result } of fixture.calls) {
      expect(speaksProtocol(action, args)).toBe(true);
      expect(stopMarkOf(result)).toBeDefined();
      const { protocol: _protocol, ...unversioned } = args;
      expect(speaksProtocol(action, unversioned)).toBe(false);
      if (action === "computer.watch") continue;
      expect(isLease(args.lease)).toBe(true);
      const { lease: _lease, ...unleased } = args;
      expect(speaksProtocol(action, unleased)).toBe(false);
      for (const field of ["chat", "turn", "message", "mark"]) {
        const { [field]: _field, ...partial } = args.lease as Record<string, unknown>;
        expect(speaksProtocol(action, { ...args, lease: partial })).toBe(false);
      }
    }
  });

  it("carries the stop mark and a known reason on refusals", () => {
    for (const { response } of fixture.refusals) {
      expect(isRefusal(response.code) || response.code === "lease_ended").toBe(true);
      expect(stopMarkOf(response.details)).toBeDefined();
      if (response.code === "lease_ended")
        expect(isLeaseEndReason(response.details.reason)).toBe(true);
    }
  });

  it("does not speak the old consent protocol", () => {
    for (const { action, args } of fixture.upgradeRequired)
      expect(speaksProtocol(action, args)).toBe(false);
  });
});
