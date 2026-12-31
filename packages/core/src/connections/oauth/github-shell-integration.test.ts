import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";

const childProcess = rs.hoisted(() => ({
  spawn: rs.fn(),
}));

rs.mock("node:child_process", () => ({
  spawn: childProcess.spawn,
}));

import {
  clearGithubShellIntegrationForProvider,
  syncGithubShellIntegrationForProvider,
} from "./github-shell-integration.js";

type Stream = EventEmitter & { setEncoding: ReturnType<typeof rs.fn> };

function stream(): Stream {
  const s = new EventEmitter() as Stream;
  s.setEncoding = rs.fn();
  return s;
}

/** Global git config as the mocked `git config --global` sees it. */
let gitConfig: Map<string, string>;

/** `failing` names a `gh auth` subcommand that exits 1; `ghToken` is the
 *  token `gh auth token` prints. */
function mockGhSuccess(failing?: string, ghToken = "") {
  childProcess.spawn.mockImplementation((command: string, args: string[]) => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: Stream;
      stderr: Stream;
      stdin: { end: ReturnType<typeof rs.fn> };
      kill: ReturnType<typeof rs.fn>;
    };
    child.stdout = stream();
    child.stderr = stream();
    child.stdin = { end: rs.fn() };
    child.kill = rs.fn();
    let code = 0;
    if (command === "gh" && args[1] === failing) {
      code = 1;
    } else if (command === "gh" && args[1] === "token") {
      queueMicrotask(() => child.stdout.emit("data", `${ghToken}\n`));
    } else if (command === "git" && args.includes("--get")) {
      const value = gitConfig.get(args[args.length - 1]);
      if (value === undefined) code = 1;
      else queueMicrotask(() => child.stdout.emit("data", `${value}\n`));
    } else if (command === "git") {
      gitConfig.set(args[2], args[3]);
    }
    queueMicrotask(() => queueMicrotask(() => child.emit("close", code)));
    return child;
  });
}

function gitConfigWrites() {
  return childProcess.spawn.mock.calls.filter(
    ([command, args]) => command === "git" && !args.includes("--get"),
  );
}

