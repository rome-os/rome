import { describe, expect, it } from "@rstest/core";
import { lintSingleCopy, resolvedVersions } from "./single-copy.js";

const NAME = "@radix-ui/react-dismissable-layer";

function lockfile(...versions: string[]): string {
  const packages = versions.map(
    (v) => `  '${NAME}@${v}':\n    resolution: {integrity: sha512-x}\n`,
  );
  const snapshots = versions.map(
    (v) => `  '${NAME}@${v}(react@19.2.6)':\n    dependencies:\n      react: 19.2.6\n`,
  );
  return [
    "lockfileVersion: '9.0'",
    "packages:",
    ...packages,
    "  '@radix-ui/react-dialog@1.1.15(react@19.2.6)':",
    "    dependencies:",
    // A version no key carries, so reading this line would show up as a copy.
    `      '${NAME}': 9.9.9(react@19.2.6)`,
    "snapshots:",
    ...snapshots,
  ].join("\n");
}

describe("lintSingleCopy", () => {
  it("passes when the package resolves to one version", () => {
    expect(lintSingleCopy(lockfile("1.1.11"), { [NAME]: "why" }).findings).toEqual([]);
  });

  it("reports both versions when two copies are installed", () => {
    const { findings } = lintSingleCopy(lockfile("1.1.11", "1.1.12"), { [NAME]: "why" });
    expect(findings).toEqual([
      `${NAME} resolves to 1.1.11(react@19.2.6), 1.1.12(react@19.2.6). why`,
    ]);
  });

  it("reads versions from keys only, not from a dependency line", () => {
    expect(resolvedVersions(lockfile("1.1.11"), NAME)).toEqual(["1.1.11(react@19.2.6)"]);
  });

  it("counts two peer sets of one version as two copies", () => {
    const peers = [
      "snapshots:",
      `  '${NAME}@1.1.11(react@19.2.6)':`,
      "    dependencies: {}",
      `  '${NAME}@1.1.11(@types/react@19.2.15)(react@19.2.6)':`,
      "    dependencies: {}",
    ].join("\n");
    expect(resolvedVersions(peers, NAME)).toHaveLength(2);
  });
});
