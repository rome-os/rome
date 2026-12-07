import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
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

/**
 * The reasons a signed app may not carry RomeCallerAdmission, or an empty
 * list when it may. Callers admit Rome by its signature and this marker, so
 * the marker must not outlive the settings it stands for.
 */
export function admissionProblems({ fuses, info, entitlements }) {
  const problems = [];
  for (const [option, enabled] of Object.entries(REQUIRED_FUSES)) {
    const want = enabled ? FuseState.ENABLE : FuseState.DISABLE;
    if (fuses[option] !== want)
      problems.push(`fuse ${FuseV1Options[option]} is not ${enabled ? "on" : "off"}`);
  }
  if (info.RomeCallerAdmission !== "1") problems.push("Info.plist lacks RomeCallerAdmission");
  if (entitlements["com.apple.security.cs.disable-library-validation"]) {
    problems.push("library validation is disabled");
  }
  return problems;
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
  const app = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const problems = admissionProblems({
    fuses: await getCurrentFuseWire(app),
    info: JSON.parse(
      execFileSync(
        "/usr/bin/plutil",
        ["-convert", "json", "-o", "-", join(app, "Contents/Info.plist")],
        {
          encoding: "utf8",
        },
      ),
    ),
    entitlements: plistJson(["--display", "--entitlements", "-", "--xml", app]),
  });
  assert.deepEqual(problems, [], `${app} must not ship as admissible: ${problems.join("; ")}`);
}
