import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const shell = (command: string) =>
  spawnSync("bash", ["--norc", "-c", `. "$1"\n${command}`, "bash", SCRIPT], {
    env: { PATH: `${dir}:/usr/bin:/bin`, ROME_GITHUB_TOKEN_FILE: join(dir, "token") },
    encoding: "utf8",
  });
const run = (command: string) => shell(command).stdout;
const connectMona = () => {
  mkdirSync(join(dir, "token.others"));
  writeFileSync(join(dir, "token.others", "mona"), "gho_mona\n");
};

it.each(["gh", "git"])("%s uses the default account, or the one GH_TOKEN names", (command) => {
  connectMona();
  expect(run(command)).toBe("gho_default");
  expect(run(`GH_TOKEN= ${command}`)).toBe("gho_default");
  expect(run(`GH_TOKEN=gho_default ${command}`)).toBe("gho_default");
  expect(run(`GH_TOKEN=gho_mona ${command}`)).toBe("gho_mona");
});

it.each(["gh", "git"])("%s overwrites a GH_TOKEN while Rome has one account", (command) => {
  expect(run(`GH_TOKEN=gho_own ${command}`)).toBe("gho_default");
  rmSync(join(dir, "token"));
  expect(run(`export GH_TOKEN=gho_own; ${command}`)).toBe("");
});

it.each(["gh", "git"])("%s does not run as the default account for an older token", (command) => {
  connectMona();
  const { status, stdout, stderr } = shell(`GH_TOKEN=gho_mona_before ${command}`);
  expect({ status, stdout }).toEqual({ status: 1, stdout: "" });
  expect(stderr).toContain("unset GH_TOKEN");
});

it.each([
  "gh",
  "git",
])("%s does not run as the default account while another is broken", (command) => {
  mkdirSync(join(dir, "token.others"));
  const { status, stdout } = shell(`GH_TOKEN=gho_mona ${command}`);
  expect({ status, stdout }).toEqual({ status: 1, stdout: "" });
  expect(run(command)).toBe("gho_default");
});

it.each(["set -f", "shopt -s failglob"])("works the same after %s", (setting) => {
  expect(run(`${setting}; GH_TOKEN=gho_own gh`)).toBe("gho_default");
  connectMona();
  expect(run(`${setting}; GH_TOKEN=gho_mona gh`)).toBe("gho_mona");
});
