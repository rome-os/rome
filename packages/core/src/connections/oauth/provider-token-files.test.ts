import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import {
  clearProviderTokenFile,
  getProviderTokenFilePath,
  githubTokenUsage,
  syncOtherGithubTokenFiles,
  syncProviderTokenFile,
} from "./provider-token-files.js";

describe("provider token files", () => {
  let tempDir: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "rome-provider-token-files-"));
    for (const key of [
      "ROME_GITHUB_TOKEN_FILE",
      "ROME_GOOGLE_TOKEN_FILE",
      "ROME_SHOPIFY_TOKEN_FILE",
    ]) {
      savedEnv[key] = process.env[key];
    }
    process.env.ROME_GITHUB_TOKEN_FILE = join(tempDir, "github-oauth-token");
    process.env.ROME_GOOGLE_TOKEN_FILE = join(tempDir, "google-oauth-token");
    process.env.ROME_SHOPIFY_TOKEN_FILE = join(tempDir, "shopify-oauth-token");
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("writes both GitHub connections to GitHub's one file", async () => {
    expect(getProviderTokenFilePath("github_app")).toBe(join(tempDir, "github-oauth-token"));
    await syncProviderTokenFile("github_app", { accessToken: "ghu_one" });
    expect(readFileSync(join(tempDir, "github-oauth-token"), "utf8")).toBe("ghu_one\n");
    await syncProviderTokenFile("github_app", { accessToken: "ghu_two" });
    expect(readFileSync(join(tempDir, "github-oauth-token"), "utf8")).toBe("ghu_two\n");
    await clearProviderTokenFile("github_app");
    expect(existsSync(join(tempDir, "github-oauth-token"))).toBe(false);
  });

  it("resolves the path from the per-provider env override", () => {
    expect(getProviderTokenFilePath("github")).toBe(join(tempDir, "github-oauth-token"));
  });

  it("writes GitHub as a bare token line and trims whitespace", async () => {
    await syncProviderTokenFile("github", { accessToken: " gho_test_token\n" });

    const file = getProviderTokenFilePath("github");
    expect(readFileSync(file, "utf8")).toBe("gho_test_token\n");
    // 0o640 so the shared-fs reader (shell wrapper / connector) can read it.
    expect(statSync(file).mode & 0o777).toBe(0o640);
  });

  it("clears the file when the material carries no usable access token", async () => {
    const file = getProviderTokenFilePath("github");
    writeFileSync(file, "stale\n");

    await syncProviderTokenFile("github", { accessToken: "  " });
    expect(existsSync(file)).toBe(false);
  });

  it("removes the file on disconnect (and tolerates a missing file)", async () => {
    const file = getProviderTokenFilePath("github");
    await syncProviderTokenFile("github", { accessToken: "gho_test_token" });
    expect(existsSync(file)).toBe(true);

    await clearProviderTokenFile("github");
    expect(existsSync(file)).toBe(false);
    // Idempotent: clearing an already-absent file does not throw.
    await expect(clearProviderTokenFile("github")).resolves.toBeUndefined();
  });

  it.each([
    "google",
    "shopify",
  ] as const)("owns no file for %s, whose token stays in core, and removes a stale one", async (provider) => {
    writeFileSync(getProviderTokenFilePath(provider), "stale");
    await syncProviderTokenFile(provider, { accessToken: "token" });
    expect(existsSync(getProviderTokenFilePath(provider))).toBe(false);
  });

  it("keeps one file for each other GitHub account, and touches nothing beside them", async () => {
    await syncProviderTokenFile("github", { accessToken: "gho_first" });
    writeFileSync(join(tempDir, "github-oauth-token-backup"), "mine");
    const mona = {
      material: { accessToken: "gho_mona" },
      account: { id: null, name: "Mona", handle: "Mona" },
    };
    const broken = { account: { id: null, name: "hubot", handle: "hubot" } };
    await syncOtherGithubTokenFiles([mona, broken]);
    const others = join(tempDir, "github-oauth-token.others");
    expect(readdirSync(others)).toEqual(["mona"]);
    expect(readFileSync(join(others, "mona"), "utf8")).toBe("gho_mona\n");

    await syncOtherGithubTokenFiles([broken]);
    expect(readdirSync(others)).toEqual([]);
    await syncOtherGithubTokenFiles([]);
    expect(existsSync(others)).toBe(false);
    expect(readFileSync(getProviderTokenFilePath("github"), "utf8")).toBe("gho_first\n");
    expect(readFileSync(join(tempDir, "github-oauth-token-backup"), "utf8")).toBe("mine");
  });

  it("tells how to use each account once there are several", () => {
    const [first, second] = ["octocat", "Mona"].map((login) => ({
      account: { handle: login },
      works: true,
    }));
    expect(githubTokenUsage([first])).toEqual([null]);
    expect(githubTokenUsage([first, second])).toEqual([
      expect.stringContaining("default"),
      expect.stringContaining(
        `token=$(cat "${join(tempDir, "github-oauth-token.others", "mona")}") &&`,
      ),
    ]);
    const broken = { ...second, works: false };
    expect(githubTokenUsage([first, broken])).toEqual([expect.any(String), null]);
  });
});
