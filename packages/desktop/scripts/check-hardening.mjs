import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import fuses from "@electron/fuses";

const { FuseV1Options, getCurrentFuseWire } = fuses;
// The wire's bytes for each state. The package does not export FuseState.
const FuseState = { DISABLE: "0".charCodeAt(0), ENABLE: "1".charCodeAt(0) };

/** The fuse states a build carrying RomeCallerAdmission must have. */
export const REQUIRED_FUSES = {
  [FuseV1Options.RunAsNode]: false,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
};

/** Launched with these, Electron runs code from outside app.asar. */
const SCRIPT = /\.(?:c|m)?js$/;

/**
 * The reasons an app may not carry RomeCallerAdmission, or an empty list when
 * it may. Callers admit Rome by its signature and this marker, so the marker
 * must not outlive the settings it stands for. `signature` is null for an
 * unsigned pack, which no signature check can admit.
 */
export function admissionProblems({ fuses, info, signature, architectures, unpackedScripts }) {
  const problems = [];
  for (const [option, enabled] of Object.entries(REQUIRED_FUSES)) {
    const want = enabled ? FuseState.ENABLE : FuseState.DISABLE;
    if (fuses[option] !== want)
      problems.push(`fuse ${FuseV1Options[option]} is not ${enabled ? "on" : "off"}`);
  }
  if (info.RomeCallerAdmission !== "1") problems.push("Info.plist lacks RomeCallerAdmission");
  if (signature) {
    if (!signature.hardenedRuntime) problems.push("the hardened runtime is off");
    if (signature.entitlements["com.apple.security.cs.disable-library-validation"]) {
      problems.push("library validation is disabled");
    }
  }
  // The fuse wire and signature are read from one slice only.
  if (architectures.length !== 1) {
    problems.push(`checked one architecture of ${architectures.join(", ")}`);
  }
  for (const script of unpackedScripts) problems.push(`${script} runs from outside app.asar`);
  return problems;
}

function scriptsUnder(root, dir = root) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return scriptsUnder(root, path);
    return SCRIPT.test(entry.name) ? [relative(root, path)] : [];
  });
}

/**
 * The signature's hardened runtime flag and entitlements, or null when the
 * app carries no team signature. An unsigned arm64 pack is still ad hoc
 * linker-signed, and no caller admits Rome by an ad hoc signature.
 */
function readSignature(app) {
  // codesign prints the signature's details on stderr.
  const { status, stderr } = spawnSync("/usr/bin/codesign", ["--display", "--verbose=2", app], {
    encoding: "utf8",
  });
  if (status !== 0) {
    if (/not signed at all/.test(stderr)) return null;
    throw new Error(`codesign --display ${app}: ${stderr}`);
  }
  if (/^Signature=adhoc$/m.test(stderr)) return null;
  return {
    hardenedRuntime: /flags=0x[0-9a-f]+\([^)]*\bruntime\b/.test(stderr),
    entitlements: plistJson(["--display", "--entitlements", "-", "--xml", app]),
  };
}

function plistJson(args) {
  const xml = execFileSync("/usr/bin/codesign", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  return xml.trim()
    ? JSON.parse(
        execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], {
          input: xml,
          encoding: "utf8",
        }),
      )
    : {};
}

export async function afterSign(context) {
  if (context.electronPlatformName !== "darwin") return;
  const name = context.packager.appInfo.productFilename;
  const app = join(context.appOutDir, `${name}.app`);
  const info = JSON.parse(
    execFileSync(
      "/usr/bin/plutil",
      ["-convert", "json", "-o", "-", join(app, "Contents/Info.plist")],
      {
        encoding: "utf8",
      },
    ),
  );
  const problems = admissionProblems({
    fuses: await getCurrentFuseWire(app),
    info,
    signature: readSignature(app),
    architectures: execFileSync(
      "/usr/bin/lipo",
      ["-archs", join(app, "Contents/MacOS", info.CFBundleExecutable)],
      {
        encoding: "utf8",
      },
    )
      .trim()
      .split(/\s+/),
    unpackedScripts: scriptsUnder(join(app, "Contents/Resources/app.asar.unpacked")),
  });
  assert.deepEqual(problems, [], `${app} must not ship as admissible: ${problems.join("; ")}`);
}
