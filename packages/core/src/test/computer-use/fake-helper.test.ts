import { readFileSync } from "node:fs";
import { describe, expect, it } from "@rstest/core";
import {
  accessSnapshot,
  FRAME_LIMITS,
  failure,
  helperProof,
  reply,
  stopState,
  verifyHostProof,
} from "./fake-helper.js";

// SelfTest.wireFixtures checks the Swift helper against the same file.
const fixture = JSON.parse(
  readFileSync(
    new URL("../../../../rome-node-core/native/fixtures/wire-protocol.json", import.meta.url),
    "utf8",
  ),
);

function decode(frame: Buffer) {
  const json = frame.readUInt32BE(0);
  const binary = frame.readUInt32BE(4);
  expect(frame.byteLength).toBe(8 + json + binary);
  return JSON.parse(frame.subarray(8, 8 + json).toString());
}

describe("fake Computer Use helper against the Swift helper's protocol fixtures", () => {
  it("verifies the host proof and computes the helper proof", () => {
    const { secret, hostPid, helperPid, nonce, instance } = fixture.handshake;
    const key = Buffer.from(secret, "hex");
    expect(verifyHostProof(key, hostPid, nonce, fixture.handshake.hostProof)).toBe(true);
    expect(verifyHostProof(key, hostPid + 1, nonce, fixture.handshake.hostProof)).toBe(false);
    expect(helperProof(key, hostPid, helperPid, nonce, instance)).toBe(
      fixture.handshake.helperProof,
    );
  });

  it("frames replies and failures as the helper does", () => {
    for (const { id, result, message } of fixture.replies)
      expect(decode(reply(id, result))).toEqual(message);
    for (const { id, code, message } of fixture.failures)
      expect(decode(failure(id, code))).toEqual(message);
    expect(FRAME_LIMITS).toEqual(fixture.frameLimits);
  });

  it("reports stop and permission state in the helper's shapes", () => {
    expect(stopState(false)).toEqual(fixture.stop.idle);
    expect(stopState(true, true)).toEqual(fixture.stop.draining);
    expect(stopState(true)).toEqual(fixture.stop.drained);
    expect(accessSnapshot([], 1)).toEqual(fixture.access.authorized);
    expect(accessSnapshot(["screen_recording"], 1)).toEqual(fixture.access.missingScreenRecording);
  });
});
