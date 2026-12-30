import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";

const execFileAsync = promisify(execFile);
const script = fileURLToPath(new URL("./agent-env-setup.sh", import.meta.url));

const STOCK_BASHRC = `case $- in
  *i*) ;;
  *) return ;;
esac
echo INTERACTIVE_BODY_RAN
`;

describe("agent-env-setup.sh", () => {
  let workDir: string;
  let homeDir: string;
  let workspaceDir: string;
  let binDir: string;
  let nvmDir: string;
  let npmLog: string;
  let pnpmLog: string;
  let pnpmVersionFile: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "agent-env-setup-test-"));
    homeDir = join(workDir, "home");
    workspaceDir = join(workDir, "workspace");
    binDir = join(workDir, "bin");
    nvmDir = join(workDir, "nvm");
    npmLog = join(workDir, "npm-args.log");
    pnpmLog = join(workDir, "pnpm-args.log");
    pnpmVersionFile = join(workDir, "pnpm-version.txt");

    await Promise.all([mkdir(homeDir), mkdir(workspaceDir), mkdir(binDir), mkdir(nvmDir)]);
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  async function writeExecutable(path: string, content: string): Promise<void> {
    await writeFile(path, content);
    await chmod(path, 0o755);
  }

  async function readLog(path: string): Promise<string> {
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  }

  function baseEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: homeDir,
      NVM_DIR: nvmDir,
      GIT_CEILING_DIRECTORIES: workDir,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      NPM_LOG: npmLog,
      PNPM_LOG: pnpmLog,
      PNPM_VERSION_FILE: pnpmVersionFile,
    };
    delete env.BASH_ENV;
    return env;
  }

  it("leaves ~/.bashrc untouched without nvm and installs the manifest pnpm version once", async () => {
    const bashrcPath = join(homeDir, ".bashrc");
    await writeFile(bashrcPath, STOCK_BASHRC);
    await writeFile(
      join(workspaceDir, "package.json"),
      JSON.stringify({ packageManager: "pnpm@99.1.2+sha512.deadbeef" }),
    );
    await writeFile(pnpmVersionFile, "11.5.0");

    await writeExecutable(
      join(binDir, "pnpm"),
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$PNPM_LOG"
if [ "\${1:-}" = "-v" ]; then
  cat "$PNPM_VERSION_FILE"
fi
`,
    );
    await writeExecutable(
      join(binDir, "npm"),
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$NPM_LOG"
if [ "\${1:-}" = "install" ] && [ "\${2:-}" = "-g" ] && [[ "\${3:-}" == pnpm@* ]]; then
  printf '%s' "\${3#pnpm@}" > "$PNPM_VERSION_FILE"
fi
`,
    );

    await execFileAsync("bash", [script], { cwd: workspaceDir, env: baseEnv() });

    expect(await readFile(bashrcPath, "utf8")).toBe(STOCK_BASHRC);
    const guardCheck = await execFileAsync("bash", ["-c", "true"], {
      env: { HOME: homeDir, BASH_ENV: bashrcPath, PATH: process.env.PATH ?? "" },
    });
    expect(guardCheck.stdout).toBe("");
    expect(await readLog(npmLog)).toBe("install -g pnpm@99.1.2\n");
    expect(await readLog(pnpmLog)).toBe("-v\ninstall --frozen-lockfile\n");

    await execFileAsync("bash", [script], { cwd: workspaceDir, env: baseEnv() });

    expect(await readLog(npmLog)).toBe("install -g pnpm@99.1.2\n");
    expect(await readLog(pnpmLog)).toBe(
      "-v\ninstall --frozen-lockfile\n-v\ninstall --frozen-lockfile\n",
    );
  });

  it("prepends Node 24 PATH above the ~/.bashrc guard with nvm and stays idempotent", async () => {
    const bashrcPath = join(homeDir, ".bashrc");
    const node24Dir = join(nvmDir, "versions/node/v24.0.0");
    const node24Bin = join(node24Dir, "bin");
    const pathLine = `export PATH="${nvmDir}/current/bin:$PATH"`;

    await mkdir(node24Bin, { recursive: true });
    await symlink(process.execPath, join(node24Bin, "node"));
    await writeFile(bashrcPath, STOCK_BASHRC);
    await writeFile(
      join(workspaceDir, "package.json"),
      JSON.stringify({ packageManager: "pnpm@99.1.2" }),
    );
    await writeExecutable(
      join(node24Bin, "npm"),
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$NPM_LOG"
if [ "\${1:-}" = "install" ] && [ "\${2:-}" = "-g" ] && [[ "\${3:-}" == pnpm@* ]]; then
  version="\${3#pnpm@}"
  cat > "${node24Bin}/pnpm" <<EOF
#!/usr/bin/env bash
printf '%s\\n' "\\$*" >> "$PNPM_LOG"
if [ "\\\${1:-}" = "-v" ]; then
  printf '%s\\n' "\${version}"
fi
EOF
  chmod +x "${node24Bin}/pnpm"
fi
`,
    );
    await writeFile(
      join(nvmDir, "nvm.sh"),
      `nvm() {
  case "\${1:-} \${2:-}" in
    "which 24")
      printf '%s\\n' "\${NVM_DIR}/versions/node/v24.0.0/bin/node"
      ;;
    "install 24" | "use 24" | "alias default")
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}
`,
    );

    await execFileAsync("bash", [script], { cwd: workspaceDir, env: baseEnv() });
    await execFileAsync("bash", [script], { cwd: workspaceDir, env: baseEnv() });

    expect(await readlink(join(nvmDir, "current"))).toBe(node24Dir);
    const bashrcLines = (await readFile(bashrcPath, "utf8")).split("\n");
    expect(bashrcLines[0]).toBe(pathLine);
    expect(bashrcLines.filter((line) => line === pathLine)).toHaveLength(1);

    const shellCheck = await execFileAsync("bash", ["-c", 'printf "%s" "$(command -v node)"'], {
      env: { HOME: homeDir, BASH_ENV: bashrcPath, PATH: process.env.PATH ?? "" },
    });
    expect(shellCheck.stdout).toBe(join(nvmDir, "current/bin/node"));
    expect(await readLog(npmLog)).toBe("install -g pnpm@99.1.2\n");
    expect(await readLog(pnpmLog)).toBe(
      "install --frozen-lockfile\n-v\ninstall --frozen-lockfile\n",
    );
  });

  it("fails loudly when packageManager is missing or not pnpm", async () => {
    await writeExecutable(
      join(binDir, "npm"),
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$NPM_LOG"
`,
    );
    await writeExecutable(
      join(binDir, "pnpm"),
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$PNPM_LOG"
`,
    );

    for (const manifest of [{}, { packageManager: "yarn@4.0.0" }]) {
      await writeFile(join(workspaceDir, "package.json"), JSON.stringify(manifest));

      let failed = false;
      let stderr = "";
      try {
        await execFileAsync("bash", [script], { cwd: workspaceDir, env: baseEnv() });
      } catch (error) {
        failed = true;
        stderr = (error as { stderr?: string }).stderr ?? "";
      }

      expect(failed).toBe(true);
      expect(stderr).toContain("expected packageManager");
      expect(await readLog(npmLog)).toBe("");
      expect(await readLog(pnpmLog)).toBe("");
    }
  });
});
