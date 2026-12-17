#!/usr/bin/env tsx
/**
 * Make sure a package that keeps state in module scope resolves to one installed copy.
 *
 * Two installed versions of such a package are two copies of its state, and
 * the code that reads one copy never sees what the other wrote. Typecheck,
 * lint and the tests stay green, so the lockfile is the only place it shows.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Each package that must resolve to one version, and what breaks when it does not. */
export const SINGLE_COPY: Record<string, string> = {
  "@radix-ui/react-dismissable-layer":
    "It keeps the open-layer registry and the saved `document.body.style.pointerEvents` in module scope. " +
    "With two copies, a dialog opened from a menu restores the body style the other copy saved (`none`), " +
    "and the whole page stops taking clicks. Each Radix floating package (dialog, dropdown-menu, popover, " +
    "select, tooltip, context-menu, hover-card) pins it exactly: bump them together, in `packages/ui` and " +
    "`packages/web`, to versions whose pins agree. If the versions match and only the peer set in " +
    "parentheses differs, align those peers (`react-dom`, `@types/react`) across the packages instead.",
};

/** The invariant could not be evaluated. Never reported as a pass. */
export class LintEnvironmentError extends Error {}

export type LintResult = { findings: string[] };

/**
 * Every installed copy of `name` that the lockfile text resolves.
 *
 * pnpm installs one copy per snapshot key, and the key carries the peer set as
 * well as the version: `1.1.11(react@19.2.6)` and
 * `1.1.11(@types/react@19.2.15)(react@19.2.6)` are two copies. So each distinct
 * key under `snapshots:` counts, not each version.
 */
export function resolvedVersions(lockfile: string, name: string): string[] {
  const copies = new Set<string>();
  const prefix = `${name}@`;
  let inSnapshots = false;
  for (const line of lockfile.split("\n")) {
    if (line.trim() === "") continue;
    if (!line.startsWith(" ")) {
      inSnapshots = line.trimEnd() === "snapshots:";
      continue;
    }
    // Snapshot keys sit at two spaces, quoted or not:
    //   '@radix-ui/react-dismissable-layer@1.1.11(react@19.2.6)':
    if (!inSnapshots || !line.startsWith("  ") || line.startsWith("   ")) continue;
    const key = line.trim().replace(/^'/, "").replace(/'?:$/, "");
    if (key.startsWith(prefix)) copies.add(key.slice(prefix.length));
  }
  return [...copies].sort();
}

/** Reports each listed package that resolves to more than one installed copy. */
export function lintSingleCopy(
  lockfile: string,
  packages: Record<string, string> = SINGLE_COPY,
): LintResult {
  const findings: string[] = [];
  for (const [name, why] of Object.entries(packages)) {
    const versions = resolvedVersions(lockfile, name);
    if (versions.length > 1) {
      findings.push(`${name} resolves to ${versions.join(", ")}. ${why}`);
    }
  }
  return { findings };
}

/** Prints the verdict. 0 clean, 1 findings, 2 the check could not run. */
export function runCli(root: string = process.cwd()): number {
  let result: LintResult;
  try {
    let lockfile: string;
    try {
      lockfile = readFileSync(path.join(root, "pnpm-lock.yaml"), "utf8");
    } catch (error) {
      throw new LintEnvironmentError(`cannot read pnpm-lock.yaml: ${(error as Error).message}`);
    }
    // A package missing from the lockfile would read as one copy.
    for (const name of Object.keys(SINGLE_COPY)) {
      if (resolvedVersions(lockfile, name).length === 0) {
        throw new LintEnvironmentError(
          `${name} is not in pnpm-lock.yaml; drop it from SINGLE_COPY or fix the parse`,
        );
      }
    }
    result = lintSingleCopy(lockfile);
  } catch (error) {
    if (error instanceof LintEnvironmentError) {
      console.error(`single-copy: ${error.message}`);
    } else {
      console.error("single-copy: unexpected failure");
      console.error(error);
    }
    return 2;
  }

  if (result.findings.length > 0) {
    for (const finding of result.findings) console.error(`  - ${finding}`);
    console.error(`single-copy: ${result.findings.length} problem(s) found`);
    return 1;
  }

  console.log("single-copy: each listed package resolves to one installed copy");
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(runCli());
}
