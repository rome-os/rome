import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "@rstest/core";
import { voiceInputRoutes } from "./voice-input.js";

describe("voice terms routes", () => {
  it("reads and sets the send line, creating the file first", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "voice-terms-route-"));
    const file = path.join(dir, "voice-terms.md");
    const app = voiceInputRoutes({}, file);
    const put = (body: unknown) =>
      app.request("/voice-input/terms", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    try {
      expect(await (await app.request("/voice-input/terms")).json()).toEqual({
        send: false,
        exists: false,
      });
      const on = await put({ send: true });
      expect(on.status).toBe(200);
      expect(await on.json()).toEqual({ send: true, exists: true });
      expect(await readFile(file, "utf8")).toMatch(/^---\nsend: on\n---\n# Voice terms\n/);
      expect(await (await put({ send: false })).json()).toEqual({ send: false, exists: true });
      expect((await put({ send: "on" })).status).toBe(400);
      expect((await put({ create: false })).status).toBe(400);
      // Edit's create keeps a file that is already there, and its setting.
      await put({ send: true });
      expect(await (await put({ create: true })).json()).toEqual({ send: true, exists: true });
      for (const broken of ["---\nsend: on\n", "---\nsend: [\n---\n## Mine\n"]) {
        await writeFile(file, broken);
        expect((await put({ send: true })).status).toBe(409);
        expect(await readFile(file, "utf8")).toBe(broken);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("creates the file with the list off for Edit", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "voice-terms-route-"));
    const file = path.join(dir, "voice-terms.md");
    const app = voiceInputRoutes({}, file);
    try {
      const created = await app.request("/voice-input/terms", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ create: true }),
      });
      expect(await created.json()).toEqual({ send: false, exists: true });
      expect(await readFile(file, "utf8")).toMatch(/^---\nsend: off\n---\n# Voice terms\n/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
