import { createRequire } from "node:module";
import { describe, expect, it } from "@rstest/core";

interface Signature {
  hardenedRuntime: boolean;
  entitlements: Record<string, unknown>;
}

const { admissionProblems } = createRequire(__filename)("../../scripts/check-hardening.mjs") as {
  admissionProblems(input: {
    fuses: Record<string, number>;
    info: Record<string, unknown>;
    signature: Signature | null;
    architectures: string[];
    unpackedScripts: string[];
  }): string[];
};

const ON = 49;
const OFF = 48;
const hardened = { 0: OFF, 1: OFF, 2: OFF, 3: OFF, 4: ON, 5: ON, 6: OFF, 7: ON };
const admissible = {
  fuses: hardened,
  info: { RomeCallerAdmission: "1" },
  signature: { hardenedRuntime: true, entitlements: {} } as Signature | null,
  architectures: ["arm64"],
  unpackedScripts: [] as string[],
};

describe("admissionProblems", () => {
  it("admits a build with the fuses set, the marker, the hardened runtime and library validation", () => {
    expect(admissionProblems(admissible)).toEqual([]);
  });

  it("refuses a marked build whose fuses were left at Electron's defaults", () => {
    const defaults = { ...hardened, 0: ON, 2: ON, 3: ON, 4: OFF, 5: OFF };
    expect(admissionProblems({ ...admissible, fuses: defaults })).toHaveLength(5);
  });

  it("refuses a build that disables library validation", () => {
    const signature = {
      hardenedRuntime: true,
      entitlements: { "com.apple.security.cs.disable-library-validation": true },
    };
    expect(admissionProblems({ ...admissible, signature })).toEqual([
      "library validation is disabled",
    ]);
  });

  it("refuses a signed build without the hardened runtime", () => {
    const signature = { hardenedRuntime: false, entitlements: {} };
    expect(admissionProblems({ ...admissible, signature })).toEqual([
      "the hardened runtime is off",
    ]);
  });

  it("checks an unsigned pack's fuses and marker only", () => {
    expect(admissionProblems({ ...admissible, signature: null })).toEqual([]);
  });

  it("refuses a universal build, whose other slice goes unchecked", () => {
    expect(admissionProblems({ ...admissible, architectures: ["x86_64", "arm64"] })).toEqual([
      "checked one architecture of x86_64, arm64",
    ]);
  });

  it("refuses JavaScript left outside app.asar", () => {
    expect(
      admissionProblems({ ...admissible, unpackedScripts: ["node_modules/koffi/index.js"] }),
    ).toEqual(["node_modules/koffi/index.js runs from outside app.asar"]);
  });

  it("refuses a build without the marker", () => {
    expect(admissionProblems({ ...admissible, info: {} })).toEqual([
      "Info.plist lacks RomeCallerAdmission",
    ]);
  });
});
