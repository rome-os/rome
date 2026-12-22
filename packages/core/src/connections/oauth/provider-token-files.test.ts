import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import {
  clearProviderTokenFile,
  getProviderTokenFilePath,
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
});
