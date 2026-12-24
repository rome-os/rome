import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "@rstest/core";

const SCRIPT = resolve(fileURLToPath(import.meta.url), "../rome-github-shell.sh");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rome-github-shell-"));
  writeFileSync(join(dir, "token"), "gho_default\n");
  for (const command of ["gh", "git"]) {
    writeFileSync(join(dir, command), '#!/bin/sh\nprintf %s "$GH_TOKEN"\n');
    chmodSync(join(dir, command), 0o755);
  }
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = (command: string) =>
  spawnSync("bash", ["--norc", "-c", `. "${SCRIPT}"\n${command}`], {
    env: { PATH: `${dir}:/usr/bin:/bin`, ROME_GITHUB_TOKEN_FILE: join(dir, "token") },
    encoding: "utf8",
  }).stdout;

it.each(["gh", "git"])("%s uses the default account, or the one GH_TOKEN names", (command) => {
  writeFileSync(join(dir, "token-mona"), "gho_mona\n");
  expect(run(command)).toBe("gho_default");
  expect(run(`GH_TOKEN= ${command}`)).toBe("gho_default");
  expect(run(`GH_TOKEN=gho_mona ${command}`)).toBe("gho_mona");
});

it.each(["gh", "git"])("%s overwrites a GH_TOKEN that is no account of this Rome", (command) => {
  expect(run(`GH_TOKEN=gho_own ${command}`)).toBe("gho_default");
  writeFileSync(join(dir, "token-mona"), "gho_mona\n");
  expect(run(`export GH_TOKEN=gho_own; ${command}`)).toBe("gho_default");
  rmSync(join(dir, "token"));
  expect(run(`GH_TOKEN=gho_own ${command}`)).toBe("");
});
