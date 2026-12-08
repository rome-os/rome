import { execFile } from "node:child_process";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "@rstest/core";
import { APP_NAME, stagedHelperPath } from "./launch.js";

// Each child loads its own copy of the module, as Desktop and rome-node do.
const runChild = `
import * as fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
const [modulePath, homeDir, templatePath, mode] = process.argv.slice(1);
const { stageComputerUseHelper } = await import(pathToFileURL(modulePath));
const native = mode === "exit-during-publish";
if (native) {
  (async () => {
    for (let i = 0; i < 800; i++) {
      if (await fs.stat(join(homeDir, "publishing")).then(() => true, () => false)) process.exit(42);
      await delay(5);
    }
    process.exit(43);
  })();
}
const options = {
  platform: "darwin", homeDir, templatePath, log: console,
  async execFile(tool, args) {
    const path = args.at(-1);
    if (tool === "/usr/bin/codesign") {
      const hash = await fs.readFile(join(path, "Contents/MacOS/RomeComputerUse"), "utf8");
      if (hash === "invalid") throw new Error("Invalid signature");
      if (args[0] === "--display") return { stdout: "", stderr: "CDHash=" + (native ? "c".repeat(40) : hash) };
    } else if (tool === "/usr/bin/plutil") {
      return { stdout: await fs.readFile(path, "utf8"), stderr: "" };
    } else if (tool === "/usr/bin/ditto") {
      await delay(150);
      await fs.cp(args[0], path, { recursive: true });
    } else if (!tool.endsWith("/lsregister")) throw new Error("Unexpected command");
    return { stdout: "", stderr: "" };
  },
  publish: native ? undefined : async (source, destination) => {
    if (mode === "fail") throw new Error("Injected swap failure");
    await fs.rename(source, destination);
    await fs.appendFile(join(homeDir, "published"), templatePath + "\\n");
  },
};
if (mode === "explicit" || mode === "applications") {
  const { discoverHelper } = await import(new URL("./discovery.js", pathToFileURL(modulePath)));
  const stagedAppPath = join(homeDir, ".rome-computer-use", "Rome Computer Use.app");
  const selected = await discoverHelper({
    platform: "darwin", stagedAppPath, platformApp: () => undefined,
    envPath: mode === "explicit" ? templatePath : undefined,
    applications: [dirname(templatePath)],
    stage: source => stageComputerUseHelper({ ...options, ...source }),
  });
  process.exitCode = selected === stagedAppPath ? 0 : 1;
} else {
  process.exitCode = await stageComputerUseHelper(options) ? 0 : 1;
}
`;

function fixture(home: string) {
  const staged = stagedHelperPath(home);
  const buildFile = "Contents/Info.plist";
  const executable = "Contents/MacOS/RomeComputerUse";
  const candidate = async (name: string, build: number, signature: string) => {
    const path = join(home, name, APP_NAME);
    await fs.mkdir(join(path, "Contents/Resources"), { recursive: true });
    await fs.mkdir(join(path, "Contents/MacOS"));
    await fs.writeFile(join(path, executable), signature, { mode: 0o755 });
    await fs.writeFile(
      join(path, buildFile),
      JSON.stringify({ CFBundleVersion: String(build), CFBundleShortVersionString: "1.0" }),
    );
    return path;
  };
  const run = (path: string, mode = "") =>
    promisify(execFile)(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        runChild,
        resolve("dist/computer-use/staging.js"),
        home,
        path,
        mode,
      ],
      { env: { ...process.env, HOME: home } },
    );
  return { candidate, run, staged, executable };
}

it("serializes independent stagers, refuses downgrades and retains the signed copy on failure", async () => {
  const home = await fs.mkdtemp(join(tmpdir(), "rome-stage-"));
  const { candidate, run, staged, executable } = fixture(home);
  try {
    const template = await candidate("packaged", 19, "a".repeat(40));
    await Promise.all([run(template), run(template)]);
    const inode = (await fs.stat(staged)).ino;
    await run(await candidate("same", 19, "b".repeat(40)));
    const older = await candidate("older", 9, "b".repeat(40));
    await run(older);
    await run(older, "explicit");
    await run(older, "applications");
    const failure = await run(await candidate("upgrade", 20, "c".repeat(40)), "fail");
    expect(failure.stderr).toContain("Injected swap failure");
    const invalid = await run(await candidate("unsigned", 21, "invalid"));
    expect(invalid.stderr).toContain("Invalid signature");
    expect(await fs.readFile(join(home, "published"), "utf8")).toBe(template + "\n");
    expect((await fs.stat(staged)).ino).toBe(inode);
    expect(await fs.readFile(join(staged, executable), "utf8")).toBe("a".repeat(40));
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

it.runIf(process.platform === "darwin")(
  "keeps the publish lock in the child after its staging host exits",
  async () => {
    const home = await fs.mkdtemp(join(tmpdir(), "rome-stage-parent-"));
    const { candidate, run, staged } = fixture(home);
    const resume = join(home, "resume");
    // This executable stands in for the signed swap helper. Its parent exits once it reaches publication.
    const publisher = `#!/bin/sh
touch "$HOME/publishing"
for i in $(seq 1 100); do
  test -f "$HOME/resume" && exit 0
  sleep 0.05
done
`;
    try {
      await run(await candidate("installed", 1, "a".repeat(40)));
      const upgrade = await candidate("upgrade", 2, publisher);
      await expect(run(upgrade, "exit-during-publish")).rejects.toMatchObject({ code: 42 });
      const lock = join(dirname(staged), ".staging.lock");
      // O_EXLOCK | O_NONBLOCK probes the same kernel lock from the surviving test process.
      await expect(
        fs.open(lock, constants.O_RDWR | constants.O_NONBLOCK | 0x20),
      ).rejects.toMatchObject({ code: "EAGAIN" });
      await fs.writeFile(resume, "");
      await run(await candidate("other", 1, "b".repeat(40)));
    } finally {
      await fs.writeFile(resume, "");
      await fs.rm(home, { recursive: true, force: true });
    }
  },
);

it("resolves the service bundle from the account home even when HOME points to a different profile", async () => {
  const home = await fs.mkdtemp(join(tmpdir(), "rome-stage-home-"));
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'import { stagedHelperPath } from "./dist/computer-use/launch.js"; console.log(stagedHelperPath())',
      ],
      { env: { ...process.env, HOME: home, NODE_ENV: "production" } },
    );
    expect(stdout.trim()).toBe(stagedHelperPath(await fs.realpath(userInfo().homedir)));
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