describe("github shell integration", () => {
  const originalGhToken = process.env.GH_TOKEN;
  const originalGithubToken = process.env.GITHUB_TOKEN;

  beforeEach(() => {
    childProcess.spawn.mockReset();
    gitConfig = new Map();
    mockGhSuccess();
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
  });

  afterEach(() => {
    if (originalGhToken === undefined) {
      delete process.env.GH_TOKEN;
    } else {
      process.env.GH_TOKEN = originalGhToken;
    }
    if (originalGithubToken === undefined) {
      delete process.env.GITHUB_TOKEN;
    } else {
      process.env.GITHUB_TOKEN = originalGithubToken;
    }
  });

  // The on-disk token file is owned by provider-token-files.ts; this module only
  // configures the gh/git CLI auth (covered in provider-token-files.test.ts).
  it("persists gh auth without exporting token env", async () => {
    process.env.GH_TOKEN = "ambient-gh-token";
    process.env.GITHUB_TOKEN = "ambient-github-token";

    await syncGithubShellIntegrationForProvider(
      "github",
      { accessToken: " gho_test_token\n" },
      undefined,
    );

    expect(childProcess.spawn).toHaveBeenNthCalledWith(
      2,
      "gh",
      ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--with-token"],
      expect.objectContaining({
        env: expect.not.objectContaining({
          GH_TOKEN: expect.any(String),
          GITHUB_TOKEN: expect.any(String),
        }),
      }),
    );
    expect(childProcess.spawn).toHaveBeenNthCalledWith(
      3,
      "gh",
      ["auth", "setup-git", "--hostname", "github.com"],
      expect.any(Object),
    );
  });

  it("configures gh with a GitHub App user access token the same way", async () => {
    await syncGithubShellIntegrationForProvider(
      "github_app",
      { accessToken: "ghu_test_token" },
      undefined,
    );

    expect(childProcess.spawn).toHaveBeenNthCalledWith(
      2,
      "gh",
      ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--with-token"],
      expect.any(Object),
    );
  });

  it("leaves gh alone for a provider that isn't GitHub", async () => {
    await syncGithubShellIntegrationForProvider(
      "google",
      { accessToken: "ya29" },
      { id: "1", name: "someone", handle: "someone" },
    );

    expect(childProcess.spawn).not.toHaveBeenCalled();
  });

  it.each([
    "github",
    "github_app",
  ] as const)("sets an unset git identity to the %s user's noreply address", async (provider) => {
    await syncGithubShellIntegrationForProvider(
      provider,
      { accessToken: "gho_test_token" },
      { id: "583231", name: "octocat", handle: "octocat", email: "octo@example.com" },
    );

    expect(Object.fromEntries(gitConfig)).toEqual({
      "user.name": "octocat",
      "user.email": "583231+octocat@users.noreply.github.com",
    });
  });

  it("keeps a git identity the user already set", async () => {
    gitConfig.set("user.name", "Mona Lisa");
    gitConfig.set("user.email", "mona@example.com");

    await syncGithubShellIntegrationForProvider(
      "github",
      { accessToken: "gho_test_token" },
      { id: "583231", name: "octocat", handle: "octocat" },
    );

    expect(gitConfigWrites()).toEqual([]);
    // An identity kept in an included file counts as set.
    expect(childProcess.spawn).toHaveBeenCalledWith(
      "git",
      ["config", "--global", "--includes", "--get", "user.email"],
      expect.any(Object),
    );
    expect(Object.fromEntries(gitConfig)).toEqual({
      "user.name": "Mona Lisa",
      "user.email": "mona@example.com",
    });
  });

  it("fills in only the part of the git identity that is unset", async () => {
    gitConfig.set("user.name", "Mona Lisa");

    await syncGithubShellIntegrationForProvider(
      "github",
      { accessToken: "gho_test_token" },
      { id: "583231", name: "octocat", handle: "octocat" },
    );

    expect(Object.fromEntries(gitConfig)).toEqual({
      "user.name": "Mona Lisa",
      "user.email": "583231+octocat@users.noreply.github.com",
    });
  });

  it.each([
    ["no user id", { id: null, name: "octocat", handle: "octocat" }],
    ["no login", { id: "583231", name: "GitHub" }],
  ])("leaves the git identity alone when the account has %s", async (_case, account) => {
    await syncGithubShellIntegrationForProvider(
      "github",
      { accessToken: "gho_test_token" },
      account,
    );

    expect(childProcess.spawn.mock.calls.some(([command]) => command === "git")).toBe(false);
  });

  it("leaves the git identity alone when there is no token", async () => {
    await syncGithubShellIntegrationForProvider(
      "github",
      {},
      { id: "583231", name: "octocat", handle: "octocat" },
    );

    expect(childProcess.spawn.mock.calls.some(([command]) => command === "git")).toBe(false);
  });

  it("logs gh out of another account before logging in", async () => {
    mockGhSuccess(undefined, "gho_a");

    await syncGithubShellIntegrationForProvider("github", { accessToken: "gho_b" }, undefined);

    expect(childProcess.spawn).toHaveBeenCalledWith(
      "gh",
      ["auth", "logout", "--hostname", "github.com"],
      expect.anything(),
    );
  });

  it("keeps gh logged in when a login fails but gh already holds the token", async () => {
    mockGhSuccess("login", "gho_b");

    await syncGithubShellIntegrationForProvider("github", { accessToken: "gho_b" }, undefined);

    expect(childProcess.spawn.mock.calls.some(([, args]) => args[1] === "logout")).toBe(false);
  });

  describe("on disconnect", () => {
    let dir: string;
    const originalTokenFile = process.env.ROME_GITHUB_TOKEN_FILE;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "gh-shell-"));
      process.env.ROME_GITHUB_TOKEN_FILE = join(dir, "github-oauth-token");
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
      if (originalTokenFile === undefined) delete process.env.ROME_GITHUB_TOKEN_FILE;
      else process.env.ROME_GITHUB_TOKEN_FILE = originalTokenFile;
    });

    it("leaves alone a gh login Rome did not make", async () => {
      mockGhSuccess(undefined, "gho_own");

      await clearGithubShellIntegrationForProvider("github");

      expect(childProcess.spawn.mock.calls.some(([, args]) => args[1] === "logout")).toBe(false);
    });

    it.each(["github", "github_app"] as const)("logs gh out on %s disconnect", async (provider) => {
      writeFileSync(process.env.ROME_GITHUB_TOKEN_FILE as string, "gho_a\n");
      mockGhSuccess(undefined, "gho_a");

      await clearGithubShellIntegrationForProvider(provider);

      expect(childProcess.spawn).toHaveBeenCalledWith(
        "gh",
        ["auth", "logout", "--hostname", "github.com"],
        expect.objectContaining({
          env: expect.objectContaining({ GH_PROMPT_DISABLED: "1" }),
        }),
      );
    });
  });
});
