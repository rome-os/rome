import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorizeServer, configureSignerCaller } from "./auth.js";
import { callerToken, createNodeConfig, readOptionalCallerCredential } from "./local.js";
import { writePrivateJson } from "./storage.js";

const directories: string[] = [];
afterEach(async () => {
  for (const dir of directories.splice(0)) await rm(dir, { force: true, recursive: true });
});

async function config() {
  const directory = await mkdtemp(join(tmpdir(), "rome-node-caller-"));
  directories.push(directory);
  return createNodeConfig({ directory, port: 45678 });
}

describe("caller.json", () => {
  it("writes version 2 with the signer socket and no secret", async () => {
    const node = await config();
    await configureSignerCaller("https://cloud.example", "/run/rome-signer/signer.sock", node);
    const path = join(node.directory, "caller.json");
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      version: 2,
      cloudUrl: "https://cloud.example",
      signerSocket: "/run/rome-signer/signer.sock",
      instance: true,
    });
    if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readOptionalCallerCredential(node)).toEqual({
      cloudUrl: "https://cloud.example",
      signerSocket: "/run/rome-signer/signer.sock",
      instance: true,
    });
  });

  it("replaces a version 1 file when the signer is configured", async () => {
    const node = await config();
    await writePrivateJson(join(node.directory, "caller.json"), {
      cloudUrl: "https://cloud.example",
      token: `romedev_${"a".repeat(43)}`,
    });
    await configureSignerCaller("https://cloud.example", "/run/signer.sock", node);
    expect((await readOptionalCallerCredential(node))?.token).toBeUndefined();
  });

  it("still reads a version 1 file and returns its fixed token", async () => {
    const node = await config();
    const token = `romedev_${"a".repeat(43)}`;
    await writePrivateJson(join(node.directory, "caller.json"), {
      cloudUrl: "https://cloud.example",
      token,
    });
    const credential = await readOptionalCallerCredential(node);
    expect(credential).toEqual({ cloudUrl: "https://cloud.example", token });
    expect(await callerToken(credential!)()).toBe(token);
  });

  it("refuses a relative signer socket and keeps the saved credential", async () => {
    const node = await config();
    const saved = { cloudUrl: "https://cloud.example", token: `romedev_${"a".repeat(43)}` };
    await writePrivateJson(join(node.directory, "caller.json"), saved);
    await expect(
      configureSignerCaller("https://cloud.example", "signer.sock", node),
    ).rejects.toThrow("absolute path");
    expect(JSON.parse(await readFile(join(node.directory, "caller.json"), "utf8"))).toEqual(saved);
    expect(await readOptionalCallerCredential(node)).toEqual(saved);
  });

  it("rejects a version 2 file without an absolute socket path", async () => {
    const node = await config();
    await writePrivateJson(join(node.directory, "caller.json"), {
      version: 2,
      cloudUrl: "https://cloud.example",
      signerSocket: "signer.sock",
    });
    expect(await readOptionalCallerCredential(node)).toBeNull();
  });
});

describe("legacy server authorization", () => {
  const saved = { cloudUrl: "https://cloud.example", token: `romedev_${"a".repeat(43)}` };
  const instanceToken = "romeinst_test";

  it.each([
    ["Cloud unavailable", 503, "owner", 200, ["/api/instance/whoami"]],
    ["non-owner", 200, "member", 200, ["/api/instance/whoami", "/v1/instances"]],
    ["catalog refused", 200, "owner", 403, ["/api/instance/whoami", "/v1/instances"]],
    ["owner", 200, "owner", 200, ["/api/instance/whoami", "/v1/instances"]],
  ] as const)("%s checks the legacy credential only once", async (name, identityStatus, role, catalogStatus, paths) => {
    const node = await config();
    const path = join(node.directory, "caller.json");
    await writePrivateJson(path, saved);
    const fetch = rs
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (url) =>
        String(url).endsWith("/api/instance/whoami")
          ? Response.json({ instanceId: "instance-1" }, { status: identityStatus })
          : Response.json({ items: [{ id: "instance-1", role }] }, { status: catalogStatus }),
      );
    const warn = rs.spyOn(console, "warn").mockImplementation(() => {});
    const retry = rs.fn();
    try {
      await expect(
        authorizeServer(saved.cloudUrl, instanceToken, node, retry),
      ).resolves.toBeUndefined();
      expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(paths);
      expect(
        fetch.mock.calls.map(([, options]) => new Headers(options?.headers).get("Authorization")),
      ).toEqual(paths.map((_, index) => `Bearer ${index === 0 ? instanceToken : saved.token}`));
      expect(retry).not.toHaveBeenCalled();
      const upgraded = name === "owner";
      expect(warn).toHaveBeenCalledTimes(upgraded ? 0 : 1);
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual(
        upgraded ? { ...saved, instance: true } : saved,
      );
    } finally {
      warn.mockRestore();
      fetch.mockRestore();
    }
  });
});
