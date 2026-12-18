import { mkdtemp, rm, writeFile, chmod, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "@rstest/core";
import { loadRemoteMcpEndpoints } from "./endpoints.js";

it("starts empty without configuration and reads private configuration on each startup", async () => {
  expect((await loadRemoteMcpEndpoints()).size).toBe(0);
  const dir = await mkdtemp(join(tmpdir(), "rome-mcp-"));
  try {
    const file = join(dir, "servers.json");
    const server = { name: "docs", url: "https://docs.example/mcp", bearer: "example-secret" };
    await writeFile(file, JSON.stringify([server]), { mode: 0o600 });
    for (let i = 0; i < 2; i++) {
      const loaded = await loadRemoteMcpEndpoints(file);
      const endpoint = loaded.get("docs");
      if (endpoint?.auth !== "bearer") throw new Error("Missing bearer connection");
      expect(await endpoint.authorize(endpoint.signal)).toBe(server.bearer);
    }
    const anonymous = { name: server.name, url: server.url, anonymous: true };
    await writeFile(file, JSON.stringify([anonymous]));
    expect((await loadRemoteMcpEndpoints(file)).get("docs")?.auth).toBe("anonymous");
    await symlink(file, file + ".link");
    await expect(loadRemoteMcpEndpoints(file + ".link")).rejects.toThrow("ROME_REMOTE_MCP_FILE");
    await chmod(file, 0o644);
    await expect(loadRemoteMcpEndpoints(file)).rejects.toThrow("permissions");
    await chmod(file, 0o600);
    for (const invalid of [
      "example-secret",
      JSON.stringify([{ ...server, bearer: undefined }]),
      JSON.stringify([{ ...server, anonymous: true }]),
      JSON.stringify([server, server]),
      JSON.stringify([{ ...server, url: "http://localhost" }]),
    ]) {
      await writeFile(file, invalid);
      await expect(loadRemoteMcpEndpoints(file)).rejects.toThrow(
        /^Cannot load ROME_REMOTE_MCP_FILE\. Check the absolute path, private file permissions, and server entries\.$/,
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
