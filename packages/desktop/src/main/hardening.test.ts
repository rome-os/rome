import { createRequire } from "node:module";
import { describe, expect, it } from "@rstest/core";

const { admissionProblems } = createRequire(__filename)("../../scripts/check-hardening.mjs") as {
  admissionProblems(input: {
    fuses: Record<string, number>;
    info: Record<string, unknown>;
    entitlements: Record<string, unknown>;
  }): string[];
};

const ON = 49;
const OFF = 48;
const hardened = { 0: OFF, 1: OFF, 2: OFF, 3: OFF, 4: ON, 5: ON, 6: OFF, 7: ON };
const marked = { RomeCallerAdmission: "1" };

describe("admissionProblems", () => {
  it("admits a build with the fuses set, the marker and library validation on", () => {
    expect(admissionProblems({ fuses: hardened, info: marked, entitlements: {} })).toEqual([]);
  });

  it("refuses a marked build whose fuses were left at Electron's defaults", () => {
    const defaults = { ...hardened, 0: ON, 2: ON, 3: ON, 4: OFF, 5: OFF };
    expect(admissionProblems({ fuses: defaults, info: marked, entitlements: {} })).toHaveLength(5);
  });

  it("refuses a build that disables library validation", () => {
    expect(
      admissionProblems({
        fuses: hardened,
        info: marked,
        entitlements: { "com.apple.security.cs.disable-library-validation": true },
      }),
    ).toEqual(["library validation is disabled"]);
  });

  it("refuses a build without the marker", () => {
    expect(admissionProblems({ fuses: hardened, info: {}, entitlements: {} })).toEqual([
      "Info.plist lacks RomeCallerAdmission",
    ]);
  });
});
