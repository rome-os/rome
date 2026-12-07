import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "@rstest/core";
import { build } from "esbuild";

it("loads the Node host from an Electron CJS bundle, where only the app's own template exists", async () => {
  const packageDir = join(__dirname, "..", "..");
  const result = await build({
    stdin: {
      contents: `
        export { connectHost, packagedHelperPath, stagedHelperPath } from "@rome-os/node-core/host";
      `,
      resolveDir: packageDir,
    },
    bundle: true,
    platform: "node",
    target: "node20",
    format: "cjs",
    minify: true,
    write: false,
    logOverride: { "empty-import-meta": "silent" },
  });
  const dir = mkdtempSync(join(tmpdir(), "rome-desktop-cjs-"));
  try {
    const bundle = join(dir, "bundle.cjs");
    writeFileSync(bundle, result.outputFiles[0].text);
    const { connectHost, packagedHelperPath, stagedHelperPath } = createRequire(__filename)(
      bundle,
    ) as {
      connectHost: unknown;
      packagedHelperPath(): string | undefined;
      stagedHelperPath(home: string): string;
    };
    expect(typeof connectHost).toBe("function");
    // The app stages from its own Resources, never from a node_modules copy.
    expect(packagedHelperPath()).toBeUndefined();
    expect(stagedHelperPath("/Users/a")).toBe("/Users/a/.rome-computer-use/Rome Computer Use.app");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("checks read and execute permissions for every account throughout the helper template", () => {
  const { checkTemplatePermissions } = createRequire(__filename)(
    "../../scripts/check-computer-use.mjs",
  ) as {
    checkTemplatePermissions(path: string): void;
  };
  const root = mkdtempSync(join(tmpdir(), "rome-cu-permissions-"));
  try {
    const contents = join(root, "Contents");
    const macOS = join(contents, "MacOS");
    const resources = join(contents, "Resources");
    const executable = join(macOS, "RomeComputerUse");
    const plist = join(contents, "Info.plist");
    const assets = join(resources, "Assets.car");
    mkdirSync(macOS, { recursive: true });
    mkdirSync(resources);
    for (const dir of [root, contents, macOS, resources]) chmodSync(dir, 0o755);
    writeFileSync(executable, "");
    chmodSync(executable, 0o755);
    writeFileSync(plist, "");
    writeFileSync(assets, "BOMStore");
    chmodSync(plist, 0o644);
    chmodSync(assets, 0o644);
    expect(() => checkTemplatePermissions(root)).not.toThrow();
    for (const [path, mode, required] of [
      [contents, 0o705, "rx"],
      [executable, 0o744, "rx"],
      [executable, 0o644, "rx"],
      [plist, 0o744, "rx"],
      [plist, 0o654, "rx"],
      [plist, 0o604, "r"],
      [assets, 0o600, "r"],
    ] as const) {
      chmodSync(path, mode);
      expect(() => checkTemplatePermissions(root)).toThrow(`requires a+${required}: ${path}`);
      chmodSync(path, path === plist || path === assets ? 0o644 : 0o755);
    }
    symlinkSync(plist, join(contents, "link"));
    expect(() => checkTemplatePermissions(root)).toThrow("Expected a regular file or directory");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
